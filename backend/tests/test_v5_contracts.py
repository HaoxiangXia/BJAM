"""V5-A plate identity, packed raster invariants and independent ZIP replay."""

from __future__ import annotations

import hashlib
import json
import struct
import zlib
from copy import deepcopy
from dataclasses import replace
from io import BytesIO
from zipfile import ZipFile

import bjam_rust_core
import numpy as np
import pytest
from PIL import Image

from app.config import Settings
from app.core.job_manager import JobManager, SliceValidationError
from app.core.loader import ModelStore
from app.core.plan import build_plate_plan
from app.core.transform import TransformSpec
from app.engine import rust_slicer
from app.engine.python_slicer import PythonSlicer, encode_1bit_png
from app.schemas import SliceJobRequest

from .conftest import make_slice_request, upload_file, wait_for_job


def test_plate_plan_normalizes_v4_inputs_and_tracks_manufacturing_changes():
    payload = make_slice_request("mdl_12345678", layer_height_um=100)
    payload["slice_params"].update(top_thickness_mm=0.30000001, bottom_thickness_mm=0.2)

    def plan(data):
        return build_plate_plan(SliceJobRequest.model_validate(data), "rust")

    original = plan(payload)
    assert original.plan_schema_version == "v5.0"
    assert (original.top_layers, original.bottom_layers) == (3, 2)
    assert len(bytes.fromhex(original.plan_hash)) == 32
    assert plan(deepcopy(payload)).plan_hash == original.plan_hash

    equivalent = deepcopy(payload)
    transform = equivalent.pop("transform")
    transform.pop("uniform_scale")
    transform.update(scale={"z": 1, "y": 1, "x": 1}, rotation_deg={"x": -0.0, "y": 0, "z": 0})
    equivalent["items"] = [{"model_id": equivalent.pop("model_id"), "transform": transform}]
    equivalent["slice_params"]["infill_density_pct"] = 100
    assert plan(equivalent).plan_hash == original.plan_hash
    assert replace(original, engine_name="python").plan_hash != original.plan_hash
    assert replace(original, algorithm_version="next").plan_hash != original.plan_hash

    for name, value in {
        "dpi": 600, "layer_height_um": 50, "wall_thickness_mm": 1,
        "top_thickness_mm": 0.5, "bottom_thickness_mm": 0.1, "infill_density_pct": 10,
        "infill_pattern": "honeycomb", "infill_line_width_mm": 0.8,
    }.items():
        changed = deepcopy(payload)
        changed["slice_params"][name] = value
        assert plan(changed).plan_hash != original.plan_hash, name
    for key in ("position_mm", "scale", "rotation_deg", "shrinkage"):
        for axis in "xyz":
            changed = deepcopy(equivalent)
            changed["items"][0]["transform"][key][axis] += 0.1
            assert plan(changed).plan_hash != original.plan_hash, (key, axis)
    for axis in "xyz":
        changed = deepcopy(payload)
        changed["bed_size_mm"][axis] += 1
        assert plan(changed).plan_hash != original.plan_hash
    equivalent["items"].append(deepcopy(equivalent["items"][0]))
    multi = plan(equivalent)
    assert multi.plan_hash != original.plan_hash
    equivalent["items"][1]["model_id"] = "mdl_87654321"
    assert plan(equivalent).plan_hash != multi.plan_hash


@pytest.mark.parametrize("bad", [float("nan"), float("inf"), -float("inf")])
def test_nonfinite_request_is_a_client_error(client, bad):
    payload = make_slice_request("mdl_12345678")
    payload["transform"]["rotation_deg"]["x"] = bad
    payload["bed_size_mm"]["z"] = bad
    payload["slice_params"]["infill_density_pct"] = bad
    response = client.post(
        "/api/slice/jobs", content=json.dumps(payload), headers={"content-type": "application/json"}
    )
    assert response.status_code == 422
    assert len(response.json()["detail"]) == 3


def test_overflowing_transform_rejected_before_submission(client, fixture_dir):
    model_id = upload_file(client, fixture_dir / "box.stl").json()["model_id"]
    payload = make_slice_request(model_id, scale=1e308, shrinkage=(2, 1, 1))
    assert client.post("/api/slice/jobs", json=payload).status_code == 422


def test_native_session_validates_body_ranges_and_finite_inputs(tmp_path, fixture_meshes):
    # Exercise PyO3 directly so the Python-side guard cannot mask a native defect.
    mesh = fixture_meshes["box"]
    n = len(mesh.faces)
    matrix = np.eye(4, dtype="<f8")

    def session(**options):
        return bjam_rust_core.RustSliceSession(
            np.asarray(mesh.vertices, dtype="<f8").tobytes(),
            np.asarray(mesh.faces, dtype="<u4").tobytes(),
            matrix.tobytes(), 17, 16, 1.0, str(tmp_path), **options,
        )

    for ends in ([], [n - 1], [n + 1], [5, 4, n]):
        with pytest.raises(ValueError, match="body_face_ends"):
            session(body_face_ends=ends)
    valid = session(body_face_ends=[0, n, n])
    with pytest.raises(ValueError, match="finite"):
        valid.slice_chunk(0, [float("inf")])
    for name in ("layer_height_mm", "top_thickness_mm", "wall_thickness_mm"):
        with pytest.raises(ValueError, match="finite"):
            session(**{name: float("nan")})
    matrix[3, 0] = float("inf")
    with pytest.raises(ValueError, match="matrix"):
        session()


def test_python_and_batch_validate_each_body_list_before_concatenation(tmp_path, fixture_dir):
    settings = Settings(cache_dir=tmp_path)
    store = ModelStore(settings)
    first, _ = store.open_path(fixture_dir / "box.stl")
    second, _ = store.open_path(fixture_dir / "box_ascii.stl")
    payload = make_slice_request(first.model_id, dpi=50)
    payload["items"] = [
        {"model_id": model.model_id, "transform": payload["transform"]} for model in (first, second)
    ]
    request = SliceJobRequest.model_validate(payload)
    transform = TransformSpec.from_payload(request.transform)
    manager = JobManager(settings, PythonSlicer())
    try:
        resolved = [(first, transform), (second, transform)]
        record, _, _ = manager.prepare_batch(resolved, request)
        n = len(first.mesh.faces)
        for ends in ([], [n - 1], [n, 0, n]):
            first.mesh.metadata["bjam_body_face_ends"] = ends
            with pytest.raises(ValueError, match="body_face_ends"):
                next(PythonSlicer().slice(first.mesh, transform, record.spec))
            with pytest.raises(SliceValidationError, match="body_face_ends"):
                manager.prepare_batch(resolved, request)
    finally:
        manager.shutdown()


@pytest.mark.parametrize("order", ["reverse", "duplicate", "missing", "outside"])
def test_only_complete_ordered_raster_is_published(order, tmp_path, fixture_dir, monkeypatch):
    monkeypatch.setattr(rust_slicer, "_load_rust_module", lambda: None)
    settings = Settings(cache_dir=tmp_path, slicer_engine="auto")
    model, _ = ModelStore(settings).open_path(fixture_dir / "box.stl")
    request = SliceJobRequest.model_validate(make_slice_request(model.model_id, dpi=50))
    manager = JobManager(settings)
    actual_slice = manager.engine.slice

    def shuffled(*args):
        layers = list(actual_slice(*args))
        if order == "duplicate":
            layers[-1] = layers[0]
        elif order == "missing":
            layers.pop()
        elif order == "outside":
            layers[-1] = replace(layers[-1], index=len(layers))
        return reversed(layers)

    monkeypatch.setattr(manager.engine, "slice", shuffled)
    try:
        record = manager.prepare(model, request)
        assert record.plan.engine_name == "python"
        manager.submit(record, model.mesh, TransformSpec.from_payload(request.transform))
        record.future.result(timeout=10)
        job = record.snapshot()
        if order == "reverse":
            assert job["status"] == "completed"
            assert [m["index"] for m in job["layers_meta"]] == list(range(job["total_layers"]))
            assert job["raster_digest"] == _raster_digest(job["layers_meta"])
        else:
            assert job["status"] == "failed"
            assert job["layers_meta"] == [] and job["raster_digest"] is None
            assert job["total_valid_bits"] == 0 and not record.job_dir.exists()
    finally:
        manager.shutdown()


def _raster_digest(layers):
    return hashlib.sha256(b"".join(bytes.fromhex(m["sha256"]) for m in layers)).hexdigest()


def _packed_png_rows(png):
    """Pillow discards padding. Check the actual IDAT rows before unpacking."""
    assert png[:8] == b"\x89PNG\r\n\x1a\n"
    width, height, *fmt = struct.unpack_from(">IIBBBBB", png, 16)
    assert fmt == [1, 0, 0, 0, 0]
    compressed = bytearray()
    offset = 8
    while offset < len(png):
        length, kind = struct.unpack_from(">I4s", png, offset)
        if kind == b"IDAT":
            compressed.extend(png[offset + 8 : offset + 8 + length])
        offset += 12 + length
    rows = np.frombuffer(zlib.decompress(compressed), dtype=np.uint8).reshape(height, -1)
    assert rows.shape[1] == 1 + (width + 7) // 8
    assert not rows[:, 0].any()
    return width, rows[:, 1:]


def _decode_rows(png):
    width, packed = _packed_png_rows(png)
    bits = np.unpackbits(packed, axis=1)
    assert not bits[:, width:].any()
    return bits[:, :width]


def _check_source(client, job, meta):
    index = meta["index"]
    response = client.get(f"/api/slice/jobs/{job['job_id']}/layers/{index}")
    assert response.status_code == 200
    bits = _decode_rows(response.content)
    assert bits.shape == (meta["height_px"], meta["width_px"])
    assert meta["row_bytes"] == (bits.shape[1] + 7) // 8
    assert meta["valid_bit_count"] == int(bits.sum())
    assert meta["coverage_pct"] == int(bits.sum()) / bits.size * 100.0
    assert meta["sha256"] == hashlib.sha256(np.packbits(bits, axis=1).tobytes()).hexdigest()
    return bits


def test_python_encoder_masks_dirty_tail_bits(monkeypatch):
    image = Image.new("1", (9, 2))
    monkeypatch.setattr(image, "tobytes", lambda: b"\x00\xff\x00\x7f")
    bits = _decode_rows(encode_1bit_png(image))
    assert bits.sum() == 1 and bits[0, 8] == 1


def test_single_jet_in_last_column_survives_tiny_coverage(client, fixture_dir):
    model_id = upload_file(client, fixture_dir / "box.stl").json()["model_id"]
    payload = make_slice_request(
        model_id, bed=(100.1, 100, 1), position=(100.05, 15.05, 0.25), dpi=254,
    )
    payload["transform"]["scale"] = {"x": 0.002, "y": 0.004, "z": 0.1}
    response = client.post("/api/slice/jobs", json=payload)
    assert response.status_code == 202
    job = wait_for_job(client, response.json()["job_id"])
    assert job["total_valid_bits"] == 1
    layer, = job["layers_meta"]
    assert 0 < layer["coverage_pct"] < 0.005
    bits = _check_source(client, job, layer)
    assert bits.shape == (1000, 1001) and bits[:, -1].sum() == 1

    response = client.post(
        f"/api/slice/jobs/{job['job_id']}/export",
        json={"polarity": "black_jet", "mirror_x": True, "mirror_y": True},
    )
    assert response.status_code == 200
    with ZipFile(BytesIO(response.content)) as archive:
        width, packed = _packed_png_rows(archive.read("layers/layer_000000.png"))
    assert width == 1001 and packed.shape == (1000, 126)
    # The only jet moved to column zero. Every last byte must hold a white
    # background pixel in its MSB and seven zero padding bits, even after inversion.
    assert np.all(packed[:, -1] == 0x80)
    restored = 1 - np.unpackbits(packed, axis=1, count=width)[::-1, ::-1]
    assert not np.bitwise_xor(restored, bits).any()


@pytest.fixture(scope="module")
def asymmetric_job(client, fixture_dir, settings):
    model_id = upload_file(client, fixture_dir / "l_shape.stl").json()["model_id"]
    payload = make_slice_request(model_id, bed=(50, 49, 5), position=(25, 23, 1.5), dpi=100)
    payload["transform"]["scale"] = {"x": 1, "y": 1, "z": 0.2}
    payload["slice_params"].update(
        top_thickness_mm=0.5, bottom_thickness_mm=0.5, infill_density_pct=30,
    )
    response = client.post("/api/slice/jobs", json=payload)
    assert response.status_code == 202
    queued = response.json()
    expected_engine = "rust" if settings.slicer_engine == "auto" else settings.slicer_engine
    assert queued["engine_name"] == expected_engine
    assert queued["total_valid_bits"] == 0 and queued["raster_digest"] is None
    plan = build_plate_plan(SliceJobRequest.model_validate(payload), expected_engine)
    job = wait_for_job(client, queued["job_id"])
    assert job["status"] == "completed"
    for key, value in plan.summary().items():
        assert queued[key] == job[key] == value
    layers = job["layers_meta"]
    originals = [_check_source(client, job, layer) for layer in layers]
    assert job["image_width_px"] % 8 != 0 and not originals[0].any()
    assert len({m["sha256"] for m in layers}) >= 3  # blank, cap, infill
    assert job["total_valid_bits"] == sum(int(bits.sum()) for bits in originals)
    assert job["raster_digest"] == _raster_digest(layers)
    yield job, originals
    client.delete(f"/api/slice/jobs/{job['job_id']}")


def test_completed_get_preserves_v4_fields_and_adds_v5_metadata(client, asymmetric_job):
    job, _ = asymmetric_job
    response = client.get(f"/api/slice/jobs/{job['job_id']}")
    assert response.status_code == 200
    data = response.json()
    v4_types = {
        "job_id": str, "model_id": str, "status": str, "progress": float,
        "completed_layers": int, "total_layers": int, "image_width_px": int,
        "image_height_px": int, "mm_per_px": float, "transformed_bounds_mm": dict,
        "error": type(None), "layers_meta": list,
    }
    assert all(type(data[key]) is expected for key, expected in v4_types.items())
    assert data["status"] == "completed" and data["progress"] == 1.0
    assert data["completed_layers"] == data["total_layers"] == len(data["layers_meta"])
    assert set(data["transformed_bounds_mm"]) == {"min", "max", "size"}
    for index, layer in enumerate(data["layers_meta"]):
        assert layer["index"] == index and isinstance(layer["z_mm"], float)
        assert isinstance(layer["coverage_pct"], float)
    assert data["plan_schema_version"] == "v5.0"
    assert data["engine_name"] in {"rust", "python"} and data["algorithm_version"]
    assert len(bytes.fromhex(data["plan_hash"])) == 32
    assert type(data["total_valid_bits"]) is int
    assert data["total_valid_bits"] == sum(m["valid_bit_count"] for m in data["layers_meta"])
    assert data["raster_digest"] == _raster_digest(data["layers_meta"])


@pytest.mark.parametrize("polarity", ["white_jet", "black_jet"])
@pytest.mark.parametrize("mirror_x", [False, True])
@pytest.mark.parametrize("mirror_y", [False, True])
def test_zip_inverse_replay(client, asymmetric_job, polarity, mirror_x, mirror_y):
    job, originals = asymmetric_job
    display = {"polarity": polarity, "mirror_x": mirror_x, "mirror_y": mirror_y}
    response = client.post(f"/api/slice/jobs/{job['job_id']}/export", json=display)
    assert response.status_code == 200
    with ZipFile(BytesIO(response.content)) as archive:
        manifest = json.loads(archive.read("manifest.json"))
        assert manifest["schema_version"] == 1 and manifest["display"] == display
        for key in (
            "plan_schema_version", "plan_hash", "engine_name", "algorithm_version",
            "top_layers", "bottom_layers", "total_valid_bits", "raster_digest", "layers_meta",
        ):
            assert manifest[key] == job[key]
        for index, original in enumerate(originals):
            restored = _decode_rows(archive.read(f"layers/layer_{index:06d}.png"))
            if polarity == "black_jet":
                restored = 1 - restored
            if mirror_y:
                restored = restored[::-1, :]
            if mirror_x:
                restored = restored[:, ::-1]
            assert restored.shape == original.shape
            assert not np.bitwise_xor(restored, original).any(), index

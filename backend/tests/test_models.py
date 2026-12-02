from __future__ import annotations

import json
import os
from io import BytesIO
from pathlib import Path

import numpy as np
import pytest
import trimesh
from fastapi.testclient import TestClient

from app.config import Settings
from app.core.lay_on_face import compute_candidate_faces
from app.core.loader import META_SCHEMA_VERSION, ModelStore, export_glb
from app.main import create_app

from .conftest import open_local, upload_file

EXPECTED_HOLED_EXTENTS = [40.0, 30.0, 14.0]


def _assert_face_contract(face: dict, extents: list[float]) -> None:
    normal = np.asarray(face["normal"], dtype=float)
    centroid = np.asarray(face["centroid"], dtype=float)
    assert normal.shape == (3,) and np.isclose(np.linalg.norm(normal), 1.0, atol=1e-4)
    assert centroid.shape == (3,)
    assert face["area"] > 0.0
    assert face["triangles"], "candidate face must carry renderable triangles"
    for triangle in face["triangles"]:
        assert len(triangle) == 9
        vertices = np.asarray(triangle, dtype=float).reshape(3, 3)
        for axis, extent in enumerate(extents):
            assert np.all(np.abs(vertices[:, axis]) <= extent / 2.0 + 1e-4)
        assert np.max(np.abs((vertices - centroid) @ normal)) <= 0.05 + 1e-9


def test_candidate_faces_split_shallow_ridge_by_vertex_residual():
    profile = [(-50, -2), (50, -2), (50, 0), (0, 0.3), (-50, 0)]
    mesh = trimesh.convex.convex_hull([(x, y, z) for x, z in profile for y in (-5, 5)])
    top = [face for face in compute_candidate_faces(mesh) if face["normal"][2] > 0.99]
    assert len(top) == 2
    for face in top:
        vertices = np.asarray(face["triangles"]).reshape(-1, 3)
        assert np.max(np.abs((vertices - face["centroid"]) @ face["normal"])) <= 0.05


@pytest.mark.parametrize("has_cavity", [False, True])
def test_step_body_union_survives_glb_reload(monkeypatch, tmp_path, has_cavity):
    import cascadio

    from .conftest import layer_array, make_slice_request, pixel_at, wait_for_job

    outer = trimesh.creation.box(extents=[0.010] * 3)
    inner = trimesh.creation.box(extents=[0.004] * 3)
    if has_cavity:
        cavity = trimesh.creation.box(extents=[0.006] * 3)
        cavity.invert()
        outer = trimesh.util.concatenate([outer, cavity])
    glb = export_glb(trimesh.util.concatenate([outer, inner]))
    monkeypatch.setattr(cascadio, "load", lambda *args, **kwargs: glb)
    path = tmp_path / "nested.step"
    path.write_bytes(b"STEP test fixture")
    settings = Settings(cache_dir=tmp_path / "cache")
    model, _ = ModelStore(settings).open_path(path)

    with TestClient(create_app(settings)) as client:
        result = client.post("/api/slice/jobs", json=make_slice_request(
            model.model_id, bed=(20, 20, 20), position=(10, 10, 5), layer_height_um=500, dpi=100,
        ))
        assert result.status_code == 202, result.text
        job_id = result.json()["job_id"]
        job = wait_for_job(client, job_id)
        assert job["status"] == "completed", job
        _, pixels = layer_array(client, job_id, 9)
        mm_per_px = job["mm_per_px"]
        assert pixel_at(pixels, 10, 10, 20, 20, mm_per_px)
        assert pixel_at(pixels, 14, 10, 20, 20, mm_per_px)
        assert pixel_at(pixels, 12.5, 10, 20, 20, mm_per_px) == (not has_cavity)


def test_upload_holed_stl_returns_glb_and_candidate_faces(client, fixture_dir):
    response = upload_file(client, fixture_dir / "holed_overhang.stl")
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["model_id"].startswith("mdl_")
    assert payload["filename"] == "holed_overhang.stl"
    assert payload["format"] == "stl"
    assert payload["preview_mesh_url"] == (
        f"/api/models/{payload['model_id']}/mesh.glb"
    )
    assert payload["triangle_count"] > 0
    assert payload["is_watertight"] is True
    assert payload["cached"] is False
    assert payload["warnings"] == []
    assert payload["raw_extents_mm"] == pytest.approx(EXPECTED_HOLED_EXTENTS, abs=1e-4)
    assert "raw_bounds_mm" not in payload

    faces = payload["candidate_faces"]
    assert faces
    assert [face["id"] for face in faces] == list(range(len(faces)))
    assert [face["area"] for face in faces] == sorted(
        (face["area"] for face in faces), reverse=True
    )
    for face in faces:
        _assert_face_contract(face, EXPECTED_HOLED_EXTENTS)

    glb = client.get(payload["preview_mesh_url"])
    assert glb.status_code == 200
    assert glb.headers["content-type"] == "model/gltf-binary"
    assert glb.headers["cache-control"] == "public, max-age=86400"
    mesh = trimesh.load(BytesIO(glb.content), file_type="glb", force="mesh")
    assert isinstance(mesh, trimesh.Trimesh)
    assert len(mesh.faces) == payload["triangle_count"]
    assert np.allclose(mesh.bounds.mean(axis=0), 0.0, atol=1e-6)
    assert np.allclose(np.ptp(mesh.bounds, axis=0), EXPECTED_HOLED_EXTENTS, atol=1e-4)

    # Persistent cache files exist together with their fingerprint metadata.
    record = client.app.state.ctx.models.get(payload["model_id"])
    assert record is not None
    assert record.glb_path.is_file()
    assert record.candidate_faces_path.is_file()
    meta = json.loads(record.meta_path.read_text(encoding="utf-8"))
    assert meta["schema_version"] == META_SCHEMA_VERSION
    assert meta["raw_extents_mm"] == pytest.approx(EXPECTED_HOLED_EXTENTS, abs=1e-4)


def test_box_candidate_faces_are_six_coplanar_clusters(client, fixture_dir):
    response = upload_file(client, fixture_dir / "box.stl")
    payload = response.json()
    faces = payload["candidate_faces"]
    assert len(faces) == 6
    assert [round(face["area"], 6) for face in faces] == [200.0, 200.0, 100.0, 100.0, 50.0, 50.0]
    normals = {
        tuple(round(float(v), 6) for v in face["normal"]) for face in faces
    }
    assert (0.0, 0.0, 1.0) in normals
    assert (0.0, 0.0, -1.0) in normals
    for face in faces:
        _assert_face_contract(face, [20.0, 10.0, 5.0])


def test_upload_ascii_stl(client, fixture_dir):
    response = upload_file(client, fixture_dir / "box_ascii.stl", filename="box_ascii.STL")
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["format"] == "stl"
    assert payload["raw_extents_mm"] == pytest.approx([20.0, 10.0, 5.0], abs=1e-4)


def test_open_local_path_is_cached_by_realpath_size_mtime(
    client, fixture_dir, tmp_path, monkeypatch
):
    source = tmp_path / "Part.STL"
    source.write_bytes((fixture_dir / "box.stl").read_bytes())

    first = open_local(client, source)
    assert first.status_code == 200, first.text
    first_payload = first.json()
    assert first_payload["cached"] is False
    assert first_payload["format"] == "stl"
    assert first_payload["filename"] == "Part.STL"
    assert first_payload["raw_extents_mm"] == pytest.approx([20.0, 10.0, 5.0], abs=1e-4)

    calls = {"parse": 0, "faces": 0}
    import app.core.loader as loader

    def explode(*args, **kwargs):
        calls["parse"] += 1
        raise AssertionError("cached open must not parse CAD")

    def explode_faces(*args, **kwargs):
        calls["faces"] += 1
        raise AssertionError("cached open must not recompute candidate faces")

    monkeypatch.setattr(loader, "parse_model", explode)
    monkeypatch.setattr(loader, "compute_candidate_faces", explode_faces)
    second = open_local(client, source)
    assert second.status_code == 200, second.text
    second_payload = second.json()
    assert second_payload["cached"] is True
    assert second_payload["model_id"] == first_payload["model_id"]
    assert second_payload["candidate_faces"] == first_payload["candidate_faces"]
    assert calls == {"parse": 0, "faces": 0}

    # A changed file (different size + mtime) invalidates the fingerprint.
    monkeypatch.undo()
    source.write_bytes((fixture_dir / "l_shape.stl").read_bytes())
    stat = source.stat()
    os.utime(source, ns=(stat.st_atime_ns, stat.st_mtime_ns + 1))
    changed = open_local(client, source)
    assert changed.status_code == 200, changed.text
    changed_payload = changed.json()
    assert changed_payload["cached"] is False
    assert changed_payload["model_id"] != first_payload["model_id"]
    assert changed_payload["raw_extents_mm"] == pytest.approx([40.0, 40.0, 10.0], abs=1e-4)


def test_open_endpoint_errors(client, tmp_path):
    missing = tmp_path / "missing.step"
    assert open_local(client, missing).status_code == 404

    assert client.post("/api/models/open", json={"file_path": "relative.stl"}).status_code == 400
    assert client.post("/api/models/open", json={"file_path": ""}).status_code == 422

    wrong = tmp_path / "model.obj"
    wrong.write_bytes(b"not a mesh")
    response = open_local(client, wrong)
    assert response.status_code == 400
    assert "不支持" in response.json()["detail"]


def test_upload_unsupported_extension(client, fixture_dir):
    response = upload_file(client, fixture_dir / "box.stl", filename="model.obj")
    assert response.status_code == 400
    assert "不支持" in response.json()["detail"]


def test_upload_corrupt_stl(client, tmp_path):
    bad = tmp_path / "broken.stl"
    bad.write_bytes(b"this is not a valid stl file")
    response = upload_file(client, bad)
    assert response.status_code == 400
    detail = response.json()["detail"]
    assert "STL" in detail or "网格" in detail


def test_upload_empty_stl(client, tmp_path):
    empty = tmp_path / "empty.stl"
    empty.write_text("solid empty\nendsolid empty\n", encoding="ascii")
    response = upload_file(client, empty)
    assert response.status_code == 400
    assert "空网格" in response.json()["detail"] or "解析失败" in response.json()["detail"]


def test_upload_413_with_small_limit(fixture_dir):
    app = create_app(Settings(cache_dir=fixture_dir / "upload-413-cache", max_upload_bytes=1024))
    with TestClient(app) as test_client:
        response = upload_file(test_client, fixture_dir / "holed_overhang.stl")
        assert response.status_code == 413
        assert "上传上限" in response.json()["detail"]


def test_unknown_model_glb_404(client):
    assert client.get("/api/models/mdl_deadbeef/mesh.glb").status_code == 404
    assert client.get("/api/models/not-an-id/mesh.glb").status_code == 404
    assert client.get("/api/models/mdl_deadbeef/preview.stl").status_code == 404


def test_model_cache_survives_process_restart(fixture_dir, tmp_path, monkeypatch):
    """A new app instance must reuse mesh.glb + candidate_faces.json."""
    cache_dir = tmp_path / "restart-cache"
    source = tmp_path / "restart.stl"
    source.write_bytes((fixture_dir / "box.stl").read_bytes())

    with TestClient(create_app(Settings(cache_dir=cache_dir))) as first_client:
        first = open_local(first_client, source)
        assert first.status_code == 200, first.text
        first_payload = first.json()
        assert first_payload["cached"] is False
        glb_bytes = first_client.get(first_payload["preview_mesh_url"]).content

    import app.core.loader as loader

    def explode(*args, **kwargs):
        raise AssertionError("restart cache hit must not parse CAD")

    monkeypatch.setattr(loader, "parse_model", explode)
    with TestClient(create_app(Settings(cache_dir=cache_dir))) as second_client:
        second = open_local(second_client, source)
        assert second.status_code == 200, second.text
        second_payload = second.json()
        assert second_payload["cached"] is True
        assert second_payload["model_id"] == first_payload["model_id"]
        assert second_payload["candidate_faces"] == first_payload["candidate_faces"]
        assert second_client.get(second_payload["preview_mesh_url"]).content == glb_bytes

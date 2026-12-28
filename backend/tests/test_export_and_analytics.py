from __future__ import annotations

import json
import zipfile
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO

import numpy as np
import pytest
from PIL import Image

from app.core.export import export_slice_zip
from app.schemas import ExportSliceRequest

from .conftest import layer_array, make_slice_request, open_local, upload_file, wait_for_job


def test_model_volume_mm3_reported_on_upload_and_open(client, fixture_dir, tmp_path):
    uploaded = upload_file(client, fixture_dir / "box.stl")
    assert uploaded.status_code == 200, uploaded.text
    # box.stl is 20 x 10 x 5 mm = 1000 mm^3
    assert uploaded.json()["volume_mm3"] == pytest.approx(1000.0, abs=0.5)

    local_path = tmp_path / "box_copy.stl"
    local_path.write_bytes((fixture_dir / "box.stl").read_bytes())
    opened = open_local(client, local_path)
    assert opened.status_code == 200, opened.text
    assert opened.json()["volume_mm3"] == pytest.approx(1000.0, abs=0.5)


def test_export_slice_zip_stream_and_baked_file(client, fixture_dir, tmp_path):
    assert client.post("/api/slice/jobs/job_deadbeef/export", json={}).status_code == 404

    model_id = upload_file(client, fixture_dir / "l_shape.stl").json()["model_id"]
    req = make_slice_request(
        model_id,
        bed=(50.0, 50.0, 20.0),
        position=(25.0, 25.0, 5.0),
        layer_height_um=500.0,
        dpi=100,
    )
    job_id = client.post("/api/slice/jobs", json=req).json()["job_id"]
    job = wait_for_job(client, job_id)
    assert job["status"] == "completed"

    # Relative output_path must be rejected.
    bad = client.post(
        f"/api/slice/jobs/{job_id}/export",
        json={"output_path": "relative/out.zip"},
    )
    assert bad.status_code == 400

    # Streaming download (raw white_jet, no mirror).
    stream_resp = client.post(f"/api/slice/jobs/{job_id}/export", json={})
    assert stream_resp.status_code == 200, stream_resp.text
    assert stream_resp.headers["content-type"] == "application/zip"
    with zipfile.ZipFile(BytesIO(stream_resp.content)) as zf:
        names = set(zf.namelist())
        assert "manifest.json" in names
        for idx in range(job["total_layers"]):
            assert f"layers/layer_{idx:06d}.png" in names
        manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
        assert manifest["job_id"] == job_id
        assert manifest["total_layers"] == job["total_layers"]
        assert manifest["display"] == {
            "polarity": "white_jet",
            "mirror_x": False,
            "mirror_y": False,
        }
        assert manifest["stats"]["avg_coverage_pct"] > 0

    # Direct file export with baked polarity inversion and X/Y mirroring.
    dest = tmp_path / "baked_slices.zip"
    file_resp = client.post(
        f"/api/slice/jobs/{job_id}/export",
        json={
            "polarity": "black_jet",
            "mirror_x": True,
            "mirror_y": True,
            "output_path": str(dest),
        },
    )
    assert file_resp.status_code == 200, file_resp.text
    assert dest.is_file()
    summary = file_resp.json()
    assert summary["exported"] is True
    assert summary["layer_count"] == job["total_layers"]
    assert summary["bytes"] == dest.stat().st_size

    _, raw_arr = layer_array(client, job_id, 0)
    with zipfile.ZipFile(dest) as zf:
        manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
        assert manifest["display"] == {
            "polarity": "black_jet",
            "mirror_x": True,
            "mirror_y": True,
        }
        baked_img = Image.open(BytesIO(zf.read("layers/layer_000000.png")))
        assert baked_img.mode == "1"
        baked_arr = np.asarray(baked_img, dtype=bool)
        expected_arr = np.logical_not(np.flipud(np.fliplr(raw_arr)))
        assert np.array_equal(baked_arr, expected_arr)

    # Same-target exports use independent temporary files and publish complete
    # ZIPs with os.replace even when two workers finish in either order.
    record = client.app.state.ctx.jobs.get(job_id)
    model = client.app.state.ctx.models.get(model_id)
    concurrent_dest = tmp_path / "concurrent.zip"
    request = ExportSliceRequest()
    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [
            pool.submit(export_slice_zip, record, model, request, concurrent_dest)
            for _ in range(2)
        ]
        for future in futures:
            assert future.result(timeout=10)["exported"] is True
    with zipfile.ZipFile(concurrent_dest) as archive:
        assert archive.testzip() is None
        assert "manifest.json" in archive.namelist()

    client.delete(f"/api/slice/jobs/{job_id}")


def test_legacy_cached_meta_backfills_volume_mm3(client, settings, fixture_dir, tmp_path):
    from app.config import Settings
    from app.main import create_app
    from fastapi.testclient import TestClient

    local_path = tmp_path / "legacy_box.stl"
    local_path.write_bytes((fixture_dir / "box.stl").read_bytes())

    first = open_local(client, local_path)
    assert first.status_code == 200, first.text
    model_id = first.json()["model_id"]
    meta_path = settings.models_dir / model_id / "meta.json"
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    meta.pop("volume_mm3", None)
    meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")

    # Reload a fresh app against the same cache dir to simulate V3.x -> V4.0 upgrade.
    upgraded_app = create_app(Settings(cache_dir=settings.cache_dir))
    with TestClient(upgraded_app) as upgraded_client:
        reopened = open_local(upgraded_client, local_path)
        assert reopened.status_code == 200, reopened.text
        data = reopened.json()
        assert data["cached"] is True
        assert data["volume_mm3"] == pytest.approx(1000.0, abs=0.5)

    persisted = json.loads(meta_path.read_text(encoding="utf-8"))
    assert persisted["volume_mm3"] == pytest.approx(1000.0, abs=0.5)


def test_bodies_volume_uses_boolean_union_for_overlapping_solids():
    import trimesh
    from app.core.loader import _bodies_volume_mm3

    a = trimesh.creation.box([10.0, 10.0, 10.0])
    b = trimesh.creation.box([10.0, 10.0, 10.0]).apply_translation([5.0, 0.0, 0.0])
    merged = trimesh.util.concatenate([a, b])
    assert _bodies_volume_mm3([a, b], merged) == pytest.approx(1500.0, abs=1.0)


def test_batch_export_manifest_includes_items_metadata(client, fixture_dir):
    model_id = upload_file(client, fixture_dir / "box.stl").json()["model_id"]
    req = {
        "bed_size_mm": {"x": 100.0, "y": 60.0, "z": 30.0},
        "items": [
            {
                "model_id": model_id,
                "transform": {
                    "position_mm": {"x": 20.0, "y": 20.0, "z": 2.5},
                    "rotation_deg": {"x": 0.0, "y": 0.0, "z": 0.0},
                    "scale": {"x": 1.0, "y": 1.0, "z": 1.0},
                    "shrinkage": {"x": 1.0, "y": 1.0, "z": 1.0},
                },
            },
            {
                "model_id": model_id,
                "transform": {
                    "position_mm": {"x": 55.0, "y": 20.0, "z": 2.5},
                    "rotation_deg": {"x": 0.0, "y": 0.0, "z": 0.0},
                    "scale": {"x": 1.0, "y": 1.0, "z": 1.0},
                    "shrinkage": {"x": 1.0, "y": 1.0, "z": 1.0},
                },
            },
            {
                "model_id": model_id,
                "transform": {
                    "position_mm": {"x": 20.0, "y": 20.0, "z": 12.5},
                    "rotation_deg": {"x": 0.0, "y": 0.0, "z": 0.0},
                    "scale": {"x": 1.0, "y": 1.0, "z": 1.0},
                    "shrinkage": {"x": 1.0, "y": 1.0, "z": 1.0},
                },
            },
        ],
        "slice_params": {"layer_height_um": 500.0, "dpi": 100},
    }
    job_id = client.post("/api/slice/jobs", json=req).json()["job_id"]
    job = wait_for_job(client, job_id)
    assert job["status"] == "completed"

    resp = client.post(f"/api/slice/jobs/{job_id}/export", json={})
    assert resp.status_code == 200, resp.text
    with zipfile.ZipFile(BytesIO(resp.content)) as zf:
        manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
        assert manifest["instance_count"] == 3
        assert len(manifest["items"]) == 3
        assert [item["transform"]["position_mm"]["x"] for item in manifest["items"]] == [
            20.0,
            55.0,
            20.0,
        ]
        assert manifest["items"][2]["transform"]["position_mm"]["z"] == pytest.approx(12.5)
    client.delete(f"/api/slice/jobs/{job_id}")

from __future__ import annotations

import numpy as np
import pytest

from .conftest import layer_array, pixel_at, upload_file, wait_for_job


def _item(model_id: str, pos: tuple[float, float, float], rot=(0, 0, 0), scale=(1, 1, 1)):
    return {
        "model_id": model_id,
        "transform": {
            "position_mm": {"x": pos[0], "y": pos[1], "z": pos[2]},
            "rotation_deg": {"x": rot[0], "y": rot[1], "z": rot[2]},
            "scale": {"x": scale[0], "y": scale[1], "z": scale[2]},
            "shrinkage": {"x": 1.0, "y": 1.0, "z": 1.0},
        },
    }


def test_batch_nesting_two_xy_and_stacked_z_instances(client, fixture_dir):
    # box.stl is 20 x 10 x 5 mm
    model_id = upload_file(client, fixture_dir / "box.stl").json()["model_id"]
    payload = {
        "bed_size_mm": {"x": 100.0, "y": 60.0, "z": 30.0},
        "items": [
            _item(model_id, (20.0, 20.0, 2.5)),
            _item(model_id, (60.0, 20.0, 2.5)),
            _item(model_id, (20.0, 20.0, 12.5)),
        ],
        "slice_params": {"layer_height_um": 500.0, "dpi": 100},
    }
    resp = client.post("/api/slice/jobs", json=payload)
    assert resp.status_code == 202, resp.text
    job_id = resp.json()["job_id"]
    job = wait_for_job(client, job_id)
    assert job["status"] == "completed", job
    assert job["transformed_bounds_mm"]["min"] == pytest.approx([10.0, 15.0, 0.0], abs=1e-3)
    assert job["transformed_bounds_mm"]["max"] == pytest.approx([70.0, 25.0, 15.0], abs=1e-3)
    assert job["total_layers"] == 30

    mm_per_px = job["mm_per_px"]
    # Lower layer z = 2.25 mm (layer 4): both lower boxes present, gap at x=40 empty.
    _, low_arr = layer_array(client, job_id, 4)
    assert pixel_at(low_arr, 20.0, 20.0, 100.0, 60.0, mm_per_px) is True
    assert pixel_at(low_arr, 60.0, 20.0, 100.0, 60.0, mm_per_px) is True
    assert pixel_at(low_arr, 40.0, 20.0, 100.0, 60.0, mm_per_px) is False

    # Middle air gap z = 7.25 mm (layer 14): completely empty.
    _, mid_arr = layer_array(client, job_id, 14)
    assert not bool(mid_arr.any())

    # Upper stacked box z = 12.25 mm (layer 24): only left upper box present.
    _, top_arr = layer_array(client, job_id, 24)
    assert pixel_at(top_arr, 20.0, 20.0, 100.0, 60.0, mm_per_px) is True
    assert pixel_at(top_arr, 60.0, 20.0, 100.0, 60.0, mm_per_px) is False

    client.delete(f"/api/slice/jobs/{job_id}")


def test_batch_nesting_validation_errors(client, fixture_dir):
    model_id = upload_file(client, fixture_dir / "box.stl").json()["model_id"]

    # Empty items rejected with 422.
    empty = client.post(
        "/api/slice/jobs",
        json={
            "bed_size_mm": {"x": 100.0, "y": 100.0, "z": 50.0},
            "items": [],
            "slice_params": {"layer_height_um": 500.0, "dpi": 100},
        },
    )
    assert empty.status_code == 422

    # Second instance overflows bed -> 400 out_of_bounds.
    oob = client.post(
        "/api/slice/jobs",
        json={
            "bed_size_mm": {"x": 60.0, "y": 60.0, "z": 30.0},
            "items": [
                _item(model_id, (20.0, 20.0, 2.5)),
                _item(model_id, (55.0, 20.0, 2.5)),
            ],
            "slice_params": {"layer_height_um": 500.0, "dpi": 100},
        },
    )
    assert oob.status_code == 400
    assert oob.json()["detail"]["code"] == "out_of_bounds"
    assert oob.json()["detail"]["overflow_mm"]["x"] == pytest.approx(5.0, abs=1e-3)


def test_batch_nesting_heterogeneous_two_different_models(client, fixture_dir):
    import json
    import zipfile
    from io import BytesIO

    box_id = upload_file(client, fixture_dir / "box.stl").json()["model_id"]
    l_shape_id = upload_file(client, fixture_dir / "l_shape.stl").json()["model_id"]
    assert box_id != l_shape_id

    payload = {
        "bed_size_mm": {"x": 120.0, "y": 80.0, "z": 30.0},
        "items": [
            _item(box_id, (25.0, 25.0, 2.5)),
            _item(l_shape_id, (80.0, 30.0, 5.0)),
        ],
        "slice_params": {"layer_height_um": 500.0, "dpi": 100},
    }
    resp = client.post("/api/slice/jobs", json=payload)
    assert resp.status_code == 202, resp.text
    job_id = resp.json()["job_id"]
    job = wait_for_job(client, job_id)
    assert job["status"] == "completed", job

    mm_per_px = job["mm_per_px"]
    # Lower layer z = 2.25 mm (layer 4): both box and l_shape present, empty gap in between.
    _, low_arr = layer_array(client, job_id, 4)
    assert pixel_at(low_arr, 25.0, 25.0, 120.0, 80.0, mm_per_px) is True
    assert pixel_at(low_arr, 52.0, 25.0, 120.0, 80.0, mm_per_px) is False
    assert bool(low_arr[:, int(low_arr.shape[1] * 0.5):].any()) is True

    export_resp = client.post(f"/api/slice/jobs/{job_id}/export", json={})
    assert export_resp.status_code == 200, export_resp.text
    with zipfile.ZipFile(BytesIO(export_resp.content)) as zf:
        manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
        assert manifest["instance_count"] == 2
        assert [item["model_id"] for item in manifest["items"]] == [box_id, l_shape_id]
        assert [item["filename"] for item in manifest["items"]] == ["box.stl", "l_shape.stl"]

    client.delete(f"/api/slice/jobs/{job_id}")

from __future__ import annotations

import math

import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app

from .conftest import (
    layer_array,
    make_slice_request,
    upload_file,
    wait_for_job,
)


def _expected_matrix(position, rotation, scale, shrinkage):
    rx, ry, rz = np.deg2rad(rotation)
    cx, sx = math.cos(rx), math.sin(rx)
    cy, sy = math.cos(ry), math.sin(ry)
    cz, sz = math.cos(rz), math.sin(rz)
    rot_x = np.array([[1, 0, 0], [0, cx, -sx], [0, sx, cx]])
    rot_y = np.array([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]])
    rot_z = np.array([[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]])
    matrix = np.eye(4)
    matrix[:3, :3] = rot_x @ rot_y @ rot_z @ np.diag(
        [scale * shrinkage[0], scale * shrinkage[1], scale * shrinkage[2]]
    )
    matrix[:3, 3] = position
    return matrix


def test_rotation_shrinkage_and_layer_count(client, fixture_dir, fixture_meshes):
    response = upload_file(client, fixture_dir / "box.stl")
    assert response.status_code == 200
    model_id = response.json()["model_id"]

    position = (150.0, 150.0, 150.0)
    rotation = (10.0, 20.0, 30.0)
    scale = 1.1
    shrinkage = (1.15, 1.15, 1.2)
    payload = make_slice_request(
        model_id,
        bed=(300.0, 300.0, 300.0),
        position=position,
        rotation=rotation,
        scale=scale,
        shrinkage=shrinkage,
        layer_height_um=1000.0,
        dpi=50,
    )
    post = client.post("/api/slice/jobs", json=payload)
    assert post.status_code == 202, post.text
    summary = post.json()
    assert summary["status"] == "queued"
    assert summary["estimated_layers"] >= 1
    assert summary["image_width_px"] == round(300.0 / (25.4 / 50.0))
    assert summary["image_height_px"] == round(300.0 / (25.4 / 50.0))

    mesh = fixture_meshes["box"].copy()
    mesh.apply_translation(-mesh.bounds.mean(axis=0))
    matrix = _expected_matrix(position, rotation, scale, shrinkage)
    world = np.asarray(mesh.vertices) @ matrix[:3, :3].T + matrix[:3, 3]
    expected_bounds = np.vstack([world.min(axis=0), world.max(axis=0)])
    z_size = float(expected_bounds[1, 2] - expected_bounds[0, 2])
    expected_layers = max(1, math.ceil(z_size / 1.0 - 1e-9))

    job = wait_for_job(client, summary["job_id"])
    assert job["status"] == "completed", job
    assert job["progress"] == 1.0
    assert job["completed_layers"] == job["total_layers"] == expected_layers
    assert job["total_layers"] == summary["estimated_layers"]

    actual = job["transformed_bounds_mm"]
    assert np.allclose(actual["min"], expected_bounds[0], atol=2e-3)
    assert np.allclose(actual["max"], expected_bounds[1], atol=2e-3)
    assert job["model_z_min_mm"] == pytest.approx(expected_bounds[0, 2], abs=2e-3)
    assert job["model_z_max_mm"] == pytest.approx(expected_bounds[1, 2], abs=2e-3)

    expected_z = [
        float(expected_bounds[0, 2] + (i + 0.5) * 1.0) for i in range(expected_layers)
    ]
    assert [item["z_mm"] for item in job["layers_meta"]] == pytest.approx(expected_z)
    assert [item["index"] for item in job["layers_meta"]] == list(range(expected_layers))

    image, arr = layer_array(client, summary["job_id"], len(expected_z) // 2)
    assert arr.shape == (job["image_height_px"], job["image_width_px"])
    assert bool(arr.any())


def test_out_of_bounds_rejected_422(client, fixture_dir):
    response = upload_file(client, fixture_dir / "box.stl")
    model_id = response.json()["model_id"]
    payload = make_slice_request(
        model_id,
        bed=(40.0, 40.0, 20.0),
        position=(35.0, -6.0, 5.0),
        dpi=100,
    )
    response = client.post("/api/slice/jobs", json=payload)
    assert response.status_code == 422
    detail = response.json()["detail"]
    assert "超出" in detail["message"]
    axes = {item["axis"]: item for item in detail["overflow"]}
    assert set(axes) == {"X", "Y"}
    assert axes["X"]["side"] == "max"
    assert axes["X"]["overflow_mm"] == pytest.approx(5.0, abs=1e-6)
    assert axes["Y"]["side"] == "min"
    assert axes["Y"]["overflow_mm"] == pytest.approx(11.0, abs=1e-6)
    assert "job_id" not in response.json()


def test_float_tolerance_allows_submicron_edge(client, fixture_dir):
    response = upload_file(client, fixture_dir / "box.stl")
    model_id = response.json()["model_id"]
    payload = make_slice_request(
        model_id,
        bed=(40.0, 40.0, 20.0),
        position=(9.9995, 20.0, 5.0),
        dpi=100,
    )
    response = client.post("/api/slice/jobs", json=payload)
    assert response.status_code == 202, response.text
    assert client.delete(f"/api/slice/jobs/{response.json()['job_id']}").status_code == 200


@pytest.mark.parametrize(
    "mutate",
    [
        lambda p: p["slice_params"].update({"layer_height_um": 5}),
        lambda p: p["slice_params"].update({"dpi": 3000}),
        lambda p: p["transform"].update({"uniform_scale": 0}),
        lambda p: p["transform"]["shrinkage"].update({"z": 0}),
        lambda p: p["build_volume"].update({"x": 0}),
    ],
)
def test_request_range_validation(client, fixture_dir, mutate):
    response = upload_file(client, fixture_dir / "box.stl")
    model_id = response.json()["model_id"]
    payload = make_slice_request(model_id, dpi=100)
    mutate(payload)
    response = client.post("/api/slice/jobs", json=payload)
    assert response.status_code == 422


def test_image_guard_rail(client, fixture_dir):
    app = create_app(
        Settings(
            cache_dir=client.app.state.ctx.settings.cache_dir / "guard-cache",
            max_image_dim=1000,
        )
    )
    with TestClient(app) as guard_client:
        response = upload_file(guard_client, fixture_dir / "box.stl")
        model_id = response.json()["model_id"]
        payload = make_slice_request(
            model_id, bed=(200.0, 200.0, 150.0), position=(100.0, 100.0, 2.5),
            dpi=600
        )
        response = guard_client.post("/api/slice/jobs", json=payload)
        assert response.status_code == 422
        assert "画布" in response.json()["detail"]["message"]

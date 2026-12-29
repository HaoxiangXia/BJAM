from __future__ import annotations

import math

import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.core.transform import layer_z, total_layers
from app.main import create_app

from .conftest import layer_array, make_slice_request, upload_file, wait_for_job


def _expected_matrix(position, rotation, scale, shrinkage):
    """V3 order: world shrink after rotation, 3-axis local scale before it."""
    rx, ry, rz = np.deg2rad(rotation)
    cx, sx = math.cos(rx), math.sin(rx)
    cy, sy = math.cos(ry), math.sin(ry)
    cz, sz = math.cos(rz), math.sin(rz)
    rot_x = np.array([[1, 0, 0], [0, cx, -sx], [0, sx, cx]])
    rot_y = np.array([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]])
    rot_z = np.array([[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]])
    local_scale = (scale, scale, scale) if isinstance(scale, (int, float)) else scale
    matrix = np.eye(4)
    matrix[:3, :3] = np.diag(shrinkage) @ (rot_x @ rot_y @ rot_z) @ np.diag(local_scale)
    matrix[:3, 3] = position
    return matrix


def test_rotation_shrinkage_bounds_and_layer_plan(client, fixture_dir, fixture_meshes):
    response = upload_file(client, fixture_dir / "box.stl")
    assert response.status_code == 200
    model_id = response.json()["model_id"]

    position = (150.0, 150.0, 150.0)
    rotation = (10.0, 20.0, 30.0)
    scale = 1.1
    shrinkage = (1.15, 1.15, 1.2)
    layer_height_um = 500.0
    payload = make_slice_request(
        model_id,
        bed=(300.0, 300.0, 300.0),
        position=position,
        rotation=rotation,
        scale=scale,
        shrinkage=shrinkage,
        layer_height_um=layer_height_um,
        dpi=50,
    )
    post = client.post("/api/slice/jobs", json=payload)
    assert post.status_code == 202, post.text
    summary = post.json()
    contract_keys = {
        "plan_schema_version", "plan_hash", "engine_name", "algorithm_version",
        "top_layers", "bottom_layers", "total_valid_bits", "raster_digest",
    }
    assert set(summary) == {
        *contract_keys,
        "job_id",
        "status",
        "estimated_layers",
        "image_width_px",
        "image_height_px",
    }
    assert summary["status"] == "queued"
    assert summary["image_width_px"] == 591
    assert summary["image_height_px"] == 591

    mesh = fixture_meshes["box"].copy()
    mesh.apply_translation(-mesh.bounds.mean(axis=0))
    matrix = _expected_matrix(position, rotation, scale, shrinkage)
    world = np.asarray(mesh.vertices) @ matrix[:3, :3].T + matrix[:3, 3]
    expected_bounds = np.vstack([world.min(axis=0), world.max(axis=0)])
    z_max = float(expected_bounds[1, 2])
    expected_layers = total_layers(z_max, layer_height_um / 1000.0)

    job = wait_for_job(client, summary["job_id"])
    assert job["status"] == "completed", job
    assert set(job) == {
        *contract_keys,
        "job_id",
        "model_id",
        "status",
        "progress",
        "completed_layers",
        "total_layers",
        "image_width_px",
        "image_height_px",
        "mm_per_px",
        "transformed_bounds_mm",
        "error",
        "layers_meta",
    }
    assert job["progress"] == 1.0
    assert job["completed_layers"] == job["total_layers"] == expected_layers
    assert job["total_layers"] == summary["estimated_layers"]

    actual = job["transformed_bounds_mm"]
    assert np.allclose(actual["min"], expected_bounds[0], atol=2e-3)
    assert np.allclose(actual["max"], expected_bounds[1], atol=2e-3)
    assert np.allclose(actual["size"], expected_bounds[1] - expected_bounds[0], atol=2e-3)

    heights = [
        layer_z(i, layer_height_um / 1000.0, z_max) for i in range(expected_layers)
    ]
    assert [item["index"] for item in job["layers_meta"]] == list(range(expected_layers))
    assert [item["z_mm"] for item in job["layers_meta"]] == pytest.approx(heights, abs=1e-6)
    if expected_layers > 1:
        h = layer_height_um / 1000
        nominal = (expected_layers - 0.5) * h
        expected_last = nominal if nominal <= z_max else ((expected_layers - 1) * h + z_max) / 2
        assert heights[-1] == pytest.approx(expected_last)

    image, arr = layer_array(
        client,
        summary["job_id"],
        max(
            0,
            min(
                expected_layers - 1,
                int(
                    ((expected_bounds[0, 2] + expected_bounds[1, 2]) / 2.0)
                    / (layer_height_um / 1000.0)
                    - 0.5
                ),
            ),
        ),
    )
    assert arr.shape == (job["image_height_px"], job["image_width_px"])
    assert bool(arr.any())

    assert client.delete(f"/api/slice/jobs/{summary['job_id']}").status_code == 200


def test_world_shrink_after_rotation_rejects_v1_bounds(client, fixture_dir, fixture_meshes):
    """A rotated non-uniform shrink must not use the pre-rotation axis order."""
    response = upload_file(client, fixture_dir / "box.stl")
    model_id = response.json()["model_id"]
    rotation = (30.0, 20.0, 45.0)
    shrinkage = (1.15, 1.15, 1.20)
    position = (150.0, 150.0, 100.0)
    payload = make_slice_request(
        model_id,
        bed=(300.0, 300.0, 300.0),
        position=position,
        rotation=rotation,
        shrinkage=shrinkage,
        layer_height_um=500.0,
        dpi=50,
    )
    summary = client.post("/api/slice/jobs", json=payload).json()
    job = wait_for_job(client, summary["job_id"])
    assert job["status"] == "completed", job

    mesh = fixture_meshes["box"].copy()
    mesh.apply_translation(-mesh.bounds.mean(axis=0))
    vertices = np.asarray(mesh.vertices)
    v2 = _expected_matrix(position, rotation, 1.0, shrinkage)
    v2_world = vertices @ v2[:3, :3].T + v2[:3, 3]
    v2_bounds = np.vstack([v2_world.min(axis=0), v2_world.max(axis=0)])

    # Deliberately compute the deleted V1 order and require a visible delta.
    rx, ry, rz = np.deg2rad(rotation)
    cx, sx = math.cos(rx), math.sin(rx)
    cy, sy = math.cos(ry), math.sin(ry)
    cz, sz = math.cos(rz), math.sin(rz)
    rot = (
        np.array([[1, 0, 0], [0, cx, -sx], [0, sx, cx]])
        @ np.array([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]])
        @ np.array([[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]])
    )
    v1 = np.eye(4)
    v1[:3, :3] = rot @ np.diag(shrinkage)
    v1[:3, 3] = position
    v1_world = vertices @ v1[:3, :3].T + v1[:3, 3]
    v1_bounds = np.vstack([v1_world.min(axis=0), v1_world.max(axis=0)])
    assert not np.allclose(v1_bounds, v2_bounds, atol=1e-3)

    actual = job["transformed_bounds_mm"]
    assert np.allclose(actual["min"], v2_bounds[0], atol=2e-3)
    assert np.allclose(actual["max"], v2_bounds[1], atol=2e-3)
    assert client.delete(f"/api/slice/jobs/{summary['job_id']}").status_code == 200


def test_out_of_bounds_is_400_with_frozen_detail(client, fixture_dir):
    response = upload_file(client, fixture_dir / "box.stl")
    model_id = response.json()["model_id"]
    payload = make_slice_request(
        model_id,
        bed=(40.0, 40.0, 20.0),
        position=(35.0, -6.0, 5.0),
        dpi=100,
    )
    response = client.post("/api/slice/jobs", json=payload)
    assert response.status_code == 400
    detail = response.json()["detail"]
    assert set(detail) == {"code", "overflow_mm"}
    assert detail["code"] == "out_of_bounds"
    assert detail["overflow_mm"]["x"] == pytest.approx(5.0)
    assert detail["overflow_mm"]["y"] == pytest.approx(11.0)
    assert detail["overflow_mm"]["z"] == 0.0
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


def test_anisotropic_scale_bounds_and_legacy_uniform_scale(client, fixture_dir, fixture_meshes):
    response = upload_file(client, fixture_dir / "box.stl")
    assert response.status_code == 200
    model_id = response.json()["model_id"]

    position = (150.0, 150.0, 100.0)
    rotation = (20.0, 15.0, 35.0)
    scale = (1.5, 0.8, 2.0)
    shrinkage = (1.1, 1.15, 1.2)
    payload = {
        "model_id": model_id,
        "bed_size_mm": {"x": 300.0, "y": 300.0, "z": 300.0},
        "transform": {
            "position_mm": {"x": position[0], "y": position[1], "z": position[2]},
            "rotation_deg": {"x": rotation[0], "y": rotation[1], "z": rotation[2]},
            "scale": {"x": scale[0], "y": scale[1], "z": scale[2]},
            "shrinkage": {"x": shrinkage[0], "y": shrinkage[1], "z": shrinkage[2]},
        },
        "slice_params": {"layer_height_um": 500.0, "dpi": 50},
    }
    post = client.post("/api/slice/jobs", json=payload)
    assert post.status_code == 202, post.text
    job = wait_for_job(client, post.json()["job_id"])
    assert job["status"] == "completed", job

    mesh = fixture_meshes["box"].copy()
    mesh.apply_translation(-mesh.bounds.mean(axis=0))
    matrix = _expected_matrix(position, rotation, scale, shrinkage)
    world = np.asarray(mesh.vertices) @ matrix[:3, :3].T + matrix[:3, 3]
    expected_bounds = np.vstack([world.min(axis=0), world.max(axis=0)])

    actual = job["transformed_bounds_mm"]
    assert np.allclose(actual["min"], expected_bounds[0], atol=2e-3)
    assert np.allclose(actual["max"], expected_bounds[1], atol=2e-3)
    assert np.allclose(actual["size"], expected_bounds[1] - expected_bounds[0], atol=2e-3)
    assert client.delete(f"/api/slice/jobs/{job['job_id']}").status_code == 200

    # Legacy uniform_scale without scale must still work and expand to all 3 axes.
    legacy_payload = make_slice_request(
        model_id,
        bed=(300.0, 300.0, 300.0),
        position=position,
        rotation=rotation,
        scale=1.2,
        shrinkage=shrinkage,
        layer_height_um=500.0,
        dpi=50,
    )
    legacy_post = client.post("/api/slice/jobs", json=legacy_payload)
    assert legacy_post.status_code == 202, legacy_post.text
    legacy_job = wait_for_job(client, legacy_post.json()["job_id"])
    assert legacy_job["status"] == "completed", legacy_job
    legacy_matrix = _expected_matrix(position, rotation, (1.2, 1.2, 1.2), shrinkage)
    legacy_world = np.asarray(mesh.vertices) @ legacy_matrix[:3, :3].T + legacy_matrix[:3, 3]
    legacy_bounds = np.vstack([legacy_world.min(axis=0), legacy_world.max(axis=0)])
    assert np.allclose(legacy_job["transformed_bounds_mm"]["min"], legacy_bounds[0], atol=2e-3)
    assert np.allclose(legacy_job["transformed_bounds_mm"]["max"], legacy_bounds[1], atol=2e-3)
    assert client.delete(f"/api/slice/jobs/{legacy_job['job_id']}").status_code == 200


@pytest.mark.parametrize(
    "mutate",
    [
        lambda p: p["slice_params"].update({"layer_height_um": 19.9}),
        lambda p: p["slice_params"].update({"layer_height_um": 501}),
        lambda p: p["slice_params"].update({"dpi": 49}),
        lambda p: p["slice_params"].update({"dpi": 2401}),
        lambda p: p["transform"].update({"uniform_scale": 0}),
        lambda p: p["transform"].update({"scale": {"x": 0, "y": 1, "z": 1}}),
        lambda p: p["transform"].update({"scale": {"x": 1, "y": -0.5, "z": 1}}),
        lambda p: p["transform"]["shrinkage"].update({"x": 0.49}),
        lambda p: p["transform"]["shrinkage"].update({"z": 2.01}),
        lambda p: p["bed_size_mm"].update({"x": 0}),
    ],
)
def test_request_range_validation(client, fixture_dir, mutate):
    response = upload_file(client, fixture_dir / "box.stl")
    model_id = response.json()["model_id"]
    payload = make_slice_request(model_id)
    mutate(payload)
    response = client.post("/api/slice/jobs", json=payload)
    assert response.status_code == 422, response.text


def test_removed_polarity_and_mirror_fields_are_rejected(client, fixture_dir):
    response = upload_file(client, fixture_dir / "box.stl")
    model_id = response.json()["model_id"]
    for extra in ({"polarity": "black_jet"}, {"mirror_x": True}, {"mirror_y": True}):
        payload = make_slice_request(model_id)
        payload["slice_params"].update(extra)
        response = client.post("/api/slice/jobs", json=payload)
        assert response.status_code == 422, extra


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
            model_id,
            bed=(200.0, 200.0, 150.0),
            position=(100.0, 100.0, 2.5),
            dpi=600,
        )
        response = guard_client.post("/api/slice/jobs", json=payload)
        assert response.status_code == 422
        assert "画布" in response.json()["detail"]["message"]

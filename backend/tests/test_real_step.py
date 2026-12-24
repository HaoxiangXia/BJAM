from __future__ import annotations

import math
import time
from io import BytesIO
from pathlib import Path

import numpy as np
import pytest
import trimesh
from shapely.geometry import Polygon

from app.config import Settings
from app.core.job_manager import JobManager
from app.core.loader import ModelStore
from app.core.transform import TransformSpec, apply_matrix, total_layers
from app.schemas import SliceJobRequest

from .conftest import layer_array, make_slice_request, wait_for_job

STEP_FILE = Path(__file__).resolve().parents[2] / "A1侧吹挤出机固定.STEP"

pytestmark = pytest.mark.real_cad


def _hole_probe(mesh: trimesh.Trimesh, z_mm: float, width: int, height: int, mm_per_px: float):
    paths = mesh.section_multiplane(
        plane_origin=[0.0, 0.0, 0.0], plane_normal=[0.0, 0.0, 1.0], heights=[z_mm]
    )
    path = paths[0]
    if path is None:
        return None
    best = None
    for polygon_2d in path.polygons_full:
        for interior in polygon_2d.interiors:
            candidate = Polygon(interior)
            if candidate.area <= 0.0:
                continue
            if best is None or candidate.area > best.area:
                best = candidate
    if best is None:
        return None
    shrunk = best.buffer(-2.0 * mm_per_px)
    point = (shrunk if not shrunk.is_empty else best).representative_point()
    to_3d = np.asarray(path.metadata["to_3D"], dtype=np.float64)
    x = point.x * to_3d[0, 0] + point.y * to_3d[0, 1] + to_3d[0, 3]
    y = point.x * to_3d[1, 0] + point.y * to_3d[1, 1] + to_3d[1, 3]
    col = max(0, min(width - 1, int(math.floor(x / mm_per_px))))
    row = max(0, min(height - 1, int(math.floor(height - y / mm_per_px))))
    return {
        "z_mm": float(z_mm),
        "area_mm2": float(best.area),
        "point_xy": [float(x), float(y)],
        "col": int(col),
        "row": int(row),
    }


@pytest.mark.skipif(not STEP_FILE.is_file(), reason="real STEP fixture is missing")
def test_real_step_open_cached_candidates_and_rotated_600dpi_slice(client):
    started = time.monotonic()
    response = client.post("/api/models/open", json={"file_path": str(STEP_FILE)})
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["filename"] == STEP_FILE.name
    assert payload["format"] == "step"
    assert payload["triangle_count"] > 20_000
    assert payload["is_watertight"] is True
    assert payload["warnings"] == []
    assert payload["cached"] is False
    assert payload["raw_extents_mm"] == pytest.approx([51.0, 25.8, 43.95], abs=0.02)

    faces = payload["candidate_faces"]
    assert faces, "real STEP must expose candidate faces"
    assert [face["id"] for face in faces] == list(range(len(faces)))
    assert max(face["area"] for face in faces) > 1000.0
    for face in faces:
        normal = np.asarray(face["normal"], dtype=float)
        assert np.isclose(np.linalg.norm(normal), 1.0, atol=1e-4)
        assert face["area"] > 0.0
        assert face["triangles"]
        for triangle in face["triangles"]:
            assert len(triangle) == 9
    assert any(
        all(abs(a - b) < 1e-4 for a, b in zip(face["normal"], [0.0, 0.0, -1.0]))
        for face in faces
    ), "bottom face must be a candidate"

    glb = client.get(payload["preview_mesh_url"])
    assert glb.status_code == 200
    assert glb.headers["content-type"] == "model/gltf-binary"
    mesh = trimesh.load(BytesIO(glb.content), file_type="glb", force="mesh")
    assert len(mesh.faces) == payload["triangle_count"]
    assert np.allclose(mesh.bounds.mean(axis=0), 0.0, atol=1e-6)
    assert np.allclose(np.ptp(mesh.bounds, axis=0), payload["raw_extents_mm"], atol=1e-4)

    second = client.post("/api/models/open", json={"file_path": str(STEP_FILE)})
    assert second.status_code == 200
    cached = second.json()
    assert cached["cached"] is True
    assert cached["model_id"] == payload["model_id"]
    assert cached["candidate_faces"] == faces

    # Centre/bottom the rotated + world-shrunk part, then derive the plan.
    rotation = (30.0, 20.0, 45.0)
    shrinkage = (1.15, 1.15, 1.20)
    matrix = TransformSpec((0.0, 0.0, 0.0), rotation, 1.0, shrinkage).matrix()
    vertices = np.asarray(mesh.vertices, dtype=np.float64)
    world = apply_matrix(vertices, matrix)
    low, high = world.min(axis=0), world.max(axis=0)
    position = (
        100.0 - (low[0] + high[0]) / 2.0,
        100.0 - (low[1] + high[1]) / 2.0,
        -low[2],
    )
    final_matrix = TransformSpec(position, rotation, 1.0, shrinkage).matrix()
    final_world = apply_matrix(vertices, final_matrix)
    final_low, final_high = final_world.min(axis=0), final_world.max(axis=0)
    z_max = float(final_high[2])
    expected_layers = total_layers(z_max, 0.1)
    assert final_low[2] == pytest.approx(0.0, abs=1e-6)
    assert final_high[0] <= 200.0 and final_high[1] <= 200.0 and final_low[0] >= 0.0

    request = make_slice_request(
        payload["model_id"],
        bed=(200.0, 200.0, 150.0),
        position=position,
        rotation=rotation,
        shrinkage=shrinkage,
        layer_height_um=100.0,
        dpi=600,
    )
    created = client.post("/api/slice/jobs", json=request)
    assert created.status_code == 202, created.text
    summary = created.json()
    assert summary["estimated_layers"] == expected_layers
    assert summary["image_width_px"] == 4725
    assert summary["image_height_px"] == 4725

    job = wait_for_job(client, summary["job_id"], timeout=600.0)
    assert job["status"] == "completed", job
    assert job["completed_layers"] == job["total_layers"] == expected_layers
    assert job["progress"] == 1.0
    assert len(job["layers_meta"]) == expected_layers
    assert [item["index"] for item in job["layers_meta"]] == list(range(expected_layers))
    assert job["transformed_bounds_mm"]["min"] == pytest.approx(final_low.tolist(), abs=2e-3)
    assert job["transformed_bounds_mm"]["max"] == pytest.approx(final_high.tolist(), abs=2e-3)
    assert job["layers_meta"][0]["z_mm"] == pytest.approx(0.05)
    nominal = (expected_layers - 0.5) * 0.1
    last_z = nominal if nominal <= z_max else ((expected_layers - 1) * 0.1 + z_max) / 2
    assert job["layers_meta"][-1]["z_mm"] == pytest.approx(last_z, abs=1e-6)

    for index in (0, expected_layers - 1):
        image, arr = layer_array(client, summary["job_id"], index)
        assert image.size == (4725, 4725)
        assert image.mode == "1"
        assert int(arr.sum()) > 0, f"layer {index} must not be empty"

    mid = expected_layers // 2
    _, arr = layer_array(client, summary["job_id"], mid)
    assert int(arr.sum()) > 0

    world_mesh = mesh.copy()
    world_mesh.vertices = final_world
    probe = None
    candidates = [mid] + [mid + step for step in range(5, expected_layers // 2, 5)]
    candidates += [mid - step for step in range(5, mid, 5)]
    for index in candidates[:20]:
        if not 0 <= index < expected_layers:
            continue
        probe = _hole_probe(
            world_mesh,
            job["layers_meta"][index]["z_mm"],
            job["image_width_px"],
            job["image_height_px"],
            job["mm_per_px"],
        )
        if probe is not None:
            _, hole_arr = layer_array(client, summary["job_id"], index)
            assert not bool(hole_arr[probe["row"], probe["col"]]), (
                f"hole must be empty at layer {index} pixel "
                f"{probe['row']},{probe['col']}"
            )
            break
    assert probe is not None, "real STEP section must contain an interior hole"

    elapsed = time.monotonic() - started
    assert elapsed < 600.0


@pytest.mark.skipif(not STEP_FILE.is_file(), reason="real STEP fixture is missing")
def test_step_hot_and_restarted_stores_plan_the_same_440_layers(tmp_path):
    settings = Settings(cache_dir=tmp_path)
    hot, already_cached = ModelStore(settings).open_path(STEP_FILE)
    assert not already_cached
    cold, cached = ModelStore(settings).open_path(STEP_FILE)
    assert cached and hot.model_id == cold.model_id
    np.testing.assert_array_equal(hot.mesh.vertices, cold.mesh.vertices)
    assert hot.candidate_faces == cold.candidate_faces
    request = SliceJobRequest.model_validate(make_slice_request(
        hot.model_id, bed=(200, 200, 150), position=(100, 100, 44.0 - cold.mesh.bounds[1, 2]),
        layer_height_um=100, dpi=100,
    ))
    manager = JobManager(settings)
    try:
        transform = TransformSpec.from_payload(request.transform)
        first = manager.prepare(hot, request)
        second = manager.prepare(cold, request)
        manager.submit(first, hot.mesh, transform)
        manager.submit(second, cold.mesh, transform)
        assert first.total_layers == second.total_layers == 440
        assert first.transformed_bounds_mm == second.transformed_bounds_mm
    finally:
        manager.shutdown()

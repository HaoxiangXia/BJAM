from __future__ import annotations

import math
import time
from io import BytesIO
from pathlib import Path

import numpy as np
import pytest
import trimesh
from fastapi.testclient import TestClient
from PIL import Image

from app.config import Settings
from app.main import create_app

BED = 200.0


def _box(extents, center):
    return trimesh.creation.box(
        extents=extents, transform=trimesh.transformations.translation_matrix(center)
    )


def build_holed_overhang() -> trimesh.Trimesh:
    """40 x 30 x 14 mm part: through-hole in the base + bridged overhang."""
    base = _box([40, 30, 4], [0, 0, 2])
    roof = _box([40, 8, 4], [0, 0, 12])
    pillar_l = _box([4, 8, 14], [-18, 0, 7])
    pillar_r = _box([4, 8, 14], [18, 0, 7])
    body = trimesh.boolean.union([base, pillar_l, pillar_r, roof], engine="manifold")
    hole = trimesh.creation.cylinder(
        radius=5,
        height=6,
        sections=64,
        transform=trimesh.transformations.translation_matrix([0, 0, 2]),
    )
    mesh = trimesh.boolean.difference([body, hole], engine="manifold")
    assert mesh.is_watertight
    assert np.allclose(mesh.bounds, [[-20, -15, 0], [20, 15, 14]], atol=1e-9)
    return mesh


def build_l_shape() -> trimesh.Trimesh:
    """40 x 40 x 10 L: solid left column and bottom row, empty top-right."""
    a = _box([20, 40, 10], [10, 20, 5])
    b = _box([40, 20, 10], [20, 10, 5])
    mesh = trimesh.boolean.union([a, b], engine="manifold")
    assert mesh.is_watertight
    assert np.allclose(mesh.bounds, [[0, 0, 0], [40, 40, 10]], atol=1e-9)
    return mesh


def build_box() -> trimesh.Trimesh:
    return _box([20, 10, 5], [0, 0, 0])


def build_nested_island() -> trimesh.Trimesh:
    """A thin frame around a larger second ring with a solid central island."""
    outer = _box([40, 40, 4], [0, 0, 2])
    frame = trimesh.boolean.difference([outer, _box([39, 39, 6], [0, 0, 2])], engine="manifold")
    ring = trimesh.boolean.difference(
        [_box([32, 32, 4], [0, 0, 2]), _box([28, 28, 6], [0, 0, 2])], engine="manifold"
    )
    island = _box([12, 12, 4], [0, 0, 2])
    mesh = trimesh.util.concatenate([frame, ring, island])
    assert len(mesh.split(only_watertight=False)) == 3
    return mesh


def build_tall_box() -> trimesh.Trimesh:
    """20 x 20 x 100 mm solid for long-running job / cancellation tests."""
    return _box([20, 20, 100], [0, 0, 50])


@pytest.fixture(scope="session")
def fixture_meshes() -> dict[str, trimesh.Trimesh]:
    return {
        "holed": build_holed_overhang(),
        "l_shape": build_l_shape(),
        "box": build_box(),
        "nested": build_nested_island(),
        "tall": build_tall_box(),
    }


@pytest.fixture(scope="session")
def fixture_dir(tmp_path_factory) -> Path:
    directory = tmp_path_factory.mktemp("fixtures")
    meshes = {
        "holed_overhang": build_holed_overhang(),
        "l_shape": build_l_shape(),
        "box": build_box(),
        "nested": build_nested_island(),
        "tall": build_tall_box(),
    }
    for name, mesh in meshes.items():
        (directory / f"{name}.stl").write_bytes(trimesh.exchange.stl.export_stl(mesh))
    (directory / "box_ascii.stl").write_text(
        trimesh.exchange.stl.export_stl_ascii(meshes["box"]), encoding="ascii"
    )
    return directory


@pytest.fixture(scope="session")
def settings(tmp_path_factory) -> Settings:
    return Settings(
        cache_dir=tmp_path_factory.mktemp("backend-cache"),
        slicer_engine=Settings.from_env().slicer_engine,
    )


@pytest.fixture(scope="session")
def client(settings):
    app = create_app(settings)
    with TestClient(app) as test_client:
        yield test_client


def upload_file(client: TestClient, path: Path, filename: str | None = None):
    with path.open("rb") as handle:
        return client.post(
            "/api/models/upload",
            files={"file": (filename or path.name, handle, "application/octet-stream")},
        )


def open_local(client: TestClient, path: Path):
    return client.post("/api/models/open", json={"file_path": str(path)})


def make_slice_request(
    model_id: str,
    *,
    bed=(50.0, 40.0, 20.0),
    position=(25.0, 20.0, 7.0),
    rotation=(0.0, 0.0, 0.0),
    scale=1.0,
    shrinkage=(1.0, 1.0, 1.0),
    layer_height_um=500.0,
    dpi=300,
):
    return {
        "model_id": model_id,
        "bed_size_mm": {"x": bed[0], "y": bed[1], "z": bed[2]},
        "transform": {
            "position_mm": {"x": position[0], "y": position[1], "z": position[2]},
            "rotation_deg": {"x": rotation[0], "y": rotation[1], "z": rotation[2]},
            "uniform_scale": scale,
            "shrinkage": {"x": shrinkage[0], "y": shrinkage[1], "z": shrinkage[2]},
        },
        "slice_params": {
            "layer_height_um": layer_height_um,
            "dpi": dpi,
        },
    }


def wait_for_job(client: TestClient, job_id: str, timeout: float = 300.0) -> dict:
    deadline = time.monotonic() + timeout
    while True:
        response = client.get(f"/api/slice/jobs/{job_id}")
        assert response.status_code == 200, response.text
        payload = response.json()
        if payload["status"] in {"completed", "failed", "cancelled"}:
            return payload
        if time.monotonic() > deadline:
            raise AssertionError(f"job {job_id} timed out: {payload['status']}")
        time.sleep(0.05)


def layer_array(client: TestClient, job_id: str, index: int):
    response = client.get(f"/api/slice/jobs/{job_id}/layers/{index}")
    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == "image/png"
    image = Image.open(BytesIO(response.content))
    assert image.mode == "1"
    return image, np.asarray(image)


def pixel_at(arr, x_mm: float, y_mm: float, bed_x: float, bed_y: float, mm_per_px: float):
    """Sample the canvas exactly as the engine maps it (row 0 == Y = bedY)."""
    height, width = arr.shape
    col = max(0, min(width - 1, int(math.floor(x_mm / mm_per_px))))
    row = max(0, min(height - 1, int(math.floor(height - y_mm / mm_per_px))))
    return bool(arr[row, col])

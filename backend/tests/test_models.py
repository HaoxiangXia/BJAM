from __future__ import annotations

from io import BytesIO
from pathlib import Path

import numpy as np
import pytest
import trimesh
from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app

from .conftest import upload_file


EXPECTED_HOLED_SIZE = [40.0, 30.0, 14.0]


def test_upload_holed_stl_and_preview(client, fixture_dir):
    response = upload_file(client, fixture_dir / "holed_overhang.stl")
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["model_id"].startswith("mdl_")
    assert payload["filename"] == "holed_overhang.stl"
    assert payload["format"] == "stl"
    assert payload["preview_mesh_url"] == f"/api/models/{payload['model_id']}/preview.stl"
    assert payload["triangle_count"] > 0
    assert payload["is_watertight"] is True
    assert payload["warnings"] == []
    bounds = payload["raw_bounds_mm"]
    assert np.allclose(bounds["size"], EXPECTED_HOLED_SIZE, atol=1e-4)
    # Frozen convention: local AABB centre is the origin.
    assert np.allclose(np.add(bounds["min"], bounds["max"]), 0.0, atol=1e-4)

    preview = client.get(payload["preview_mesh_url"])
    assert preview.status_code == 200
    assert preview.headers["content-type"] == "model/stl"
    assert preview.headers["cache-control"] == "public, max-age=3600"
    mesh = trimesh.load(BytesIO(preview.content), file_type="stl", force="mesh")
    assert isinstance(mesh, trimesh.Trimesh)
    assert len(mesh.faces) == payload["triangle_count"]
    assert np.allclose(np.add(mesh.bounds[0], mesh.bounds[1]), 0.0, atol=1e-4)
    assert np.allclose(np.ptp(mesh.bounds, axis=0), EXPECTED_HOLED_SIZE, atol=1e-4)


def test_upload_ascii_stl(client, fixture_dir):
    response = upload_file(client, fixture_dir / "box_ascii.stl", filename="box_ascii.STL")
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["format"] == "stl"
    assert np.allclose(payload["raw_bounds_mm"]["size"], [20.0, 10.0, 5.0], atol=1e-4)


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
    empty.write_text(
        "solid empty\nendsolid empty\n", encoding="ascii"
    )
    response = upload_file(client, empty)
    assert response.status_code == 400
    assert "空网格" in response.json()["detail"] or "解析失败" in response.json()["detail"]


def test_upload_413_with_small_limit(fixture_dir):
    cache = fixture_dir / "upload-413-cache"
    app = create_app(Settings(cache_dir=cache, max_upload_bytes=1024))
    with TestClient(app) as test_client:
        response = upload_file(test_client, fixture_dir / "holed_overhang.stl")
        assert response.status_code == 413
        assert "上传上限" in response.json()["detail"]


def test_unknown_model_404(client):
    assert client.get("/api/models/mdl_deadbeef/preview.stl").status_code == 404
    assert client.get("/api/models/not-an-id/preview.stl").status_code == 404

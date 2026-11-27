from __future__ import annotations

import math
import time
from io import BytesIO
from pathlib import Path

import numpy as np
import pytest
import trimesh

from .conftest import (
    layer_array,
    make_slice_request,
    upload_file,
    wait_for_job,
)

STEP_FILE = Path("/home/xiang/BJAM/A1侧吹挤出机固定.STEP")


pytestmark = pytest.mark.real_cad


@pytest.mark.skipif(not STEP_FILE.is_file(), reason="real STEP fixture is missing")
def test_real_step_upload_preview_and_600dpi_slice(client):
    started = time.monotonic()
    response = upload_file(client, STEP_FILE)
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["format"] == "step"
    assert payload["filename"] == STEP_FILE.name
    assert payload["triangle_count"] > 20_000
    assert payload["is_watertight"] is True
    assert payload["warnings"] == []
    assert np.allclose(payload["raw_bounds_mm"]["size"], [51.0, 25.8, 43.95], atol=0.02)

    preview = client.get(payload["preview_mesh_url"])
    assert preview.status_code == 200
    assert preview.headers["content-type"] == "model/stl"
    mesh = trimesh.load(BytesIO(preview.content), file_type="stl", force="mesh")
    assert len(mesh.faces) == payload["triangle_count"]
    assert np.allclose(np.add(mesh.bounds[0], mesh.bounds[1]), 0.0, atol=1e-4)
    assert np.allclose(np.ptp(mesh.bounds, axis=0), payload["raw_bounds_mm"]["size"], atol=1e-4)

    size_z = payload["raw_bounds_mm"]["size"][2]
    request = make_slice_request(
        payload["model_id"],
        bed=(200.0, 200.0, 150.0),
        position=(100.0, 100.0, size_z / 2.0),
        layer_height_um=100.0,
        dpi=600,
    )
    created = client.post("/api/slice/jobs", json=request)
    assert created.status_code == 202, created.text
    summary = created.json()
    expected_layers = max(1, math.ceil(size_z / 0.1 - 1e-9))
    assert summary["estimated_layers"] == expected_layers
    assert summary["image_width_px"] == 4724
    assert summary["image_height_px"] == 4724

    job = wait_for_job(client, summary["job_id"], timeout=180.0)
    assert job["status"] == "completed", job
    assert job["completed_layers"] == job["total_layers"] == expected_layers
    assert job["progress"] == 1.0
    assert len(job["layers_meta"]) == expected_layers
    assert job["model_z_min_mm"] == pytest.approx(0.0, abs=1e-3)
    assert job["model_z_max_mm"] == pytest.approx(size_z, abs=1e-3)

    # The last sampled plane can be tangent to the model top (the frozen
    # contract samples z_min + (i + 0.5) * h), so it may be blank; the middle
    # layers must contain real geometry.
    sample_indexes = sorted({0, expected_layers // 4, expected_layers // 2, 3 * expected_layers // 4})
    for index in sample_indexes:
        image, arr = layer_array(client, summary["job_id"], index)
        assert image.size == (4724, 4724)
        assert image.mode == "1"
        assert arr.sum() > 0
        coverage = job["layers_meta"][index]["coverage_pct"]
        assert coverage == pytest.approx(arr.sum() / arr.size * 100.0, abs=0.02)
        assert coverage < 10.0  # 51x26 mm part on a 200x200 bed

    image, last = layer_array(client, summary["job_id"], expected_layers - 1)
    assert image.size == (4724, 4724)
    assert image.mode == "1"

    elapsed = time.monotonic() - started
    # Generous ceiling: catches pathological regressions, not normal noise.
    assert elapsed < 180.0

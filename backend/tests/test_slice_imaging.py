from __future__ import annotations

import numpy as np
import pytest
import trimesh

from app.core.transform import layer_z, total_layers

from .conftest import (
    layer_array,
    make_slice_request,
    pixel_at,
    upload_file,
    wait_for_job,
)


def _start_job(client, fixture_dir, mesh_filename, **kwargs):
    response = upload_file(client, fixture_dir / mesh_filename)
    assert response.status_code == 200, response.text
    model_id = response.json()["model_id"]
    payload = make_slice_request(model_id, **kwargs)
    response = client.post("/api/slice/jobs", json=payload)
    assert response.status_code == 202, response.text
    summary = response.json()
    job = wait_for_job(client, summary["job_id"])
    return summary, job, payload


def test_hole_is_empty_and_overhang_is_solid(client, fixture_dir):
    summary, job, payload = _start_job(
        client,
        fixture_dir,
        "holed_overhang.stl",
        bed=(50.0, 40.0, 20.0),
        position=(25.0, 20.0, 7.0),
        layer_height_um=500.0,
        dpi=300,
    )
    assert job["status"] == "completed", job
    assert summary["estimated_layers"] == 28
    assert summary["image_width_px"] == 591  # ceil(50 / (25.4/300))
    assert summary["image_height_px"] == 473
    mm_per_px = job["mm_per_px"]
    bed_x, bed_y = payload["bed_size_mm"]["x"], payload["bed_size_mm"]["y"]

    # Layer 4: z = 2.25 mm, through the 5 mm radius hole in the 40x30 base.
    image, arr = layer_array(client, summary["job_id"], 4)
    assert image.size == (job["image_width_px"], job["image_height_px"])
    assert image.mode == "1"
    assert not pixel_at(arr, 25.0, 20.0, bed_x, bed_y, mm_per_px)
    for x, y in [(22, 20), (28, 20), (25, 17), (25, 23), (23, 19), (27, 21)]:
        assert not pixel_at(arr, x, y, bed_x, bed_y, mm_per_px), (x, y)
    for x, y in [(17, 20), (33, 20), (25, 12), (25, 28), (31, 25), (19, 15)]:
        assert pixel_at(arr, x, y, bed_x, bed_y, mm_per_px), (x, y)
    coverage = job["layers_meta"][4]["coverage_pct"]
    expected = (40.0 * 30.0 - np.pi * 5.0**2) / (bed_x * bed_y) * 100.0
    assert coverage == pytest.approx(expected, abs=1.0)
    assert coverage == pytest.approx(arr.sum() / arr.size * 100.0, abs=0.015)

    # The hole stays open across the base and each layer is non-blank.
    for index in (5, 7):
        _, hole_layer = layer_array(client, summary["job_id"], index)
        assert not pixel_at(hole_layer, 25.0, 20.0, bed_x, bed_y, mm_per_px)

    # Layer 14: z = 7.25 mm -> only the two pillars, middle span empty.
    _, mid = layer_array(client, summary["job_id"], 14)
    assert not pixel_at(mid, 25.0, 20.0, bed_x, bed_y, mm_per_px)
    assert pixel_at(mid, 7.0, 20.0, bed_x, bed_y, mm_per_px)
    assert pixel_at(mid, 43.0, 20.0, bed_x, bed_y, mm_per_px)

    # Layer 19: z = 9.75 mm -> still open under the bridge.
    _, under_roof = layer_array(client, summary["job_id"], 19)
    assert not pixel_at(under_roof, 25.0, 20.0, bed_x, bed_y, mm_per_px)

    # Layer 24: z = 12.25 mm -> the unsupported roof bridges the gap.
    _, roof = layer_array(client, summary["job_id"], 24)
    assert pixel_at(roof, 25.0, 20.0, bed_x, bed_y, mm_per_px)
    assert pixel_at(roof, 10.0, 20.0, bed_x, bed_y, mm_per_px)
    assert pixel_at(roof, 40.0, 20.0, bed_x, bed_y, mm_per_px)

    _, last = layer_array(client, summary["job_id"], job["total_layers"] - 1)
    assert int(last.sum()) > 0
    assert job["layers_meta"][-1]["z_mm"] == pytest.approx(13.75)


def test_top_view_orientation_and_one_means_jet(client, fixture_dir):
    summary, job, _ = _start_job(
        client,
        fixture_dir,
        "l_shape.stl",
        bed=(50.0, 50.0, 20.0),
        position=(25.0, 25.0, 5.0),
        layer_height_um=500.0,
        dpi=100,
    )
    assert job["status"] == "completed"
    _, arr = layer_array(client, summary["job_id"], 9)
    bed_x = bed_y = 50.0
    mm_per_px = job["mm_per_px"]
    # L occupies the left column and bottom row; the top-right quadrant is empty.
    assert pixel_at(arr, 15.0, 35.0, bed_x, bed_y, mm_per_px)
    assert not pixel_at(arr, 35.0, 35.0, bed_x, bed_y, mm_per_px)
    assert pixel_at(arr, 15.0, 15.0, bed_x, bed_y, mm_per_px)
    assert pixel_at(arr, 35.0, 15.0, bed_x, bed_y, mm_per_px)
    # Frozen baseline: 1 = jet, so the solid L is True and nothing else is.
    solid = int(arr.sum())
    expected = 0.75 * 40.0 * 40.0 / (bed_x * bed_y) * arr.size
    assert abs(solid - expected) / expected < 0.035
    assert job["layers_meta"][9]["coverage_pct"] == pytest.approx(
        arr.sum() / arr.size * 100.0, abs=0.015
    )


def test_first_and_last_layers_are_non_empty_with_truncated_last_layer(client, fixture_dir):
    summary, job, _ = _start_job(
        client,
        fixture_dir,
        "box.stl",
        bed=(40.0, 40.0, 20.0),
        position=(20.0, 20.0, 2.6),
        layer_height_um=500.0,
        dpi=100,
    )
    z_max = 5.1
    h = 0.5
    expected_layers = total_layers(z_max, h)
    assert job["total_layers"] == expected_layers == 11
    assert len(job["layers_meta"]) == expected_layers
    expected_z = [layer_z(i, h, z_max) for i in range(expected_layers)]
    assert [item["z_mm"] for item in job["layers_meta"]] == pytest.approx(expected_z)
    assert job["layers_meta"][-1]["z_mm"] == pytest.approx(5.05)

    for index in (0, expected_layers - 1):
        image, arr = layer_array(client, summary["job_id"], index)
        assert image.mode == "1"
        assert int(arr.sum()) > 0
        assert job["layers_meta"][index]["coverage_pct"] == pytest.approx(
            arr.sum() / arr.size * 100.0, abs=0.015
        )


def test_nested_island_inside_hole_stays_solid(client, fixture_dir):
    summary, job, _ = _start_job(
        client,
        fixture_dir,
        "nested.stl",
        bed=(50.0, 50.0, 20.0),
        position=(25.0, 25.0, 2.0),
        layer_height_um=500.0,
        dpi=300,
    )
    assert job["status"] == "completed"
    mm_per_px = job["mm_per_px"]
    _, arr = layer_array(client, summary["job_id"], 3)
    for x, is_solid in [(5.2, True), (6.5, False), (9.5, True), (12, False), (25, True)]:
        assert pixel_at(arr, x, 25, 50, 50, mm_per_px) == is_solid


@pytest.mark.parametrize(("bottom", "top", "sample"), [(5.04, 5.08, 5.05), (5.01, 5.04, 5.02)])
def test_floating_thin_part_remains_in_its_last_layer(client, tmp_path, bottom, top, sample):
    model = tmp_path / "thin.stl"
    model.write_bytes(trimesh.creation.box(extents=[2, 2, top - bottom]).export(file_type="stl"))
    summary, job, _ = _start_job(
        client, tmp_path, model.name, bed=(10, 10, 10), position=(5, 5, (bottom + top) / 2),
        layer_height_um=100, dpi=100,
    )
    assert job["status"] == "completed"
    assert job["total_layers"] == 51
    assert job["layers_meta"][-1]["z_mm"] == pytest.approx(sample)
    assert all(layer["coverage_pct"] == 0 for layer in job["layers_meta"][:-1])
    assert layer_array(client, summary["job_id"], 50)[1].any()

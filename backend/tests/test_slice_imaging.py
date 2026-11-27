from __future__ import annotations

import numpy as np
import pytest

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
    job_id = response.json()["job_id"]
    return job_id, wait_for_job(client, job_id), payload


def test_hole_is_empty_and_overhang_is_solid(client, fixture_dir):
    job_id, job, payload = _start_job(
        client,
        fixture_dir,
        "holed_overhang.stl",
        bed=(50.0, 40.0, 20.0),
        position=(25.0, 20.0, 7.0),
        layer_height_um=1000.0,
        dpi=300,
    )
    assert job["status"] == "completed", job
    assert job["total_layers"] == 14
    mm_per_px = job["mm_per_px"]
    bed_x, bed_y = payload["build_volume"]["x"], payload["build_volume"]["y"]

    # Layer 2: z = 2.5 mm, through the 5 mm radius hole in the 40x30 base.
    image, arr = layer_array(client, job_id, 2)
    assert image.size == (job["image_width_px"], job["image_height_px"])
    assert image.mode == "1"
    assert not pixel_at(arr, 25.0, 20.0, bed_x, bed_y, mm_per_px)
    for x, y in [(22, 20), (28, 20), (25, 17), (25, 23), (27, 21), (23, 19)]:
        assert not pixel_at(arr, x, y, bed_x, bed_y, mm_per_px), (x, y)
    for x, y in [(17, 20), (33, 20), (25, 12), (25, 28), (31, 25), (19, 15)]:
        assert pixel_at(arr, x, y, bed_x, bed_y, mm_per_px), (x, y)
    coverage = job["layers_meta"][2]["coverage_pct"]
    expected = (40.0 * 30.0 - np.pi * 5.0**2) / (bed_x * bed_y) * 100.0
    assert coverage == pytest.approx(expected, abs=1.0)

    # The hole must remain open across the full base thickness.
    for index in (1, 3):
        _, hole_layer = layer_array(client, job_id, index)
        assert not pixel_at(hole_layer, 25.0, 20.0, bed_x, bed_y, mm_per_px)

    # Layer 7: z = 7.5 mm -> only two pillars, middle of the span is empty.
    _, mid = layer_array(client, job_id, 7)
    assert not pixel_at(mid, 25.0, 20.0, bed_x, bed_y, mm_per_px)
    assert pixel_at(mid, 7.0, 20.0, bed_x, bed_y, mm_per_px)
    assert pixel_at(mid, 43.0, 20.0, bed_x, bed_y, mm_per_px)

    # Layer 9: z = 9.5 mm -> still open under the bridge.
    _, under_roof = layer_array(client, job_id, 9)
    assert not pixel_at(under_roof, 25.0, 20.0, bed_x, bed_y, mm_per_px)

    # Layer 12: z = 12.5 mm -> the unsupported roof bridges the gap.
    _, roof = layer_array(client, job_id, 12)
    assert pixel_at(roof, 25.0, 20.0, bed_x, bed_y, mm_per_px)
    assert pixel_at(roof, 10.0, 20.0, bed_x, bed_y, mm_per_px)
    assert pixel_at(roof, 40.0, 20.0, bed_x, bed_y, mm_per_px)


def test_polarity_mirror_and_coverage(client, fixture_dir):
    common = dict(
        bed=(50.0, 50.0, 20.0),
        position=(25.0, 25.0, 5.0),
        layer_height_um=1000.0,
        dpi=100,
    )
    variants = {}
    for name, kwargs in {
        "white": {},
        "black": {"polarity": "black_jet"},
        "mirror_x": {"mirror_x": True},
        "mirror_y": {"mirror_y": True},
        "both": {"mirror_x": True, "mirror_y": True},
    }.items():
        job_id, job, _ = _start_job(
            client, fixture_dir, "l_shape.stl", **{**common, **kwargs}
        )
        assert job["status"] == "completed", job
        _, arr = layer_array(client, job_id, 5)
        variants[name] = (arr, job)

    base, base_job = variants["white"]
    bed_x = bed_y = 50.0
    mm_per_px = base_job["mm_per_px"]
    # L occupies the left column and bottom row; top-right quadrant is empty.
    assert pixel_at(base, 15.0, 35.0, bed_x, bed_y, mm_per_px)
    assert not pixel_at(base, 35.0, 35.0, bed_x, bed_y, mm_per_px)
    assert pixel_at(base, 15.0, 15.0, bed_x, bed_y, mm_per_px)
    assert pixel_at(base, 35.0, 15.0, bed_x, bed_y, mm_per_px)

    black, _ = variants["black"]
    np.testing.assert_array_equal(black, np.logical_not(base))
    np.testing.assert_array_equal(variants["mirror_x"][0], base[:, ::-1])
    np.testing.assert_array_equal(variants["mirror_y"][0], base[::-1, :])
    np.testing.assert_array_equal(variants["both"][0], base[::-1, ::-1])

    coverages = [float(variants[name][1]["layers_meta"][5]["coverage_pct"]) for name in variants]
    assert coverages == pytest.approx([coverages[0]] * len(coverages), abs=1e-9)
    assert 45.0 < coverages[0] < 50.0


def test_white_jet_matches_coverage_across_layers(client, fixture_dir):
    job_id, job, payload = _start_job(
        client,
        fixture_dir,
        "holed_overhang.stl",
        bed=(50.0, 40.0, 20.0),
        position=(25.0, 20.0, 7.0),
        layer_height_um=1000.0,
        dpi=100,
    )
    assert job["status"] == "completed"
    assert len(job["layers_meta"]) == job["total_layers"]
    for index in (0, 5, 13):
        image, arr = layer_array(client, job_id, index)
        coverage = job["layers_meta"][index]["coverage_pct"]
        computed = arr.sum() / arr.size * 100.0
        assert coverage == pytest.approx(computed, abs=0.015)

from __future__ import annotations

import numpy as np
import pytest

from app.geometry import (
    image_size,
    layer_count,
    overflow_details,
    rotation_matrix_xyz,
    transform_matrix,
)


def test_intrinsic_xyz_rotation_matches_three_js_convention():
    assert np.allclose(rotation_matrix_xyz({"x": 90, "y": 0, "z": 0}) @ [0, 1, 0], [0, 0, 1])
    assert np.allclose(rotation_matrix_xyz({"x": 0, "y": 90, "z": 0}) @ [1, 0, 0], [0, 0, -1])
    assert np.allclose(rotation_matrix_xyz({"x": 0, "y": 0, "z": 90}) @ [1, 0, 0], [0, 1, 0])
    # R = Rx @ Ry @ Rz (NOT Rz @ Ry @ Rx).
    combined = rotation_matrix_xyz({"x": 90, "y": 90, "z": 0}) @ [1, 0, 0]
    assert np.allclose(combined, [0, 1, 0])


def test_transform_matrix_scales_then_rotates_then_translates():
    matrix = transform_matrix(
        {"x": 10, "y": 20, "z": 30},
        {"x": 90, "y": 0, "z": 0},
        uniform_scale=2.0,
        shrinkage={"x": 1.0, "y": 2.0, "z": 3.0},
    )
    vertex = np.array([1.0, 1.0, 1.0, 1.0])
    world = matrix @ vertex
    # scale first -> (2,4,6); Rx(90) -> (2,-6,4); translate -> (12,14,34)
    assert np.allclose(world[:3], [12, 14, 34])


def test_layer_count_contract():
    assert layer_count(0.0, 10.0, 0.1) == 100
    assert layer_count(0.0, 10.01, 0.1) == 101
    assert layer_count(0.0, 0.049, 0.1) == 1
    assert layer_count(0.0, 0.0, 0.1) == 1
    assert layer_count(10.0, 20.0, 0.2) == 50


def test_image_size_matches_600dpi_contract():
    mm_per_px, width, height = image_size({"x": 200.0, "y": 200.0, "z": 150.0}, 600)
    assert mm_per_px == pytest.approx(25.4 / 600)
    assert width == 4724
    assert height == 4724


def test_overflow_details_reports_axis_and_millimetres():
    inside = {
        "min": [-0.0005, 0.0, 0.0],
        "max": [200.0, 200.0, 150.0],
        "size": [200.0005, 200.0, 150.0],
    }
    assert overflow_details(inside, {"x": 200, "y": 200, "z": 150}) == []
    outside = {
        "min": [-3.5, 0.0, 0.0],
        "max": [200.0, 210.0, 150.0],
        "size": [203.5, 210.0, 150.0],
    }
    details = overflow_details(outside, {"x": 200, "y": 200, "z": 150})
    assert [(item["axis"], item["side"]) for item in details] == [
        ("X", "min"),
        ("Y", "max"),
    ]
    assert details[0]["overflow_mm"] == pytest.approx(3.5)

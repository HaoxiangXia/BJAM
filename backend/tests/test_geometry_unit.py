from __future__ import annotations

import math

import numpy as np
import pytest

from app.core.transform import (
    TransformSpec,
    apply_matrix,
    image_size,
    layer_z,
    overflow_mm,
    rotation_matrix_xyz,
    total_layers,
    transform_matrix,
)


def _rotation(rx: float, ry: float, rz: float) -> np.ndarray:
    """Independent closed form: R = Rx @ Ry @ Rz (intrinsic XYZ)."""
    rx, ry, rz = np.deg2rad([rx, ry, rz])
    cx, sx = math.cos(rx), math.sin(rx)
    cy, sy = math.cos(ry), math.sin(ry)
    cz, sz = math.cos(rz), math.sin(rz)
    rot_x = np.array([[1, 0, 0], [0, cx, -sx], [0, sx, cx]])
    rot_y = np.array([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]])
    rot_z = np.array([[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]])
    return rot_x @ rot_y @ rot_z


def test_intrinsic_xyz_rotation_matches_three_js_convention():
    assert np.allclose(rotation_matrix_xyz({"x": 90, "y": 0, "z": 0}) @ [0, 1, 0], [0, 0, 1])
    assert np.allclose(rotation_matrix_xyz({"x": 0, "y": 90, "z": 0}) @ [1, 0, 0], [0, 0, -1])
    assert np.allclose(rotation_matrix_xyz({"x": 0, "y": 0, "z": 90}) @ [1, 0, 0], [0, 1, 0])
    # R = Rx @ Ry @ Rz (NOT Rz @ Ry @ Rx).
    assert np.allclose(rotation_matrix_xyz({"x": 90, "y": 90, "z": 0}) @ [1, 0, 0], [0, 1, 0])


def test_four_step_order_is_uniform_rotate_then_world_shrink_then_translate():
    rotation = (30.0, 20.0, 45.0)
    shrinkage = (1.15, 1.15, 1.20)
    position = (10.0, 20.0, 30.0)
    uniform = 1.0
    matrix = transform_matrix(position, rotation, uniform, shrinkage)
    rot = _rotation(*rotation)

    vertices = np.array(
        [
            [10.0, 20.0, 30.0],
            [-7.0, 4.0, 12.0],
            [0.0, -25.0, 3.0],
            [1.0, 2.0, -3.0],
        ]
    )
    expected = np.empty_like(vertices)
    for i, vertex in enumerate(vertices):
        rotated = rot @ (uniform * vertex)
        expected[i] = np.array(position) + np.array(shrinkage) * rotated
    actual = apply_matrix(vertices, matrix)
    np.testing.assert_allclose(actual, expected, atol=1e-12)

    # The deleted V1 order (R @ diag(u*s)) must disagree for the same input.
    v1 = rot @ np.diag([uniform * s for s in shrinkage]) @ vertices[0] + position
    assert not np.allclose(v1, expected[0], atol=1e-6)


def test_uniform_scale_stays_on_local_axes_before_rotation():
    rotation = (30.0, 20.0, 45.0)
    shrinkage = (1.15, 1.15, 1.20)
    position = (4.0, -2.0, 7.0)
    uniform = 1.2
    matrix = transform_matrix(position, rotation, uniform, shrinkage)
    vertex = np.array([3.0, -4.0, 5.0])
    rotated = _rotation(*rotation) @ (uniform * vertex)
    expected = np.array(position) + rotated * np.array(shrinkage)
    np.testing.assert_allclose(apply_matrix(vertex[None, :], matrix)[0], expected, atol=1e-12)


def test_anisotropic_local_scale_applies_before_rotation_and_world_shrinkage():
    rotation = (30.0, 20.0, 45.0)
    local_scale = (1.5, 0.7, 2.2)
    shrinkage = (1.15, 1.05, 1.25)
    position = (4.0, -2.0, 7.0)
    matrix = transform_matrix(position, rotation, local_scale, shrinkage)
    rot = _rotation(*rotation)

    vertices = np.array(
        [
            [3.0, -4.0, 5.0],
            [-6.0, 2.0, -1.5],
            [8.0, 9.0, 0.5],
        ]
    )
    expected = np.empty_like(vertices)
    for i, vertex in enumerate(vertices):
        scaled_local = np.array(local_scale) * vertex
        rotated = rot @ scaled_local
        expected[i] = np.array(position) + np.array(shrinkage) * rotated

    np.testing.assert_allclose(apply_matrix(vertices, matrix), expected, atol=1e-12)

    # World-axis shrinkage after rotation must differ from combining k and s before rotation.
    wrong_pre = (rot @ (np.array(shrinkage) * np.array(local_scale) * vertices[0])) + position
    assert not np.allclose(wrong_pre, expected[0], atol=1e-6)


def test_transform_spec_matrix_matches_function():
    spec = TransformSpec((1, 2, 3), (10, 20, 30), (1.5, 0.8, 2.0), (0.8, 1.1, 1.3))
    assert np.allclose(
        spec.matrix(),
        transform_matrix((1, 2, 3), (10, 20, 30), (1.5, 0.8, 2.0), (0.8, 1.1, 1.3)),
    )


def test_transform_schema_supports_scale_and_legacy_uniform_scale():
    from app.schemas import Transform

    t_scale = Transform(
        position_mm={"x": 10, "y": 20, "z": 5},
        scale={"x": 1.2, "y": 2.0, "z": 0.5},
    )
    assert TransformSpec.from_payload(t_scale).scale == (1.2, 2.0, 0.5)

    t_legacy = Transform(
        position_mm={"x": 10, "y": 20, "z": 5},
        uniform_scale=1.5,
    )
    assert TransformSpec.from_payload(t_legacy).scale == (1.5, 1.5, 1.5)

    t_default = Transform(position_mm={"x": 10, "y": 20, "z": 5})
    assert TransformSpec.from_payload(t_default).scale == (1.0, 1.0, 1.0)

    t_both = Transform(
        position_mm={"x": 10, "y": 20, "z": 5},
        scale={"x": 2.0, "y": 1.0, "z": 0.5},
        uniform_scale=3.0,
    )
    assert TransformSpec.from_payload(t_both).scale == (2.0, 1.0, 0.5)


def test_layer_count_contract():
    assert total_layers(10.0, 0.1) == 100
    assert total_layers(10.01, 0.1) == 101
    assert total_layers(0.049, 0.1) == 1
    assert total_layers(0.0, 0.1) == 1
    assert total_layers(10.0, 0.05) == 200


def test_layer_sampling_preserves_nominal_midpoints_and_bisects_truncated_layers():
    assert layer_z(0, 0.1, 10.0) == pytest.approx(0.05)
    assert layer_z(99, 0.1, 10.0) == pytest.approx(9.95)
    assert layer_z(5, 1.0, 5.1) == pytest.approx(5.05)
    assert layer_z(50, 0.1, 5.08) == pytest.approx(5.05)
    assert layer_z(0, 0.5, 0.2) == pytest.approx(0.1)


def test_image_size_uses_ceil_contract():
    mm_per_px, width, height = image_size({"x": 200.0, "y": 200.0, "z": 150.0}, 600)
    assert mm_per_px == pytest.approx(25.4 / 600)
    assert width == 4725  # ceil(4724.409...), per brief-v2 §4
    assert height == 4725
    _, width_300, _ = image_size({"x": 50.0, "y": 40.0, "z": 20.0}, 300)
    assert width_300 == 591
    _, tiny, _ = image_size({"x": 0.01, "y": 0.01, "z": 1.0}, 50)
    assert tiny == 1


def test_overflow_reports_positive_magnitude_per_axis():
    inside = {
        "min": [-0.0005, 0.0, 0.0],
        "max": [200.0, 200.0, 150.0],
        "size": [200.0005, 200.0, 150.0],
    }
    assert overflow_mm(inside, {"x": 200, "y": 200, "z": 150}) == {
        "x": 0.0,
        "y": 0.0,
        "z": 0.0,
    }
    outside = {
        "min": [-3.5, 0.0, -1.2],
        "max": [200.0, 210.0, 150.0],
        "size": [203.5, 210.0, 151.2],
    }
    assert overflow_mm(outside, {"x": 200, "y": 200, "z": 150}) == {
        "x": 3.5,
        "y": 10.0,
        "z": 1.2,
    }

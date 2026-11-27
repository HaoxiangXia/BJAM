"""Transform math shared by the upload, validation and slicing paths.

Convention (frozen in the V1.0 contract):
    v_world = R_xyz @ (diag(u*sx, u*sy, u*sz) @ v_local) + position_mm

R_xyz is the intrinsic XYZ Euler rotation, identical to
``THREE.Euler(rx, ry, rz, 'XYZ')``: R = Rx @ Ry @ Rz.
All lengths in millimetres, Z-Up.
"""

from __future__ import annotations

import math
from typing import Any, Mapping

import numpy as np

AXES = ("x", "y", "z")


def rotation_matrix_xyz(rotation_deg: Mapping[str, float]) -> np.ndarray:
    """Return a 3x3 rotation matrix for intrinsic XYZ Euler angles."""
    rx, ry, rz = (math.radians(float(rotation_deg[k])) for k in AXES)
    cx, sx = math.cos(rx), math.sin(rx)
    cy, sy = math.cos(ry), math.sin(ry)
    cz, sz = math.cos(rz), math.sin(rz)

    rot_x = np.array(
        [[1.0, 0.0, 0.0], [0.0, cx, -sx], [0.0, sx, cx]], dtype=np.float64
    )
    rot_y = np.array(
        [[cy, 0.0, sy], [0.0, 1.0, 0.0], [-sy, 0.0, cy]], dtype=np.float64
    )
    rot_z = np.array(
        [[cz, -sz, 0.0], [sz, cz, 0.0], [0.0, 0.0, 1.0]], dtype=np.float64
    )
    # Intrinsic XYZ: X first, then Y, then Z (matches THREE.Euler 'XYZ').
    return rot_x @ rot_y @ rot_z


def transform_matrix(
    position_mm: Mapping[str, float],
    rotation_deg: Mapping[str, float],
    uniform_scale: float,
    shrinkage: Mapping[str, float],
) -> np.ndarray:
    """Build the 4x4 affine matrix used for bounds checks and slicing."""
    rot = rotation_matrix_xyz(rotation_deg)
    scale = np.array(
        [
            float(uniform_scale) * float(shrinkage["x"]),
            float(uniform_scale) * float(shrinkage["y"]),
            float(uniform_scale) * float(shrinkage["z"]),
        ],
        dtype=np.float64,
    )
    matrix = np.eye(4, dtype=np.float64)
    matrix[:3, :3] = rot @ np.diag(scale)
    matrix[:3, 3] = [float(position_mm[k]) for k in AXES]
    return matrix


def apply_matrix(vertices: np.ndarray, matrix: np.ndarray) -> np.ndarray:
    """Apply a 4x4 affine matrix to an (n, 3) vertex array."""
    return vertices @ matrix[:3, :3].T + matrix[:3, 3]


def bounds_from_vertices(vertices: np.ndarray) -> dict[str, list[float]]:
    """AABB in the documented JSON shape."""
    minimum = np.min(vertices, axis=0)
    maximum = np.max(vertices, axis=0)
    size = maximum - minimum
    return {
        "min": [float(v) for v in minimum],
        "max": [float(v) for v in maximum],
        "size": [float(v) for v in size],
    }


def transformed_bounds(vertices: np.ndarray, matrix: np.ndarray) -> dict[str, list[float]]:
    return bounds_from_vertices(apply_matrix(vertices, matrix))


def overflow_details(
    bounds: Mapping[str, Any], build_volume: Mapping[str, float], tolerance: float = 1e-3
) -> list[dict[str, Any]]:
    """Return per-axis overflow descriptions (empty means inside the bed).

    ``overflow_mm`` is the amount outside the printable box; negative-limit
    violations are reported as positive overflow values.
    """
    overflows: list[dict[str, Any]] = []
    limits = {axis: float(build_volume[axis]) for axis in AXES}
    for idx, axis in enumerate(AXES):
        low = float(bounds["min"][idx])
        high = float(bounds["max"][idx])
        if low < -tolerance:
            overflows.append(
                {
                    "axis": axis.upper(),
                    "side": "min",
                    "overflow_mm": float(-low),
                    "limit_mm": 0.0,
                    "actual_mm": low,
                }
            )
        elif high > limits[axis] + tolerance:
            overflows.append(
                {
                    "axis": axis.upper(),
                    "side": "max",
                    "overflow_mm": float(high - limits[axis]),
                    "limit_mm": limits[axis],
                    "actual_mm": high,
                }
            )
    return overflows


def image_size(build_volume: Mapping[str, float], dpi: int) -> tuple[float, int, int]:
    """Return (mm_per_px, width_px, height_px) following the frozen contract."""
    mm_per_px = 25.4 / float(dpi)
    width = max(1, int(round(float(build_volume["x"]) / mm_per_px)))
    height = max(1, int(round(float(build_volume["y"]) / mm_per_px)))
    return mm_per_px, width, height


def layer_count(z_min: float, z_max: float, layer_height_mm: float) -> int:
    """ceil((z_max - z_min) / h), with a tiny epsilon for float noise."""
    span = max(0.0, float(z_max) - float(z_min))
    if span <= 0.0:
        return 1
    ratio = span / float(layer_height_mm)
    # A 10.000000000000002 mm span at 0.1 mm must still be 100 layers.
    if ratio >= 1.0 and abs(ratio - round(ratio)) < 1e-9:
        ratio = round(ratio)
    return max(1, int(math.ceil(ratio)))

"""Frozen V3.0 transform math: the four-step matrix, AABB and layer geometry.

Convention (PRD_v3 §4):
    v_world = t + s ⊙ ( R_xyz · ( k ⊙ v_local ) )

1. local 3-axis scale ``k = (kx, ky, kz)`` (local axes, before rotation)
2. intrinsic XYZ Euler rotation ``R = Rx @ Ry @ Rz``
3. world-axis shrinkage ``s`` applied *after* the rotation
4. world translation ``t``

Rotation is identical to ``THREE.Euler(rx, ry, rz, 'XYZ')``. All lengths are
millimetres, Z-Up. Nothing here depends on HTTP schemas so tests, the loader,
the engine and the job manager share exactly one implementation.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Mapping, Sequence

import numpy as np

AXES = ("x", "y", "z")
_EPS = 1e-9


def _triple(value: Any) -> tuple[float, float, float]:
    if isinstance(value, Mapping):
        return (float(value["x"]), float(value["y"]), float(value["z"]))
    if isinstance(value, Sequence) and not isinstance(value, (str, bytes)):
        if len(value) != 3:
            raise ValueError("expected three coordinates")
        return (float(value[0]), float(value[1]), float(value[2]))
    return (float(value.x), float(value.y), float(value.z))


def _scale_triple(value: Any) -> tuple[float, float, float]:
    if isinstance(value, (int, float, np.floating, np.integer)):
        u = float(value)
        return (u, u, u)
    return _triple(value)


def rotation_matrix_xyz(rotation_deg: Any) -> np.ndarray:
    """3x3 intrinsic XYZ rotation, matching Three.js ``Euler('XYZ')``."""
    rx, ry, rz = (math.radians(v) for v in _triple(rotation_deg))
    cx, sx = math.cos(rx), math.sin(rx)
    cy, sy = math.cos(ry), math.sin(ry)
    cz, sz = math.cos(rz), math.sin(rz)
    rot_x = np.array([[1.0, 0.0, 0.0], [0.0, cx, -sx], [0.0, sx, cx]])
    rot_y = np.array([[cy, 0.0, sy], [0.0, 1.0, 0.0], [-sy, 0.0, cy]])
    rot_z = np.array([[cz, -sz, 0.0], [sz, cz, 0.0], [0.0, 0.0, 1.0]])
    return rot_x @ rot_y @ rot_z


@dataclass(frozen=True)
class TransformSpec:
    """Plain-value transform payload shared by every layer of the backend."""

    position_mm: tuple[float, float, float] = (0.0, 0.0, 0.0)
    rotation_deg: tuple[float, float, float] = (0.0, 0.0, 0.0)
    scale: tuple[float, float, float] = (1.0, 1.0, 1.0)
    shrinkage: tuple[float, float, float] = (1.0, 1.0, 1.0)

    def __post_init__(self) -> None:
        object.__setattr__(self, "scale", _scale_triple(self.scale))

    @classmethod
    def from_payload(cls, payload: Any) -> "TransformSpec":
        """Build from the Pydantic ``Transform`` request object."""
        raw_scale = getattr(payload, "scale", None)
        if raw_scale is None:
            uniform = getattr(payload, "uniform_scale", 1.0)
            scale = _scale_triple(1.0 if uniform is None else uniform)
        else:
            scale = _scale_triple(raw_scale)
        return cls(
            position_mm=_triple(payload.position_mm),
            rotation_deg=_triple(payload.rotation_deg),
            scale=scale,
            shrinkage=_triple(payload.shrinkage),
        )

    def matrix(self) -> np.ndarray:
        return transform_matrix(
            self.position_mm,
            self.rotation_deg,
            self.scale,
            self.shrinkage,
        )


def transform_matrix(
    position_mm: Any,
    rotation_deg: Any,
    scale: Any,
    shrinkage: Any,
) -> np.ndarray:
    """4x4 affine matrix for ``t + s ⊙ (R · (k ⊙ v))``."""
    rotation = rotation_matrix_xyz(rotation_deg)
    local_scale = np.asarray(_scale_triple(scale), dtype=np.float64)
    world_shrink = np.asarray(_triple(shrinkage), dtype=np.float64)
    linear = np.diag(world_shrink) @ rotation @ np.diag(local_scale)
    matrix = np.eye(4, dtype=np.float64)
    matrix[:3, :3] = linear
    matrix[:3, 3] = _triple(position_mm)
    return matrix


def apply_matrix(vertices: np.ndarray, matrix: np.ndarray) -> np.ndarray:
    """Apply a 4x4 affine matrix to an (n, 3) vertex array."""
    return np.asarray(vertices, dtype=np.float64) @ matrix[:3, :3].T + matrix[:3, 3]


def bounds_from_vertices(vertices: np.ndarray) -> dict[str, list[float]]:
    minimum = np.min(vertices, axis=0)
    maximum = np.max(vertices, axis=0)
    return {
        "min": [float(v) for v in minimum],
        "max": [float(v) for v in maximum],
        "size": [float(v) for v in (maximum - minimum)],
    }


def transformed_bounds(vertices: np.ndarray, matrix: np.ndarray) -> dict[str, list[float]]:
    return bounds_from_vertices(apply_matrix(vertices, matrix))


def overflow_mm(
    bounds: Mapping[str, Any],
    bed_size_mm: Mapping[str, float],
    tolerance: float = 1e-3,
) -> dict[str, float]:
    """Per-axis overflow magnitude; ``0.0`` when the axis stays inside."""
    overflow: dict[str, float] = {}
    for idx, axis in enumerate(AXES):
        low = float(bounds["min"][idx])
        high = float(bounds["max"][idx])
        limit = float(bed_size_mm[axis])
        amount = max(-low, high - limit, 0.0)
        overflow[axis] = 0.0 if amount <= tolerance else float(amount)
    return overflow


def _ceil_clean(ratio: float) -> int:
    """ceil() that does not turn 100.00000000000001 into 101."""
    nearest = round(ratio)
    if abs(ratio - nearest) < _EPS:
        ratio = float(nearest)
    return int(math.ceil(ratio))


def image_size(bed_size_mm: Mapping[str, float], dpi: int) -> tuple[float, int, int]:
    """``(mm_per_px, width_px, height_px)`` per brief-v2 §4."""
    mm_per_px = 25.4 / float(dpi)
    width = max(1, _ceil_clean(float(bed_size_mm["x"]) / mm_per_px))
    height = max(1, _ceil_clean(float(bed_size_mm["y"]) / mm_per_px))
    return mm_per_px, width, height


def total_layers(z_max_mm: float, layer_height_mm: float) -> int:
    """``max(1, ceil(z_max / h))``."""
    if layer_height_mm <= 0.0:
        raise ValueError("layer height must be positive")
    return max(1, _ceil_clean(max(0.0, float(z_max_mm)) / float(layer_height_mm)))


def layer_z(index: int, layer_height_mm: float, z_max_mm: float) -> float:
    """Use the nominal midpoint when it fits, otherwise bisect the truncated layer."""
    h = float(layer_height_mm)
    top = max(0.0, float(z_max_mm))
    midpoint = (index + 0.5) * h
    if midpoint <= top:
        return midpoint
    bottom = min(index * h, top)
    return bottom + (top - bottom) / 2.0

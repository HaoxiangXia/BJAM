"""Reference Python shell erosion and OrcaSlicer-aligned infill pattern engine.

Mirrors ``backend/rust_core/src/lib.rs`` formulas so ``PythonSlicer`` remains
an accurate fallback whenever ``bjam_rust_core`` is unavailable.
"""

from __future__ import annotations

import math

import numpy as np
from scipy.ndimage import distance_transform_edt

# Keep this identical to the API validation and the Rust core. A request may
# be within the accepted multiple tolerance even when binary floating point
# produces a ratio a few ulps above the integer.
_LAYER_CEIL_EPS = 1e-6
_SQRT_3 = math.sqrt(3.0)
_SQRT_3_OVER_2 = _SQRT_3 / 2.0
_INV_SQRT_2 = 1.0 / math.sqrt(2.0)
_INV_SQRT_3 = 1.0 / math.sqrt(3.0)
_SQRT_2_OVER_3 = math.sqrt(2.0 / 3.0)
_INV_SQRT_6 = 1.0 / math.sqrt(6.0)


def clean_ceil_layers(thickness_mm: float, layer_height_mm: float) -> int:
    if thickness_mm <= 0.0 or layer_height_mm <= 0.0:
        return 0
    ratio = thickness_mm / layer_height_mm
    nearest = round(ratio)
    if abs(ratio - nearest) <= _LAYER_CEIL_EPS:
        ratio = float(nearest)
    return max(0, int(math.ceil(ratio)))


def compute_edt_px(mask: np.ndarray) -> np.ndarray:
    """Exact 2D inward Euclidean distance in pixels with 1-px empty padding."""
    if not mask.any():
        return np.zeros(mask.shape, dtype=np.float64)
    padded = np.pad(mask, pad_width=1, mode="constant", constant_values=False)
    return np.asarray(distance_transform_edt(padded)[1:-1, 1:-1], dtype=np.float64)


def erode_mask_edt(
    mask: np.ndarray,
    wall_thickness_mm: float,
    mm_per_px: float,
) -> np.ndarray:
    """Exact 2D inward Euclidean erosion matching Rust Felzenszwalb-Huttenlocher EDT."""
    if wall_thickness_mm <= 0.0 or not mask.any():
        return mask.copy()
    dist = compute_edt_px(mask)
    r_px = wall_thickness_mm / mm_per_px
    return dist > r_px


def _dist_mod(t: np.ndarray, period: float) -> np.ndarray:
    m = np.mod(t, period)
    return np.minimum(m, period - m)


def _tri_wave(t: np.ndarray | float) -> np.ndarray | float:
    return 1.0 - 4.0 * np.abs(t - np.floor(t + 0.5))


def pattern_mask(
    pattern: str,
    x_mm: np.ndarray,
    y_mm: np.ndarray,
    z_mm: float,
    layer_index: int,
    density_pct: float,
    line_width_mm: float,
    dist_mm: np.ndarray | None = None,
) -> np.ndarray:
    """Vectorized boolean mask of infill ribs on arbitrary coordinate arrays."""
    d = max(0.0, min(1.0, float(density_pct) / 100.0))
    if d <= 0.0:
        return np.zeros(x_mm.shape, dtype=bool)
    if d >= 1.0:
        return np.ones(x_mm.shape, dtype=bool)

    w = max(0.05, float(line_width_mm))
    half_w = 0.5 * w
    d_safe = max(d, 1e-6)
    pat = pattern.strip().lower()

    if pat == "rectilinear":
        s = w / d_safe
        u = (x_mm + y_mm) * _INV_SQRT_2 if (layer_index % 2 == 0) else (x_mm - y_mm) * _INV_SQRT_2
        return _dist_mod(u, s) <= half_w

    if pat == "aligned_rectilinear":
        s = w / d_safe
        u = (x_mm + y_mm) * _INV_SQRT_2
        return _dist_mod(u, s) <= half_w

    if pat == "grid":
        s = w / max(1.0 - math.sqrt(1.0 - d), 1e-6)
        u1 = (x_mm + y_mm) * _INV_SQRT_2
        u2 = (x_mm - y_mm) * _INV_SQRT_2
        return (_dist_mod(u1, s) <= half_w) | (_dist_mod(u2, s) <= half_w)

    if pat == "triangles":
        s = 1.5 * w / max(1.0 - math.sqrt(1.0 - d), 1e-6)
        u0 = y_mm
        u1 = _SQRT_3_OVER_2 * x_mm + 0.5 * y_mm
        u2 = _SQRT_3_OVER_2 * x_mm - 0.5 * y_mm
        return (
            (_dist_mod(u0, s) <= half_w)
            | (_dist_mod(u1, s) <= half_w)
            | (_dist_mod(u2, s) <= half_w)
        )

    if pat == "tri_hexagon":
        s = 1.5 * w / max(1.0 - math.sqrt(1.0 - d), 1e-6)
        u0 = y_mm
        u1 = _SQRT_3_OVER_2 * x_mm + 0.5 * y_mm
        u2 = _SQRT_3_OVER_2 * x_mm - 0.5 * y_mm + 0.5 * s
        return (
            (_dist_mod(u0, s) <= half_w)
            | (_dist_mod(u1, s) <= half_w)
            | (_dist_mod(u2, s) <= half_w)
        )

    if pat == "honeycomb":
        apothem = w / max(2.0 * (1.0 - math.sqrt(1.0 - d)), 1e-6)
        a = 2.0 * apothem / _SQRT_3
        qf = (_SQRT_3 / 3.0 * x_mm - y_mm / 3.0) / a
        rf = (2.0 / 3.0 * y_mm) / a
        sf = -qf - rf
        rq = np.round(qf)
        rr = np.round(rf)
        rs = np.round(sf)
        dq = np.abs(rq - qf)
        dr = np.abs(rr - rf)
        ds = np.abs(rs - sf)
        mask_q = (dq > dr) & (dq > ds)
        mask_r = (~mask_q) & (dr > ds)
        rq = np.where(mask_q, -rr - rs, rq)
        rr = np.where(mask_r, -rq - rs, rr)
        cx = a * (_SQRT_3 * rq + _SQRT_3_OVER_2 * rr)
        cy = a * (1.5 * rr)
        dx = np.abs(x_mm - cx)
        dy = np.abs(y_mm - cy)
        wall_dist = apothem - np.maximum(dx, 0.5 * dx + _SQRT_3_OVER_2 * dy)
        return wall_dist <= half_w

    if pat == "3d_honeycomb":
        s = w / max(1.0 - math.sqrt(1.0 - d), 1e-6)
        p2 = 2.0 * s
        alpha = 0.25 * s * float(_tri_wave(float(z_mm) / p2))
        u1 = x_mm + alpha * _tri_wave(y_mm / p2)
        u2 = y_mm - alpha * _tri_wave(x_mm / p2)
        return (_dist_mod(u1, s) <= half_w) | (_dist_mod(u2, s) <= half_w)

    if pat == "concentric":
        if dist_mm is None:
            raise ValueError("concentric infill requires dist_mm from EDT")
        s = w / d_safe
        return _dist_mod(dist_mm, s) <= half_w

    if pat == "cross_hatch":
        s = w / d_safe
        band_h = max(s, 0.5)
        band = int(math.floor(float(z_mm) / band_h))
        z_shift = 0.5 * (float(z_mm) % band_h)
        u = ((x_mm + y_mm) if (band % 2 == 0) else (x_mm - y_mm)) * _INV_SQRT_2 + z_shift
        return _dist_mod(u, s) <= half_w

    if pat == "octagram_spiral":
        s = w / d_safe
        tile = 4.0 * s
        dx = _dist_mod(x_mm, tile)
        dy = _dist_mod(y_mm, tile)
        r_star = np.minimum(np.maximum(dx, dy), (dx + dy) * _INV_SQRT_2)
        return _dist_mod(r_star, s) <= half_w

    if pat == "gyroid":
        period = max(3.0914 * w / d_safe, 2.0 * w)
        k = (2.0 * math.pi) / period
        kx = k * x_mm
        ky = k * y_mm
        kz = k * float(z_mm)
        sx, cx = np.sin(kx), np.cos(kx)
        sy, cy = np.sin(ky), np.cos(ky)
        sz, cz = math.sin(kz), math.cos(kz)
        g = sx * cy + sy * cz + sz * cx
        gx = k * (cx * cy - sz * sx)
        gy = k * (cy * cz - sx * sy)
        gz = k * (cz * cx - sy * sz)
        grad = np.maximum(np.sqrt(gx * gx + gy * gy + gz * gz), 1e-6)
        return np.abs(g) <= (half_w * grad)

    if pat == "cubic":
        s = w / max(1.0 - (1.0 - d) ** (1.0 / 3.0), 1e-6)
        u1 = _SQRT_2_OVER_3 * x_mm + _INV_SQRT_3 * z_mm
        u2 = -_INV_SQRT_6 * x_mm + _INV_SQRT_2 * y_mm + _INV_SQRT_3 * z_mm
        u3 = -_INV_SQRT_6 * x_mm - _INV_SQRT_2 * y_mm + _INV_SQRT_3 * z_mm
        return (
            (_dist_mod(u1, s) <= half_w)
            | (_dist_mod(u2, s) <= half_w)
            | (_dist_mod(u3, s) <= half_w)
        )

    raise ValueError(f"unsupported infill_pattern: {pattern!r}")

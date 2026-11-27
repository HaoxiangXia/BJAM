"""1-bit rasterisation of planar sections.

The slicer keeps only one 1-bit canvas in memory per in-flight layer and
streams PNG files to disk. Sections are produced in chunks so a 2000-layer
job does not accumulate thousands of Path2D objects.
"""

from __future__ import annotations

import io
import math
import os
import struct
import zlib
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw

# PNG writer pipeline: rasterise in the worker, compress in a small thread pool.
MAX_PENDING_SAVES = 4


@dataclass(frozen=True)
class RasterSpec:
    image_width_px: int
    image_height_px: int
    mm_per_px: float
    polarity: str
    mirror_x: bool
    mirror_y: bool
    crop: tuple[int, int, int, int]

    @property
    def background_value(self) -> int:
        # mode "1": 1 == white == non-jetted for black_jet, 0 == black.
        return 0 if self.polarity == "white_jet" else 1

    @property
    def solid_value(self) -> int:
        return 1 if self.polarity == "white_jet" else 0


def compute_crop(
    bounds_min_xy: tuple[float, float],
    bounds_max_xy: tuple[float, float],
    spec_width: int,
    spec_height: int,
    mm_per_px: float,
) -> tuple[int, int, int, int]:
    """Pixel window that can contain the model, with one pixel of margin."""
    x_min, y_min = bounds_min_xy
    x_max, y_max = bounds_max_xy
    c0 = max(0, int(math.floor(x_min / mm_per_px)) - 1)
    # Keep the left edge byte-aligned so packed 1-bit data can be spliced
    # directly into the full-canvas scanlines without bit shifting.
    c0 = (c0 // 8) * 8
    c1 = min(spec_width, int(math.ceil(x_max / mm_per_px)) + 1)
    r0 = max(0, int(math.floor(spec_height - y_max / mm_per_px)) - 1)
    r1 = min(spec_height, int(math.ceil(spec_height - y_min / mm_per_px)) + 1)
    if c1 <= c0:
        c1 = min(spec_width, c0 + 1)
    if r1 <= r0:
        r1 = min(spec_height, r0 + 1)
    return c0, r0, c1, r1


def _ring_to_pixels(ring, to_3d: np.ndarray, spec: RasterSpec) -> list[tuple[float, float]]:
    coords = np.asarray(ring.coords, dtype=np.float64)
    x = coords[:, 0] * to_3d[0, 0] + coords[:, 1] * to_3d[0, 1] + to_3d[0, 3]
    y = coords[:, 0] * to_3d[1, 0] + coords[:, 1] * to_3d[1, 1] + to_3d[1, 3]
    c0, r0, _, _ = spec.crop
    u = x / spec.mm_per_px - c0
    v = spec.image_height_px - y / spec.mm_per_px - r0
    return list(zip(u.tolist(), v.tolist()))


def rasterize_layer(
    path_2d: Any | None, spec: RasterSpec
) -> tuple[Image.Image | None, float]:
    """Rasterise one Path2D into a 1-bit crop image.

    Returns ``(crop_image, coverage_pct)``; image is None when the layer is
    empty, letting the caller reuse a cached blank PNG. ``coverage_pct`` always
    means jetted (solid) pixels, independent of polarity/mirroring.
    """
    if path_2d is None:
        return None, 0.0
    polygons = sorted(
        (p for p in path_2d.polygons_full if p.area > 0.0),
        key=lambda p: p.area,
        reverse=True,
    )
    if not polygons:
        return None, 0.0

    c0, r0, c1, r1 = spec.crop
    crop = Image.new("1", (c1 - c0, r1 - r0), spec.background_value)
    draw = ImageDraw.Draw(crop)
    to_3d = np.asarray(path_2d.metadata["to_3D"], dtype=np.float64)

    # Largest-first: an island inside a hole is necessarily smaller than its
    # enclosing polygon, so it is painted after the hole and survives.
    for polygon in polygons:
        draw.polygon(_ring_to_pixels(polygon.exterior, to_3d, spec), fill=spec.solid_value)
        for interior in polygon.interiors:
            draw.polygon(
                _ring_to_pixels(interior, to_3d, spec), fill=spec.background_value
            )

    crop_array = np.asarray(crop)
    if spec.polarity == "white_jet":
        solid_pixels = int(np.count_nonzero(crop_array))
    else:
        solid_pixels = int(crop_array.size - np.count_nonzero(crop_array))
    coverage_pct = solid_pixels / float(spec.image_width_px * spec.image_height_px) * 100.0

    return crop, coverage_pct


def blank_png_bytes(spec: RasterSpec) -> bytes:
    image = Image.new(
        "1", (spec.image_width_px, spec.image_height_px), spec.background_value
    )
    buffer = io.BytesIO()
    image.save(buffer, format="PNG", compress_level=6)
    return buffer.getvalue()


def _atomic_output_path(path: Path) -> Path:
    # Per-file temporary sibling keeps os.replace atomic without collisions.
    return path.with_name(path.name + ".tmp")


def write_bytes_atomic(path: Path, data: bytes) -> None:
    tmp = _atomic_output_path(path)
    tmp.write_bytes(data)
    os.replace(tmp, path)


def _png_chunk(kind: bytes, data: bytes) -> bytes:
    return (
        struct.pack(">I", len(data))
        + kind
        + data
        + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
    )


def _mirrored_crop(
    crop: Image.Image, spec: RasterSpec
) -> tuple[Image.Image, int, int, int, int]:
    """Apply mirroring and return (crop, c0, r0, c1, r1) with a byte-aligned left."""
    c0, r0, c1, r1 = spec.crop
    if spec.mirror_x:
        crop = crop.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
        c0, c1 = spec.image_width_px - c1, spec.image_width_px - c0
    # Byte-align the left edge by padding with the background value.
    aligned = (c0 // 8) * 8
    pad = c0 - aligned
    if pad:
        padded = Image.new(
            "1", (crop.width + pad, crop.height), spec.background_value
        )
        padded.paste(crop, (pad, 0))
        crop = padded
        c0 = aligned
        c1 = aligned + crop.width
    if spec.mirror_y:
        crop = crop.transpose(Image.Transpose.FLIP_TOP_BOTTOM)
        r0, r1 = spec.image_height_px - r1, spec.image_height_px - r0
    return crop, c0, r0, c1, r1


def encode_layer_png(crop: Image.Image, spec: RasterSpec) -> bytes:
    """Encode a full-canvas 1-bit PNG from a crop.

    Pillow's adaptive row filters spend ~25 ms per 4724x4724 layer. Direct
    scanline splicing with filter type 0 plus zlib level 3 takes ~7-9 ms while
    still producing a standards-compliant 1-bit grayscale PNG.
    """
    crop, c0, r0, c1, r1 = _mirrored_crop(crop, spec)
    width = spec.image_width_px
    height = spec.image_height_px
    row_bytes = (width + 7) // 8
    bg_byte = 0xFF if spec.background_value else 0x00

    raw = np.empty((height, row_bytes + 1), dtype=np.uint8)
    raw[:, 0] = 0  # PNG filter type 0 (None)
    raw[:, 1:] = bg_byte

    crop_bytes = np.frombuffer(crop.tobytes(), dtype=np.uint8)
    crop_row_bytes = (crop.width + 7) // 8
    crop_array = crop_bytes.reshape(crop.height, crop_row_bytes)
    remainder = crop.width % 8
    if remainder:
        # PIL leaves unused low bits of the final packed byte at 0; restore the
        # configured background so black_jet output is the exact inverse.
        crop_array = crop_array.copy()
        valid_bits = (0xFF << (8 - remainder)) & 0xFF
        background_bits = bg_byte & (~valid_bits & 0xFF)
        crop_array[:, -1] = (crop_array[:, -1] & valid_bits) | background_bits
    byte_offset = c0 // 8
    raw[r0:r1, 1 + byte_offset : 1 + byte_offset + crop_row_bytes] = crop_array

    compressed = zlib.compress(raw.tobytes(), level=3)
    header = struct.pack(">IIBBBBB", width, height, 1, 0, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", header)
        + _png_chunk(b"IDAT", compressed)
        + _png_chunk(b"IEND", b"")
    )


def save_layer_bytes(path: Path, crop: Image.Image, spec: RasterSpec) -> None:
    """Renderer-pool helper: encode the full layer and atomically write it."""
    write_bytes_atomic(path, encode_layer_png(crop, spec))

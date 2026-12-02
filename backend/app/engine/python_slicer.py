"""Pure-Python V2 slicing engine: trimesh sections -> streamed 1-bit PNGs.

- sections are produced in chunks of at most 64 layers, so a 2000-layer job
  never accumulates thousands of ``Path2D`` objects;
- nested polygons are drawn in enclosure-depth order, and STEP body
  masks are combined by union;
- each layer is encoded as a 1-bit grayscale PNG with zlib level 1 (the
  ``compress_level=1`` policy from brief-v2 §5) and written before the
  generator yields, so only one canvas is ever alive.
"""

from __future__ import annotations

import os
import struct
import zlib
from typing import Any, Iterable, Iterator

import numpy as np
import trimesh
from PIL import Image, ImageChops, ImageDraw

from ..core.transform import TransformSpec, apply_matrix, layer_z
from .base import LayerSlice, SliceSpec

CHUNK_LAYERS = 64
PNG_COMPRESS_LEVEL = 1


def _png_chunk(kind: bytes, data: bytes) -> bytes:
    return (
        struct.pack(">I", len(data))
        + kind
        + data
        + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
    )


def _solid_pixel_count(image: Image.Image) -> int:
    """Exact count of set bits in a mode-``1`` image (fast, no bool array)."""
    width, height = image.size
    row_bytes = (width + 7) // 8
    packed = np.frombuffer(image.tobytes(), dtype=np.uint8).reshape(height, row_bytes)
    remainder = width % 8
    if remainder:
        valid = np.uint8((0xFF << (8 - remainder)) & 0xFF)
        head = int(np.bitwise_count(packed[:, :-1]).sum())
        tail = int(np.bitwise_count(packed[:, -1] & valid).sum())
        return head + tail
    return int(np.bitwise_count(packed).sum())


def encode_1bit_png(image: Image.Image) -> bytes:
    """Standards-compliant 1-bit grayscale PNG with filter 0 and zlib level 1.

    Pillow's compressor spends ~20 ms per 4725x4725 layer; direct scanline
    packing with a None filter takes ~5 ms while still producing ``mode="1"``
    data (``1`` = jet, ``0`` = no jet).
    """
    width, height = image.size
    row_bytes = (width + 7) // 8
    packed = np.frombuffer(image.tobytes(), dtype=np.uint8).reshape(height, row_bytes)
    raw = np.empty((height, row_bytes + 1), dtype=np.uint8)
    raw[:, 0] = 0  # PNG filter type 0 (None)
    raw[:, 1:] = packed
    compressed = zlib.compress(raw.tobytes(), level=PNG_COMPRESS_LEVEL)
    header = struct.pack(">IIBBBBB", width, height, 1, 0, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", header)
        + _png_chunk(b"IDAT", compressed)
        + _png_chunk(b"IEND", b"")
    )


def _write_atomic(path: Any, data: bytes) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def _ring_to_pixels(ring: Any, to_3d: np.ndarray, spec: SliceSpec) -> list[tuple[float, float]]:
    coords = np.asarray(ring.coords, dtype=np.float64)
    x = coords[:, 0] * to_3d[0, 0] + coords[:, 1] * to_3d[0, 1] + to_3d[0, 3]
    y = coords[:, 0] * to_3d[1, 0] + coords[:, 1] * to_3d[1, 1] + to_3d[1, 3]
    u = x / spec.mm_per_px
    # PNG rows start at the padded raster's +Y edge, above or at bedY.
    v = spec.image_height_px - y / spec.mm_per_px
    return list(zip(u.tolist(), v.tolist()))


def _section_mask(path_2d: Any | None, spec: SliceSpec) -> Image.Image | None:
    """Draw Path2D polygons in the enclosure-depth order of its root rings."""
    if path_2d is None:
        return None
    polygons = [
        polygon for polygon in path_2d.polygons_full
        if polygon is not None and polygon.area > 0.0
    ]
    if not polygons:
        return None

    canvas = Image.new("1", (spec.image_width_px, spec.image_height_px), 0)
    draw = ImageDraw.Draw(canvas)
    to_3d = np.asarray(path_2d.metadata["to_3D"], dtype=np.float64)

    for polygon in polygons:
        draw.polygon(_ring_to_pixels(polygon.exterior, to_3d, spec), fill=1)
        for interior in polygon.interiors:
            draw.polygon(_ring_to_pixels(interior, to_3d, spec), fill=0)
    return canvas


def rasterize_layer(
    path_2d: Any | None, spec: SliceSpec, *, other_paths: Iterable[Any] = ()
) -> tuple[Image.Image | None, float]:
    """Rasterize nested rings, then union the sections of independent solids."""
    canvas = _section_mask(path_2d, spec)
    for path in other_paths:
        mask = _section_mask(path, spec)
        if mask is not None:
            canvas = mask if canvas is None else ImageChops.logical_or(canvas, mask)
    if canvas is None:
        return None, 0.0
    solid = _solid_pixel_count(canvas)
    coverage = solid / float(spec.image_width_px * spec.image_height_px) * 100.0
    return canvas, coverage


class PythonSlicer:
    """Reference ``SlicerEngine`` implementation (brief-v2 §5)."""

    chunk_layers = CHUNK_LAYERS

    def slice(
        self,
        model: trimesh.Trimesh,
        transform: TransformSpec,
        spec: SliceSpec,
    ) -> Iterator[LayerSlice]:
        matrix = transform.matrix()
        transformed = model.copy()
        transformed.vertices = apply_matrix(
            np.asarray(transformed.vertices, dtype=np.float64), matrix
        )
        bodies = [transformed]
        if ends := transformed.metadata.get("bjam_body_face_ends"):
            bodies = transformed.submesh([
                np.arange(start, end) for start, end in zip([0, *ends[:-1]], ends)
            ], repair=False)

        heights = [
            layer_z(index, spec.layer_height_mm, spec.z_max_mm)
            for index in range(spec.total_layers)
        ]
        blank_png: bytes | None = None
        spec.output_dir.mkdir(parents=True, exist_ok=True)

        for chunk_start in range(0, spec.total_layers, self.chunk_layers):
            if spec.cancel_event.is_set():
                return
            chunk_end = min(spec.total_layers, chunk_start + self.chunk_layers)
            chunk_heights = heights[chunk_start:chunk_end]
            paths = []
            for body in bodies:
                if spec.cancel_event.is_set():
                    return
                paths.append(body.section_multiplane(
                    plane_origin=[0.0, 0.0, 0.0],
                    plane_normal=[0.0, 0.0, 1.0],
                    heights=chunk_heights,
                ))
            for offset, (path_2d, *other_paths) in enumerate(zip(*paths, strict=True)):
                if spec.cancel_event.is_set():
                    return
                index = chunk_start + offset
                z_mm = chunk_heights[offset]
                png_path = spec.output_dir / f"layer_{index:06d}.png"
                image, coverage = rasterize_layer(path_2d, spec, other_paths=other_paths)
                if image is None:
                    if blank_png is None:
                        blank_png = encode_1bit_png(
                            Image.new("1", (spec.image_width_px, spec.image_height_px), 0)
                        )
                    _write_atomic(png_path, blank_png)
                else:
                    _write_atomic(png_path, encode_1bit_png(image))
                yield LayerSlice(
                    index=index,
                    z_mm=float(z_mm),
                    png_path=png_path,
                    coverage_pct=float(coverage),
                )
            paths = None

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

import hashlib
import os
import struct
import zlib
from typing import Any, Iterable, Iterator

import numpy as np
import trimesh
from PIL import Image, ImageChops, ImageDraw

from ..core.transform import TransformSpec, apply_matrix, layer_z
from .base import EngineName, LayerSlice, SliceSpec, body_face_ends
from .infill import clean_ceil_layers, compute_edt_px, erode_mask_edt, pattern_mask

CHUNK_LAYERS = 64
PNG_COMPRESS_LEVEL = 1


def _png_chunk(kind: bytes, data: bytes) -> bytes:
    return (
        struct.pack(">I", len(data))
        + kind
        + data
        + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
    )


def _packed_rows(image: Image.Image) -> np.ndarray:
    """Canonical MSB-first rows without PNG filters. Padding is always zero."""
    width, height = image.size
    row_bytes = (width + 7) // 8
    packed = np.frombuffer(image.tobytes(), dtype=np.uint8).reshape(height, row_bytes)
    if width % 8:
        packed = packed.copy()
        packed[:, -1] &= (0xFF << (8 - width % 8)) & 0xFF
    return packed


def encode_1bit_png(image: Image.Image) -> bytes:
    """Standards-compliant 1-bit grayscale PNG with filter 0 and zlib level 1.

    Pillow's compressor spends ~20 ms per 4725x4725 layer; direct scanline
    packing with a None filter takes ~5 ms while still producing ``mode="1"``
    data (``1`` = jet, ``0`` = no jet).
    """
    return _encode_rows(image.width, _packed_rows(image))


def _encode_rows(width: int, packed: np.ndarray) -> bytes:
    height, row_bytes = packed.shape
    raw = np.empty((height, row_bytes + 1), dtype=np.uint8)
    raw[:, 0] = 0  # PNG filter type 0 (None)
    raw[:, 1:] = packed
    compressed = zlib.compress(raw, level=PNG_COMPRESS_LEVEL)
    header = struct.pack(">IIBBBBB", width, height, 1, 0, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", header)
        + _png_chunk(b"IDAT", compressed)
        + _png_chunk(b"IEND", b"")
    )


def _encode_layer(image: Image.Image) -> tuple[bytes, int, str]:
    packed = _packed_rows(image)
    count = int(np.bitwise_count(packed).sum())
    return _encode_rows(image.width, packed), count, hashlib.sha256(packed).hexdigest()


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


def _union_mask(
    path_2d: Any | None, spec: SliceSpec, other_paths: Iterable[Any]
) -> Image.Image | None:
    """Rasterize nested rings, then union the sections of independent solids."""
    canvas = _section_mask(path_2d, spec)
    for path in other_paths:
        mask = _section_mask(path, spec)
        if mask is not None:
            canvas = mask if canvas is None else ImageChops.logical_or(canvas, mask)
    return canvas


def rasterize_layer(
    path_2d: Any | None, spec: SliceSpec, *, other_paths: Iterable[Any] = ()
) -> tuple[Image.Image | None, float]:
    canvas = _union_mask(path_2d, spec, other_paths)
    if canvas is None:
        return None, 0.0
    solid = int(np.bitwise_count(_packed_rows(canvas)).sum())
    coverage = solid / float(spec.image_width_px * spec.image_height_px) * 100.0
    return canvas, coverage


class PythonSlicer:
    """Reference ``SlicerEngine`` implementation (brief-v2 §5)."""

    engine_name: EngineName = "python"
    chunk_layers = CHUNK_LAYERS

    def slice(
        self,
        model: trimesh.Trimesh,
        transform: TransformSpec,
        spec: SliceSpec,
    ) -> Iterator[LayerSlice]:
        matrix = transform.matrix()
        if not np.isfinite(matrix).all():
            raise ValueError("transform matrix must be finite")
        ends = body_face_ends(model)
        transformed = model.copy()
        transformed.vertices = apply_matrix(
            np.asarray(transformed.vertices, dtype=np.float64), matrix
        )
        if not np.isfinite(transformed.vertices).all():
            raise ValueError("transformed vertices must be finite")
        bodies = [transformed]
        if len(ends) > 1:
            bodies = transformed.submesh([
                np.arange(start, end) for start, end in zip([0, *ends[:-1]], ends)
            ], repair=False)

        heights = [
            layer_z(index, spec.layer_height_mm, spec.z_max_mm)
            for index in range(spec.total_layers)
        ]
        blank: tuple[bytes, int, str] | None = None
        spec.output_dir.mkdir(parents=True, exist_ok=True)
        use_shell_infill = spec.infill_density_pct < 100.0
        top_layers = clean_ceil_layers(spec.top_thickness_mm, spec.layer_height_mm)
        bottom_layers = clean_ceil_layers(spec.bottom_thickness_mm, spec.layer_height_mm)
        CroppedMask = tuple[int, int, int, int, np.ndarray]
        mask_cache: dict[int, CroppedMask | None] = {}

        def pack_cropped(arr: np.ndarray | None) -> CroppedMask | None:
            if arr is None or not arr.any():
                return None
            rows_any = np.flatnonzero(arr.any(axis=1))
            cols_any = np.flatnonzero(arr.any(axis=0))
            r0 = int(rows_any[0])
            r1 = int(rows_any[-1]) + 1
            c0 = int(cols_any[0])
            c1 = int(cols_any[-1]) + 1
            b0 = c0 >> 3
            b1 = (c1 + 7) >> 3
            sub = arr[r0:r1, b0 * 8 : min(arr.shape[1], b1 * 8)]
            packed = np.packbits(sub, axis=1)
            return (r0, r1, b0, b1, packed)

        def intersect_with_cached(
            interior: np.ndarray, cached: CroppedMask | None
        ) -> bool:
            if cached is None:
                interior[:] = False
                return False
            nr0, nr1, nb0, nb1, npacked = cached
            h, w = interior.shape
            if nr0 >= h or nr1 <= 0:
                interior[:] = False
                return False
            nc0 = nb0 * 8
            nc1 = min(w, nb1 * 8)
            if nc0 >= w or nc1 <= nc0:
                interior[:] = False
                return False
            unpacked = np.unpackbits(npacked, axis=1, count=nc1 - nc0).astype(bool)
            if nr0 > 0:
                interior[:nr0, :] = False
            if nr1 < h:
                interior[nr1:, :] = False
            if nc0 > 0:
                interior[nr0:nr1, :nc0] = False
            if nc1 < w:
                interior[nr0:nr1, nc1:] = False
            interior[nr0:nr1, nc0:nc1] &= unpacked
            return bool(interior.any())

        def get_blank() -> tuple[bytes, int, str]:
            nonlocal blank
            if blank is None:
                blank = _encode_layer(
                    Image.new("1", (spec.image_width_px, spec.image_height_px), 0)
                )
            return blank

        def section_mask_for_index(idx: int) -> CroppedMask | None:
            if idx in mask_cache:
                return mask_cache[idx]
            z_val = heights[idx]
            sec_paths = [
                body.section_multiplane(
                    plane_origin=[0.0, 0.0, 0.0],
                    plane_normal=[0.0, 0.0, 1.0],
                    heights=[z_val],
                )[0]
                for body in bodies
            ]
            img = _union_mask(sec_paths[0], spec, sec_paths[1:])
            arr = np.asarray(img, dtype=bool) if img is not None else None
            packed = pack_cropped(arr)
            mask_cache[idx] = packed
            return packed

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
                image = _union_mask(path_2d, spec, other_paths)
                if image is None:
                    if use_shell_infill:
                        mask_cache[index] = None
                elif use_shell_infill:
                    solid = np.asarray(image, dtype=bool)
                    mask_cache[index] = pack_cropped(solid)
                    full_bottom = bottom_layers > 0 and index < bottom_layers
                    full_top = top_layers > 0 and (index + top_layers) >= spec.total_layers
                    if full_bottom or full_top:
                        final_mask = solid
                    else:
                        need_edt = (
                            spec.infill_pattern.strip().lower() == "concentric"
                            and spec.infill_density_pct > 0.0
                        )
                        if need_edt:
                            edt_px = compute_edt_px(solid)
                            interior = (
                                edt_px > (spec.wall_thickness_mm / spec.mm_per_px)
                                if spec.wall_thickness_mm > 0.0
                                else solid.copy()
                            )
                        else:
                            edt_px = None
                            interior = erode_mask_edt(
                                solid, spec.wall_thickness_mm, spec.mm_per_px
                            )
                        if interior.any():
                            for k in range(1, top_layers + 1):
                                if spec.cancel_event.is_set():
                                    return
                                upper = section_mask_for_index(index + k)
                                if not intersect_with_cached(interior, upper):
                                    break
                        if interior.any():
                            for k in range(1, bottom_layers + 1):
                                if spec.cancel_event.is_set():
                                    return
                                lower = section_mask_for_index(index - k)
                                if not intersect_with_cached(interior, lower):
                                    break
                        if not interior.any():
                            final_mask = solid
                        else:
                            shell = solid & ~interior
                            if spec.infill_density_pct <= 0.0:
                                final_mask = shell
                            else:
                                rows, cols = np.nonzero(interior)
                                x_mm = (cols.astype(np.float64) + 0.5) * spec.mm_per_px
                                y_mm = (
                                    float(spec.image_height_px) - (rows.astype(np.float64) + 0.5)
                                ) * spec.mm_per_px
                                dist_mm = (
                                    edt_px[rows, cols] * spec.mm_per_px
                                    if edt_px is not None
                                    else None
                                )
                                hits = pattern_mask(
                                    spec.infill_pattern,
                                    x_mm,
                                    y_mm,
                                    z_mm,
                                    index,
                                    spec.infill_density_pct,
                                    spec.infill_line_width_mm,
                                    dist_mm=dist_mm,
                                )
                                final_mask = shell.copy()
                                final_mask[rows[hits], cols[hits]] = True
                    image = Image.fromarray(final_mask) if final_mask.any() else None
                png, count, digest = _encode_layer(image) if image is not None else get_blank()
                _write_atomic(png_path, png)
                yield LayerSlice(
                    index=index,
                    z_mm=float(z_mm),
                    png_path=png_path,
                    coverage_pct=count / (spec.image_width_px * spec.image_height_px) * 100.0,
                    valid_bit_count=count,
                    row_bytes=(spec.image_width_px + 7) // 8,
                    sha256=digest,
                )
            if use_shell_infill:
                evict_before = chunk_end - bottom_layers
                for stale in [k for k in mask_cache if k < evict_before]:
                    mask_cache.pop(stale, None)
            paths = None

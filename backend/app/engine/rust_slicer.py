"""Rust/PyO3 accelerated ``SlicerEngine`` implementation with Python fallback.

The compiled extension ``bjam_rust_core`` lives under ``backend/rust_core/``.
``create_slicer_engine`` supports three explicit modes via ``BJAM_SLICER_ENGINE``:

- ``"auto"`` (default): use ``RustSlicer`` when ``bjam_rust_core`` is installed,
  otherwise warn and fall back to ``PythonSlicer``;
- ``"rust"``: require ``RustSlicer`` (raises ``RuntimeError`` if unavailable);
- ``"python"``: force the reference ``PythonSlicer`` engine.
"""

from __future__ import annotations

import logging
from typing import Iterator

import numpy as np
import trimesh

from ..core.transform import TransformSpec, layer_z
from .base import EngineName, LayerSlice, SliceSpec, SlicerEngine, body_face_ends
from .infill import clean_ceil_layers
from .python_slicer import PythonSlicer

logger = logging.getLogger(__name__)

RUST_CHUNK_LAYERS = 16
RUST_PREWARM_BATCH = 32


def _load_rust_module():
    try:
        import bjam_rust_core  # type: ignore[import-not-found]
    except ImportError:
        return None
    return bjam_rust_core


def is_rust_core_available() -> bool:
    """Return True when the compiled ``bjam_rust_core`` extension can be imported."""
    return _load_rust_module() is not None


class RustSlicer:
    """PyO3 + rayon + scanline 1-bit PNG slicing engine."""

    engine_name: EngineName = "rust"
    chunk_layers = RUST_CHUNK_LAYERS

    def __init__(self) -> None:
        module = _load_rust_module()
        if module is None:
            raise RuntimeError(
                "bjam_rust_core 扩展不可用；请先使用 maturin 构建安装 backend/rust_core "
                "或设置 BJAM_SLICER_ENGINE=python。"
            )
        self._module = module

    def slice(
        self,
        model: trimesh.Trimesh,
        transform: TransformSpec,
        spec: SliceSpec,
    ) -> Iterator[LayerSlice]:
        if spec.cancel_event.is_set():
            return

        matrix = np.ascontiguousarray(transform.matrix(), dtype="<f8")
        vertices = np.ascontiguousarray(model.vertices, dtype="<f8")
        faces = np.ascontiguousarray(model.faces, dtype="<u4")
        ends = body_face_ends(model)
        raw_instance_tops = model.metadata.get("bjam_body_instance_z_maxes")
        body_instance_z_maxes = (
            [float(value) for value in raw_instance_tops]
            if raw_instance_tops is not None
            else None
        )

        spec.output_dir.mkdir(parents=True, exist_ok=True)
        heights = [
            float(layer_z(index, spec.layer_height_mm, spec.z_max_mm))
            for index in range(spec.total_layers)
        ]
        session = self._module.RustSliceSession(
            vertices.tobytes(),
            faces.tobytes(),
            matrix.tobytes(),
            int(spec.image_width_px),
            int(spec.image_height_px),
            float(spec.mm_per_px),
            str(spec.output_dir),
            ends,
            float(spec.wall_thickness_mm),
            float(spec.top_thickness_mm),
            float(spec.bottom_thickness_mm),
            float(spec.infill_density_pct),
            str(spec.infill_pattern),
            float(spec.infill_line_width_mm),
            float(spec.layer_height_mm),
            heights,
            body_instance_z_maxes,
        )

        use_shell_infill = spec.infill_density_pct < 100.0
        top_layers = clean_ceil_layers(spec.top_thickness_mm, spec.layer_height_mm)
        bottom_layers = clean_ceil_layers(spec.bottom_thickness_mm, spec.layer_height_mm)
        warmed_max = -1

        for chunk_start in range(0, spec.total_layers, self.chunk_layers):
            if spec.cancel_event.is_set():
                return
            chunk_end = min(spec.total_layers, chunk_start + self.chunk_layers)
            if use_shell_infill:
                win_start = max(0, chunk_start - bottom_layers)
                win_end = min(spec.total_layers, chunk_end + top_layers)
                prewarm_from = max(win_start, warmed_max + 1)
                if prewarm_from < win_end:
                    targets = [(idx, heights[idx]) for idx in range(prewarm_from, win_end)]
                    for offset in range(0, len(targets), RUST_PREWARM_BATCH):
                        if spec.cancel_event.is_set():
                            return
                        session.prewarm_masks(targets[offset : offset + RUST_PREWARM_BATCH])
                    warmed_max = win_end - 1
                if spec.cancel_event.is_set():
                    return
            chunk_heights = heights[chunk_start:chunk_end]
            results = session.slice_chunk(chunk_start, chunk_heights)
            for index, z_mm, coverage_pct, count, row_bytes, sha256 in results:
                if spec.cancel_event.is_set():
                    return
                png_path = spec.output_dir / f"layer_{int(index):06d}.png"
                yield LayerSlice(
                    index=int(index),
                    z_mm=float(z_mm),
                    png_path=png_path,
                    coverage_pct=float(coverage_pct),
                    valid_bit_count=count,
                    row_bytes=row_bytes,
                    sha256=sha256,
                )


def create_slicer_engine(mode: str = "auto") -> SlicerEngine:
    """Instantiate the configured slicer engine (``auto`` | ``rust`` | ``python``)."""
    normalized = (mode or "auto").strip().lower()
    if normalized == "auto":
        if is_rust_core_available():
            return RustSlicer()
        logger.warning(
            "bjam_rust_core 未安装，已自动回退到 PythonSlicer。"
        )
        return PythonSlicer()
    if normalized == "rust":
        return RustSlicer()
    if normalized == "python":
        return PythonSlicer()
    raise ValueError(f"Unsupported BJAM_SLICER_ENGINE: {mode!r}")

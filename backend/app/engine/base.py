"""The ``SlicerEngine`` boundary: the only interface the job manager calls.

The V2 implementation is ``python_slicer.PythonSlicer``. A future Rust/PyO3
core can replace it by implementing ``slice()`` without touching the HTTP
layer or the job lifecycle (see ``backend/rust_core/README.md``).
"""

from __future__ import annotations

import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Iterator, Protocol, runtime_checkable

import trimesh

from ..core.transform import TransformSpec


@dataclass(frozen=True)
class SliceSpec:
    """Everything an engine needs to emit one layer stack."""

    bed_size_mm: tuple[float, float, float]
    layer_height_mm: float
    total_layers: int
    z_max_mm: float
    image_width_px: int
    image_height_px: int
    mm_per_px: float
    output_dir: Path
    cancel_event: threading.Event
    wall_thickness_mm: float = 0.0
    top_thickness_mm: float = 0.0
    bottom_thickness_mm: float = 0.0
    infill_density_pct: float = 100.0
    infill_pattern: str = "grid"
    infill_line_width_mm: float = 0.4


@dataclass(frozen=True)
class LayerSlice:
    """One written 1-bit layer (``1`` = jet)."""

    index: int
    z_mm: float
    png_path: Path
    coverage_pct: float


@runtime_checkable
class SlicerEngine(Protocol):
    """``slice(model, transform, spec) ->`` one PNG per yielded layer."""

    def slice(
        self,
        model: trimesh.Trimesh,
        transform: TransformSpec,
        spec: SliceSpec,
    ) -> Iterator[LayerSlice]:
        ...

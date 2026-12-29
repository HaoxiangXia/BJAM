"""Shared contracts for the reference and accelerated slicing engines."""

from __future__ import annotations

import math
import operator
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Iterator, Literal, Protocol, runtime_checkable

import trimesh

from ..core.transform import TransformSpec

EngineName = Literal["rust", "python"]


def body_face_ends(mesh: trimesh.Trimesh) -> list[int]:
    """Treat missing V4 metadata as one body. Never drop a partial last body."""
    n_faces = len(mesh.faces)
    raw = mesh.metadata.get("bjam_body_face_ends", [n_faces])
    try:
        ends = [operator.index(end) for end in raw]
    except TypeError as exc:
        raise ValueError("body_face_ends must contain integers") from exc
    if not ends or ends[-1] != n_faces:
        raise ValueError("body_face_ends must be non-empty and end at the face count")
    if ends[0] < 0 or any(a > b for a, b in zip(ends, ends[1:])):
        raise ValueError("body_face_ends must be non-negative and non-decreasing")
    # Repeated boundaries describe empty bodies and consume no instance top.
    return [end for start, end in zip([0, *ends[:-1]], ends) if end > start]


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

    def __post_init__(self) -> None:
        values = (
            *self.bed_size_mm, self.layer_height_mm, self.z_max_mm, self.mm_per_px,
            self.wall_thickness_mm, self.top_thickness_mm, self.bottom_thickness_mm,
            self.infill_density_pct, self.infill_line_width_mm,
        )
        if not all(map(math.isfinite, values)):
            raise ValueError("slice parameters must be finite")


@dataclass(frozen=True)
class LayerSlice:
    """One written 1-bit layer (``1`` = jet)."""

    index: int
    z_mm: float
    png_path: Path
    coverage_pct: float
    valid_bit_count: int
    row_bytes: int
    sha256: str


@runtime_checkable
class SlicerEngine(Protocol):
    """``slice(model, transform, spec) ->`` one PNG per yielded layer."""

    engine_name: EngineName

    def slice(
        self,
        model: trimesh.Trimesh,
        transform: TransformSpec,
        spec: SliceSpec,
    ) -> Iterator[LayerSlice]:
        ...

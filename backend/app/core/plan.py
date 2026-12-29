"""Immutable V5-A plan for a V4 plate with legacy union semantics."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from functools import cached_property
from typing import Any

from ..engine.base import EngineName
from ..engine.infill import clean_ceil_layers
from ..schemas import Size3, SliceJobItem, SliceJobRequest, SliceParams

PLAN_SCHEMA_VERSION = "v5.0"
ALGORITHM_VERSION = "legacy_union.v1"


def _normalize_zero(value: Any) -> Any:
    if isinstance(value, dict):
        return {key: _normalize_zero(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_normalize_zero(item) for item in value]
    return 0.0 if isinstance(value, float) and value == 0.0 else value


@dataclass(frozen=True)
class PlatePlan:
    """Only manufacturing inputs enter the hash. Preserve V4 instance order."""

    items: tuple[SliceJobItem, ...]
    slice_params: SliceParams
    build_volume: Size3
    engine_name: EngineName
    algorithm_version: str = ALGORITHM_VERSION
    plan_schema_version: str = PLAN_SCHEMA_VERSION

    @property
    def top_layers(self) -> int:
        p = self.slice_params
        return clean_ceil_layers(p.top_thickness_mm, p.layer_height_um / 1000.0)

    @property
    def bottom_layers(self) -> int:
        p = self.slice_params
        return clean_ceil_layers(p.bottom_thickness_mm, p.layer_height_um / 1000.0)

    def _semantics(self) -> dict[str, str | int]:
        return {
            "plan_schema_version": self.plan_schema_version,
            "engine_name": self.engine_name,
            "algorithm_version": self.algorithm_version,
            "top_layers": self.top_layers,
            "bottom_layers": self.bottom_layers,
        }

    @cached_property
    def plan_hash(self) -> str:
        payload = {
            **self._semantics(),
            "items": [item.canonical() for item in self.items],
            "slice_params": self.slice_params.model_dump(),
            "build_volume": self.build_volume.model_dump(),
        }
        canonical = json.dumps(
            _normalize_zero(payload), sort_keys=True, separators=(",", ":"),
            ensure_ascii=False, allow_nan=False,
        )
        return hashlib.sha256(canonical.encode("utf-8")).hexdigest()

    def summary(self) -> dict[str, str | int]:
        return {**self._semantics(), "plan_hash": self.plan_hash}


def build_plate_plan(
    request: SliceJobRequest, engine_name: EngineName, algorithm_version: str = ALGORITHM_VERSION
) -> PlatePlan:
    return PlatePlan(
        items=tuple(request.resolved_items()),
        slice_params=request.slice_params,
        build_volume=request.bed_size_mm,
        engine_name=engine_name,
        algorithm_version=algorithm_version,
    )

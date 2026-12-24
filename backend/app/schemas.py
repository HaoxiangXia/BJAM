"""Pydantic v2 request schemas for the frozen V2.0 API contract."""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, ConfigDict, Field, model_validator

_FINITE = ConfigDict(allow_inf_nan=False, extra="ignore", populate_by_name=True)


class Vec3(BaseModel):
    model_config = _FINITE

    x: float
    y: float
    z: float


class Size3(BaseModel):
    model_config = _FINITE

    x: float = Field(gt=0)
    y: float = Field(gt=0)
    z: float = Field(gt=0)


class Scale3(BaseModel):
    """Per-axis local scale before rotation (each axis > 0, default 1.0)."""

    model_config = _FINITE

    x: float = Field(default=1.0, gt=0)
    y: float = Field(default=1.0, gt=0)
    z: float = Field(default=1.0, gt=0)


class Shrinkage3(BaseModel):
    """Sintering compensation per world axis (brief-v2 §3.4)."""

    model_config = _FINITE

    x: float = Field(default=1.0, ge=0.50, le=2.00)
    y: float = Field(default=1.0, ge=0.50, le=2.00)
    z: float = Field(default=1.0, ge=0.50, le=2.00)


class Transform(BaseModel):
    model_config = _FINITE

    position_mm: Vec3
    rotation_deg: Vec3 = Field(default_factory=lambda: Vec3(x=0.0, y=0.0, z=0.0))
    scale: Scale3 = Field(default_factory=Scale3)
    uniform_scale: float | None = Field(default=None, gt=0)
    shrinkage: Shrinkage3 = Field(default_factory=Shrinkage3)

    @model_validator(mode="before")
    @classmethod
    def _expand_uniform_scale(cls, data: Any) -> Any:
        if isinstance(data, dict) and data.get("scale") is None and data.get("uniform_scale") is not None:
            u = data["uniform_scale"]
            return {**data, "scale": {"x": u, "y": u, "z": u}}
        return data


class SliceParams(BaseModel):
    """``polarity`` / ``mirror_*`` were removed in V2 and are rejected."""

    model_config = ConfigDict(allow_inf_nan=False, extra="forbid")

    layer_height_um: float = Field(ge=20.0, le=500.0)
    dpi: int = Field(ge=50, le=2400)


class SliceJobRequest(BaseModel):
    model_config = _FINITE

    model_id: str
    bed_size_mm: Size3
    transform: Transform
    slice_params: SliceParams


class OpenModelRequest(BaseModel):
    model_config = _FINITE

    file_path: str = Field(min_length=1)

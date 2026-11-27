"""Pydantic request/response schema for the frozen V1.0 API contract."""

from __future__ import annotations

from typing import Literal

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


class Transform(BaseModel):
    model_config = _FINITE

    position_mm: Vec3
    rotation_deg: Vec3 = Field(default_factory=lambda: Vec3(x=0.0, y=0.0, z=0.0))
    uniform_scale: float = Field(default=1.0, gt=0)
    shrinkage: Vec3 = Field(default_factory=lambda: Vec3(x=1.0, y=1.0, z=1.0))

    @model_validator(mode="after")
    def _shrinkage_positive(self) -> "Transform":
        for axis in ("x", "y", "z"):
            if getattr(self.shrinkage, axis) <= 0:
                raise ValueError(f"shrinkage.{axis} 必须大于 0")
        return self


class SliceParams(BaseModel):
    model_config = _FINITE

    layer_height_um: float = Field(ge=10.0, le=2000.0)
    dpi: int = Field(ge=50, le=2400)
    polarity: Literal["white_jet", "black_jet"] = "white_jet"
    mirror_x: bool = False
    mirror_y: bool = False


class SliceJobRequest(BaseModel):
    model_config = _FINITE

    model_id: str
    build_volume: Size3
    transform: Transform
    slice_params: SliceParams

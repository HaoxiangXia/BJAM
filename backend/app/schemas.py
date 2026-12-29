"""V4-compatible requests and V5 layer metadata."""

from __future__ import annotations

from typing import Any, Literal, TypedDict

from pydantic import BaseModel, ConfigDict, Field, model_validator

InfillPattern = Literal[
    "grid",
    "rectilinear",
    "aligned_rectilinear",
    "triangles",
    "tri_hexagon",
    "honeycomb",
    "gyroid",
    "cubic",
    "3d_honeycomb",
    "concentric",
    "cross_hatch",
    "octagram_spiral",
]

_FINITE = ConfigDict(allow_inf_nan=False, extra="ignore", populate_by_name=True)
_PLAN_VALUE = ConfigDict(**_FINITE, frozen=True)


class Vec3(BaseModel):
    model_config = _PLAN_VALUE

    x: float
    y: float
    z: float


class Size3(BaseModel):
    model_config = _PLAN_VALUE

    x: float = Field(gt=0)
    y: float = Field(gt=0)
    z: float = Field(gt=0)


class Scale3(BaseModel):
    """Per-axis local scale before rotation (each axis > 0, default 1.0)."""

    model_config = _PLAN_VALUE

    x: float = Field(default=1.0, gt=0)
    y: float = Field(default=1.0, gt=0)
    z: float = Field(default=1.0, gt=0)


class Shrinkage3(BaseModel):
    """Sintering compensation per world axis (brief-v2 §3.4)."""

    model_config = _PLAN_VALUE

    x: float = Field(default=1.0, ge=0.50, le=2.00)
    y: float = Field(default=1.0, ge=0.50, le=2.00)
    z: float = Field(default=1.0, ge=0.50, le=2.00)


class Transform(BaseModel):
    model_config = _PLAN_VALUE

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

    model_config = ConfigDict(allow_inf_nan=False, extra="forbid", frozen=True)

    layer_height_um: float = Field(ge=20.0, le=500.0)
    dpi: int = Field(ge=50, le=2400)
    wall_thickness_mm: float = Field(default=0.0, ge=0.0, le=50.0)
    top_thickness_mm: float = Field(default=0.0, ge=0.0, le=50.0)
    bottom_thickness_mm: float = Field(default=0.0, ge=0.0, le=50.0)
    infill_density_pct: float = Field(default=100.0, ge=0.0, le=100.0)
    infill_pattern: InfillPattern = Field(default="grid")
    infill_line_width_mm: float = Field(default=0.4, ge=0.05, le=10.0)

    @model_validator(mode="after")
    def _validate_shell_layer_multiples(self) -> "SliceParams":
        layer_mm = self.layer_height_um / 1000.0
        for label, val in (
            ("顶层厚 (top_thickness_mm)", self.top_thickness_mm),
            ("底层厚 (bottom_thickness_mm)", self.bottom_thickness_mm),
        ):
            if val > 0.0:
                ratio = val / layer_mm
                if abs(ratio - round(ratio)) > 1e-6:
                    raise ValueError(
                        f"{label}={val:g} mm 必须是层厚 {layer_mm:g} mm 的整数倍（或为 0）"
                    )
        return self


class SliceJobItem(BaseModel):
    model_config = _PLAN_VALUE

    model_id: str
    transform: Transform

    def canonical(self) -> dict[str, Any]:
        # The legacy scalar has already been expanded into the three scale axes.
        return self.model_dump(exclude={"transform": {"uniform_scale"}})


class LayerMeta(TypedDict):
    index: int
    z_mm: float
    coverage_pct: float
    width_px: int
    height_px: int
    valid_bit_count: int
    row_bytes: int
    sha256: str


class SliceJobRequest(BaseModel):
    model_config = _FINITE

    model_id: str | None = None
    bed_size_mm: Size3
    transform: Transform | None = None
    items: list[SliceJobItem] | None = Field(default=None, min_length=1, max_length=200)
    slice_params: SliceParams

    @model_validator(mode="after")
    def _validate_items_or_single(self) -> "SliceJobRequest":
        if self.items is None and (self.model_id is None or self.transform is None):
            raise ValueError("必须提供 items 或 model_id + transform")
        return self

    def resolved_items(self) -> list[SliceJobItem]:
        if self.items is not None:
            return list(self.items)
        assert self.model_id is not None and self.transform is not None
        return [SliceJobItem(model_id=self.model_id, transform=self.transform)]


class OpenModelRequest(BaseModel):
    model_config = _FINITE

    file_path: str = Field(min_length=1)


class ExportSliceRequest(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False, extra="forbid")

    polarity: Literal["white_jet", "black_jet"] = "white_jet"
    mirror_x: bool = False
    mirror_y: bool = False
    output_path: str | None = None

"""Export completed slice jobs as a production-ready ZIP package.

Bakes display polarity (``white_jet`` / ``black_jet``) and X/Y mirroring
directly into the exported 1-bit PNGs and writes a ``manifest.json`` describing
process parameters, bounds, and binder/coverage statistics.
"""

from __future__ import annotations

import json
import os
import tempfile
import zipfile
from io import BytesIO
from pathlib import Path
from typing import Any

from PIL import Image, ImageChops, ImageOps

from ..config import APP_VERSION
from ..engine.python_slicer import encode_1bit_png
from ..schemas import ExportSliceRequest
from .job_manager import JobRecord
from .loader import ModelRecord


def _bake_layer_png(raw: bytes, polarity: str, mirror_x: bool, mirror_y: bool) -> bytes:
    if polarity == "white_jet" and not mirror_x and not mirror_y:
        return raw
    image = Image.open(BytesIO(raw))
    if image.mode != "1":
        image = image.convert("1", dither=Image.Dither.NONE)
    if mirror_x:
        image = ImageOps.mirror(image)
    if mirror_y:
        image = ImageOps.flip(image)
    if polarity == "black_jet":
        image = ImageChops.invert(image)
    return encode_1bit_png(image)


def export_slice_zip(
    record: JobRecord,
    model: ModelRecord | None,
    req: ExportSliceRequest,
    dest_path: Path,
) -> dict[str, Any]:
    """Write a ``ZIP_STORED`` layer archive + ``manifest.json`` atomically."""
    snapshot = record.snapshot()
    layers_meta = snapshot["layers_meta"]
    spec = record.spec

    coverages = [float(item["coverage_pct"]) for item in layers_meta]
    avg_cov = sum(coverages) / len(coverages) if coverages else 0.0
    max_cov = max(coverages) if coverages else 0.0
    total_jet_volume_cm3 = (
        snapshot["total_valid_bits"] * record.mm_per_px**2 * spec.layer_height_mm / 1000.0
    )
    estimated_binder_ml = total_jet_volume_cm3 * 0.12

    manifest = {
        "schema_version": 1,
        "app_version": APP_VERSION,
        **record.plan.summary(),
        # All counts and digests describe the canonical pre-display jet bits.
        "total_valid_bits": snapshot["total_valid_bits"],
        "raster_digest": snapshot["raster_digest"],
        "job_id": record.job_id,
        "model_id": record.model_id,
        "filename": model.filename if model is not None else None,
        "instance_count": len(record.items_meta) if record.items_meta else 1,
        "items": list(record.items_meta),
        "total_layers": int(record.total_layers),
        "layer_height_mm": float(spec.layer_height_mm),
        "mm_per_px": float(record.mm_per_px),
        "image_width_px": int(record.image_width_px),
        "image_height_px": int(record.image_height_px),
        "bed_size_mm": {
            "x": float(spec.bed_size_mm[0]),
            "y": float(spec.bed_size_mm[1]),
            "z": float(spec.bed_size_mm[2]),
        },
        "transformed_bounds_mm": record.transformed_bounds_mm,
        "display": {
            "polarity": req.polarity,
            "mirror_x": bool(req.mirror_x),
            "mirror_y": bool(req.mirror_y),
        },
        "shell_infill": {
            "wall_thickness_mm": float(spec.wall_thickness_mm),
            "top_thickness_mm": float(spec.top_thickness_mm),
            "bottom_thickness_mm": float(spec.bottom_thickness_mm),
            "infill_density_pct": float(spec.infill_density_pct),
            "infill_pattern": str(spec.infill_pattern),
            "infill_line_width_mm": float(spec.infill_line_width_mm),
        },
        "stats": {
            "avg_coverage_pct": round(avg_cov, 4),
            "max_coverage_pct": round(max_cov, 4),
            "total_jet_volume_cm3": round(total_jet_volume_cm3, 4),
            "estimated_binder_ml": round(estimated_binder_ml, 4),
        },
        "layers_meta": layers_meta,
    }

    dest_path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, tmp_name = tempfile.mkstemp(
        dir=dest_path.parent,
        prefix=f".{dest_path.name}.",
        suffix=".tmp",
    )
    os.close(descriptor)
    tmp_path = Path(tmp_name)
    try:
        with zipfile.ZipFile(tmp_path, mode="w", compression=zipfile.ZIP_STORED) as archive:
            for index in range(record.total_layers):
                raw = record.layer_path(index).read_bytes()
                baked = _bake_layer_png(raw, req.polarity, req.mirror_x, req.mirror_y)
                archive.writestr(f"layers/layer_{index:06d}.png", baked)
            archive.writestr(
                "manifest.json",
                json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8"),
                compress_type=zipfile.ZIP_DEFLATED,
            )
        os.replace(tmp_path, dest_path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise

    return {
        "exported": True,
        "path": str(dest_path),
        "layer_count": int(record.total_layers),
        "bytes": int(dest_path.stat().st_size),
    }

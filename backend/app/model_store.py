"""Model cache: normalised binary STL truth plus metadata."""

from __future__ import annotations

import json
import logging
import os
import re
import secrets
import threading
from dataclasses import dataclass, field
from pathlib import Path

import trimesh

from .config import Settings
from .loaders import ParsedMesh, export_binary_stl

logger = logging.getLogger(__name__)

MODEL_ID_RE = re.compile(r"^mdl_[0-9a-f]{8}$")


@dataclass
class ModelRecord:
    model_id: str
    filename: str
    format: str
    triangle_count: int
    is_watertight: bool
    raw_bounds_mm: dict[str, list[float]]
    warnings: list[str]
    directory: Path
    mesh: trimesh.Trimesh | None = field(default=None, repr=False)

    @property
    def preview_path(self) -> Path:
        return self.directory / "preview.stl"

    @property
    def meta_path(self) -> Path:
        return self.directory / "meta.json"

    def public(self) -> dict:
        return {
            "model_id": self.model_id,
            "filename": self.filename,
            "format": self.format,
            "preview_mesh_url": f"/api/models/{self.model_id}/preview.stl",
            "raw_bounds_mm": self.raw_bounds_mm,
            "triangle_count": self.triangle_count,
            "is_watertight": self.is_watertight,
            "warnings": list(self.warnings),
        }

    def meta_json(self) -> dict:
        return {
            "model_id": self.model_id,
            "filename": self.filename,
            "format": self.format,
            "triangle_count": self.triangle_count,
            "is_watertight": self.is_watertight,
            "raw_bounds_mm": self.raw_bounds_mm,
            "warnings": self.warnings,
        }


class ModelStore:
    def __init__(self, settings: Settings):
        self.settings = settings
        self._lock = threading.RLock()
        self._records: dict[str, ModelRecord] = {}
        self.settings.ensure_dirs()
        self._load_existing()

    def _load_existing(self) -> None:
        for meta_path in sorted(self.settings.models_dir.glob("*/meta.json")):
            try:
                data = json.loads(meta_path.read_text(encoding="utf-8"))
                model_id = str(data["model_id"])
                if not MODEL_ID_RE.match(model_id):
                    continue
                record = ModelRecord(
                    model_id=model_id,
                    filename=str(data["filename"]),
                    format=str(data["format"]),
                    triangle_count=int(data["triangle_count"]),
                    is_watertight=bool(data["is_watertight"]),
                    raw_bounds_mm=dict(data["raw_bounds_mm"]),
                    warnings=list(data.get("warnings", [])),
                    directory=meta_path.parent,
                )
                if (meta_path.parent / "preview.stl").is_file():
                    self._records[model_id] = record
            except Exception:  # noqa: BLE001 - a broken cache entry must not block startup
                logger.warning("忽略损坏的模型缓存：%s", meta_path, exc_info=True)

    def _new_id(self) -> str:
        while True:
            candidate = f"mdl_{secrets.token_hex(4)}"
            if candidate not in self._records:
                return candidate

    def add(self, parsed: ParsedMesh, filename: str) -> ModelRecord:
        with self._lock:
            model_id = self._new_id()
            directory = self.settings.models_dir / model_id
            directory.mkdir(parents=True, exist_ok=False)

        preview_bytes = export_binary_stl(parsed.mesh)
        preview_path = directory / "preview.stl"
        tmp_preview = directory / "preview.stl.tmp"
        tmp_preview.write_bytes(preview_bytes)
        os.replace(tmp_preview, preview_path)

        bounds = parsed.mesh.bounds
        record = ModelRecord(
            model_id=model_id,
            filename=Path(filename or "model").name,
            format=parsed.format,
            triangle_count=parsed.triangle_count,
            is_watertight=bool(parsed.mesh.is_watertight),
            raw_bounds_mm={
                "min": [float(v) for v in bounds[0]],
                "max": [float(v) for v in bounds[1]],
                "size": [float(v) for v in (bounds[1] - bounds[0])],
            },
            warnings=list(parsed.warnings),
            directory=directory,
            mesh=parsed.mesh,
        )
        meta_tmp = directory / "meta.json.tmp"
        meta_tmp.write_text(
            json.dumps(record.meta_json(), ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        os.replace(meta_tmp, record.meta_path)

        with self._lock:
            self._records[model_id] = record
        return record

    def get(self, model_id: str) -> ModelRecord | None:
        if not isinstance(model_id, str) or not MODEL_ID_RE.match(model_id):
            return None
        with self._lock:
            record = self._records.get(model_id)
        if record is None:
            return None
        if record.mesh is None:
            with self._lock:
                if record.mesh is None:
                    record.mesh = self._load_preview(record.preview_path)
        return record

    @staticmethod
    def _load_preview(path: Path) -> trimesh.Trimesh:
        mesh = trimesh.load(str(path), file_type="stl", force="mesh")
        if not isinstance(mesh, trimesh.Trimesh):
            raise RuntimeError("模型缓存预检文件损坏")
        mesh.merge_vertices()
        return mesh

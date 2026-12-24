"""STL / STEP import, normalisation and the persistent GLB model cache.

Contract (brief-v2 §2):
- STL (ASCII/binary) and STEP/STP are parsed once, merged into one ``Trimesh``
  and translated so their AABB centre is the local origin. STEP body ranges
  are kept in GLB metadata so their material sections can be combined.
- The normalised mesh is written to ``backend/.cache/models/<id>/mesh.glb``
  together with ``candidate_faces.json``; both are reused for every later
  open/slice, so CAD parsing never runs twice for the same file.
- Cache key: ``realpath + size + mtime`` fingerprint. A second
  ``POST /api/models/open`` on an unchanged file returns ``cached: true``
  without touching ``cascadio`` / the STL parser.
"""

from __future__ import annotations

import hashlib
import io
import json
import logging
import os
import re
import secrets
import shutil
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
import trimesh

from .lay_on_face import compute_candidate_faces

logger = logging.getLogger(__name__)

STEP_SCALE_TO_MM = 1000.0  # cascadio emits glTF, whose unit is the metre
STEP_LINEAR_DEFLECTION = 0.01
STEP_ANGULAR_DEFLECTION = 0.1
META_SCHEMA_VERSION = 3

MODEL_ID_RE = re.compile(r"^mdl_[0-9a-f]{8}$")
SUFFIX_FORMAT = {".stl": "stl", ".step": "step", ".stp": "stp"}
SUPPORTED_SUFFIXES = frozenset(SUFFIX_FORMAT)


class ModelParseError(Exception):
    """Every user-visible import failure (maps to HTTP 400)."""


def format_for_suffix(suffix: str) -> str | None:
    return SUFFIX_FORMAT.get((suffix or "").lower())


@dataclass
class ParsedMesh:
    mesh: trimesh.Trimesh
    format: str
    warnings: list[str]
    triangle_count: int
    volume_mm3: float = 0.0


def _mesh_volume_mm3(mesh: trimesh.Trimesh) -> float:
    try:
        vol = float(abs(mesh.volume))
    except Exception:  # noqa: BLE001 - non-manifold mesh volume is best-effort
        return 0.0
    return vol if np.isfinite(vol) else 0.0


def _bodies_volume_mm3(bodies: list[trimesh.Trimesh], merged: trimesh.Trimesh) -> float:
    """Compute non-overlapping union volume for multi-body STEP solids when feasible."""
    if len(bodies) <= 1:
        return _mesh_volume_mm3(merged)
    total_faces = sum(len(body.faces) for body in bodies)
    if total_faces <= 50_000 and all(body.is_watertight for body in bodies):
        try:
            union = trimesh.boolean.union(bodies, engine="manifold")
            vol = _mesh_volume_mm3(union)
            if vol > 0.0:
                return vol
        except Exception:  # noqa: BLE001 - fallback to sum of body volumes
            pass
    total = 0.0
    for body in bodies:
        total += _mesh_volume_mm3(body)
    return total if np.isfinite(total) else _mesh_volume_mm3(merged)


@dataclass(frozen=True)
class SourceRef:
    """Identity of the file a cached model was parsed from."""

    path: str
    size: int
    mtime_ns: int

    @classmethod
    def from_path(cls, path: Path) -> "SourceRef":
        stat = path.stat()
        return cls(
            path=str(Path(os.path.realpath(path))),
            size=int(stat.st_size),
            mtime_ns=int(stat.st_mtime_ns),
        )

    @property
    def fingerprint(self) -> str:
        return hashlib.sha256(
            f"{self.path}\0{self.size}\0{self.mtime_ns}".encode("utf-8")
        ).hexdigest()


def _clean_mesh(mesh: trimesh.Trimesh) -> trimesh.Trimesh:
    """Weld duplicated vertices and drop degenerate / duplicate faces."""
    if len(mesh.vertices) == 0 or len(mesh.faces) == 0:
        raise ModelParseError("模型不包含任何三角面片（空网格）")
    if not np.isfinite(mesh.vertices).all():
        raise ModelParseError("模型顶点包含非法数值（NaN/Inf），文件可能已损坏")

    mesh.merge_vertices()
    mesh.update_faces(mesh.nondegenerate_faces())
    if len(mesh.faces) == 0:
        raise ModelParseError("模型所有三角面片均退化，无法切片")
    mesh.update_faces(mesh.unique_faces())
    mesh.remove_unreferenced_vertices()
    mesh.merge_vertices()
    if len(mesh.faces) == 0:
        raise ModelParseError("模型所有三角面片均退化，无法切片")
    return mesh


def _normalise(mesh: trimesh.Trimesh) -> trimesh.Trimesh:
    """Move the AABB centre to the local origin and match GLB vertex precision."""
    size = np.ptp(mesh.bounds, axis=0)
    if not np.isfinite(size).all():
        raise ModelParseError("模型包围盒包含非法数值")
    if np.any(size < 1e-9):
        raise ModelParseError("模型包围盒至少有一个轴尺寸为 0，无法作为实体切片")
    mesh.apply_translation(-mesh.bounds.mean(axis=0))
    mesh.vertices = np.asarray(mesh.vertices, dtype=np.float32)
    return mesh


def _warnings_for(mesh: trimesh.Trimesh) -> list[str]:
    warnings: list[str] = []
    if not mesh.is_watertight:
        warnings.append(
            "网格非封闭（存在开放边界），已按三角形截面处理；切片轮廓可能出现缺口。"
        )
    return warnings


def load_stl(path: Path) -> ParsedMesh:
    try:
        loaded = trimesh.load(str(path), file_type="stl", force="mesh")
    except Exception as exc:  # trimesh raises a wide range of parser errors
        raise ModelParseError(f"STL 文件解析失败：{exc}") from exc
    if not isinstance(loaded, trimesh.Trimesh):
        raise ModelParseError("STL 文件解析失败：未能得到三角网格")
    mesh = _normalise(_clean_mesh(loaded))
    return ParsedMesh(
        mesh=mesh,
        format="stl",
        warnings=_warnings_for(mesh),
        triangle_count=int(len(mesh.faces)),
        volume_mm3=_mesh_volume_mm3(mesh),
    )


def _step_bodies(part: trimesh.Trimesh) -> list[trimesh.Trimesh]:
    """Keep outward shells separate and attach inward shells to their containing solid."""
    shells = part.split(only_watertight=False, repair=False)
    if len(shells) <= 1 or any(
        not shell.is_watertight or not shell.is_winding_consistent for shell in shells
    ):
        return [part]

    solids = sorted((shell for shell in shells if shell.volume > 0), key=lambda shell: shell.volume)
    if len(solids) <= 1:
        return [part]
    groups = [[solid] for solid in solids]
    for cavity in (shell for shell in shells if shell.volume <= 0):
        for solid, group in zip(solids, groups):
            if (
                np.all(solid.bounds[0] <= cavity.bounds[0])
                and np.all(solid.bounds[1] >= cavity.bounds[1])
                and solid.contains(cavity.vertices[:1])[0]
            ):
                group.append(cavity)
                break
        else:
            return [part]
    return [trimesh.util.concatenate(group) for group in groups]


def load_step(
    path: Path,
    linear_deflection: float = STEP_LINEAR_DEFLECTION,
    angular_deflection: float = STEP_ANGULAR_DEFLECTION,
) -> ParsedMesh:
    try:
        import cascadio
    except ImportError as exc:  # pragma: no cover - installation guard
        raise ModelParseError(
            "STEP/STP 解析组件 cascadio 不可用，请在后端环境安装 cascadio。"
        ) from exc

    try:
        data = path.read_bytes()
        glb = cascadio.load(
            data,
            file_type="step",
            tol_linear=float(linear_deflection),
            tol_angular=float(angular_deflection),
            merge_primitives=True,
            use_parallel=True,
        )
    except Exception as exc:
        raise ModelParseError(f"STEP/STP 文件解析失败：{exc}") from exc
    if not glb:
        raise ModelParseError("STEP/STP 文件解析失败：OpenCASCADE 未返回网格数据")

    try:
        scene = trimesh.load(io.BytesIO(glb), file_type="glb", process=False)
        if isinstance(scene, trimesh.Scene):
            parts = [part for part in scene.dump() if isinstance(part, trimesh.Trimesh)]
        elif isinstance(scene, trimesh.Trimesh):
            parts = [scene]
        else:
            raise ModelParseError("STEP/STP 网格转换失败：无法构建三角网格")
        if not parts:
            raise ModelParseError("STEP/STP 文件不含任何实体几何")

        bodies = []
        for part in parts:
            part.apply_scale(STEP_SCALE_TO_MM)
            bodies.extend(_step_bodies(_clean_mesh(part)))
        mesh = _normalise(trimesh.util.concatenate(bodies))
        if len(bodies) > 1:
            mesh.metadata["bjam_body_face_ends"] = np.cumsum(
                [len(body.faces) for body in bodies]
            ).tolist()
    except ModelParseError:
        raise
    except Exception as exc:
        raise ModelParseError(f"STEP/STP 网格转换失败：{exc}") from exc

    return ParsedMesh(
        mesh=mesh,
        format="step",
        warnings=_warnings_for(mesh),
        triangle_count=int(len(mesh.faces)),
        volume_mm3=_bodies_volume_mm3(bodies, mesh),
    )


def parse_model(
    path: Path,
    suffix: str,
    linear_deflection: float = STEP_LINEAR_DEFLECTION,
    angular_deflection: float = STEP_ANGULAR_DEFLECTION,
) -> ParsedMesh:
    """Parse one local CAD file into the normalised truth mesh."""
    suffix = (suffix or "").lower()
    if suffix == ".stl":
        return load_stl(path)
    if suffix in {".step", ".stp"}:
        parsed = load_step(path, linear_deflection, angular_deflection)
        parsed.format = SUFFIX_FORMAT[suffix]
        return parsed
    raise ModelParseError(
        f"不支持的文件格式：{suffix or '未知'}（仅支持 .stl / .step / .stp）"
    )


def export_glb(mesh: trimesh.Trimesh) -> bytes:
    """Normalised mesh as a binary glTF buffer (Z-Up, millimetres)."""
    return trimesh.exchange.gltf.export_glb(mesh)


@dataclass
class ModelRecord:
    model_id: str
    filename: str
    format: str
    triangle_count: int
    is_watertight: bool
    raw_extents_mm: list[float]
    warnings: list[str]
    directory: Path
    candidate_faces: list[dict[str, Any]]
    volume_mm3: float = 0.0
    _volume_missing: bool = False
    source: SourceRef | None = None
    _mesh: trimesh.Trimesh | None = field(default=None, repr=False)
    _mesh_lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    @property
    def glb_path(self) -> Path:
        return self.directory / "mesh.glb"

    @property
    def candidate_faces_path(self) -> Path:
        return self.directory / "candidate_faces.json"

    @property
    def meta_path(self) -> Path:
        return self.directory / "meta.json"

    @property
    def preview_mesh_url(self) -> str:
        return f"/api/models/{self.model_id}/mesh.glb"

    def is_available(self) -> bool:
        return (
            MODEL_ID_RE.match(self.model_id) is not None
            and self.glb_path.is_file()
            and self.candidate_faces_path.is_file()
        )

    @property
    def mesh(self) -> trimesh.Trimesh:
        """Lazily load the cached GLB; CAD files are never parsed here."""
        with self._mesh_lock:
            if self._mesh is None:
                loaded = trimesh.load(
                    str(self.glb_path), file_type="glb", force="mesh", process=False
                )
                if not isinstance(loaded, trimesh.Trimesh):
                    raise RuntimeError("模型 GLB 缓存损坏")
                self._mesh = loaded
            return self._mesh

    def ensure_volume(self) -> float:
        """Lazily backfill volume_mm3 for legacy cached meta.json entries."""
        if not self._volume_missing:
            return self.volume_mm3
        try:
            self.volume_mm3 = _mesh_volume_mm3(self.mesh)
        except Exception:  # noqa: BLE001 - keep model readable even if volume fails
            logger.warning("历史缓存模型体积补算失败：%s", self.model_id, exc_info=True)
            self._volume_missing = False
            return self.volume_mm3
        self._volume_missing = False
        try:
            tmp_meta = self.meta_path.with_name(self.meta_path.name + ".tmp")
            tmp_meta.write_text(
                json.dumps(self.meta_json(), ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            os.replace(tmp_meta, self.meta_path)
        except OSError:
            logger.debug("回写缓存 meta.json 失败：%s", self.meta_path, exc_info=True)
        return self.volume_mm3

    def public(self, cached: bool) -> dict[str, Any]:
        self.ensure_volume()
        return {
            "model_id": self.model_id,
            "filename": self.filename,
            "format": self.format,
            "preview_mesh_url": self.preview_mesh_url,
            "raw_extents_mm": list(self.raw_extents_mm),
            "triangle_count": int(self.triangle_count),
            "is_watertight": bool(self.is_watertight),
            "cached": bool(cached),
            "candidate_faces": self.candidate_faces,
            "warnings": list(self.warnings),
            "volume_mm3": round(float(self.volume_mm3), 3),
        }

    def meta_json(self) -> dict[str, Any]:
        return {
            "schema_version": META_SCHEMA_VERSION,
            "model_id": self.model_id,
            "filename": self.filename,
            "format": self.format,
            "triangle_count": self.triangle_count,
            "is_watertight": self.is_watertight,
            "raw_extents_mm": self.raw_extents_mm,
            "volume_mm3": round(float(self.volume_mm3), 3),
            "warnings": self.warnings,
            "fingerprint": self.source.fingerprint if self.source else None,
            "source": (
                {
                    "path": self.source.path,
                    "size": self.source.size,
                    "mtime_ns": self.source.mtime_ns,
                }
                if self.source
                else None
            ),
        }


class ModelStore:
    """Model registry whose on-disk state is the source of truth."""

    def __init__(self, settings):
        self.settings = settings
        self._lock = threading.RLock()
        self._import_lock = threading.Lock()
        self._records: dict[str, ModelRecord] = {}
        self._fingerprints: dict[str, str] = {}
        self.settings.ensure_dirs()
        self._load_index()

    # -- index -----------------------------------------------------------
    def _load_index(self) -> None:
        for meta_path in sorted(self.settings.models_dir.glob("*/meta.json")):
            try:
                record = self._record_from_meta(meta_path)
            except Exception:  # noqa: BLE001 - a broken entry must not block startup
                logger.warning("忽略损坏的模型缓存：%s", meta_path, exc_info=True)
                continue
            if record is None:
                continue
            self._records[record.model_id] = record
            if record.source and record.source.fingerprint not in self._fingerprints:
                self._fingerprints[record.source.fingerprint] = record.model_id

    def _record_from_meta(self, meta_path: Path) -> ModelRecord | None:
        data = json.loads(meta_path.read_text(encoding="utf-8"))
        schema_version = int(data.get("schema_version", 0))
        if schema_version not in {2, META_SCHEMA_VERSION}:
            return None
        model_id = str(data.get("model_id", ""))
        if MODEL_ID_RE.match(model_id) is None:
            return None
        format_name = str(data.get("format", ""))
        if format_name not in {"stl", "step", "stp"}:
            return None
        extents = [float(v) for v in data.get("raw_extents_mm", [])]
        if len(extents) != 3 or not all(np.isfinite(extents)):
            return None
        directory = meta_path.parent
        candidate_path = directory / "candidate_faces.json"
        if not (directory / "mesh.glb").is_file() or not candidate_path.is_file():
            return None
        candidate_faces = json.loads(candidate_path.read_text(encoding="utf-8"))
        if not isinstance(candidate_faces, list):
            return None
        source_data = data.get("source")
        source = None
        if schema_version == META_SCHEMA_VERSION and isinstance(source_data, dict):
            source = SourceRef(
                path=str(source_data["path"]),
                size=int(source_data["size"]),
                mtime_ns=int(source_data["mtime_ns"]),
            )
        return ModelRecord(
            model_id=model_id,
            filename=str(data.get("filename", "model")),
            format=format_name,
            triangle_count=int(data.get("triangle_count", 0)),
            is_watertight=bool(data.get("is_watertight", False)),
            raw_extents_mm=extents,
            warnings=list(data.get("warnings", [])),
            directory=directory,
            candidate_faces=candidate_faces,
            volume_mm3=float(data.get("volume_mm3", 0.0)),
            _volume_missing="volume_mm3" not in data,
            source=source,
        )

    # -- lookups ---------------------------------------------------------
    def get(self, model_id: str) -> ModelRecord | None:
        if not isinstance(model_id, str) or MODEL_ID_RE.match(model_id) is None:
            return None
        with self._lock:
            record = self._records.get(model_id)
        if record is None or not record.is_available():
            return None
        return record

    def _cached_by_fingerprint(self, fingerprint: str) -> ModelRecord | None:
        with self._lock:
            model_id = self._fingerprints.get(fingerprint)
            if model_id is None:
                return None
            record = self._records.get(model_id)
        if record is not None and record.is_available():
            return record
        if model_id is not None:
            with self._lock:
                self._fingerprints.pop(fingerprint, None)
                self._records.pop(model_id, None)
        return None

    # -- imports ---------------------------------------------------------
    def open_path(self, path: Path) -> tuple[ModelRecord, bool]:
        """Open a local CAD file; second call on the same bytes is cache-only."""
        resolved = Path(os.path.realpath(path))
        suffix = resolved.suffix.lower()
        source = SourceRef.from_path(resolved)
        cached = self._cached_by_fingerprint(source.fingerprint)
        if cached is not None:
            cached.ensure_volume()
            return cached, True

        # Serialise the parse so two simultaneous opens of the same file
        # cannot both run OpenCASCADE and create duplicate model ids.
        with self._import_lock:
            cached = self._cached_by_fingerprint(source.fingerprint)
            if cached is not None:
                cached.ensure_volume()
                return cached, True
            parsed = parse_model(resolved, suffix)
            record = self._store(parsed, resolved.name, source)
            return record, False

    def add_uploaded(self, parsed: ParsedMesh, filename: str) -> ModelRecord:
        """Browser uploads are never path-cached (their temp path is unique)."""
        return self._store(parsed, filename, source=None)

    def _new_id(self) -> str:
        with self._lock:
            while True:
                candidate = f"mdl_{secrets.token_hex(4)}"
                if candidate not in self._records and not (
                    self.settings.models_dir / candidate
                ).exists():
                    return candidate

    def _store(
        self,
        parsed: ParsedMesh,
        filename: str,
        source: SourceRef | None,
    ) -> ModelRecord:
        clean_name = Path(str(filename or "model").replace("\\", "/")).name or "model"
        extents = [float(v) for v in np.ptp(parsed.mesh.bounds, axis=0)]
        try:
            candidate_faces = compute_candidate_faces(parsed.mesh)
        except Exception as exc:  # noqa: BLE001 - no faces is still a usable model
            logger.warning("候选面提取失败：%s", exc, exc_info=True)
            candidate_faces = []
        try:
            glb_bytes = export_glb(parsed.mesh)
        except Exception as exc:
            raise ModelParseError(f"GLB 预览缓存生成失败：{exc}") from exc

        with self._lock:
            model_id = self._new_id()
            directory = self.settings.models_dir / model_id
            directory.mkdir(parents=True, exist_ok=False)
        try:
            _write_atomic(directory / "mesh.glb", glb_bytes)
            _write_atomic(
                directory / "candidate_faces.json",
                json.dumps(candidate_faces, ensure_ascii=False).encode("utf-8"),
            )
            record = ModelRecord(
                model_id=model_id,
                filename=clean_name,
                format=parsed.format,
                triangle_count=int(parsed.triangle_count),
                is_watertight=bool(parsed.mesh.is_watertight),
                raw_extents_mm=extents,
                warnings=list(parsed.warnings),
                directory=directory,
                candidate_faces=candidate_faces,
                volume_mm3=float(parsed.volume_mm3),
                source=source,
                _mesh=parsed.mesh,
            )
            _write_atomic(
                record.meta_path,
                json.dumps(record.meta_json(), ensure_ascii=False, indent=2).encode(
                    "utf-8"
                ),
            )
        except Exception:
            shutil.rmtree(directory, ignore_errors=True)
            raise

        with self._lock:
            self._records[model_id] = record
            if source is not None:
                self._fingerprints[source.fingerprint] = model_id
        logger.info(
            "模型已缓存 id=%s faces=%d format=%s cached=%s candidates=%d",
            model_id,
            record.triangle_count,
            record.format,
            source is not None,
            len(candidate_faces),
        )
        return record


def _write_atomic(path: Path, data: bytes) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_bytes(data)
    os.replace(tmp, path)

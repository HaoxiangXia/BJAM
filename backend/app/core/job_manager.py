"""Asynchronous slice jobs: queueing, streaming progress, cancellation."""

from __future__ import annotations

import logging
import re
import secrets
import shutil
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
import trimesh

from ..config import Settings
from ..engine.base import SliceSpec, SlicerEngine
from ..engine.infill import clean_ceil_layers
from ..engine.rust_slicer import create_slicer_engine
from ..schemas import SliceJobRequest
from .loader import ModelRecord
from .transform import (
    TransformSpec,
    image_size,
    overflow_mm,
    total_layers,
    transformed_bounds,
)

logger = logging.getLogger(__name__)

JOB_ID_RE = re.compile(r"^job_[0-9a-f]{8}$")


class SliceValidationError(Exception):
    def __init__(self, status_code: int, detail: Any):
        super().__init__(str(detail))
        self.status_code = status_code
        self.detail = detail


@dataclass
class JobRecord:
    job_id: str
    model_id: str
    job_dir: Path
    total_layers: int
    image_width_px: int
    image_height_px: int
    mm_per_px: float
    transformed_bounds_mm: dict[str, list[float]]
    spec: SliceSpec
    items_meta: list[dict[str, Any]] = field(default_factory=list)
    status: str = "queued"
    completed_layers: int = 0
    error: str | None = None
    layers_meta: list[dict[str, Any]] = field(default_factory=list)
    cancel_event: threading.Event = field(default_factory=threading.Event)
    lock: threading.Lock = field(default_factory=threading.Lock)
    future: Future | None = None
    read_leases: int = 0
    read_condition: threading.Condition = field(
        default_factory=threading.Condition, repr=False
    )

    @property
    def layers_dir(self) -> Path:
        return self.job_dir / "layers"

    def layer_path(self, index: int) -> Path:
        return self.layers_dir / f"layer_{index:06d}.png"

    def mark_running(self) -> None:
        with self.lock:
            if self.status == "queued":
                self.status = "running"

    def add_layer(self, meta: dict[str, Any]) -> None:
        with self.lock:
            self.layers_meta.append(meta)
            self.completed_layers += 1

    def mark_cancelled(self) -> None:
        with self.lock:
            self.status = "cancelled"

    def mark_completed(self) -> None:
        with self.lock:
            if self.cancel_event.is_set():
                self.status = "cancelled"
            else:
                self.status = "completed"

    def mark_failed(self, message: str) -> None:
        with self.lock:
            if self.cancel_event.is_set():
                self.status = "cancelled"
            else:
                self.status = "failed"
                self.error = message

    def snapshot(self) -> dict[str, Any]:
        with self.lock:
            progress = (
                self.completed_layers / self.total_layers if self.total_layers else 0.0
            )
            if self.status == "completed":
                progress = 1.0
            # brief-v2 §3.5: only completed jobs carry layers_meta; polling a
            # queued/running/cancelled/failed job must not copy/sort the list.
            layers_meta = (
                sorted(
                    (dict(item) for item in self.layers_meta),
                    key=lambda item: item["index"],
                )
                if self.status == "completed"
                else []
            )
            return {
                "job_id": self.job_id,
                "model_id": self.model_id,
                "status": self.status,
                "progress": float(min(1.0, max(0.0, progress))),
                "completed_layers": int(self.completed_layers),
                "total_layers": int(self.total_layers),
                "image_width_px": int(self.image_width_px),
                "image_height_px": int(self.image_height_px),
                "mm_per_px": float(self.mm_per_px),
                "transformed_bounds_mm": self.transformed_bounds_mm,
                "error": self.error,
                "layers_meta": layers_meta,
            }


class JobManager:
    def __init__(self, settings: Settings, engine: SlicerEngine | None = None):
        self.settings = settings
        self.engine: SlicerEngine = engine or create_slicer_engine(settings.slicer_engine)
        self._lock = threading.RLock()
        self._records: dict[str, JobRecord] = {}
        self._pool = ThreadPoolExecutor(
            max_workers=max(1, settings.slice_workers),
            thread_name_prefix="bjam-slice",
        )
        self.settings.ensure_dirs()

    def _new_id(self) -> str:
        with self._lock:
            while True:
                candidate = f"job_{secrets.token_hex(4)}"
                if candidate not in self._records and not (
                    self.settings.jobs_dir / candidate
                ).exists():
                    return candidate

    def _serialize_items_meta(
        self, resolved: list[tuple[ModelRecord, TransformSpec]]
    ) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = []
        for idx, (model, tr) in enumerate(resolved):
            items.append(
                {
                    "index": idx,
                    "model_id": model.model_id,
                    "filename": model.filename,
                    "transform": {
                        "position_mm": {"x": tr.position_mm[0], "y": tr.position_mm[1], "z": tr.position_mm[2]},
                        "rotation_deg": {"x": tr.rotation_deg[0], "y": tr.rotation_deg[1], "z": tr.rotation_deg[2]},
                        "scale": {"x": tr.scale[0], "y": tr.scale[1], "z": tr.scale[2]},
                        "shrinkage": {"x": tr.shrinkage[0], "y": tr.shrinkage[1], "z": tr.shrinkage[2]},
                    },
                }
            )
        return items

    def _build_job_record(
        self,
        primary_model_id: str,
        bounds: dict[str, list[float]],
        bed: dict[str, float],
        request: SliceJobRequest,
        items_meta: list[dict[str, Any]] | None = None,
    ) -> JobRecord:
        z_max_mm = float(bounds["max"][2])
        layer_height_mm = float(request.slice_params.layer_height_um) / 1000.0
        try:
            total = total_layers(z_max_mm, layer_height_mm)
            mm_per_px, width_px, height_px = image_size(bed, request.slice_params.dpi)
        except OverflowError as exc:
            raise SliceValidationError(422, "切片层数或画布尺寸超出保护上限。") from exc
        if total > self.settings.max_job_layers:
            raise SliceValidationError(
                422, f"切片层数 {total} 超出单任务上限 {self.settings.max_job_layers}，请增大层厚。"
            )
        if (
            width_px > self.settings.max_image_dim
            or height_px > self.settings.max_image_dim
            or width_px * height_px > self.settings.max_image_pixels
        ):
            raise SliceValidationError(
                422,
                {
                    "message": (
                        f"切片画布 {width_px}×{height_px} px 超出后端保护上限 "
                        f"（单边 {self.settings.max_image_dim} px / "
                        f"总计 {self.settings.max_image_pixels} px），"
                        "请降低 DPI 或打印缸尺寸。"
                    ),
                    "image_width_px": width_px,
                    "image_height_px": height_px,
                },
            )
        if request.slice_params.infill_density_pct < 100.0:
            top_layers = clean_ceil_layers(
                float(request.slice_params.top_thickness_mm), layer_height_mm
            )
            bottom_layers = clean_ceil_layers(
                float(request.slice_params.bottom_thickness_mm), layer_height_mm
            )
            crop_w = max(1, min(width_px, int(np.ceil(float(bounds["size"][0]) / mm_per_px))))
            crop_h = max(1, min(height_px, int(np.ceil(float(bounds["size"][1]) / mm_per_px))))
            est_layer_bytes = crop_h * ((crop_w + 7) // 8)
            est_window_layers = min(total, top_layers + bottom_layers + 64)
            est_window_bytes = est_layer_bytes * est_window_layers
            if est_window_bytes > self.settings.max_window_cache_bytes:
                limit_mb = self.settings.max_window_cache_bytes / (1024 * 1024)
                est_mb = est_window_bytes / (1024 * 1024)
                raise SliceValidationError(
                    422,
                    (
                        f"壳体跨层窗口预计占用内存 {est_mb:.0f} MB，超过保护上限 {limit_mb:.0f} MB；"
                        "请减小顶/底壳厚度、增大层厚或降低 DPI。"
                    ),
                )

        with self._lock:
            job_id = self._new_id()
            job_dir = self.settings.jobs_dir / job_id
            layers_dir = job_dir / "layers"
            layers_dir.mkdir(parents=True, exist_ok=False)
        cancel_event = threading.Event()
        spec = SliceSpec(
            bed_size_mm=(float(bed["x"]), float(bed["y"]), float(bed["z"])),
            layer_height_mm=layer_height_mm,
            total_layers=total,
            z_max_mm=z_max_mm,
            image_width_px=width_px,
            image_height_px=height_px,
            mm_per_px=mm_per_px,
            output_dir=layers_dir,
            cancel_event=cancel_event,
            wall_thickness_mm=float(request.slice_params.wall_thickness_mm),
            top_thickness_mm=float(request.slice_params.top_thickness_mm),
            bottom_thickness_mm=float(request.slice_params.bottom_thickness_mm),
            infill_density_pct=float(request.slice_params.infill_density_pct),
            infill_pattern=str(request.slice_params.infill_pattern),
            infill_line_width_mm=float(request.slice_params.infill_line_width_mm),
        )
        return JobRecord(
            job_id=job_id,
            model_id=primary_model_id,
            job_dir=job_dir,
            total_layers=total,
            image_width_px=width_px,
            image_height_px=height_px,
            mm_per_px=mm_per_px,
            transformed_bounds_mm=bounds,
            spec=spec,
            items_meta=list(items_meta or []),
            cancel_event=cancel_event,
        )

    def prepare(self, model: ModelRecord, request: SliceJobRequest) -> JobRecord:
        try:
            vertices = np.asarray(model.mesh.vertices, dtype=np.float64)
        except Exception as exc:  # noqa: BLE001 - cache file may be gone
            raise SliceValidationError(404, f"模型缓存不可用：{exc}") from exc

        transform = TransformSpec.from_payload(request.transform)
        matrix = transform.matrix()
        bounds = transformed_bounds(vertices, matrix)
        if not all(
            np.isfinite(value)
            for axis in ("min", "max", "size")
            for value in bounds[axis]
        ):
            raise SliceValidationError(
                422, "变换参数导致模型包围盒数值溢出，请缩小缩放或收缩补偿倍率"
            )

        bed = request.bed_size_mm.model_dump()
        overflow = overflow_mm(
            bounds, bed, tolerance=self.settings.bounds_tolerance_mm
        )
        if any(value > 0.0 for value in overflow.values()):
            raise SliceValidationError(
                400,
                {"code": "out_of_bounds", "overflow_mm": overflow},
            )
        return self._build_job_record(
            model.model_id,
            bounds,
            bed,
            request,
            items_meta=self._serialize_items_meta([(model, transform)]),
        )

    def prepare_batch(
        self,
        resolved: list[tuple[ModelRecord, TransformSpec]],
        request: SliceJobRequest,
    ) -> tuple[JobRecord, trimesh.Trimesh, TransformSpec]:
        if not resolved:
            raise SliceValidationError(422, "切片任务至少需要一个模型实例")
        if len(resolved) == 1:
            model, transform = resolved[0]
            try:
                vertices = np.asarray(model.mesh.vertices, dtype=np.float64)
            except Exception as exc:  # noqa: BLE001
                raise SliceValidationError(404, f"模型缓存不可用：{exc}") from exc
            bounds = transformed_bounds(vertices, transform.matrix())
            if not all(
                np.isfinite(value)
                for axis in ("min", "max", "size")
                for value in bounds[axis]
            ):
                raise SliceValidationError(
                    422, "变换参数导致模型包围盒数值溢出，请缩小缩放或收缩补偿倍率"
                )
            bed = request.bed_size_mm.model_dump()
            overflow = overflow_mm(
                bounds, bed, tolerance=self.settings.bounds_tolerance_mm
            )
            if any(value > 0.0 for value in overflow.values()):
                raise SliceValidationError(
                    400,
                    {"code": "out_of_bounds", "overflow_mm": overflow},
                )
            record = self._build_job_record(
                model.model_id,
                bounds,
                bed,
                request,
                items_meta=self._serialize_items_meta(resolved),
            )
            return record, model.mesh, transform

        bed = request.bed_size_mm.model_dump()
        max_overflow = {"x": 0.0, "y": 0.0, "z": 0.0}
        union_min = np.array([np.inf, np.inf, np.inf], dtype=np.float64)
        union_max = np.array([-np.inf, -np.inf, -np.inf], dtype=np.float64)
        world_meshes: list[trimesh.Trimesh] = []
        body_ends: list[int] = []
        body_instance_z_maxes: list[float] = []
        face_offset = 0

        for model, transform in resolved:
            try:
                src_mesh = model.mesh
                vertices = np.asarray(src_mesh.vertices, dtype=np.float64)
            except Exception as exc:  # noqa: BLE001
                raise SliceValidationError(404, f"模型缓存不可用：{exc}") from exc
            world_verts = vertices @ transform.matrix()[:3, :3].T + transform.matrix()[:3, 3]
            if not np.isfinite(world_verts).all():
                raise SliceValidationError(
                    422, "变换参数导致模型包围盒数值溢出，请缩小缩放或收缩补偿倍率"
                )
            item_min = world_verts.min(axis=0)
            item_max = world_verts.max(axis=0)
            item_bounds = {
                "min": [float(v) for v in item_min],
                "max": [float(v) for v in item_max],
                "size": [float(v) for v in (item_max - item_min)],
            }
            ov = overflow_mm(
                item_bounds, bed, tolerance=self.settings.bounds_tolerance_mm
            )
            for axis in ("x", "y", "z"):
                if ov[axis] > max_overflow[axis]:
                    max_overflow[axis] = ov[axis]
            union_min = np.minimum(union_min, item_min)
            union_max = np.maximum(union_max, item_max)

            item_mesh = trimesh.Trimesh(
                vertices=world_verts,
                faces=np.asarray(src_mesh.faces, dtype=np.int64).copy(),
                process=False,
            )
            world_meshes.append(item_mesh)
            if sub_ends := src_mesh.metadata.get("bjam_body_face_ends"):
                for end in sub_ends:
                    body_ends.append(face_offset + int(end))
                    body_instance_z_maxes.append(float(item_max[2]))
            else:
                body_ends.append(face_offset + int(len(item_mesh.faces)))
                body_instance_z_maxes.append(float(item_max[2]))
            face_offset += int(len(item_mesh.faces))

        if any(value > 0.0 for value in max_overflow.values()):
            raise SliceValidationError(
                400,
                {"code": "out_of_bounds", "overflow_mm": max_overflow},
            )

        combined_bounds = {
            "min": [float(v) for v in union_min],
            "max": [float(v) for v in union_max],
            "size": [float(v) for v in (union_max - union_min)],
        }
        combined_mesh = trimesh.util.concatenate(world_meshes)
        combined_mesh.metadata["bjam_body_face_ends"] = body_ends
        combined_mesh.metadata["bjam_body_instance_z_maxes"] = body_instance_z_maxes
        record = self._build_job_record(
            resolved[0][0].model_id,
            combined_bounds,
            bed,
            request,
            items_meta=self._serialize_items_meta(resolved),
        )
        return record, combined_mesh, TransformSpec()

    def submit(
        self,
        record: JobRecord,
        mesh: trimesh.Trimesh,
        transform: TransformSpec,
    ) -> None:
        with self._lock:
            record.future = self._pool.submit(self._run, record, mesh, transform)
            self._records[record.job_id] = record

    def _run(
        self,
        record: JobRecord,
        mesh: trimesh.Trimesh,
        transform: TransformSpec,
    ) -> None:
        record.mark_running()
        started = time.monotonic()
        output_bytes = 0
        try:
            for layer in self.engine.slice(mesh, transform, record.spec):
                output_bytes += layer.png_path.stat().st_size
                if output_bytes > self.settings.max_job_disk_bytes:
                    raise RuntimeError("切片输出超出单任务磁盘上限，请降低 DPI 或增大层厚。")
                record.add_layer(
                    {
                        "index": int(layer.index),
                        "z_mm": round(float(layer.z_mm), 6),
                        "coverage_pct": round(float(layer.coverage_pct), 2),
                    }
                )
            if record.cancel_event.is_set():
                record.mark_cancelled()
            elif record.completed_layers != record.total_layers:
                raise RuntimeError(
                    f"层数不完整：已生成 {record.completed_layers}/{record.total_layers}"
                )
            else:
                record.mark_completed()
                logger.info(
                    "切片任务完成 job=%s layers=%d elapsed=%.2fs",
                    record.job_id,
                    record.total_layers,
                    time.monotonic() - started,
                )
        except Exception as exc:  # noqa: BLE001 - report as failed, never crash the pool
            self._remove_output(record)
            logger.exception("切片任务失败 job=%s", record.job_id)
            record.mark_failed(f"切片失败：{exc}")

    def get(self, job_id: str) -> JobRecord | None:
        if not isinstance(job_id, str) or JOB_ID_RE.match(job_id) is None:
            return None
        with self._lock:
            return self._records.get(job_id)

    def read_layer(self, job_id: str, index: int) -> bytes | None:
        with self.read_lease(job_id) as record:
            if not 0 <= index < record.total_layers:
                raise SliceValidationError(404, "层号越界")
            try:
                return record.layer_path(index).read_bytes()
            except FileNotFoundError:
                return None

    @contextmanager
    def read_lease(self, job_id: str):
        """Keep a completed job's layer directory alive for one reader.

        Deletion removes the record from the visible registry first, so no new
        lease can start after deletion begins. The directory is removed only
        after every lease acquired before that point has released it.
        """
        with self._lock:
            if not isinstance(job_id, str) or JOB_ID_RE.match(job_id) is None:
                raise SliceValidationError(404, "切片任务不存在")
            record = self._records.get(job_id)
            if record is None:
                raise SliceValidationError(404, "切片任务不存在")
            with record.read_condition:
                record.read_leases += 1
        try:
            yield record
        finally:
            with record.read_condition:
                record.read_leases -= 1
                if record.read_leases == 0:
                    record.read_condition.notify_all()

    def _remove_output(self, record: JobRecord) -> None:
        with record.read_condition:
            while record.read_leases:
                record.read_condition.wait()
        with self._lock:
            shutil.rmtree(record.job_dir, ignore_errors=True)

    def delete(self, job_id: str) -> bool:
        with self._lock:
            record = self._records.pop(job_id, None)
        if record is None:
            return False
        record.cancel_event.set()
        with record.lock:
            if record.status in {"queued", "running"}:
                record.status = "cancelled"
        future = record.future
        if future is not None:
            future.cancel()
            future.add_done_callback(lambda _: self._remove_output(record))
        else:
            self._remove_output(record)
        return True

    def shutdown(self) -> None:
        with self._lock:
            job_ids = list(self._records)
        for job_id in job_ids:
            self.delete(job_id)
        self._pool.shutdown(wait=True, cancel_futures=True)

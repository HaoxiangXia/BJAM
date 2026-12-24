"""Asynchronous slice jobs: queueing, streaming progress, cancellation."""

from __future__ import annotations

import logging
import re
import secrets
import shutil
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
import trimesh

from ..config import Settings
from ..engine.base import SliceSpec, SlicerEngine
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
    status: str = "queued"
    completed_layers: int = 0
    error: str | None = None
    layers_meta: list[dict[str, Any]] = field(default_factory=list)
    cancel_event: threading.Event = field(default_factory=threading.Event)
    lock: threading.Lock = field(default_factory=threading.Lock)
    future: Future | None = None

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
            model_id=model.model_id,
            job_dir=job_dir,
            total_layers=total,
            image_width_px=width_px,
            image_height_px=height_px,
            mm_per_px=mm_per_px,
            transformed_bounds_mm=bounds,
            spec=spec,
            cancel_event=cancel_event,
        )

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
        with self._lock:
            record = self.get(job_id)
            if record is None:
                raise SliceValidationError(404, "切片任务不存在")
            if not 0 <= index < record.total_layers:
                raise SliceValidationError(404, "层号越界")
            try:
                return record.layer_path(index).read_bytes()
            except FileNotFoundError:
                return None

    def _remove_output(self, record: JobRecord) -> None:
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
        return True

    def shutdown(self) -> None:
        with self._lock:
            job_ids = list(self._records)
        for job_id in job_ids:
            self.delete(job_id)
        self._pool.shutdown(wait=True, cancel_futures=True)

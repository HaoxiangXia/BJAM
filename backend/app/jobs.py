"""Asynchronous slice jobs: queueing, streaming, progress, cancellation."""

from __future__ import annotations

import logging
import re
import secrets
import shutil
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor, wait
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
import trimesh
from PIL import Image

from .config import Settings
from .geometry import (
    apply_matrix,
    image_size,
    layer_count,
    overflow_details,
    transform_matrix,
    transformed_bounds,
)
from .model_store import ModelRecord
from .schemas import SliceJobRequest, SliceParams
from .slicing import (
    MAX_PENDING_SAVES,
    RasterSpec,
    blank_png_bytes,
    compute_crop,
    rasterize_layer,
    write_bytes_atomic,
    save_layer_bytes,
)

logger = logging.getLogger(__name__)

JOB_ID_RE = re.compile(r"^job_[0-9a-f]{8}$")
CHUNK_LAYERS = 32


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
    model_z_min_mm: float
    model_z_max_mm: float
    transformed_bounds_mm: dict[str, list[float]]
    layer_height_mm: float
    polarity: str
    mirror_x: bool
    mirror_y: bool
    raster_spec: RasterSpec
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
                "model_z_min_mm": float(self.model_z_min_mm),
                "model_z_max_mm": float(self.model_z_max_mm),
                "transformed_bounds_mm": self.transformed_bounds_mm,
                "error": self.error,
                "layers_meta": sorted(
                    (dict(item) for item in self.layers_meta),
                    key=lambda item: item["index"],
                ),
            }


def _layer_meta(index: int, z_mm: float, coverage_pct: float) -> dict[str, Any]:
    return {
        "index": int(index),
        "z_mm": float(z_mm),
        "coverage_pct": round(float(coverage_pct), 2),
    }


def _drain_one(
    pending: list[tuple[Future, dict[str, Any]]], record: JobRecord
) -> None:
    future, meta = pending.pop(0)
    future.result()  # propagates disk/PNG errors to the job
    record.add_layer(meta)


def _drain_all(
    pending: list[tuple[Future, dict[str, Any]]],
    record: JobRecord,
    suppress_errors: bool = False,
) -> None:
    while pending:
        try:
            _drain_one(pending, record)
        except Exception:  # noqa: BLE001
            if not suppress_errors:
                raise


def run_slice_job(
    record: JobRecord,
    transformed_mesh: trimesh.Trimesh,
    params: SliceParams,
    save_pool: ThreadPoolExecutor,
) -> None:
    """Worker body: slice in chunks, rasterise, write PNG, update progress."""
    record.mark_running()
    spec = record.raster_spec
    pending: list[tuple[Future, dict[str, Any]]] = []
    blank_bytes: bytes | None = None
    started = time.monotonic()
    try:
        heights_all = [
            record.model_z_min_mm + (i + 0.5) * record.layer_height_mm
            for i in range(record.total_layers)
        ]
        for chunk_start in range(0, record.total_layers, CHUNK_LAYERS):
            if record.cancel_event.is_set():
                break
            chunk_end = min(record.total_layers, chunk_start + CHUNK_LAYERS)
            chunk_heights = heights_all[chunk_start:chunk_end]
            paths = transformed_mesh.section_multiplane(
                plane_origin=[0.0, 0.0, 0.0],
                plane_normal=[0.0, 0.0, 1.0],
                heights=chunk_heights,
            )
            for offset, path_2d in enumerate(paths):
                index = chunk_start + offset
                if record.cancel_event.is_set():
                    break
                z_mm = chunk_heights[offset]
                image, coverage = rasterize_layer(path_2d, spec)
                meta = _layer_meta(index, z_mm, coverage)
                if image is None:
                    if blank_bytes is None:
                        blank_bytes = blank_png_bytes(spec)
                    write_bytes_atomic(record.layer_path(index), blank_bytes)
                    record.add_layer(meta)
                else:
                    future = save_pool.submit(
                        save_layer_bytes, record.layer_path(index), image, spec
                    )
                    pending.append((future, meta))
                    if len(pending) >= MAX_PENDING_SAVES:
                        _drain_one(pending, record)
            if record.cancel_event.is_set():
                break
        _drain_all(pending, record)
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
    except Exception as exc:  # noqa: BLE001 - report as a failed job, never crash the pool
        logger.exception("切片任务失败 job=%s", record.job_id)
        _drain_all(pending, record, suppress_errors=True)
        record.mark_failed(f"切片失败：{exc}")


class JobManager:
    def __init__(self, settings: Settings):
        self.settings = settings
        self._lock = threading.Lock()
        self._jobs: dict[str, JobRecord] = {}
        self._slice_pool = ThreadPoolExecutor(
            max_workers=max(1, settings.slice_workers),
            thread_name_prefix="bjam-slice",
        )
        self._save_pool = ThreadPoolExecutor(
            max_workers=max(1, settings.save_workers),
            thread_name_prefix="bjam-png",
        )
        for directory in (settings.jobs_dir, settings.tmp_dir):
            directory.mkdir(parents=True, exist_ok=True)

    def _new_id(self) -> str:
        with self._lock:
            while True:
                candidate = f"job_{secrets.token_hex(4)}"
                if candidate not in self._jobs:
                    return candidate

    def prepare(
        self, model: ModelRecord, request: SliceJobRequest
    ) -> tuple[JobRecord, trimesh.Trimesh]:
        if model.mesh is None:
            raise SliceValidationError(404, "模型缓存不存在或已被清理")
        vertices = np.asarray(model.mesh.vertices, dtype=np.float64)
        matrix = transform_matrix(
            request.transform.position_mm.model_dump(),
            request.transform.rotation_deg.model_dump(),
            request.transform.uniform_scale,
            request.transform.shrinkage.model_dump(),
        )
        bounds = transformed_bounds(vertices, matrix)
        if not all(np.isfinite(v) for axis in ("min", "max", "size") for v in bounds[axis]):
            raise SliceValidationError(
                422, "变换参数导致模型包围盒数值溢出，请缩小缩放或收缩补偿倍率"
            )

        overflows = overflow_details(
            bounds,
            request.build_volume.model_dump(),
            tolerance=self.settings.bounds_tolerance_mm,
        )
        if overflows:
            parts = []
            for item in overflows:
                parts.append(
                    f"{item['axis']} 轴超出 {item['overflow_mm']:.4f} mm"
                )
            detail = {
                "message": "模型超出打印缸边界：" + "；".join(parts),
                "overflow": overflows,
                "transformed_bounds_mm": bounds,
            }
            raise SliceValidationError(422, detail)

        z_min = float(bounds["min"][2])
        z_max = float(bounds["max"][2])
        layer_height_mm = request.slice_params.layer_height_um / 1000.0
        total_layers = layer_count(z_min, z_max, layer_height_mm)

        mm_per_px, width_px, height_px = image_size(
            request.build_volume.model_dump(), request.slice_params.dpi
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

        crop = compute_crop(
            (bounds["min"][0], bounds["min"][1]),
            (bounds["max"][0], bounds["max"][1]),
            width_px,
            height_px,
            mm_per_px,
        )
        spec = RasterSpec(
            image_width_px=width_px,
            image_height_px=height_px,
            mm_per_px=mm_per_px,
            polarity=request.slice_params.polarity,
            mirror_x=bool(request.slice_params.mirror_x),
            mirror_y=bool(request.slice_params.mirror_y),
            crop=crop,
        )

        job_id = self._new_id()
        job_dir = self.settings.jobs_dir / job_id
        (job_dir / "layers").mkdir(parents=True, exist_ok=False)

        record = JobRecord(
            job_id=job_id,
            model_id=model.model_id,
            job_dir=job_dir,
            total_layers=total_layers,
            image_width_px=width_px,
            image_height_px=height_px,
            mm_per_px=mm_per_px,
            model_z_min_mm=z_min,
            model_z_max_mm=z_max,
            transformed_bounds_mm=bounds,
            layer_height_mm=layer_height_mm,
            polarity=spec.polarity,
            mirror_x=spec.mirror_x,
            mirror_y=spec.mirror_y,
            raster_spec=spec,
        )

        transformed = model.mesh.copy()
        transformed.vertices = apply_matrix(
            np.asarray(transformed.vertices, dtype=np.float64), matrix
        )
        return record, transformed

    def submit(self, record: JobRecord, mesh: trimesh.Trimesh, params: SliceParams) -> None:
        with self._lock:
            self._jobs[record.job_id] = record
        record.future = self._slice_pool.submit(
            run_slice_job, record, mesh, params, self._save_pool
        )

    def get(self, job_id: str) -> JobRecord | None:
        if not isinstance(job_id, str) or not JOB_ID_RE.match(job_id):
            return None
        with self._lock:
            return self._jobs.get(job_id)

    def delete(self, job_id: str) -> bool:
        record = self.get(job_id)
        if record is None:
            return False
        record.cancel_event.set()
        with record.lock:
            if record.status in {"queued", "running"}:
                record.status = "cancelled"
        future = record.future
        if future is not None:
            if not future.done():
                future.cancel()
                # Wait for the worker to finish its current layer; cancellation
                # is cooperative per layer. Then it is safe to delete files.
                wait([future], timeout=30.0)
        shutil.rmtree(record.job_dir, ignore_errors=True)
        with self._lock:
            self._jobs.pop(job_id, None)
        return True

    def shutdown(self) -> None:
        with self._lock:
            records = list(self._jobs.values())
        for record in records:
            record.cancel_event.set()
        self._slice_pool.shutdown(wait=True)
        self._save_pool.shutdown(wait=True)

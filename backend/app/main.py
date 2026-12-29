"""FastAPI application exposing the V4 API and V5 slicing metadata."""

from __future__ import annotations

import importlib.util
import logging
import math
import os
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response
from starlette.background import BackgroundTask

from .config import APP_VERSION, Settings
from .core.export import export_slice_zip
from .core.job_manager import JobManager, SliceValidationError
from .core.loader import (
    MODEL_ID_RE,
    SUPPORTED_SUFFIXES,
    ModelParseError,
    ModelStore,
    parse_model,
)
from .core.transform import TransformSpec
from .schemas import ExportSliceRequest, OpenModelRequest, SliceJobRequest

logger = logging.getLogger(__name__)


class AppState:
    def __init__(self, settings: Settings):
        self.settings = settings
        self.models = ModelStore(settings)
        self.jobs = JobManager(settings)

    def close(self) -> None:
        self.jobs.shutdown()


def _module_available(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):
        return False


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    settings.ensure_dirs()
    state = AppState(settings)

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        try:
            yield
        finally:
            state.close()

    app = FastAPI(
        title="BJAM 3D 排版与切片预览系统 API",
        version=APP_VERSION,
        lifespan=lifespan,
    )
    app.state.ctx = state

    @app.exception_handler(RequestValidationError)
    async def validation_error(_: Request, exc: RequestValidationError):
        # FastAPI echoes invalid inputs in detail. A non-finite float there
        # would otherwise make the JSON encoder turn a rejection into a 500.
        detail = jsonable_encoder(
            exc.errors(), custom_encoder={float: lambda v: v if math.isfinite(v) else None}
        )
        return JSONResponse(status_code=422, content={"detail": detail})

    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(settings.cors_origins),
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.get("/api/health")
    def health() -> dict:
        return {
            "status": "ok",
            "version": APP_VERSION,
            "cascadio_available": _module_available("cascadio"),
            "ocp_available": _module_available("OCP"),
        }

    @app.post("/api/models/open")
    def open_model(payload: OpenModelRequest, request: Request):
        """Open a local CAD file by absolute path (test / desktop integration)."""
        ctx: AppState = request.app.state.ctx
        path = Path(payload.file_path.strip()).expanduser()
        if not path.is_absolute():
            raise HTTPException(status_code=400, detail="file_path 必须是绝对路径")
        if not path.is_file():
            raise HTTPException(status_code=404, detail="文件不存在")
        suffix = path.suffix.lower()
        if suffix not in SUPPORTED_SUFFIXES:
            raise HTTPException(
                status_code=400,
                detail=f"不支持的文件格式：{suffix or '未知'}（仅支持 .stl / .step / .stp）",
            )
        try:
            record, cached = ctx.models.open_path(path)
        except ModelParseError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except OSError as exc:
            raise HTTPException(status_code=404, detail=f"文件不可读：{exc}") from exc
        return record.public(cached)

    @app.post("/api/models/upload")
    async def upload_model(request: Request, file: UploadFile = File(...)):
        """Browser multipart upload (same response shape as ``open``)."""
        ctx: AppState = request.app.state.ctx
        filename = file.filename or ""
        suffix = Path(filename).suffix.lower()
        if suffix not in SUPPORTED_SUFFIXES:
            raise HTTPException(
                status_code=400,
                detail=f"不支持的文件格式：{suffix or '未知'}（仅支持 .stl / .step / .stp）",
            )

        tmp_path = Path(await run_in_threadpool(_reserve_temp_path, ctx.settings.tmp_dir, suffix))
        try:
            try:
                await _stream_upload(file, tmp_path, ctx.settings.max_upload_bytes)
            except HTTPException:
                raise
            try:
                parsed = await run_in_threadpool(parse_model, tmp_path, suffix)
            except ModelParseError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
            record = await run_in_threadpool(ctx.models.add_uploaded, parsed, filename)
        finally:
            await file.close()
            tmp_path.unlink(missing_ok=True)

        return record.public(False)

    @app.get("/api/models/{model_id}/mesh.glb")
    def preview_mesh(model_id: str, request: Request):
        ctx: AppState = request.app.state.ctx
        record = ctx.models.get(model_id)
        if record is None or not MODEL_ID_RE.match(model_id) or not record.glb_path.is_file():
            raise HTTPException(status_code=404, detail="模型不存在")
        return FileResponse(
            record.glb_path,
            media_type="model/gltf-binary",
            headers={"Cache-Control": "public, max-age=86400"},
        )

    @app.post("/api/slice/jobs", status_code=202)
    async def create_slice_job(payload: SliceJobRequest, request: Request):
        ctx: AppState = request.app.state.ctx
        resolved: list[tuple] = []
        for item in payload.resolved_items():
            model = ctx.models.get(item.model_id)
            if model is None:
                raise HTTPException(status_code=404, detail="模型不存在")
            resolved.append((model, TransformSpec.from_payload(item.transform)))
        try:
            record, mesh_to_slice, transform_to_slice = await run_in_threadpool(
                ctx.jobs.prepare_batch, resolved, payload
            )
        except SliceValidationError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
        ctx.jobs.submit(record, mesh_to_slice, transform_to_slice)
        return {
            "job_id": record.job_id,
            "status": "queued",
            **record.plan.summary(),
            "total_valid_bits": 0,
            "raster_digest": None,
            "estimated_layers": record.total_layers,
            "image_width_px": record.image_width_px,
            "image_height_px": record.image_height_px,
        }

    @app.get("/api/slice/jobs/{job_id}")
    def get_slice_job(job_id: str, request: Request):
        ctx: AppState = request.app.state.ctx
        record = ctx.jobs.get(job_id)
        if record is None:
            raise HTTPException(status_code=404, detail="切片任务不存在")
        return record.snapshot()

    @app.get("/api/slice/jobs/{job_id}/layers/{index}")
    def get_layer(job_id: str, index: int, request: Request):
        ctx: AppState = request.app.state.ctx
        try:
            data = ctx.jobs.read_layer(job_id, index)
        except SliceValidationError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
        if data is None:
            raise HTTPException(status_code=404, detail="该层尚未生成")
        return Response(
            data,
            media_type="image/png",
            headers={"Cache-Control": "public, max-age=3600"},
        )

    @app.delete("/api/slice/jobs/{job_id}")
    def delete_slice_job(job_id: str, request: Request):
        ctx: AppState = request.app.state.ctx
        if not ctx.jobs.delete(job_id):
            raise HTTPException(status_code=404, detail="切片任务不存在")
        return {"deleted": True, "job_id": job_id}

    @app.post("/api/slice/jobs/{job_id}/export")
    async def export_slice_job(
        job_id: str, payload: ExportSliceRequest, request: Request
    ):
        ctx: AppState = request.app.state.ctx
        try:
            with ctx.jobs.read_lease(job_id) as record:
                if record.status != "completed":
                    raise HTTPException(status_code=409, detail="切片任务尚未完成，无法导出")
                model = ctx.models.get(record.model_id)

                if payload.output_path:
                    dest = Path(payload.output_path.strip()).expanduser()
                    if not dest.is_absolute():
                        raise HTTPException(status_code=400, detail="output_path 必须是绝对路径")
                    try:
                        return await run_in_threadpool(
                            export_slice_zip, record, model, payload, dest
                        )
                    except OSError as exc:
                        raise HTTPException(status_code=500, detail=f"导出失败：{exc}") from exc

                tmp_zip = Path(
                    await run_in_threadpool(_reserve_temp_path, ctx.settings.tmp_dir, ".zip")
                )
                try:
                    await run_in_threadpool(export_slice_zip, record, model, payload, tmp_zip)
                except Exception as exc:
                    tmp_zip.unlink(missing_ok=True)
                    raise HTTPException(status_code=500, detail=f"导出打包失败：{exc}") from exc

                return FileResponse(
                    tmp_zip,
                    media_type="application/zip",
                    filename=f"bjam_{job_id}.zip",
                    background=BackgroundTask(tmp_zip.unlink, missing_ok=True),
                )
        except SliceValidationError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc

    return app


def _reserve_temp_path(directory: Path, suffix: str) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    descriptor, name = tempfile.mkstemp(dir=directory, suffix=suffix)
    os.close(descriptor)
    return Path(name)


async def _stream_upload(file: UploadFile, path: Path, max_bytes: int) -> None:
    total = 0
    with path.open("wb") as output:
        while True:
            chunk = await file.read(1024 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise HTTPException(
                    status_code=413,
                    detail=f"文件超过 {max_bytes / (1024 * 1024):.0f} MB 上传上限",
                )
            output.write(chunk)


app = create_app()

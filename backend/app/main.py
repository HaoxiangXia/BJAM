"""FastAPI application exposing the frozen BJAM V1.0 backend contract."""

from __future__ import annotations

import importlib.util
import logging
import math
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse

from .config import APP_VERSION, Settings
from .jobs import JobManager, SliceValidationError
from .loaders import ModelParseError, parse_model
from .model_store import ModelStore
from .schemas import SliceJobRequest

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
            "ocp_available": _module_available("OCP"),
            "cascadio_available": _module_available("cascadio"),
            "version": APP_VERSION,
        }

    @app.post("/api/models/upload")
    async def upload_model(
        request: Request,
        file: UploadFile = File(...),
        linear_deflection: float = Form(0.01, gt=0.0, le=10.0),
        angular_deflection: float = Form(0.1, gt=0.0, le=math.pi),
    ):
        ctx: AppState = request.app.state.ctx
        filename = file.filename or ""
        suffix = Path(filename).suffix.lower()
        if suffix not in {".stl", ".step", ".stp"}:
            raise HTTPException(
                status_code=400,
                detail=f"不支持的文件格式：{suffix or '未知'}（仅支持 .stl / .step / .stp）",
            )

        tmp_path = Path(
            await run_in_threadpool(
                _reserve_temp_path, ctx.settings.tmp_dir, suffix
            )
        )
        try:
            try:
                await _stream_upload(file, tmp_path, ctx.settings.max_upload_bytes)
            except HTTPException:
                raise
            try:
                parsed = await run_in_threadpool(
                    parse_model,
                    tmp_path,
                    suffix,
                    linear_deflection,
                    angular_deflection,
                )
            except ModelParseError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
            record = await run_in_threadpool(ctx.models.add, parsed, filename)
        finally:
            await file.close()
            tmp_path.unlink(missing_ok=True)

        return record.public()

    @app.get("/api/models/{model_id}/preview.stl")
    def preview_mesh(model_id: str, request: Request):
        ctx: AppState = request.app.state.ctx
        record = ctx.models.get(model_id)
        if record is None or not record.preview_path.is_file():
            raise HTTPException(status_code=404, detail="模型不存在")
        return FileResponse(
            record.preview_path,
            media_type="model/stl",
            headers={"Cache-Control": "public, max-age=3600"},
        )

    @app.post("/api/slice/jobs", status_code=202)
    async def create_slice_job(payload: SliceJobRequest, request: Request):
        ctx: AppState = request.app.state.ctx
        model = ctx.models.get(payload.model_id)
        if model is None:
            raise HTTPException(status_code=404, detail="模型不存在")
        try:
            record, transformed_mesh = await run_in_threadpool(
                ctx.jobs.prepare, model, payload
            )
        except SliceValidationError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
        ctx.jobs.submit(record, transformed_mesh, payload.slice_params)
        return {
            "job_id": record.job_id,
            "status": "queued",
            "estimated_layers": record.total_layers,
            "total_layers": record.total_layers,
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
        record = ctx.jobs.get(job_id)
        if record is None:
            raise HTTPException(status_code=404, detail="切片任务不存在")
        if index < 0 or index >= record.total_layers:
            raise HTTPException(status_code=404, detail="层号越界")
        path = record.layer_path(index)
        if not path.is_file():
            raise HTTPException(status_code=404, detail="该层尚未生成")
        return FileResponse(
            path,
            media_type="image/png",
            headers={"Cache-Control": "public, max-age=3600"},
        )

    @app.delete("/api/slice/jobs/{job_id}")
    def delete_slice_job(job_id: str, request: Request):
        ctx: AppState = request.app.state.ctx
        deleted = ctx.jobs.delete(job_id)
        if not deleted:
            raise HTTPException(status_code=404, detail="切片任务不存在")
        return {"deleted": True, "job_id": job_id}

    return app


def _reserve_temp_path(directory: Path, suffix: str) -> Path:
    import os
    import tempfile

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
                    detail=(
                        f"文件超过 {max_bytes / (1024 * 1024):.0f} MB 上传上限"
                    ),
                )
            output.write(chunk)


app = create_app()

"""Runtime configuration for the BJAM V3.0 backend."""

from __future__ import annotations

import os
import sys
from dataclasses import dataclass, field
from pathlib import Path

APP_VERSION = "3.1.0"
DEFAULT_CACHE_DIR = Path(__file__).resolve().parent.parent / ".cache"

BASE_CORS_ORIGINS: tuple[str, ...] = (
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://tauri.localhost",
    "https://tauri.localhost",
    "tauri://localhost",
)


def _default_cache_dir() -> Path:
    """Use a writable cache beside the portable executable in frozen builds.

    PyInstaller ``--onefile`` unpacks into a temporary ``_MEI*`` directory that
    disappears when the process exits, so caches must live beside the exe.
    """
    override = os.environ.get("BJAM_CACHE_DIR")
    if override:
        return Path(override)
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent / ".cache"
    return DEFAULT_CACHE_DIR


def _cors_origins_from_env() -> tuple[str, ...]:
    extra = os.environ.get("BJAM_CORS_ORIGINS", "")
    origins = list(BASE_CORS_ORIGINS)
    for raw in extra.split(","):
        origin = raw.strip().rstrip("/")
        if origin and origin not in origins:
            origins.append(origin)
    return tuple(origins)


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None:
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    return value if value > 0 else default


def _default_slice_workers() -> int:
    """One worker on 1-2 core machines: slicing is GIL-bound pure Python, so
    a second thread adds no throughput there and only starves the UI."""
    return max(1, min(2, (os.cpu_count() or 2) - 1))


@dataclass(frozen=True)
class Settings:
    """All tunables in one immutable object (easy to override in tests)."""

    cache_dir: Path = field(default_factory=_default_cache_dir)
    max_upload_bytes: int = 200 * 1024 * 1024
    # Image guard rails: a 200 mm bed at 2400 dpi would be 357 megapixels.
    # 250 MP keeps a single 1-bit canvas below ~32 MB while covering every
    # documented 300/600/1200 dpi workflow.
    max_image_dim: int = 20_000
    max_image_pixels: int = 250_000_000
    max_job_layers: int = 10_000
    max_job_disk_bytes: int = 4 * 1024**3
    max_window_cache_bytes: int = 1024 * 1024**2
    slice_workers: int = field(default_factory=_default_slice_workers)
    slicer_engine: str = "auto"
    # Float tolerance for the server-side out-of-bounds reject (mm).
    bounds_tolerance_mm: float = 1e-3
    cors_origins: tuple[str, ...] = field(default_factory=_cors_origins_from_env)

    def __post_init__(self) -> None:
        object.__setattr__(self, "cache_dir", Path(self.cache_dir))

    @classmethod
    def from_env(cls) -> "Settings":
        return cls(
            cache_dir=_default_cache_dir(),
            max_upload_bytes=_env_int("BJAM_MAX_UPLOAD_BYTES", 200 * 1024 * 1024),
            max_image_dim=_env_int("BJAM_MAX_IMAGE_DIM", 20_000),
            max_image_pixels=_env_int("BJAM_MAX_IMAGE_PIXELS", 250_000_000),
            max_job_layers=_env_int("BJAM_MAX_JOB_LAYERS", 10_000),
            max_job_disk_bytes=_env_int("BJAM_MAX_JOB_DISK_BYTES", 4 * 1024**3),
            max_window_cache_bytes=_env_int("BJAM_MAX_WINDOW_CACHE_BYTES", 1024 * 1024**2),
            slice_workers=_env_int("BJAM_SLICE_WORKERS", _default_slice_workers()),
            slicer_engine=os.environ.get("BJAM_SLICER_ENGINE", "auto").strip().lower() or "auto",
            cors_origins=_cors_origins_from_env(),
        )

    @property
    def models_dir(self) -> Path:
        return self.cache_dir / "models"

    @property
    def jobs_dir(self) -> Path:
        return self.cache_dir / "jobs"

    @property
    def tmp_dir(self) -> Path:
        return self.cache_dir / "tmp"

    def ensure_dirs(self) -> None:
        for path in (self.cache_dir, self.models_dir, self.jobs_dir, self.tmp_dir):
            path.mkdir(parents=True, exist_ok=True)

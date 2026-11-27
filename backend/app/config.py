"""Runtime configuration for the BJAM V1.0 backend."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

APP_VERSION = "1.0.0"
DEFAULT_CACHE_DIR = Path(__file__).resolve().parent.parent / ".cache"


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None:
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    return value if value > 0 else default


@dataclass(frozen=True)
class Settings:
    """All tunables in one immutable object (easy to override in tests)."""

    cache_dir: Path = field(default_factory=lambda: Path(os.environ.get("BJAM_CACHE_DIR", DEFAULT_CACHE_DIR)))
    max_upload_bytes: int = 200 * 1024 * 1024
    # Image guard rails: a 200 mm bed at 2400 dpi would be 357 megapixels.
    # 250 MP keeps a single 1-bit canvas below ~32 MB while covering every
    # documented 300/600/1200 dpi workflow.
    max_image_dim: int = 20_000
    max_image_pixels: int = 250_000_000
    slice_workers: int = 2
    save_workers: int = 2
    # Float tolerance for the server-side out-of-bounds reject (mm).
    bounds_tolerance_mm: float = 1e-3
    cors_origins: tuple[str, ...] = (
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    )

    @classmethod
    def from_env(cls) -> "Settings":
        return cls(
            cache_dir=Path(os.environ.get("BJAM_CACHE_DIR", DEFAULT_CACHE_DIR)),
            max_upload_bytes=_env_int("BJAM_MAX_UPLOAD_BYTES", 200 * 1024 * 1024),
            max_image_dim=_env_int("BJAM_MAX_IMAGE_DIM", 20_000),
            max_image_pixels=_env_int("BJAM_MAX_IMAGE_PIXELS", 250_000_000),
            slice_workers=_env_int("BJAM_SLICE_WORKERS", 2),
            save_workers=_env_int("BJAM_SAVE_WORKERS", 2),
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

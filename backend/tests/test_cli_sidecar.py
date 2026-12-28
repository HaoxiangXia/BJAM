from __future__ import annotations

import json
import os
import queue
import subprocess
import sys
import threading
import time
from pathlib import Path

import httpx
import pytest

from app.config import Settings


def _readline_with_timeout(stream, timeout: float = 30.0) -> str:
    lines: queue.Queue[str] = queue.Queue(maxsize=1)

    def reader() -> None:
        lines.put(stream.readline())

    threading.Thread(target=reader, daemon=True).start()
    return lines.get(timeout=timeout)


def _launch_sidecar(
    cache_dir: Path,
    *,
    parent_pid: int | None = None,
    extra_env: dict[str, str] | None = None,
):
    env = os.environ.copy()
    env.pop("BJAM_CACHE_DIR", None)
    env["PYTHONUNBUFFERED"] = "1"
    if extra_env:
        env.update(extra_env)
    cmd = [
        sys.executable,
        "-m",
        "app.cli",
        "--host",
        "127.0.0.1",
        "--port",
        "0",
        "--cache-dir",
        str(cache_dir),
    ]
    if parent_pid is not None:
        cmd += ["--parent-pid", str(parent_pid)]
    backend_root = Path(__file__).resolve().parents[1]
    return subprocess.Popen(
        cmd,
        cwd=backend_root,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )


def _wait_ready(proc: subprocess.Popen, timeout: float = 45.0) -> tuple[str, subprocess.Popen]:
    try:
        line = _readline_with_timeout(proc.stdout, timeout)
    except queue.Empty:
        proc.kill()
        out, err = proc.communicate(timeout=5)
        pytest.fail(f"sidecar did not emit handshake in {timeout}s\nstdout={out}\nstderr={err}")
    if not line:
        out, err = proc.communicate(timeout=5)
        pytest.fail(f"sidecar exited before handshake (rc={proc.returncode})\nstdout={out}\nstderr={err}")
    return line.strip(), proc


def _stop(proc: subprocess.Popen) -> tuple[str, str]:
    if proc.poll() is None:
        proc.terminate()
    try:
        return proc.communicate(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()
        return proc.communicate(timeout=5)


def test_frozen_cache_dir_and_cors_env(monkeypatch, tmp_path):
    monkeypatch.delenv("BJAM_CACHE_DIR", raising=False)
    monkeypatch.delenv("BJAM_CORS_ORIGINS", raising=False)
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setattr(sys, "executable", str(tmp_path / "BJAM-Slicer" / "bjam-slicer.exe"))

    settings = Settings.from_env()

    assert settings.cache_dir == tmp_path / "BJAM-Slicer" / ".cache"

    monkeypatch.setenv("BJAM_CACHE_DIR", str(tmp_path / "custom"))
    assert Settings.from_env().cache_dir == tmp_path / "custom"

    monkeypatch.setenv("BJAM_CORS_ORIGINS", "http://extra.test/, http://localhost:5173")
    origins = Settings.from_env().cors_origins
    for origin in (
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://tauri.localhost",
        "https://tauri.localhost",
        "tauri://localhost",
        "http://extra.test",
    ):
        assert origin in origins
    assert origins.count("http://localhost:5173") == 1


def test_sidecar_handshake_health_cors_and_watchdog(tmp_path):
    cache_dir = tmp_path / "portable-cache"
    run_id = "run-sidecar-a"
    parent = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
    proc = _launch_sidecar(
        cache_dir,
        parent_pid=parent.pid,
        extra_env={
            "BJAM_CORS_ORIGINS": "http://extra.test",
            "BJAM_RUN_ID": run_id,
        },
    )
    try:
        line, proc = _wait_ready(proc)
        handshake = json.loads(line)
        assert handshake.keys() == {"ready", "port"}
        assert handshake["ready"] is True
        port = int(handshake["port"])
        assert 0 < port <= 65535
        base = f"http://127.0.0.1:{port}"

        response = httpx.get(f"{base}/api/health", timeout=10)
        assert response.status_code == 200
        payload = response.json()
        assert payload["status"] == "ok"
        assert "cascadio_available" in payload
        assert "ocp_available" in payload

        for origin in (
            "http://localhost:5173",
            "http://127.0.0.1:5173",
            "http://tauri.localhost",
            "https://tauri.localhost",
            "tauri://localhost",
            "http://extra.test",
        ):
            allowed = httpx.get(
                f"{base}/api/health", headers={"Origin": origin}, timeout=10
            )
            assert allowed.status_code == 200
            assert allowed.headers.get("access-control-allow-origin") == origin, origin

        jobs_dir = cache_dir / "sessions" / run_id / "jobs"
        tmp_dir = cache_dir / "sessions" / run_id / "tmp"
        other_jobs_dir = cache_dir / "sessions" / "run-sidecar-b" / "jobs"
        models_dir = cache_dir / "models"
        jobs_dir.mkdir(parents=True, exist_ok=True)
        tmp_dir.mkdir(parents=True, exist_ok=True)
        models_dir.mkdir(parents=True, exist_ok=True)
        (jobs_dir / "job-leftover.bin").write_bytes(b"leftover")
        (tmp_dir / "slice-leftover.tmp").write_bytes(b"leftover")
        other_jobs_dir.mkdir(parents=True, exist_ok=True)
        (other_jobs_dir / "other-session.bin").write_bytes(b"keep")
        (models_dir / "keep-model.bin").write_bytes(b"permanent")

        started = time.monotonic()
        parent.terminate()
        parent.wait(timeout=10)
        proc.wait(timeout=5.0)
        elapsed = time.monotonic() - started

        assert proc.returncode == 0
        assert elapsed < 5.0
        assert not (jobs_dir / "job-leftover.bin").exists()
        assert not (tmp_dir / "slice-leftover.tmp").exists()
        assert (other_jobs_dir / "other-session.bin").read_bytes() == b"keep"
        assert (models_dir / "keep-model.bin").read_bytes() == b"permanent"

        # stdout is reserved for the single handshake line.
        trailing = proc.stdout.read() if proc.stdout is not None else ""
        assert trailing.strip() == ""
    finally:
        if parent.poll() is None:
            parent.terminate()
            parent.wait(timeout=10)
        if proc.poll() is None:
            _stop(proc)


def test_sidecar_rejects_invalid_parent_pid(tmp_path):
    proc = _launch_sidecar(tmp_path / "cache", parent_pid=0)
    out, err = proc.communicate(timeout=20)
    assert proc.returncode == 2
    assert out == ""
    assert "--parent-pid" in err

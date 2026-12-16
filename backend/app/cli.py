"""Desktop sidecar entry point: dynamic port handshake and parent watchdog.

The process listens on 127.0.0.1, prints exactly one JSON line to stdout once
Uvicorn is ready, and keeps every normal log line on stderr.
"""

from __future__ import annotations

import argparse
import ctypes
import json
import os
import shutil
import socket
import sys
import threading
import time
from pathlib import Path
from typing import Sequence

from app.config import Settings

WAIT_OBJECT_0 = 0x00000000
WAIT_TIMEOUT = 0x00000102
WAIT_FAILED = 0xFFFFFFFF
ERROR_ACCESS_DENIED = 5
PROCESS_SYNCHRONIZE = 0x00100000
PROCESS_QUERY_LIMITED_INFORMATION = 0x00001000


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="BJAM desktop sidecar")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument(
        "--port",
        type=int,
        default=0,
        help="Bind port (default: 0, let the OS choose a free port)",
    )
    parser.add_argument(
        "--parent-pid",
        type=int,
        default=None,
        help="Parent process PID; the sidecar exits when that process disappears",
    )
    parser.add_argument(
        "--cache-dir",
        type=Path,
        default=None,
        help="Override cache directory (also sets BJAM_CACHE_DIR)",
    )
    return parser


def _logging_config() -> dict:
    """Route all Uvicorn logs to stderr so stdout stays handshake-only."""
    return {
        "version": 1,
        "disable_existing_loggers": False,
        "formatters": {
            "default": {"format": "%(levelname)s:     %(message)s"},
            "access": {
                "()": "uvicorn.logging.AccessFormatter",
                "fmt": '%(levelname)s:     %(client_addr)s - "%(request_line)s" %(status_code)s',
            },
        },
        "handlers": {
            "default": {
                "formatter": "default",
                "class": "logging.StreamHandler",
                "stream": "ext://sys.stderr",
            },
            "access": {
                "formatter": "access",
                "class": "logging.StreamHandler",
                "stream": "ext://sys.stderr",
            },
        },
        "loggers": {
            "uvicorn": {"handlers": ["default"], "level": "INFO", "propagate": False},
            "uvicorn.error": {"handlers": ["default"], "level": "INFO", "propagate": False},
            "uvicorn.access": {"handlers": ["access"], "level": "INFO", "propagate": False},
        },
    }


def _process_alive_windows(pid: int) -> bool:
    """Return True when the Windows process still exists.

    ``os.kill(pid, 0)`` has destructive/odd semantics on Windows and must not
    be used for liveness probing. OpenProcess + WaitForSingleObject gives the
    real process state without touch rights.
    """
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel32.WaitForSingleObject.restype = wintypes.DWORD
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL

    handle = kernel32.OpenProcess(
        PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
        False,
        pid,
    )
    if not handle:
        # Access denied means the process exists but belongs to a protected
        # context. A missing handle for any other reason means it is gone.
        return ctypes.get_last_error() == ERROR_ACCESS_DENIED
    try:
        result = kernel32.WaitForSingleObject(handle, 0)
        if result == WAIT_OBJECT_0:
            return False
        if result == WAIT_FAILED:
            return True
        # WAIT_TIMEOUT means the process is still running.
        return result == WAIT_TIMEOUT
    finally:
        kernel32.CloseHandle(handle)


def _process_alive_posix(pid: int) -> bool:
    if os.getppid() == 1:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def is_process_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        return _process_alive_windows(pid)
    return _process_alive_posix(pid)


def cleanup_runtime_dirs(settings: Settings) -> None:
    """Delete jobs/tmp contents while preserving the permanent model cache."""
    for directory in (settings.jobs_dir, settings.tmp_dir):
        if not directory.is_dir():
            continue
        for child in list(directory.iterdir()):
            try:
                if child.is_dir() and not child.is_symlink():
                    shutil.rmtree(child, ignore_errors=True)
                else:
                    child.unlink(missing_ok=True)
            except OSError:
                # Concurrent job cleanup or a locked file must not take down
                # the watchdog exit path.
                continue


def start_parent_watchdog(parent_pid: int, server, settings: Settings) -> threading.Thread:
    """Shut the sidecar down after its parent disappears.

    Runs on a daemon thread, checks every 2 seconds, and gives Uvicorn up to
    three seconds to stop gracefully before forcing process exit.
    """
    main_thread = threading.current_thread()

    def watch() -> None:
        while not server.should_exit:
            if not is_process_alive(parent_pid):
                server.should_exit = True
                cleanup_runtime_dirs(settings)
                main_thread.join(timeout=3.0)
                # C++/OpenCASCADE threads can keep the interpreter alive after
                # the server loop stops; do not leave an orphan process behind.
                os._exit(0)
            time.sleep(2.0)

    thread = threading.Thread(target=watch, name="bjam-parent-watchdog", daemon=True)
    thread.start()
    return thread


def start_ready_announcer(server, port: int) -> threading.Thread:
    """Print the single-line stdout handshake once the server is listening."""

    def announce() -> None:
        while not server.should_exit and not server.started:
            time.sleep(0.02)
        if server.should_exit:
            return
        sys.stdout.write(json.dumps({"ready": True, "port": port}) + "\n")
        sys.stdout.flush()

    thread = threading.Thread(target=announce, name="bjam-ready-announcer", daemon=True)
    thread.start()
    return thread


def create_bound_socket(host: str, port: int) -> socket.socket:
    """Bind and listen exactly once; Uvicorn inherits this socket."""
    if not 0 <= port <= 65535:
        raise ValueError(f"端口超出范围: {port}")
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        sock.bind((host, port))
        sock.listen(128)
    except Exception:
        sock.close()
        raise
    return sock


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.parent_pid is not None and args.parent_pid <= 0:
        print("--parent-pid 必须是正整数", file=sys.stderr)
        return 2

    if args.cache_dir is not None:
        os.environ["BJAM_CACHE_DIR"] = str(args.cache_dir)

    # Import after applying --cache-dir: app.main creates a module-level app
    # on import, which must already see the final cache location.
    import uvicorn

    from app.main import create_app

    settings = Settings.from_env()
    app = create_app(settings)

    try:
        sock = create_bound_socket(args.host, args.port)
    except OSError as exc:
        print(f"Sidecar 绑定 {args.host}:{args.port} 失败: {exc}", file=sys.stderr)
        return 1

    actual_port = int(sock.getsockname()[1])
    config = uvicorn.Config(
        app,
        host=args.host,
        port=actual_port,
        log_config=_logging_config(),
        access_log=True,
    )
    server = uvicorn.Server(config)

    if args.parent_pid is not None:
        start_parent_watchdog(args.parent_pid, server, settings)
    start_ready_announcer(server, actual_port)

    try:
        server.run(sockets=[sock])
    finally:
        try:
            sock.close()
        except OSError:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

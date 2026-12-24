# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller one-file build for the BJAM desktop sidecar.

The output name includes the Rust target triple because Tauri's
``bundle.externalBin`` expects ``bjam-backend-<target-triple>[.exe]``.
"""

from pathlib import Path
import importlib.util
import os
import platform

from PyInstaller.utils.hooks import collect_all, collect_dynamic_libs

backend_root = Path(SPECPATH).resolve()

if platform.system() == "Windows":
    if platform.machine().lower() not in {"amd64", "x86_64"}:
        raise RuntimeError(f"Unsupported Windows architecture: {platform.machine()}")
    default_triple = "x86_64-pc-windows-msvc"
elif platform.system() == "Linux":
    if platform.machine().lower() not in {"amd64", "x86_64"}:
        raise RuntimeError(f"Unsupported Linux architecture: {platform.machine()}")
    default_triple = "x86_64-unknown-linux-gnu"
else:
    raise RuntimeError(f"Unsupported build platform: {platform.system()}")

target_triple = os.environ.get("BJAM_TARGET_TRIPLE", default_triple)
output_name = f"bjam-backend-{target_triple}"

cascadio_datas, cascadio_binaries, cascadio_hiddenimports = collect_all("cascadio")

datas = list(cascadio_datas)
binaries = list(cascadio_binaries)
for package in ("shapely", "rtree", "scipy", "PIL", "manifold3d"):
    binaries += collect_dynamic_libs(package)

hiddenimports = list(cascadio_hiddenimports) + [
    "uvicorn.logging",
    "uvicorn.loops.auto",
    "uvicorn.protocols.http.auto",
    "uvicorn.protocols.websockets.auto",
    "uvicorn.lifespan.on",
    "trimesh.exchange.gltf",
    "trimesh.exchange.stl",
    "scipy.spatial",
    "networkx",
    "rtree",
    "manifold3d",
]

if importlib.util.find_spec("bjam_rust_core") is not None:
    rust_datas, rust_binaries, rust_hiddenimports = collect_all("bjam_rust_core")
    datas += rust_datas
    binaries += rust_binaries
    hiddenimports += rust_hiddenimports
    if "bjam_rust_core" not in hiddenimports:
        hiddenimports.append("bjam_rust_core")

a = Analysis(
    [str(backend_root / "app" / "cli.py")],
    pathex=[str(backend_root)],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=["pytest", "httpx", "httpx2"],
    noarchive=False,
    optimize=0,
)

pyz = PYZ(a.pure)

bundle_mode = os.environ.get("BJAM_PYINSTALLER_MODE", "onedir").strip().lower()

if bundle_mode == "onefile":
    exe = EXE(
        pyz,
        a.scripts,
        a.binaries,
        a.datas,
        [],
        name=output_name,
        debug=False,
        bootloader_ignore_signals=False,
        strip=False,
        upx=False,
        upx_exclude=[],
        runtime_tmpdir=None,
        console=True,
        disable_windowed_traceback=False,
        argv_emulation=False,
        target_arch=None,
        codesign_identity=None,
        entitlements_file=None,
    )
else:
    exe = EXE(
        pyz,
        a.scripts,
        [],
        exclude_binaries=True,
        name="bjam-backend",
        debug=False,
        bootloader_ignore_signals=False,
        strip=False,
        upx=False,
        console=True,
        disable_windowed_traceback=False,
        argv_emulation=False,
        target_arch=None,
        codesign_identity=None,
        entitlements_file=None,
    )
    coll = COLLECT(
        exe,
        a.binaries,
        a.datas,
        strip=False,
        upx=False,
        upx_exclude=[],
        name="bjam-backend",
    )

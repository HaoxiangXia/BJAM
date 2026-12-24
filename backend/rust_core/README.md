# rust_core — PyO3 Slicer Engine Core (`bjam_rust_core`)

`backend/rust_core/` implements the high-throughput Rust/PyO3 replacement for
`SlicerEngine` (`backend/app/engine/base.py`), wrapped by
`backend/app/engine/rust_slicer.py` (`RustSlicer`).
`backend/app/engine/python_slicer.py` (`PythonSlicer`) remains available as the
reference implementation and automatic/configurable fallback.

## Engine selection

Controlled via the `BJAM_SLICER_ENGINE` environment variable (default `"auto"`):

- `auto`: uses `RustSlicer` when `bjam_rust_core` is importable, otherwise logs
  a warning and falls back to `PythonSlicer`.
- `rust`: requires `RustSlicer` (raises `RuntimeError` if `bjam_rust_core` is
  missing).
- `python`: forces `PythonSlicer`.

The job manager, HTTP schema, and cache layer never import Rust internals; no
HTTP response fields change between engines.

## Responsibilities & guarantees

- Applies the 4x4 affine matrix (`t + s ⊙ (R_xyz · (k ⊙ v_local))`) once in
  Rust; never re-parses STL/STEP.
- Accepts contiguous little-endian NumPy byte buffers (`float64` vertices,
  `uint32` faces, `float64` 4×4 matrix) with zero `rust-numpy` ABI coupling
  (`abi3-py312` works on Python 3.12 and 3.13+).
- Releases the Python GIL (`py.allow_threads`) and slices chunks in parallel via
  `rayon` (`RUST_CHUNK_LAYERS = 16` for responsive progress & cancellation).
- Uses half-open vertex coloring (canonical edge order) and closed-loop cycle
  filtering (drops open boundary chains on non-watertight meshes).
- Rasterizes each STEP body (`bjam_body_face_ends`) independently with the exact
  half-pixel scanline even-odd rule and bitwise-ORs spans directly into the
  packed 1-bit PNG scanline buffer (`1 = jet`, `0 = no jet`, filter `0`,
  zlib level 1 via `flate2` `zlib-rs`).
- Atomically writes `layer_{index:06d}.png` before returning metadata and
  reports exact `coverage_pct`.

## Build & install

```bash
cd backend
.venv/bin/maturin build --release --manifest-path rust_core/Cargo.toml --out rust_core/target/wheels
uv pip install --python .venv/bin/python --reinstall --no-deps rust_core/target/wheels/bjam_rust_core-*.whl
```

On Windows CI (`.github/workflows/build-windows.yml`), `maturin` compiles and
installs `bjam_rust_core` before `pytest` and `PyInstaller`, and
`backend/pyinstaller.spec` collects the compiled extension into the frozen
sidecar executable.

# rust_core — PyO3 replacement boundary (V2.0, not implemented)

`backend/rust_core/` is a placeholder for a future PyO3 + maturin accelerant.
No Rust code exists in V2.0; the reference implementation is
`backend/app/engine/python_slicer.py`.

## What may be replaced

Only the `SlicerEngine` implementation, defined by
`backend/app/engine/base.py`:

```python
class SlicerEngine(Protocol):
    def slice(
        self,
        model: trimesh.Trimesh,      # normalised, origin-centred GLB truth
        transform: TransformSpec,    # four-step V2 matrix
        spec: SliceSpec,             # layer plan, canvas size, output dir, cancel flag
    ) -> Iterator[LayerSlice]:       # one written 1-bit PNG per iteration
        ...
```

The job manager, HTTP schema and cache layer never import Rust internals;
swapping `PythonSlicer` for `RustSlicer` must not change any HTTP field.

## Frozen responsibilities of an engine

- Apply `spec.transform.matrix` (`t + s ⊙ (R · (u · v))`) to the normalized
  mesh; never re-parse STL/STEP.
- Sample `spec.total_layers` heights with
  `z_i = min((i + 0.5) * h, max(0, z_max - h / 2))`.
- Rasterise a full bed canvas `spec.image_width_px × spec.image_height_px`
  (`W = ceil(bedX / mm_per_px)`, `H = ceil(bedY / mm_per_px)`), row `0 = bedY`.
- Write `layer_{index:06d}.png` under `spec.output_dir` **before** yielding:
  1-bit grayscale, `1 = jet`, `0 = no jet`, zlib level 1.
- Fill polygons largest-first, clear interior rings, keep nested islands solid.
- Check `spec.cancel_event` between layers; stop yielding promptly.
- Keep peak RSS below 2 GB for 2000 layers at 50 μm (chunk sections ≤64).
- Report `coverage_pct` as the exact fraction of `1` pixels on the full canvas.

## Packaging notes (when implemented)

- Build with `maturin` into the Python wheel used by `backend/`; the PyO3
  module should release the GIL during section/raster work.
- Keep the Python toolchain importable as a fallback (`PythonSlicer`) until the
  Rust engine passes the existing pytest suite unchanged.
- The module only receives NumPy arrays / scalars; no file paths from Step,
  no GLB decoding, no HTTP concerns.

If the PRD's root-level `rust_core/` layout is required later, this document
can be moved there by the coordinator; the backend write boundary for this
task was `backend/**`.

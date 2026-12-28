from __future__ import annotations

import math
import threading
from pathlib import Path

import numpy as np
import pytest
import trimesh
from PIL import Image

from app.core.transform import TransformSpec, apply_matrix, image_size, total_layers
from app.engine.base import SliceSpec
from app.engine.infill import clean_ceil_layers
from app.engine.python_slicer import PythonSlicer
from app.engine.rust_slicer import RustSlicer
from app.schemas import SliceParams

from .conftest import make_slice_request, upload_file


def _normalise(mesh: trimesh.Trimesh) -> trimesh.Trimesh:
    copy = mesh.copy()
    copy.apply_translation(-copy.bounds.mean(axis=0))
    return copy


def _run_slice(
    engine,
    mesh: trimesh.Trimesh,
    transform: TransformSpec,
    bed: tuple[float, float, float],
    layer_height_mm: float,
    dpi: int,
    out_dir: Path,
    *,
    wall_mm: float = 0.0,
    top_mm: float = 0.0,
    bottom_mm: float = 0.0,
    density_pct: float = 100.0,
    pattern: str = "grid",
    line_width_mm: float = 0.4,
):
    vertices = np.asarray(mesh.vertices, dtype=np.float64)
    z_max = float(apply_matrix(vertices, transform.matrix())[:, 2].max())
    mm_per_px, width, height = image_size({"x": bed[0], "y": bed[1], "z": bed[2]}, dpi)
    layers = total_layers(z_max, layer_height_mm)
    spec = SliceSpec(
        bed_size_mm=bed,
        layer_height_mm=layer_height_mm,
        total_layers=layers,
        z_max_mm=z_max,
        image_width_px=width,
        image_height_px=height,
        mm_per_px=mm_per_px,
        output_dir=out_dir,
        cancel_event=threading.Event(),
        wall_thickness_mm=wall_mm,
        top_thickness_mm=top_mm,
        bottom_thickness_mm=bottom_mm,
        infill_density_pct=density_pct,
        infill_pattern=pattern,
        infill_line_width_mm=line_width_mm,
    )
    return spec, list(engine.slice(mesh, transform, spec))


def _mask(path: Path) -> np.ndarray:
    img = Image.open(path)
    assert img.mode == "1"
    return np.asarray(img, dtype=bool)


def _pixel(arr: np.ndarray, x_mm: float, y_mm: float, mm_per_px: float) -> bool:
    h, w = arr.shape
    col = max(0, min(w - 1, int(math.floor(x_mm / mm_per_px))))
    row = max(0, min(h - 1, int(math.floor(h - y_mm / mm_per_px))))
    return bool(arr[row, col])


@pytest.mark.parametrize("thickness_mm", [0.0, 0.3, 0.30000005, 0.29999995])
def test_shell_layer_multiple_tolerance_is_shared_by_validation_and_engines(thickness_mm):
    params = SliceParams(
        layer_height_um=100.0,
        dpi=100,
        top_thickness_mm=thickness_mm,
        bottom_thickness_mm=thickness_mm,
    )
    expected = 0 if thickness_mm == 0.0 else 3
    assert clean_ceil_layers(thickness_mm, 0.1) == expected
    assert clean_ceil_layers(thickness_mm, 0.1) == clean_ceil_layers(
        params.top_thickness_mm, params.layer_height_um / 1000.0
    )


def test_shell_layer_multiple_rejects_value_outside_shared_tolerance():
    with pytest.raises(ValueError, match="整数倍"):
        SliceParams(layer_height_um=100.0, dpi=100, top_thickness_mm=0.3000002)


@pytest.mark.parametrize(
    "params",
    [
        {"wall_thickness_mm": 0.0, "top_thickness_mm": 0.0, "bottom_thickness_mm": 0.0, "infill_density_pct": 0.0},
        {"wall_thickness_mm": 1.2, "top_thickness_mm": 1.0, "bottom_thickness_mm": 1.0, "infill_density_pct": 30.0, "infill_pattern": "gyroid", "infill_line_width_mm": 0.5},
        {"layer_height_um": 100.0, "top_thickness_mm": 0.3, "bottom_thickness_mm": 0.0, "infill_density_pct": 100.0},
        {"layer_height_um": 25.0, "top_thickness_mm": 0.075, "bottom_thickness_mm": 0.05, "infill_density_pct": 30.0},
    ],
)
def test_schema_accepts_valid_shell_infill_params(client, fixture_dir, params):
    model_id = upload_file(client, fixture_dir / "box.stl").json()["model_id"]
    payload = make_slice_request(model_id)
    payload["slice_params"].update(params)
    resp = client.post("/api/slice/jobs", json=payload)
    assert resp.status_code == 202, resp.text
    client.delete(f"/api/slice/jobs/{resp.json()['job_id']}")


@pytest.mark.parametrize(
    "mutate",
    [
        lambda sp: sp.update({"wall_thickness_mm": -0.1}),
        lambda sp: sp.update({"top_thickness_mm": -1.0}),
        lambda sp: sp.update({"bottom_thickness_mm": -0.01}),
        lambda sp: sp.update({"layer_height_um": 100.0, "top_thickness_mm": 1.05, "infill_density_pct": 100.0}),
        lambda sp: sp.update({"layer_height_um": 100.0, "bottom_thickness_mm": 0.25, "infill_density_pct": 30.0}),
        lambda sp: sp.update({"layer_height_um": 30.0, "top_thickness_mm": 0.1, "bottom_thickness_mm": 0.0}),
        lambda sp: sp.update({"infill_density_pct": -1.0}),
        lambda sp: sp.update({"infill_density_pct": 100.1}),
        lambda sp: sp.update({"infill_line_width_mm": 0.04}),
        lambda sp: sp.update({"infill_pattern": "invalid_pattern"}),
    ],
)
def test_schema_rejects_invalid_shell_infill_params(client, fixture_dir, mutate):
    model_id = upload_file(client, fixture_dir / "box.stl").json()["model_id"]
    payload = make_slice_request(model_id)
    mutate(payload["slice_params"])
    resp = client.post("/api/slice/jobs", json=payload)
    assert resp.status_code == 422, resp.text


@pytest.mark.parametrize("engine_cls", [RustSlicer, PythonSlicer])
def test_zero_thickness_and_hollow_shell_cases(tmp_path, engine_cls):
    box = _normalise(trimesh.creation.box(extents=[20.0, 20.0, 10.0]))
    tr = TransformSpec(position_mm=(15.0, 15.0, 5.0))
    bed = (30.0, 30.0, 20.0)
    tag = engine_cls.__name__

    # 1. wall=0, top=0, bottom=0, density=0 -> all layers blank.
    _, blank_slices = _run_slice(
        engine_cls(), box, tr, bed, 0.5, 100, tmp_path / f"{tag}_blank",
        wall_mm=0.0, top_mm=0.0, bottom_mm=0.0, density_pct=0.0,
    )
    assert all(s.coverage_pct == 0.0 for s in blank_slices)

    # 2. wall=0, top=0, bottom=0, density=30 -> pattern on layer 0 and last layer (no skin).
    _, open_slices = _run_slice(
        engine_cls(), box, tr, bed, 0.5, 100, tmp_path / f"{tag}_open",
        wall_mm=0.0, top_mm=0.0, bottom_mm=0.0, density_pct=30.0, pattern="grid", line_width_mm=0.5,
    )
    full_box_cov = 20.0 * 20.0 / (30.0 * 30.0) * 100.0
    assert 0.1 * full_box_cov < open_slices[0].coverage_pct < 0.6 * full_box_cov
    assert 0.1 * full_box_cov < open_slices[-1].coverage_pct < 0.6 * full_box_cov

    # 3. wall=2, top=0, bottom=0, density=0 -> hollow tube on ALL layers including 0 & last.
    spec, tube_slices = _run_slice(
        engine_cls(), box, tr, bed, 0.5, 100, tmp_path / f"{tag}_tube",
        wall_mm=2.0, top_mm=0.0, bottom_mm=0.0, density_pct=0.0,
    )
    for idx in (0, 10, len(tube_slices) - 1):
        arr = _mask(tube_slices[idx].png_path)
        assert _pixel(arr, 15.0, 15.0, spec.mm_per_px) is False
        assert _pixel(arr, 6.0, 15.0, spec.mm_per_px) is True
        assert _pixel(arr, 24.0, 15.0, spec.mm_per_px) is True

    # 4. wall=2, top=1, bottom=1, density=0 -> layers 0,1 and 18,19 solid; middle hollow.
    spec, shell_slices = _run_slice(
        engine_cls(), box, tr, bed, 0.5, 100, tmp_path / f"{tag}_shell",
        wall_mm=2.0, top_mm=1.0, bottom_mm=1.0, density_pct=0.0,
    )
    assert len(shell_slices) == 20
    for idx in (0, 1, 18, 19):
        arr = _mask(shell_slices[idx].png_path)
        assert _pixel(arr, 15.0, 15.0, spec.mm_per_px) is True
    for idx in (2, 10, 17):
        arr = _mask(shell_slices[idx].png_path)
        assert _pixel(arr, 15.0, 15.0, spec.mm_per_px) is False
        assert _pixel(arr, 6.0, 15.0, spec.mm_per_px) is True


@pytest.mark.parametrize("engine_cls", [RustSlicer, PythonSlicer])
def test_exposed_intermediate_top_and_bottom_caps(tmp_path, fixture_meshes, engine_cls):
    """OrcaSlicer semantics: intermediate step top and overhang underside get caps."""
    mesh = _normalise(fixture_meshes["holed"])
    tr = TransformSpec(position_mm=(25.0, 20.0, 7.0))
    bed = (50.0, 40.0, 20.0)
    spec, slices = _run_slice(
        engine_cls(), mesh, tr, bed, 0.5, 150, tmp_path / engine_cls.__name__,
        wall_mm=1.0, top_mm=1.0, bottom_mm=1.0, density_pct=0.0,
    )
    # Base spans z=[0, 4] (layers 0..7): layer 4 (z=2.25) interior at (15, 10) is hollow,
    # whereas layer 6 (z=3.25) at (15, 10) is within 1mm of the exposed base top at z=4.
    base_mid = _mask(slices[4].png_path)
    base_top_cap = _mask(slices[6].png_path)
    assert _pixel(base_mid, 15.0, 10.0, spec.mm_per_px) is False
    assert _pixel(base_top_cap, 15.0, 10.0, spec.mm_per_px) is True

    # Bridged roof spans z=[10, 14] (layers 20..27): layer 20 (z=10.25) at (25, 20) is a
    # bottom cap over air; layer 23 (z=11.75) at (25, 20) is inside the roof (hollow).
    roof_bot_cap = _mask(slices[20].png_path)
    roof_mid = _mask(slices[23].png_path)
    assert _pixel(roof_bot_cap, 25.0, 20.0, spec.mm_per_px) is True
    assert _pixel(roof_mid, 25.0, 20.0, spec.mm_per_px) is False


@pytest.mark.parametrize(
    "pattern",
    [
        "grid",
        "rectilinear",
        "aligned_rectilinear",
        "triangles",
        "tri_hexagon",
        "honeycomb",
        "gyroid",
        "cubic",
        "3d_honeycomb",
        "concentric",
        "cross_hatch",
        "octagram_spiral",
    ],
)
def test_all_twelve_infill_patterns_density_and_engine_parity(tmp_path, pattern):
    box = _normalise(trimesh.creation.box(extents=[40.0, 40.0, 12.0]))
    tr = TransformSpec(position_mm=(25.0, 25.0, 6.0))
    bed = (50.0, 50.0, 20.0)

    rs_spec, rs_slices = _run_slice(
        RustSlicer(), box, tr, bed, 0.5, 200, tmp_path / f"rs_{pattern}",
        wall_mm=0.0, top_mm=0.0, bottom_mm=0.0, density_pct=30.0,
        pattern=pattern, line_width_mm=0.5,
    )
    _, py_slices = _run_slice(
        PythonSlicer(), box, tr, bed, 0.5, 200, tmp_path / f"py_{pattern}",
        wall_mm=0.0, top_mm=0.0, bottom_mm=0.0, density_pct=30.0,
        pattern=pattern, line_width_mm=0.5,
    )

    # Interior fill fraction of the 40x40 mm region inside 50x50 mm bed.
    box_area_ratio = (40.0 * 40.0) / (
        (rs_spec.image_width_px * rs_spec.mm_per_px)
        * (rs_spec.image_height_px * rs_spec.mm_per_px)
    )
    mid_idx = 10
    rs_infill_pct = rs_slices[mid_idx].coverage_pct / box_area_ratio
    py_infill_pct = py_slices[mid_idx].coverage_pct / box_area_ratio
    assert 15.0 <= rs_infill_pct <= 50.0, f"{pattern}: rs={rs_infill_pct:.2f}%"
    assert rs_infill_pct == pytest.approx(py_infill_pct, abs=2.0), pattern

    if pattern == "rectilinear":
        arr_even = _mask(rs_slices[10].png_path)
        arr_odd = _mask(rs_slices[11].png_path)
        assert not np.array_equal(arr_even, arr_odd), "rectilinear must alternate per layer"
    if pattern == "aligned_rectilinear":
        arr_even = _mask(rs_slices[10].png_path)
        arr_odd = _mask(rs_slices[11].png_path)
        assert np.array_equal(arr_even, arr_odd), "aligned_rectilinear must stay constant across Z"
    if pattern in ("gyroid", "cubic", "3d_honeycomb", "cross_hatch"):
        arr_a = _mask(rs_slices[4].png_path)
        arr_b = _mask(rs_slices[14].png_path)
        assert not np.array_equal(arr_a, arr_b), f"{pattern} must evolve across Z"


@pytest.mark.parametrize("engine_cls", [RustSlicer, PythonSlicer])
def test_concentric_with_and_without_wall(tmp_path, engine_cls):
    box = _normalise(trimesh.creation.box(extents=[30.0, 30.0, 4.0]))
    tr = TransformSpec(position_mm=(20.0, 20.0, 2.0))
    bed = (40.0, 40.0, 10.0)
    tag = engine_cls.__name__

    spec_no_wall, no_wall = _run_slice(
        engine_cls(), box, tr, bed, 0.5, 200, tmp_path / f"{tag}_c0",
        wall_mm=0.0, top_mm=0.0, bottom_mm=0.0, density_pct=30.0,
        pattern="concentric", line_width_mm=0.5,
    )
    spec_wall, with_wall = _run_slice(
        engine_cls(), box, tr, bed, 0.5, 200, tmp_path / f"{tag}_c2",
        wall_mm=2.0, top_mm=0.0, bottom_mm=0.0, density_pct=30.0,
        pattern="concentric", line_width_mm=0.5,
    )
    assert no_wall[4].coverage_pct > 10.0
    assert with_wall[4].coverage_pct > no_wall[4].coverage_pct
    arr_wall = _mask(with_wall[4].png_path)
    # Outer 2mm shell at x = 6.0 (1mm inside left edge at x = 5.0) must be solid.
    assert _pixel(arr_wall, 6.0, 20.0, spec_wall.mm_per_px) is True
    assert _pixel(arr_wall, 20.0, 20.0, spec_no_wall.mm_per_px) in (True, False)


def test_infill_line_width_scales_feature_size(tmp_path):
    box = _normalise(trimesh.creation.box(extents=[40.0, 40.0, 4.0]))
    tr = TransformSpec(position_mm=(25.0, 25.0, 2.0))
    bed = (50.0, 50.0, 10.0)

    _, narrow = _run_slice(
        RustSlicer(), box, tr, bed, 0.5, 200, tmp_path / "narrow",
        wall_mm=0.0, top_mm=0.0, bottom_mm=0.0, density_pct=30.0,
        pattern="grid", line_width_mm=0.4,
    )
    _, wide = _run_slice(
        RustSlicer(), box, tr, bed, 0.5, 200, tmp_path / "wide",
        wall_mm=0.0, top_mm=0.0, bottom_mm=0.0, density_pct=30.0,
        pattern="grid", line_width_mm=1.2,
    )
    a_narrow = _mask(narrow[4].png_path)
    a_wide = _mask(wide[4].png_path)
    # Count horizontal solid->empty transitions along the centerline: wider ribs -> fewer ribs.
    mid_row = a_narrow.shape[0] // 2
    t_narrow = int(np.sum(a_narrow[mid_row, 1:] != a_narrow[mid_row, :-1]))
    t_wide = int(np.sum(a_wide[mid_row, 1:] != a_wide[mid_row, :-1]))
    assert t_wide < t_narrow
    assert narrow[4].coverage_pct == pytest.approx(wide[4].coverage_pct, abs=5.0)


def test_cropped_window_parity_for_shifted_stepped_geometry(tmp_path, fixture_meshes):
    """Verify cropped byte-aligned mask intersection matches between Rust and Python."""
    mesh = _normalise(fixture_meshes["holed"])
    tr = TransformSpec(position_mm=(33.3, 27.7, 7.0), rotation_deg=(0.0, 0.0, 17.0))
    bed = (80.0, 70.0, 20.0)

    rs_spec, rs_slices = _run_slice(
        RustSlicer(), mesh, tr, bed, 0.5, 150, tmp_path / "rs_crop",
        wall_mm=0.8, top_mm=1.0, bottom_mm=1.0, density_pct=25.0,
        pattern="grid", line_width_mm=0.4,
    )
    _, py_slices = _run_slice(
        PythonSlicer(), mesh, tr, bed, 0.5, 150, tmp_path / "py_crop",
        wall_mm=0.8, top_mm=1.0, bottom_mm=1.0, density_pct=25.0,
        pattern="grid", line_width_mm=0.4,
    )
    assert len(rs_slices) == len(py_slices)
    assert rs_spec.total_layers == len(rs_slices)
    for rs_l, py_l in zip(rs_slices, py_slices, strict=True):
        assert rs_l.coverage_pct == pytest.approx(py_l.coverage_pct, abs=1.5)


def test_window_cache_budget_guard_rejects_oversized_shell_job(tmp_path, fixture_dir):
    from fastapi.testclient import TestClient
    from app.config import Settings
    from app.main import create_app

    tiny_settings = Settings(cache_dir=tmp_path / "tiny", max_window_cache_bytes=1024)
    app = create_app(tiny_settings)
    with TestClient(app) as tc:
        model_id = upload_file(tc, fixture_dir / "box.stl").json()["model_id"]
        payload = make_slice_request(model_id, dpi=300, layer_height_um=100.0)
        payload["slice_params"].update({
            "wall_thickness_mm": 1.0,
            "top_thickness_mm": 5.0,
            "bottom_thickness_mm": 5.0,
            "infill_density_pct": 30.0,
        })
        resp = tc.post("/api/slice/jobs", json=payload)
        assert resp.status_code == 422, resp.text
        assert "内存" in resp.json()["detail"]


@pytest.mark.parametrize("engine_cls", [RustSlicer, PythonSlicer])
def test_shell_slicing_respects_cancel_event(tmp_path, engine_cls):
    box = _normalise(trimesh.creation.box(extents=[20.0, 20.0, 10.0]))
    tr = TransformSpec(position_mm=(15.0, 15.0, 5.0))
    bed = (30.0, 30.0, 20.0)
    z_max = 10.0
    mm_per_px, width, height = image_size({"x": bed[0], "y": bed[1], "z": bed[2]}, 100)
    cancel = threading.Event()
    spec = SliceSpec(
        bed_size_mm=bed,
        layer_height_mm=0.5,
        total_layers=total_layers(z_max, 0.5),
        z_max_mm=z_max,
        image_width_px=width,
        image_height_px=height,
        mm_per_px=mm_per_px,
        output_dir=tmp_path / f"cancel_{engine_cls.__name__}",
        cancel_event=cancel,
        wall_thickness_mm=1.0,
        top_thickness_mm=2.0,
        bottom_thickness_mm=2.0,
        infill_density_pct=30.0,
        infill_pattern="grid",
        infill_line_width_mm=0.4,
    )
    produced = []
    for layer in engine_cls().slice(box, tr, spec):
        produced.append(layer.index)
        cancel.set()
    assert len(produced) == 1

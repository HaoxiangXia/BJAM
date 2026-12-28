from __future__ import annotations

import math
import threading
import time
from pathlib import Path

import numpy as np
import pytest
import trimesh
from PIL import Image
from scipy.ndimage import binary_dilation, binary_erosion
from shapely.geometry import Polygon

from app.config import Settings
from app.core.loader import ModelStore
from app.core.transform import TransformSpec, apply_matrix, image_size, total_layers
from app.engine.base import SliceSpec
from app.engine.python_slicer import PythonSlicer
from app.engine.rust_slicer import (
    RUST_CHUNK_LAYERS,
    RustSlicer,
    create_slicer_engine,
    is_rust_core_available,
)

STEP_FILE = Path(__file__).resolve().parents[2] / "A1侧吹挤出机固定.STEP"


def _normalise(mesh: trimesh.Trimesh) -> trimesh.Trimesh:
    copy = mesh.copy()
    copy.apply_translation(-copy.bounds.mean(axis=0))
    return copy


def _run_engine(engine, mesh, transform, bed, layer_height_mm, dpi, out_dir):
    vertices = np.asarray(mesh.vertices, dtype=np.float64)
    world = apply_matrix(vertices, transform.matrix())
    z_max = float(world[:, 2].max())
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
    )
    slices = list(engine.slice(mesh, transform, spec))
    return spec, slices


def _load_mask(path: Path) -> np.ndarray:
    image = Image.open(path)
    assert image.mode == "1"
    return np.asarray(image, dtype=bool)


def _pixel_at(arr: np.ndarray, x_mm: float, y_mm: float, mm_per_px: float) -> bool:
    height, width = arr.shape
    col = max(0, min(width - 1, int(math.floor(x_mm / mm_per_px))))
    row = max(0, min(height - 1, int(math.floor(height - y_mm / mm_per_px))))
    return bool(arr[row, col])


def _assert_masks_agree_within_1px(py_arr: np.ndarray, rs_arr: np.ndarray, context: str = "") -> None:
    """Pillow's ImageDraw.polygon fills inclusive edge pixels (+1 px dilation),
    whereas RustSlicer samples exact half-pixel centers. Every differing pixel
    must lie strictly on the 1-pixel perimeter band."""
    assert py_arr.shape == rs_arr.shape
    diff = np.logical_xor(py_arr, rs_arr)
    if not diff.any():
        return
    struct = np.ones((3, 3), dtype=bool)
    band = binary_dilation(py_arr, struct) & ~binary_erosion(py_arr, struct)
    outside = int((diff & ~band).sum())
    assert outside == 0, f"{context}: {outside} differing pixels outside 1px perimeter band"


def test_engine_selection_and_fallback():
    assert is_rust_core_available() is True
    assert isinstance(create_slicer_engine("auto"), RustSlicer)
    assert isinstance(create_slicer_engine("rust"), RustSlicer)
    assert isinstance(create_slicer_engine("python"), PythonSlicer)
    with pytest.raises(ValueError, match="BJAM_SLICER_ENGINE"):
        create_slicer_engine("unknown")


def test_parity_box_anisotropic_scale_and_truncated_top(tmp_path, fixture_meshes):
    mesh = _normalise(fixture_meshes["box"])
    transform = TransformSpec(
        position_mm=(45.0, 40.0, 22.12),
        rotation_deg=(20.0, 15.0, 35.0),
        scale=(1.5, 0.8, 2.0),
        shrinkage=(1.1, 1.15, 1.2),
    )
    bed = (90.0, 80.0, 60.0)

    py_spec, py_slices = _run_engine(
        PythonSlicer(), mesh, transform, bed, 1.0, 100, tmp_path / "py"
    )
    rs_spec, rs_slices = _run_engine(
        RustSlicer(), mesh, transform, bed, 1.0, 100, tmp_path / "rs"
    )
    assert py_spec.total_layers == rs_spec.total_layers == len(py_slices) == len(rs_slices)

    for py_s, rs_s in zip(py_slices, rs_slices, strict=True):
        assert py_s.index == rs_s.index
        assert py_s.z_mm == pytest.approx(rs_s.z_mm, abs=1e-9)
        py_arr = _load_mask(py_s.png_path)
        rs_arr = _load_mask(rs_s.png_path)
        _assert_masks_agree_within_1px(py_arr, rs_arr, f"box layer {rs_s.index}")
        # Exact coverage consistency: Rust is unbiased vs Pillow's +1px edge dilation.
        assert rs_s.coverage_pct == pytest.approx(rs_arr.sum() / rs_arr.size * 100.0, abs=1e-6)
        assert py_s.coverage_pct == pytest.approx(rs_s.coverage_pct, abs=0.5)


def test_parity_holed_overhang_l_shape_and_nested_island(tmp_path, fixture_meshes):
    cases = [
        (
            "holed",
            (50.0, 40.0, 20.0),
            TransformSpec((25.0, 20.0, 7.0)),
            0.5,
            300,
            [
                (4, [(25.0, 20.0, False), (22.0, 20.0, False), (17.0, 20.0, True), (33.0, 20.0, True)]),
                (14, [(25.0, 20.0, False), (7.0, 20.0, True), (43.0, 20.0, True)]),
                (24, [(25.0, 20.0, True), (10.0, 20.0, True), (40.0, 20.0, True)]),
            ],
        ),
        (
            "l_shape",
            (50.0, 50.0, 20.0),
            TransformSpec((25.0, 25.0, 5.0)),
            0.5,
            100,
            [
                (9, [(15.0, 35.0, True), (35.0, 35.0, False), (15.0, 15.0, True), (35.0, 15.0, True)]),
            ],
        ),
        (
            "nested",
            (50.0, 50.0, 20.0),
            TransformSpec((25.0, 25.0, 2.0)),
            0.5,
            300,
            [
                (3, [(5.2, 25.0, True), (6.5, 25.0, False), (9.5, 25.0, True), (12.0, 25.0, False), (25.0, 25.0, True)]),
            ],
        ),
    ]

    for name, bed, transform, layer_h, dpi, probes in cases:
        mesh = _normalise(fixture_meshes[name])
        py_spec, py_slices = _run_engine(
            PythonSlicer(), mesh, transform, bed, layer_h, dpi, tmp_path / f"{name}_py"
        )
        rs_spec, rs_slices = _run_engine(
            RustSlicer(), mesh, transform, bed, layer_h, dpi, tmp_path / f"{name}_rs"
        )
        assert len(py_slices) == len(rs_slices)
        for py_s, rs_s in zip(py_slices, rs_slices, strict=True):
            py_arr = _load_mask(py_s.png_path)
            rs_arr = _load_mask(rs_s.png_path)
            _assert_masks_agree_within_1px(py_arr, rs_arr, f"{name} layer {rs_s.index}")
            assert rs_s.coverage_pct == pytest.approx(rs_arr.sum() / rs_arr.size * 100.0, abs=1e-6)
        for layer_idx, points in probes:
            arr = _load_mask(rs_slices[layer_idx].png_path)
            for x_mm, y_mm, expected in points:
                assert _pixel_at(arr, x_mm, y_mm, rs_spec.mm_per_px) is expected, (
                    name,
                    layer_idx,
                    x_mm,
                    y_mm,
                )


@pytest.mark.parametrize("has_cavity", [False, True])
def test_parity_multibody_union_with_and_without_cavity(tmp_path, has_cavity):
    outer = trimesh.creation.box(extents=[10.0, 10.0, 10.0])
    inner = trimesh.creation.box(extents=[4.0, 4.0, 10.0])
    if has_cavity:
        cavity = trimesh.creation.box(extents=[6.0, 6.0, 10.0])
        cavity.invert()
        outer = trimesh.util.concatenate([outer, cavity])
    mesh = trimesh.util.concatenate([outer, inner])
    mesh.metadata["bjam_body_face_ends"] = [len(outer.faces), len(mesh.faces)]

    transform = TransformSpec(position_mm=(10.0, 10.0, 5.0))
    bed = (20.0, 20.0, 20.0)
    _, py_slices = _run_engine(PythonSlicer(), mesh, transform, bed, 0.5, 100, tmp_path / "py")
    rs_spec, rs_slices = _run_engine(RustSlicer(), mesh, transform, bed, 0.5, 100, tmp_path / "rs")

    assert len(py_slices) == len(rs_slices)
    py_arr = _load_mask(py_slices[9].png_path)
    arr = _load_mask(rs_slices[9].png_path)
    _assert_masks_agree_within_1px(py_arr, arr, f"multibody cavity={has_cavity}")
    # Analytical coverage on padded 79x79 canvas (20.066 mm square):
    # no cavity: 100 / 20.066^2 = 24.84%; cavity (6x6 hole, 4x4 island): 80 / 20.066^2 = 19.87%.
    canvas_area_mm2 = (rs_spec.image_width_px * rs_spec.mm_per_px) * (
        rs_spec.image_height_px * rs_spec.mm_per_px
    )
    expected_pct = (80.0 if has_cavity else 100.0) / canvas_area_mm2 * 100.0
    assert rs_slices[9].coverage_pct == pytest.approx(expected_pct, abs=0.75)
    assert _pixel_at(arr, 10.0, 10.0, rs_spec.mm_per_px) is True
    assert _pixel_at(arr, 14.0, 10.0, rs_spec.mm_per_px) is True
    assert _pixel_at(arr, 12.5, 10.0, rs_spec.mm_per_px) is (not has_cavity)


def test_instance_top_rule_keeps_thin_instance_on_shared_top_layer(tmp_path):
    """A thin instance keeps its top face when a disjoint taller instance exists."""
    thin = trimesh.creation.box(
        extents=[6.0, 6.0, 0.125],
        transform=trimesh.transformations.translation_matrix([10.0, 10.0, 0.0625]),
    )
    tall = trimesh.creation.box(
        extents=[6.0, 6.0, 0.5],
        transform=trimesh.transformations.translation_matrix([35.0, 10.0, 0.25]),
    )
    combined = trimesh.util.concatenate([thin, tall])
    combined.metadata["bjam_body_face_ends"] = [len(thin.faces), len(combined.faces)]
    combined.metadata["bjam_body_instance_z_maxes"] = [0.125, 0.5]

    bed = (50.0, 25.0, 1.0)
    mm_per_px, width, height = image_size({"x": bed[0], "y": bed[1], "z": bed[2]}, 100)
    spec = SliceSpec(
        bed_size_mm=bed,
        layer_height_mm=0.25,
        total_layers=2,
        z_max_mm=0.5,
        image_width_px=width,
        image_height_px=height,
        mm_per_px=mm_per_px,
        output_dir=tmp_path / "combined",
        cancel_event=threading.Event(),
    )
    combined_layers = list(RustSlicer().slice(combined, TransformSpec(), spec))

    thin_spec, thin_layers = _run_engine(
        RustSlicer(),
        thin,
        TransformSpec(),
        bed,
        0.25,
        100,
        tmp_path / "thin",
    )
    combined_arr = _load_mask(combined_layers[0].png_path)
    thin_arr = _load_mask(thin_layers[0].png_path)
    thin_roi = np.zeros_like(combined_arr, dtype=bool)
    for row in range(height):
        for col in range(width):
            x = (col + 0.5) * mm_per_px
            y = (height - row - 0.5) * mm_per_px
            if 7.0 <= x <= 13.0 and 7.0 <= y <= 13.0:
                thin_roi[row, col] = True
    assert np.array_equal(combined_arr & thin_roi, thin_arr & thin_roi)
    assert bool((combined_arr & thin_roi).any())


def test_exact_vertex_and_horizontal_face_on_slice_plane(tmp_path):
    # Stacked boxes sharing an exact horizontal seam at z = 5.0 mm.
    lower = trimesh.creation.box(
        extents=[12.0, 12.0, 5.0],
        transform=trimesh.transformations.translation_matrix([10.0, 10.0, 2.5]),
    )
    upper = trimesh.creation.box(
        extents=[6.0, 6.0, 5.0],
        transform=trimesh.transformations.translation_matrix([10.0, 10.0, 7.5]),
    )
    mesh = trimesh.util.concatenate([lower, upper])
    mesh.metadata["bjam_body_face_ends"] = [len(lower.faces), len(mesh.faces)]

    transform = TransformSpec()
    bed = (20.0, 20.0, 15.0)
    mm_per_px, width, height = image_size({"x": bed[0], "y": bed[1], "z": bed[2]}, 100)
    spec = SliceSpec(
        bed_size_mm=bed,
        layer_height_mm=10.0,
        total_layers=1,
        z_max_mm=10.0,
        image_width_px=width,
        image_height_px=height,
        mm_per_px=mm_per_px,
        output_dir=tmp_path,
        cancel_event=threading.Event(),
    )
    # Sample exactly at the intermediate vertex/seam height z = 5.0 mm.
    slices = list(RustSlicer().slice(mesh, transform, spec))
    assert len(slices) == 1
    assert slices[0].z_mm == pytest.approx(5.0)
    arr = _load_mask(slices[0].png_path)
    assert _pixel_at(arr, 10.0, 10.0, mm_per_px) is True
    assert _pixel_at(arr, 1.0, 1.0, mm_per_px) is False
    # Expected 6x6 mm upper cross-section (or 12x12 lower with half-open rule).
    # Either way it must be a clean filled square with zero streaks to image border.
    assert not bool(arr[:, 0].any())
    assert not bool(arr[:, -1].any())
    assert not bool(arr[0, :].any())
    assert not bool(arr[-1, :].any())


def test_open_non_watertight_mesh_drops_open_chains_without_streaks(tmp_path):
    box = trimesh.creation.box(extents=[10.0, 10.0, 10.0])
    # Remove one side triangle to make the mesh non-watertight.
    keep = np.arange(len(box.faces)) != 0
    broken = trimesh.Trimesh(vertices=box.vertices, faces=box.faces[keep], process=False)
    assert not broken.is_watertight

    transform = TransformSpec(position_mm=(15.0, 15.0, 5.0))
    bed = (30.0, 30.0, 20.0)
    spec, slices = _run_engine(RustSlicer(), broken, transform, bed, 0.5, 100, tmp_path)
    assert len(slices) == spec.total_layers
    for layer in slices:
        arr = _load_mask(layer.png_path)
        # No open-chain horizontal streak may reach the canvas edges.
        assert not bool(arr[:, 0].any())
        assert not bool(arr[:, -1].any())


def test_cancel_event_stops_promptly(tmp_path, fixture_meshes):
    mesh = _normalise(fixture_meshes["tall"])
    total = 200
    mm_per_px, width, height = image_size({"x": 40.0, "y": 40.0, "z": 120.0}, 100)
    cancel_event = threading.Event()
    spec = SliceSpec(
        bed_size_mm=(40.0, 40.0, 120.0),
        layer_height_mm=0.5,
        total_layers=total,
        z_max_mm=100.0,
        image_width_px=width,
        image_height_px=height,
        mm_per_px=mm_per_px,
        output_dir=tmp_path,
        cancel_event=cancel_event,
    )
    transform = TransformSpec(position_mm=(20.0, 20.0, 50.0))
    emitted = []
    for item in RustSlicer().slice(mesh, transform, spec):
        emitted.append(item)
        if len(emitted) == 1:
            cancel_event.set()
    assert len(emitted) < RUST_CHUNK_LAYERS
    assert len(emitted) < total


@pytest.mark.real_cad
@pytest.mark.skipif(not STEP_FILE.is_file(), reason="real STEP fixture is missing")
def test_real_step_600dpi_rust_slicer_hole_and_performance(tmp_path):
    settings = Settings(cache_dir=tmp_path / "cache")
    record, _ = ModelStore(settings).open_path(STEP_FILE)
    mesh = record.mesh
    rotation = (30.0, 20.0, 45.0)
    shrinkage = (1.15, 1.15, 1.20)
    vertices = np.asarray(mesh.vertices, dtype=np.float64)
    rot_world = apply_matrix(vertices, TransformSpec((0, 0, 0), rotation, 1.0, shrinkage).matrix())
    low, high = rot_world.min(axis=0), rot_world.max(axis=0)
    position = (
        100.0 - (low[0] + high[0]) / 2.0,
        100.0 - (low[1] + high[1]) / 2.0,
        -low[2],
    )
    transform = TransformSpec(position, rotation, 1.0, shrinkage)
    started = time.monotonic()
    spec, slices = _run_engine(
        RustSlicer(), mesh, transform, (200.0, 200.0, 150.0), 0.1, 600, tmp_path / "rs_layers"
    )
    elapsed = time.monotonic() - started
    assert len(slices) == spec.total_layers
    assert spec.image_width_px == 4725
    assert spec.image_height_px == 4725
    assert elapsed < 120.0, f"RustSlicer took too long: {elapsed:.2f}s"

    for index in (0, spec.total_layers // 2, spec.total_layers - 1):
        arr = _load_mask(slices[index].png_path)
        assert arr.shape == (4725, 4725)
        assert int(arr.sum()) > 0

    # Verify interior hole matches trimesh cross-section probe.
    world_mesh = mesh.copy()
    world_mesh.vertices = apply_matrix(vertices, transform.matrix())
    mid = spec.total_layers // 2
    candidates = [mid] + [mid + step for step in range(5, spec.total_layers // 2, 5)]
    found_hole = False
    for index in candidates[:20]:
        z_mm = slices[index].z_mm
        path = world_mesh.section_multiplane(
            plane_origin=[0.0, 0.0, 0.0], plane_normal=[0.0, 0.0, 1.0], heights=[z_mm]
        )[0]
        if path is None:
            continue
        best = None
        for poly in path.polygons_full:
            for interior in poly.interiors:
                cand = Polygon(interior)
                if cand.area > 0.0 and (best is None or cand.area > best.area):
                    best = cand
        if best is None:
            continue
        shrunk = best.buffer(-2.0 * spec.mm_per_px)
        point = (shrunk if not shrunk.is_empty else best).representative_point()
        to_3d = np.asarray(path.metadata["to_3D"], dtype=np.float64)
        x = point.x * to_3d[0, 0] + point.y * to_3d[0, 1] + to_3d[0, 3]
        y = point.x * to_3d[1, 0] + point.y * to_3d[1, 1] + to_3d[1, 3]
        arr = _load_mask(slices[index].png_path)
        assert _pixel_at(arr, x, y, spec.mm_per_px) is False
        found_hole = True
        break
    assert found_hole, "real STEP must contain an interior hole"

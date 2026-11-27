#!/usr/bin/env python3
"""End-to-end evidence run: real STEP + holed STL, 600 dpi, 1-bit PNG checks.

Run from backend/:
    .venv/bin/python scripts/real_cad_check.py
"""

from __future__ import annotations

import io
import json
import math
import resource
import sys
import tempfile
import time
from pathlib import Path

import numpy as np
import trimesh
from fastapi.testclient import TestClient
from PIL import Image
from shapely.geometry import Polygon

BACKEND_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_ROOT))

from app.config import Settings  # noqa: E402
from app.geometry import apply_matrix, transform_matrix  # noqa: E402
from app.main import create_app  # noqa: E402

EVIDENCE_DIR = Path("/home/xiang/BJAM/.herdr-work/evidence")
STEP_FILE = Path("/home/xiang/BJAM/A1侧吹挤出机固定.STEP")


def rss_mb() -> float:
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024.0


def poll(client, job_id: str, timeout: float = 180.0) -> dict:
    start = time.monotonic()
    while True:
        payload = client.get(f"/api/slice/jobs/{job_id}").json()
        if payload["status"] in {"completed", "failed", "cancelled"}:
            payload["poll_seconds"] = round(time.monotonic() - start, 3)
            return payload
        if time.monotonic() - start > timeout:
            raise TimeoutError(payload)
        time.sleep(0.05)


def read_png(client, job_id: str, index: int):
    response = client.get(f"/api/slice/jobs/{job_id}/layers/{index}")
    response.raise_for_status()
    image = Image.open(io.BytesIO(response.content))
    return response.content, image, np.asarray(image)


def find_holes(mesh: trimesh.Trimesh, heights: list[float]):
    """Count section holes and return a representative hole pixel probe."""
    layers_with_holes = 0
    total_holes = 0
    best = None
    chunk = 32
    for start in range(0, len(heights), chunk):
        paths = mesh.section_multiplane(
            [0, 0, 0], [0, 0, 1], heights[start : start + chunk]
        )
        for offset, path in enumerate(paths):
            if path is None:
                continue
            holes = [(poly, interior) for poly in path.polygons_full for interior in poly.interiors]
            if not holes:
                continue
            layers_with_holes += 1
            total_holes += len(holes)
            if best is None or len(holes) > best[2]:
                poly, interior = max(
                    holes, key=lambda item: Polygon(item[1]).area
                )
                point = Polygon(interior).representative_point()
                to_3d = np.asarray(path.metadata["to_3D"], dtype=np.float64)
                world = np.array(
                    [
                        point.x * to_3d[0, 0] + point.y * to_3d[0, 1] + to_3d[0, 3],
                        point.x * to_3d[1, 0] + point.y * to_3d[1, 1] + to_3d[1, 3],
                    ]
                )
                best = (
                    start + offset,
                    world,
                    len(holes),
                    float(Polygon(interior).area),
                )
    return layers_with_holes, total_holes, best


def run_real_step(client, evidence: dict) -> None:
    assert STEP_FILE.is_file(), STEP_FILE
    started = time.monotonic()
    with STEP_FILE.open("rb") as handle:
        response = client.post(
            "/api/models/upload",
            files={"file": (STEP_FILE.name, handle, "application/octet-stream")},
        )
    response.raise_for_status()
    upload = response.json()
    upload_seconds = time.monotonic() - started

    preview = client.get(upload["preview_mesh_url"])
    preview.raise_for_status()
    mesh = trimesh.load(io.BytesIO(preview.content), file_type="stl", force="mesh")
    mesh.merge_vertices()

    size_z = upload["raw_bounds_mm"]["size"][2]
    request = {
        "model_id": upload["model_id"],
        "build_volume": {"x": 200.0, "y": 200.0, "z": 150.0},
        "transform": {
            "position_mm": {"x": 100.0, "y": 100.0, "z": size_z / 2.0},
            "rotation_deg": {"x": 0.0, "y": 0.0, "z": 0.0},
            "uniform_scale": 1.0,
            "shrinkage": {"x": 1.0, "y": 1.0, "z": 1.0},
        },
        "slice_params": {
            "layer_height_um": 100.0,
            "dpi": 600,
            "polarity": "white_jet",
            "mirror_x": False,
            "mirror_y": False,
        },
    }
    started = time.monotonic()
    created = client.post("/api/slice/jobs", json=request)
    created.raise_for_status()
    summary = created.json()
    job = poll(client, summary["job_id"])
    slice_seconds = time.monotonic() - started
    evidence["real_step"] = {
        "upload": upload,
        "upload_seconds": round(upload_seconds, 3),
        "preview_triangles": int(len(mesh.faces)),
        "preview_bounds_center": np.add(mesh.bounds[0], mesh.bounds[1]).tolist(),
        "job_summary": summary,
        "job_status": job["status"],
        "slice_seconds": round(slice_seconds, 3),
        "poll_seconds": job["poll_seconds"],
        "total_layers": job["total_layers"],
        "completed_layers": job["completed_layers"],
        "model_z_min_mm": job["model_z_min_mm"],
        "model_z_max_mm": job["model_z_max_mm"],
        "transformed_bounds_mm": job["transformed_bounds_mm"],
    }

    job_dir = client.app.state.ctx.settings.jobs_dir / summary["job_id"]
    files = sorted((job_dir / "layers").glob("*.png"))
    evidence["real_step"]["layer_files"] = len(files)
    evidence["real_step"]["disk_mb"] = round(sum(f.stat().st_size for f in files) / 1e6, 3)

    sample_indexes = [0, job["total_layers"] // 4, job["total_layers"] // 2, 3 * job["total_layers"] // 4]
    samples = []
    for index in sample_indexes:
        content, image, arr = read_png(client, summary["job_id"], index)
        meta = job["layers_meta"][index]
        row = {
            "index": index,
            "z_mm": meta["z_mm"],
            "mode": image.mode,
            "size_px": list(image.size),
            "coverage_pct_meta": meta["coverage_pct"],
            "coverage_pct_pixels": round(float(arr.sum()) / arr.size * 100.0, 4),
            "solid_pixels": int(arr.sum()),
            "png_bytes": len(content),
        }
        samples.append(row)
        if index in {sample_indexes[0], sample_indexes[2]}:
            (EVIDENCE_DIR / f"backend-real-step-layer-{index:04d}.png").write_bytes(content)
    evidence["real_step"]["samples"] = samples

    last_content, last_image, last_arr = read_png(
        client, summary["job_id"], job["total_layers"] - 1
    )
    evidence["real_step"]["last_layer"] = {
        "index": job["total_layers"] - 1,
        "mode": last_image.mode,
        "size_px": list(last_image.size),
        "solid_pixels": int(last_arr.sum()),
        "coverage_pct": job["layers_meta"][-1]["coverage_pct"],
    }
    (EVIDENCE_DIR / "backend-real-step-layer-last.png").write_bytes(last_content)

    # Reconstruct the exact transformed mesh and count real section holes.
    matrix = transform_matrix(
        request["transform"]["position_mm"],
        request["transform"]["rotation_deg"],
        request["transform"]["uniform_scale"],
        request["transform"]["shrinkage"],
    )
    scaled = mesh.copy()
    scaled.vertices = apply_matrix(np.asarray(scaled.vertices), matrix)
    heights = [
        job["model_z_min_mm"] + (i + 0.5) * (job["layers_meta"][1]["z_mm"] - job["layers_meta"][0]["z_mm"])
        for i in range(job["total_layers"])
    ]
    layers_with_holes, total_holes, best = find_holes(scaled, heights)
    hole_probe = None
    if best is not None:
        index, world, nholes, area = best
        _, image, arr = read_png(client, summary["job_id"], index)
        mmpp = job["mm_per_px"]
        col = max(0, min(arr.shape[1] - 1, int(math.floor(world[0] / mmpp))))
        row = max(0, min(arr.shape[0] - 1, int(arr.shape[0] - 1 - math.floor(world[1] / mmpp))))
        hole_probe = {
            "layer_index": index,
            "holes_on_layer": nholes,
            "largest_hole_area_mm2": area,
            "hole_point_xy_mm": world.tolist(),
            "hole_pixel_is_jet": bool(arr[row, col]),
        }
    evidence["real_step"]["holes"] = {
        "layers_with_holes": layers_with_holes,
        "total_holes": total_holes,
        "probe": hole_probe,
    }


def run_holed_stl(client, evidence: dict, temp_dir: Path) -> None:
    from tests.conftest import build_holed_overhang

    mesh = build_holed_overhang()
    stl_path = temp_dir / "holed_overhang.stl"
    stl_path.write_bytes(trimesh.exchange.stl.export_stl(mesh))
    with stl_path.open("rb") as handle:
        response = client.post(
            "/api/models/upload",
            files={"file": (stl_path.name, handle, "application/octet-stream")},
        )
    response.raise_for_status()
    upload = response.json()

    results = {}
    for polarity in ("white_jet", "black_jet"):
        request = {
            "model_id": upload["model_id"],
            "build_volume": {"x": 50.0, "y": 40.0, "z": 20.0},
            "transform": {
                "position_mm": {"x": 25.0, "y": 20.0, "z": 7.0},
                "rotation_deg": {"x": 0.0, "y": 0.0, "z": 0.0},
                "uniform_scale": 1.0,
                "shrinkage": {"x": 1.0, "y": 1.0, "z": 1.0},
            },
            "slice_params": {
                "layer_height_um": 1000.0,
                "dpi": 300,
                "polarity": polarity,
                "mirror_x": False,
                "mirror_y": False,
            },
        }
        summary = client.post("/api/slice/jobs", json=request).json()
        job = poll(client, summary["job_id"])
        content, image, arr = read_png(client, summary["job_id"], 2)
        _, overhang_image, overhang_arr = read_png(client, summary["job_id"], 12)
        mmpp = job["mm_per_px"]
        width, height = image.size
        is_white = polarity == "white_jet"

        def raw_pixel(source, x, y):
            col = max(0, min(width - 1, int(math.floor(x / mmpp))))
            row = max(0, min(height - 1, int(height - 1 - math.floor(y / mmpp))))
            return bool(source[row, col])

        def jet(source, x, y):
            value = raw_pixel(source, x, y)
            return value if is_white else not value

        solid_pixels = int(arr.sum()) if is_white else int(arr.size - arr.sum())
        results[polarity] = {
            "job_id": summary["job_id"],
            "status": job["status"],
            "total_layers": job["total_layers"],
            "image_size_px": [width, height],
            "mode": image.mode,
            "overhang_mode": overhang_image.mode,
            "coverage_pct_meta": job["layers_meta"][2]["coverage_pct"],
            "coverage_pct_pixels": round(solid_pixels / arr.size * 100.0, 4),
            "hole_center_is_jet": jet(arr, 25.0, 20.0),
            "ring_8mm_is_jet": jet(arr, 33.0, 20.0),
            "overhang_layer_center_is_jet": jet(overhang_arr, 25.0, 20.0),
            "solid_pixels": solid_pixels,
        }
        if polarity == "white_jet":
            (EVIDENCE_DIR / "backend-holed-layer-0002.png").write_bytes(content)
        client.delete(f"/api/slice/jobs/{summary['job_id']}")
    evidence["holed_stl"] = {"upload": upload, "results": results}


def main() -> int:
    EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
    evidence: dict = {"generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z")}
    baseline_rss = rss_mb()
    temp_dir = Path(tempfile.mkdtemp(prefix="bjam-evidence-"))
    app = create_app(Settings(cache_dir=temp_dir / "cache"))
    try:
        with TestClient(app) as client:
            evidence["health"] = client.get("/api/health").json()
            run_real_step(client, evidence)
            run_holed_stl(client, evidence, temp_dir)
    finally:
        import shutil

        shutil.rmtree(temp_dir, ignore_errors=True)
    evidence["process_baseline_rss_mb"] = round(baseline_rss, 1)
    evidence["process_peak_rss_mb"] = round(rss_mb(), 1)
    (EVIDENCE_DIR / "backend-e2e-evidence.json").write_text(
        json.dumps(evidence, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    real = evidence["real_step"]
    holed = evidence["holed_stl"]["results"]
    lines = [
        "BJAM backend real-CAD evidence",
        f"health: {evidence['health']}",
        f"STEP upload: {real['upload']['triangle_count']} tris, watertight={real['upload']['is_watertight']}, "
        f"bounds={real['upload']['raw_bounds_mm']['size']}, {real['upload_seconds']} s",
        f"STEP slice: {real['total_layers']} layers @600dpi 4724x4724 in {real['slice_seconds']} s, "
        f"disk {real['disk_mb']} MB",
        f"STEP samples: " + "; ".join(
            f"L{s['index']} z={s['z_mm']:.2f} solid={s['solid_pixels']} cov={s['coverage_pct_meta']}%"
            for s in real["samples"]
        ),
        f"STEP holes: {real['holes']}",
        f"STEP last layer: {real['last_layer']}",
        f"holed STL white: {holed['white_jet']}",
        f"holed STL black: {holed['black_jet']}",
        f"process peak RSS: {evidence['process_peak_rss_mb']} MB",
    ]
    text = "\n".join(lines) + "\n"
    (EVIDENCE_DIR / "backend-e2e-summary.txt").write_text(text, encoding="utf-8")
    print(text)
    print(f"evidence: {EVIDENCE_DIR / 'backend-e2e-evidence.json'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

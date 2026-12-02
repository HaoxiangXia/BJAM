#!/usr/bin/env python3
"""V2.0 backend acceptance evidence: real STEP, 600 DPI, stress and cancel.

Run from backend/:
    .venv/bin/python scripts/v2_evidence.py
Writes /home/xiang/BJAM/.herdr-work/evidence/backend-v2-*.
"""

from __future__ import annotations

import io
import json
import math
import resource
import shutil
import sys
import tempfile
import time
from pathlib import Path

import numpy as np
import trimesh
from fastapi.testclient import TestClient
from shapely.geometry import Polygon

BACKEND_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_ROOT))

from app.config import Settings  # noqa: E402
from app.core.transform import TransformSpec, apply_matrix, total_layers  # noqa: E402
from app.main import create_app  # noqa: E402

EVIDENCE_DIR = Path("/home/xiang/BJAM/.herdr-work/evidence")
STEP_FILE = Path("/home/xiang/BJAM/A1侧吹挤出机固定.STEP")


def rss_mb() -> float:
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024.0


def poll(client, job_id: str, timeout: float = 900.0) -> tuple[dict, float]:
    started = time.monotonic()
    while True:
        payload = client.get(f"/api/slice/jobs/{job_id}").json()
        if payload["status"] in {"completed", "failed", "cancelled"}:
            return payload, time.monotonic() - started
        if time.monotonic() - started > timeout:
            raise TimeoutError(payload)
        time.sleep(0.1)


def read_layer(client, job_id: str, index: int):
    response = client.get(f"/api/slice/jobs/{job_id}/layers/{index}")
    response.raise_for_status()
    from PIL import Image

    image = Image.open(io.BytesIO(response.content))
    return response.content, image, np.asarray(image)


def layer_stats(client, job_id: str, index: int) -> dict:
    content, image, arr = read_layer(client, job_id, index)
    return {
        "index": index,
        "mode": image.mode,
        "size_px": list(image.size),
        "solid_pixels": int(arr.sum()),
        "png_bytes": len(content),
        "image": image,
        "array": arr,
    }


def find_hole(mesh: trimesh.Trimesh, z_mm: float, width: int, height: int, mm_per_px: float):
    path = mesh.section_multiplane(
        plane_origin=[0.0, 0.0, 0.0], plane_normal=[0.0, 0.0, 1.0], heights=[z_mm]
    )[0]
    if path is None:
        return None
    best = None
    for polygon_2d in path.polygons_full:
        for interior in polygon_2d.interiors:
            candidate = Polygon(interior)
            if best is None or candidate.area > best.area:
                best = candidate
    if best is None or best.area <= 0.0:
        return None
    shrunk = best.buffer(-2.0 * mm_per_px)
    point = (shrunk if not shrunk.is_empty else best).representative_point()
    to_3d = np.asarray(path.metadata["to_3D"], dtype=np.float64)
    x = point.x * to_3d[0, 0] + point.y * to_3d[0, 1] + to_3d[0, 3]
    y = point.x * to_3d[1, 0] + point.y * to_3d[1, 1] + to_3d[1, 3]
    col = max(0, min(width - 1, int(math.floor(x / mm_per_px))))
    row = max(0, min(height - 1, int(math.floor(height - y / mm_per_px))))
    return {
        "area_mm2": float(best.area),
        "point_xy_mm": [float(x), float(y)],
        "col": int(col),
        "row": int(row),
    }


def disk_job_mb(settings: Settings, job_id: str) -> tuple[int, float]:
    directory = settings.jobs_dir / job_id
    files = list((directory / "layers").glob("*.png"))
    size = sum(path.stat().st_size for path in files)
    return len(files), size / 1e6


def run_real_step(client, cache_settings: Settings) -> dict:
    started = time.monotonic()
    response = client.post("/api/models/open", json={"file_path": str(STEP_FILE)})
    response.raise_for_status()
    first = response.json()
    first_seconds = time.monotonic() - started
    candidates = first["candidate_faces"]
    assert first["cached"] is False
    assert candidates

    second_started = time.monotonic()
    second = client.post("/api/models/open", json={"file_path": str(STEP_FILE)}).json()
    second_seconds = time.monotonic() - second_started
    assert second["cached"] is True and second["model_id"] == first["model_id"]

    glb = client.get(first["preview_mesh_url"])
    assert glb.status_code == 200
    mesh = trimesh.load(io.BytesIO(glb.content), file_type="glb", force="mesh")

    rotation = (30.0, 20.0, 45.0)
    shrinkage = (1.15, 1.15, 1.20)
    matrix = TransformSpec((0.0, 0.0, 0.0), rotation, 1.0, shrinkage).matrix()
    vertices = np.asarray(mesh.vertices, dtype=np.float64)
    world = apply_matrix(vertices, matrix)
    low, high = world.min(axis=0), world.max(axis=0)
    position = (
        100.0 - (low[0] + high[0]) / 2.0,
        100.0 - (low[1] + high[1]) / 2.0,
        -low[2],
    )
    final_matrix = TransformSpec(position, rotation, 1.0, shrinkage).matrix()
    final_world = apply_matrix(vertices, final_matrix)
    final_low, final_high = final_world.min(axis=0), final_world.max(axis=0)
    z_max = float(final_high[2])
    expected_layers = total_layers(z_max, 0.1)

    payload = {
        "model_id": first["model_id"],
        "bed_size_mm": {"x": 200.0, "y": 200.0, "z": 150.0},
        "transform": {
            "position_mm": {"x": position[0], "y": position[1], "z": position[2]},
            "rotation_deg": {"x": rotation[0], "y": rotation[1], "z": rotation[2]},
            "uniform_scale": 1.0,
            "shrinkage": {"x": shrinkage[0], "y": shrinkage[1], "z": shrinkage[2]},
        },
        "slice_params": {"layer_height_um": 100.0, "dpi": 600},
    }
    started = time.monotonic()
    created = client.post("/api/slice/jobs", json=payload)
    created.raise_for_status()
    summary = created.json()
    job, poll_seconds = poll(client, summary["job_id"])
    slice_seconds = time.monotonic() - started
    assert job["status"] == "completed", job
    assert job["total_layers"] == job["completed_layers"] == expected_layers
    assert summary["estimated_layers"] == expected_layers
    assert summary["image_width_px"] == summary["image_height_px"] == 4725
    assert len(job["layers_meta"]) == expected_layers

    layer_count, disk_mb = disk_job_mb(cache_settings, summary["job_id"])
    assert layer_count == expected_layers

    stats = {}
    for label, index in (
        ("first", 0),
        ("mid", expected_layers // 2),
        ("last", expected_layers - 1),
    ):
        item = layer_stats(client, summary["job_id"], index)
        item.pop("image")
        item.pop("array")
        stats[label] = item
        assert item["solid_pixels"] > 0, f"real STEP {label} layer is empty"
    last_z = job["layers_meta"][-1]["z_mm"]
    raw_last_z = (expected_layers - 0.5) * 0.1
    clamp_applied = raw_last_z > max(0.0, z_max - 0.05) + 1e-9
    stats["last"]["z_mm"] = last_z
    stats["last"]["raw_sampling_z_mm"] = raw_last_z
    stats["clamp_applied"] = bool(clamp_applied)

    world_mesh = mesh.copy()
    world_mesh.vertices = final_world
    hole = None
    hole_layer_index = None
    for index in [expected_layers // 2] + [
        expected_layers // 2 + step for step in range(4, expected_layers, 4)
    ]:
        if index >= expected_layers:
            break
        probe = find_hole(
            world_mesh,
            job["layers_meta"][index]["z_mm"],
            job["image_width_px"],
            job["image_height_px"],
            job["mm_per_px"],
        )
        if probe is None:
            continue
        _, _, arr = read_layer(client, summary["job_id"], index)
        probe["is_jet"] = bool(arr[probe["row"], probe["col"]])
        hole_layer_index = index
        hole = probe
        if not probe["is_jet"]:
            break
    assert hole is not None, "no interior hole found"
    assert hole["is_jet"] is False, hole

    mid_content, _, _ = read_layer(client, summary["job_id"], expected_layers // 2)
    (EVIDENCE_DIR / "backend-v2-realstep-layer-mid.png").write_bytes(mid_content)
    last_content, _, _ = read_layer(client, summary["job_id"], expected_layers - 1)
    (EVIDENCE_DIR / "backend-v2-realstep-layer-last.png").write_bytes(last_content)
    hole_content, _, _ = read_layer(client, summary["job_id"], hole_layer_index)
    (EVIDENCE_DIR / "backend-v2-realstep-layer-hole.png").write_bytes(hole_content)

    real = {
        "open": {
            "model_id": first["model_id"],
            "seconds_first_open": round(first_seconds, 3),
            "seconds_cached_open": round(second_seconds, 4),
            "cached_first": first["cached"],
            "cached_second": second["cached"],
            "format": first["format"],
            "triangle_count": first["triangle_count"],
            "raw_extents_mm": first["raw_extents_mm"],
            "is_watertight": first["is_watertight"],
            "candidate_face_count": len(candidates),
            "max_face_area_mm2": max(face["area"] for face in candidates),
            "bottom_face": next(
                face for face in candidates
                if all(abs(a - b) < 1e-4 for a, b in zip(face["normal"], [0.0, 0.0, -1.0]))
            ),
            "glb_bytes": len(glb.content),
            "glb_faces": int(len(mesh.faces)),
        },
        "slice": {
            "transform": {"rotation_deg": rotation, "shrinkage": shrinkage, "position_mm": list(position)},
            "z_max_mm": z_max,
            "expected_layers": int(expected_layers),
            "job": {
                "total_layers": job["total_layers"],
                "completed_layers": job["completed_layers"],
                "progress": job["progress"],
                "seconds": round(slice_seconds, 3),
                "poll_seconds": round(poll_seconds, 3),
                "transformed_bounds_mm": job["transformed_bounds_mm"],
            },
            "image_px": [job["image_width_px"], job["image_height_px"]],
            "mm_per_px": job["mm_per_px"],
            "layer_files": layer_count,
            "disk_mb": round(disk_mb, 3),
            "samples": stats,
            "hole_pixel": {"layer_index": hole_layer_index, **hole},
        },
    }
    client.delete(f"/api/slice/jobs/{summary['job_id']}")
    return real


def upload_tall(client) -> dict:
    mesh = trimesh.creation.box(
        extents=[20.0, 20.0, 100.0],
        transform=trimesh.transformations.translation_matrix([0.0, 0.0, 50.0]),
    )
    data = trimesh.exchange.stl.export_stl(mesh)
    response = client.post(
        "/api/models/upload",
        files={"file": ("stress_20x20x100.stl", io.BytesIO(data), "application/octet-stream")},
    )
    response.raise_for_status()
    return response.json()


def tall_payload(model_id: str, layer_height_um: float = 50.0) -> dict:
    return {
        "model_id": model_id,
        "bed_size_mm": {"x": 200.0, "y": 200.0, "z": 150.0},
        "transform": {
            "position_mm": {"x": 100.0, "y": 100.0, "z": 50.0},
            "rotation_deg": {"x": 0.0, "y": 0.0, "z": 0.0},
            "uniform_scale": 1.0,
            "shrinkage": {"x": 1.0, "y": 1.0, "z": 1.0},
        },
        "slice_params": {"layer_height_um": layer_height_um, "dpi": 600},
    }


def run_stress(client, cache_settings: Settings) -> dict:
    model = upload_tall(client)
    baseline_rss = rss_mb()
    started = time.monotonic()
    created = client.post("/api/slice/jobs", json=tall_payload(model["model_id"]))
    created.raise_for_status()
    summary = created.json()
    assert summary["estimated_layers"] == 2000
    job, poll_seconds = poll(client, summary["job_id"], timeout=1800.0)
    elapsed = time.monotonic() - started
    assert job["status"] == "completed", job
    assert job["total_layers"] == job["completed_layers"] == 2000
    assert len(job["layers_meta"]) == 2000
    peak_rss = rss_mb()

    layer_count, disk_mb = disk_job_mb(cache_settings, summary["job_id"])
    assert layer_count == 2000
    stats = {}
    for label, index in (("first", 0), ("mid", 1000), ("last", 1999)):
        item = layer_stats(client, summary["job_id"], index)
        item.pop("image")
        item.pop("array")
        stats[label] = item
    sample_content, _, _ = read_layer(client, summary["job_id"], 1000)
    (EVIDENCE_DIR / "backend-v2-stress-layer-mid.png").write_bytes(sample_content)

    result = {
        "model_id": model["model_id"],
        "model": {
            "extents_mm": model["raw_extents_mm"],
            "triangle_count": model["triangle_count"],
        },
        "job": {
            "total_layers": job["total_layers"],
            "completed_layers": job["completed_layers"],
            "progress": job["progress"],
            "seconds": round(elapsed, 3),
            "poll_seconds": round(poll_seconds, 3),
            "image_px": [job["image_width_px"], job["image_height_px"]],
        },
        "rss_mb": {"baseline": round(baseline_rss, 1), "peak_process": round(peak_rss, 1)},
        "disk": {
            "layer_files": layer_count,
            "total_mb": round(disk_mb, 3),
            "avg_kb_per_layer": round(disk_mb * 1000.0 / layer_count, 2),
        },
        "samples": stats,
    }
    client.delete(f"/api/slice/jobs/{summary['job_id']}")
    return result


def run_cancel(client, cache_settings: Settings, model_id: str) -> dict:
    created = client.post("/api/slice/jobs", json=tall_payload(model_id))
    created.raise_for_status()
    job_id = created.json()["job_id"]
    job_dir = cache_settings.jobs_dir / job_id
    assert job_dir.is_dir()

    started = time.monotonic()
    while time.monotonic() - started < 30.0:
        snapshot = client.get(f"/api/slice/jobs/{job_id}").json()
        if snapshot["completed_layers"] >= 2:
            break
        if snapshot["status"] in {"completed", "failed"}:
            break
        time.sleep(0.02)
    before = client.get(f"/api/slice/jobs/{job_id}").json()

    delete_started = time.monotonic()
    response = client.delete(f"/api/slice/jobs/{job_id}")
    assert response.status_code == 200
    delete_seconds = time.monotonic() - delete_started
    assert not job_dir.exists()
    assert client.get(f"/api/slice/jobs/{job_id}").status_code == 404

    result = {
        "job_id": job_id,
        "status_before_delete": before["status"],
        "completed_layers_before_delete": before["completed_layers"],
        "delete_seconds": round(delete_seconds, 4),
        "response": response.json(),
        "job_dir_removed": True,
        "get_after_delete_status": 404,
        "jobs_dir_remaining": sorted(
            path.name for path in cache_settings.jobs_dir.iterdir() if path.is_dir()
        ),
    }
    return result


def main() -> int:
    EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
    assert STEP_FILE.is_file(), STEP_FILE
    temp_dir = Path(tempfile.mkdtemp(prefix="bjam-v2-evidence-"))
    cache_settings = Settings(cache_dir=temp_dir / "cache")
    evidence: dict = {
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "python_peak_rss_start_mb": round(rss_mb(), 1),
    }
    app = create_app(cache_settings)
    try:
        with TestClient(app) as client:
            evidence["health"] = client.get("/api/health").json()
            evidence["real_step"] = run_real_step(client, cache_settings)
            evidence["stress_2000_layers_50um"] = run_stress(client, cache_settings)
            evidence["cancel"] = run_cancel(
                client,
                cache_settings,
                evidence["stress_2000_layers_50um"]["model_id"],
            )
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)
    evidence["python_peak_rss_mb"] = round(rss_mb(), 1)

    (EVIDENCE_DIR / "backend-v2-evidence.json").write_text(
        json.dumps(evidence, ensure_ascii=False, indent=2, default=str), encoding="utf-8"
    )
    text = render_summary(evidence)
    (EVIDENCE_DIR / "backend-v2-summary.txt").write_text(text, encoding="utf-8")
    (EVIDENCE_DIR / "backend-v2-stdout.txt").write_text(text, encoding="utf-8")
    print(text)
    print(f"evidence: {EVIDENCE_DIR / 'backend-v2-evidence.json'}")
    return 0


def render_summary(evidence: dict) -> str:
    real = evidence["real_step"]
    stress = evidence["stress_2000_layers_50um"]
    cancel = evidence["cancel"]
    lines = [
        "BJAM backend V2.0 acceptance evidence",
        f"health: {evidence['health']}",
        f"STEP first open: {real['open']['triangle_count']} tris, extents={real['open']['raw_extents_mm']}, "
        f"candidates={real['open']['candidate_face_count']}, max_area={real['open']['max_face_area_mm2']:.3f} mm2, "
        f"{real['open']['seconds_first_open']} s; cached second={real['open']['cached_second']} "
        f"({real['open']['seconds_cached_open']} s)",
        f"STEP slice rx/ry/rz=30/20/45 shrink=1.15/1.15/1.20 @600dpi: "
        f"{real['slice']['job']['completed_layers']}/{real['slice']['expected_layers']} layers "
        f"in {real['slice']['job']['seconds']} s, {real['slice']['image_px'][0]}x{real['slice']['image_px'][1]} px, "
        f"disk={real['slice']['disk_mb']} MB",
        f"STEP layers: first/mid/last solid="
        f"{real['slice']['samples']['first']['solid_pixels']}/"
        f"{real['slice']['samples']['mid']['solid_pixels']}/"
        f"{real['slice']['samples']['last']['solid_pixels']}; "
        f"last z={real['slice']['samples']['last']['z_mm']} (raw {real['slice']['samples']['last']['raw_sampling_z_mm']:.3f}, "
        f"clamped={real['slice']['samples']['clamp_applied']})",
        f"STEP hole probe: layer {real['slice']['hole_pixel']['layer_index']} "
        f"area={real['slice']['hole_pixel']['area_mm2']:.3f} mm2 pixel_is_jet="
        f"{real['slice']['hole_pixel']['is_jet']}",
        f"stress 2000 layers @50um/600dpi: {stress['job']['seconds']} s, "
        f"peak RSS {stress['rss_mb']['peak_process']} MB, disk {stress['disk']['total_mb']} MB "
        f"({stress['disk']['avg_kb_per_layer']} KB/layer)",
        f"cancel: status_before={cancel['status_before_delete']} "
        f"layers={cancel['completed_layers_before_delete']} delete={cancel['delete_seconds']} s, "
        f"dir_removed={cancel['job_dir_removed']}, GET={cancel['get_after_delete_status']}, "
        f"remaining_jobs={cancel['jobs_dir_remaining']}",
    ]
    return "\n".join(lines) + "\n"


if __name__ == "__main__":
    if "--render-only" in sys.argv:
        source = json.loads(
            (EVIDENCE_DIR / "backend-v2-evidence.json").read_text(encoding="utf-8")
        )
        output = render_summary(source)
        (EVIDENCE_DIR / "backend-v2-summary.txt").write_text(output, encoding="utf-8")
        (EVIDENCE_DIR / "backend-v2-stdout.txt").write_text(output, encoding="utf-8")
        print(output)
        raise SystemExit(0)
    raise SystemExit(main())

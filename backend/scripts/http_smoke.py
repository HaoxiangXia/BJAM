#!/usr/bin/env python3
"""Real HTTP smoke test against a running uvicorn (127.0.0.1:8000)."""

from __future__ import annotations

import io
import json
import math
import time
from pathlib import Path

import httpx
import numpy as np
import trimesh
from PIL import Image

BASE = "http://127.0.0.1:8000"
STEP_FILE = Path("/home/xiang/BJAM/A1侧吹挤出机固定.STEP")
EVIDENCE = Path("/home/xiang/BJAM/.herdr-work/evidence")
OUT = EVIDENCE / "backend-http-evidence.json"


def main() -> int:
    result: dict = {"base": BASE}
    with httpx.Client(base_url=BASE, timeout=300.0) as client:
        result["health"] = client.get("/api/health").json()

        with STEP_FILE.open("rb") as handle:
            upload = client.post(
                "/api/models/upload",
                files={"file": (STEP_FILE.name, handle, "application/octet-stream")},
            )
        upload.raise_for_status()
        model = upload.json()
        result["upload"] = model

        preview = client.get(model["preview_mesh_url"])
        preview.raise_for_status()
        mesh = trimesh.load(io.BytesIO(preview.content), file_type="stl", force="mesh")
        result["preview"] = {
            "content_type": preview.headers.get("content-type"),
            "faces": int(len(mesh.faces)),
            "bounds_center": np.add(mesh.bounds[0], mesh.bounds[1]).tolist(),
        }

        size_z = model["raw_bounds_mm"]["size"][2]
        request = {
            "model_id": model["model_id"],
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
        while True:
            job = client.get(f"/api/slice/jobs/{summary['job_id']}").json()
            if job["status"] in {"completed", "failed", "cancelled"}:
                break
            if time.monotonic() - started > 180:
                raise TimeoutError(job)
            time.sleep(0.1)
        result["job_summary"] = summary
        result["job"] = {
            "status": job["status"],
            "seconds": round(time.monotonic() - started, 3),
            "total_layers": job["total_layers"],
            "completed_layers": job["completed_layers"],
            "model_z_min_mm": job["model_z_min_mm"],
            "model_z_max_mm": job["model_z_max_mm"],
            "transformed_bounds_mm": job["transformed_bounds_mm"],
        }
        assert job["status"] == "completed", job

        samples = []
        for index in (0, 220, 330):
            response = client.get(f"/api/slice/jobs/{summary['job_id']}/layers/{index}")
            response.raise_for_status()
            image = Image.open(io.BytesIO(response.content))
            arr = np.asarray(image)
            meta = job["layers_meta"][index]
            samples.append(
                {
                    "index": index,
                    "z_mm": meta["z_mm"],
                    "mode": image.mode,
                    "size_px": list(image.size),
                    "coverage_pct": meta["coverage_pct"],
                    "solid_pixels": int(arr.sum()),
                    "png_bytes": len(response.content),
                }
            )
            if index == 220:
                (EVIDENCE / "backend-http-layer-0220.png").write_bytes(response.content)
        result["samples"] = samples

        deleted = client.delete(f"/api/slice/jobs/{summary['job_id']}")
        deleted.raise_for_status()
        result["delete"] = deleted.json()
        result["get_after_delete_status"] = client.get(
            f"/api/slice/jobs/{summary['job_id']}"
        ).status_code
        result["layer_after_delete_status"] = client.get(
            f"/api/slice/jobs/{summary['job_id']}/layers/0"
        ).status_code

    OUT.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

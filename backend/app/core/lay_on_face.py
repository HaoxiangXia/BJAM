"""Convex-hull coplanar clustering for the "lay on face" feature.

Algorithm (brief-v2 §3.2, PRD_v2 §6.3):

1. Build the 3D convex hull of the normalised mesh.
2. Cluster hull triangles whose outward normals differ by less than 1.0° and
   whose vertices lie within 0.05 mm of the same supporting plane.
3. Keep clusters larger than ``max(0.5% of the largest plane, 2.0 mm²)``;
   when that filters everything (spheres and other curved hulls) fall back to
   the 12 largest hull triangles.
4. Emit ``id`` / unit ``normal`` / on-plane ``centroid`` / ``area`` /
   ``triangles`` in normalised local coordinates (the same frame as
   ``mesh.glb``) so the frontend can feed them straight into a
   ``BufferGeometry``.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any

import numpy as np
import trimesh

NORMAL_ANGLE_DEG = 1.0
PLANE_TOLERANCE_MM = 0.05
MIN_AREA_RATIO = 0.005
MIN_AREA_MM2 = 2.0
FALLBACK_FACE_COUNT = 12


@dataclass
class _Cluster:
    normal: np.ndarray
    offset: float
    area: float = 0.0
    weighted_center: np.ndarray = field(default_factory=lambda: np.zeros(3))
    triangles: list[int] = field(default_factory=list)


def _unit(vector: np.ndarray) -> np.ndarray:
    length = float(np.linalg.norm(vector))
    if length <= 1e-12:
        return np.zeros(3, dtype=np.float64)
    return vector / length


def _face_payload(
    cluster: _Cluster,
    hull: trimesh.Trimesh,
    face_id: int,
) -> dict[str, Any]:
    normal = cluster.normal
    centroid = cluster.weighted_center / cluster.area
    # Keep the reported centroid exactly on the supporting plane.
    centroid = centroid - normal * (
        float(np.dot(normal, centroid)) - cluster.offset
    )
    triangles: list[list[float]] = []
    for face_index in cluster.triangles:
        vertices = hull.vertices[hull.faces[face_index]]
        triangles.append(vertices.ravel().tolist())
    return {
        "id": int(face_id),
        "normal": normal.tolist(),
        "centroid": centroid.tolist(),
        "area": round(float(cluster.area), 6),
        "triangles": triangles,
    }


def compute_candidate_faces(mesh: trimesh.Trimesh) -> list[dict[str, Any]]:
    """Return the placeable candidate faces of ``mesh`` (may be empty)."""
    try:
        hull = mesh.convex_hull
    except Exception:  # noqa: BLE001 - a broken hull must not fail the import
        return []
    if hull is None or len(hull.faces) == 0 or len(hull.vertices) == 0:
        return []

    normals = np.asarray(hull.face_normals, dtype=np.float64)
    centers = np.asarray(hull.triangles_center, dtype=np.float64)
    areas = np.asarray(hull.area_faces, dtype=np.float64)
    cos_limit = math.cos(math.radians(NORMAL_ANGLE_DEG))

    clusters: list[_Cluster] = []
    for index in range(len(hull.faces)):
        area = float(areas[index])
        if not math.isfinite(area) or area <= 0.0:
            continue
        normal = _unit(normals[index])
        center = centers[index]
        offset = float(np.dot(normal, center))
        vertices = hull.vertices[hull.faces[index]]
        for cluster in clusters:
            if (
                float(np.dot(normal, cluster.normal)) >= cos_limit
                and np.max(np.abs(vertices @ cluster.normal - cluster.offset))
                <= PLANE_TOLERANCE_MM
            ):
                cluster.triangles.append(index)
                cluster.area += area
                cluster.weighted_center += center * area
                break
        else:
            clusters.append(
                _Cluster(
                    normal=normal.copy(),
                    offset=offset,
                    area=area,
                    weighted_center=center * area,
                    triangles=[index],
                )
            )

    if not clusters:
        return []

    max_area = max(cluster.area for cluster in clusters)
    threshold = max(max_area * MIN_AREA_RATIO, MIN_AREA_MM2)
    kept = [cluster for cluster in clusters if cluster.area > threshold]
    if not kept:
        # Extreme curved hull: fall back to the largest individual hull faces.
        fallback = sorted(range(len(hull.faces)), key=lambda i: float(areas[i]), reverse=True)
        kept = []
        for index in fallback[:FALLBACK_FACE_COUNT]:
            area = float(areas[index])
            center = centers[index]
            normal = _unit(normals[index])
            kept.append(
                _Cluster(
                    normal=normal,
                    offset=float(np.dot(normal, center)),
                    area=area,
                    weighted_center=center * area,
                    triangles=[index],
                )
            )

    kept.sort(key=lambda cluster: cluster.area, reverse=True)
    return [_face_payload(cluster, hull, face_id) for face_id, cluster in enumerate(kept)]

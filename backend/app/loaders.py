"""STL / STEP import, mesh cleanup and normalisation."""

from __future__ import annotations

import io
import logging
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import trimesh

logger = logging.getLogger(__name__)

STEP_SCALE_TO_MM = 1000.0  # cascadio writes glTF, whose unit is the metre


class ModelParseError(Exception):
    """Raised for every user-visible import failure (maps to HTTP 400)."""


@dataclass
class ParsedMesh:
    mesh: trimesh.Trimesh
    format: str
    warnings: list[str]
    triangle_count: int


def _clean_mesh(mesh: trimesh.Trimesh) -> trimesh.Trimesh:
    """Weld vertices and drop degenerate / duplicate faces.

    Binary STL and glTF both duplicate vertices per face; without welding a
    CAD part would look non-watertight and closed sections would be lost.
    """
    if len(mesh.vertices) == 0 or len(mesh.faces) == 0:
        raise ModelParseError("模型不包含任何三角面片（空网格）")
    if not np.isfinite(mesh.vertices).all():
        raise ModelParseError("模型顶点包含非法数值（NaN/Inf），文件可能已损坏")

    mesh.merge_vertices()
    mesh.update_faces(mesh.nondegenerate_faces())
    if len(mesh.faces) == 0:
        raise ModelParseError("模型所有三角面片均退化，无法切片")
    mesh.update_faces(mesh.unique_faces())
    mesh.remove_unreferenced_vertices()
    mesh.merge_vertices()
    if len(mesh.faces) == 0:
        raise ModelParseError("模型所有三角面片均退化，无法切片")
    return mesh


def _normalise(mesh: trimesh.Trimesh) -> trimesh.Trimesh:
    mesh = _clean_mesh(mesh)
    size = np.ptp(mesh.bounds, axis=0)
    if not np.isfinite(size).all():
        raise ModelParseError("模型包围盒包含非法数值")
    if np.any(size < 1e-9):
        raise ModelParseError("模型包围盒至少有一个轴尺寸为 0，无法作为实体切片")
    # Frozen contract: local origin is the AABB centre.
    mesh.apply_translation(-mesh.bounds.mean(axis=0))
    mesh.vertices = np.asarray(mesh.vertices, dtype=np.float64)
    return mesh


def _warnings_for(mesh: trimesh.Trimesh) -> list[str]:
    warnings: list[str] = []
    if not mesh.is_watertight:
        warnings.append(
            "网格非封闭（存在开放边界），已按三角形截面处理；切片轮廓可能出现缺口。"
        )
    return warnings


def load_stl(path: Path) -> ParsedMesh:
    try:
        loaded = trimesh.load(str(path), file_type="stl", force="mesh")
    except Exception as exc:  # trimesh raises a wide range of parser errors
        raise ModelParseError(f"STL 文件解析失败：{exc}") from exc
    if loaded is None or isinstance(loaded, trimesh.Scene):
        raise ModelParseError("STL 文件解析失败：未能得到三角网格")
    if not isinstance(loaded, trimesh.Trimesh):
        raise ModelParseError("STL 文件解析失败：返回了非网格对象")
    mesh = _normalise(loaded)
    return ParsedMesh(
        mesh=mesh,
        format="stl",
        warnings=_warnings_for(mesh),
        triangle_count=int(len(mesh.faces)),
    )


def load_step(
    path: Path, linear_deflection: float, angular_deflection: float
) -> ParsedMesh:
    try:
        import cascadio
    except ImportError as exc:  # pragma: no cover - installation guard
        raise ModelParseError(
            "STEP/STP 解析组件 cascadio 不可用，请在后端环境安装 cascadio。"
        ) from exc

    try:
        data = path.read_bytes()
        glb = cascadio.load(
            data,
            file_type="step",
            tol_linear=float(linear_deflection),
            tol_angular=float(angular_deflection),
            merge_primitives=True,
            use_parallel=True,
        )
    except Exception as exc:
        raise ModelParseError(f"STEP/STP 文件解析失败：{exc}") from exc
    if not glb:
        raise ModelParseError("STEP/STP 文件解析失败：OpenCASCADE 未返回网格数据")

    try:
        scene = trimesh.load(io.BytesIO(glb), file_type="glb")
        if isinstance(scene, trimesh.Scene):
            if len(scene.geometry) == 0:
                raise ModelParseError("STEP/STP 文件不含任何实体几何")
            mesh = scene.to_mesh()
        elif isinstance(scene, trimesh.Trimesh):
            mesh = scene
        else:
            raise ModelParseError("STEP/STP 文件解析失败：无法构建三角网格")
    except ModelParseError:
        raise
    except Exception as exc:
        raise ModelParseError(f"STEP/STP 网格转换失败：{exc}") from exc

    # cascadio emits glTF (metres) regardless of the original STEP unit.
    mesh.apply_scale(STEP_SCALE_TO_MM)
    mesh = _normalise(mesh)
    return ParsedMesh(
        mesh=mesh,
        format="step",
        warnings=_warnings_for(mesh),
        triangle_count=int(len(mesh.faces)),
    )


def parse_model(
    path: Path,
    suffix: str,
    linear_deflection: float = 0.01,
    angular_deflection: float = 0.1,
) -> ParsedMesh:
    suffix = suffix.lower()
    if suffix == ".stl":
        return load_stl(path)
    if suffix in {".step", ".stp"}:
        return load_step(path, linear_deflection, angular_deflection)
    raise ModelParseError(f"不支持的文件格式：{suffix or '未知'}（仅支持 .stl / .step / .stp）")


def export_binary_stl(mesh: trimesh.Trimesh) -> bytes:
    """Binary STL bytes with Z-Up coordinates (no axis conversion)."""
    return trimesh.exchange.stl.export_stl(mesh)

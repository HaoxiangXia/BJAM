# BJAM V2.0 后端

Python 3.12 + FastAPI + trimesh + cascadio(OpenCASCADE) + Pillow。
V2.0 冻结契约见 `../.herdr-work/brief-v2.md` 与 `../docs/PRD_v2.md`。

## 启动

```bash
cd backend
uv venv .venv --python 3.12
uv pip install --python .venv/bin/python -r requirements.txt
.venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8000
```

前端 Vite 开发服务器监听 `127.0.0.1:5173` 并将 `/api` 代理到
`http://127.0.0.1:8000`。CORS 同时允许 `http://localhost:5173` 与
`http://127.0.0.1:5173`。

## 模块

```
app/
├── main.py                 # 路由注册 + CORS
├── config.py               # 环境变量与缓存目录
├── schemas.py              # Pydantic v2 契约（slice_params 不再含 polarity/mirror）
├── core/
│   ├── transform.py        # v_world = t + s ⊙ (R_xyz · (u · v_local))、AABB、层几何
│   ├── loader.py           # STL/STEP 解析、GLB + candidate_faces 永久缓存
│   ├── lay_on_face.py      # 凸包共面聚类候选底面
│   └── job_manager.py      # 异步任务、进度、取消、目录清理
└── engine/
    ├── base.py             # SlicerEngine 协议
    └── python_slicer.py    # 分块 section_multiplane + 流式 1-bit PNG
rust_core/README.md         # PyO3 替换边界说明（不实现 Rust）
```

## HTTP 契约（V2.0）

| 接口 | 方法 | 说明 |
| --- | --- | --- |
| `/api/health` | GET | `version: 2.0.0` |
| `/api/models/open` | POST | JSON `{"file_path": "/abs/part.step"}`；路径不存在 404、扩展名非法 400 |
| `/api/models/upload` | POST | multipart `file`（≤200 MB，`.stl/.step/.stp`） |
| `/api/models/{id}/mesh.glb` | GET | `model/gltf-binary`，`Cache-Control: public, max-age=86400` |
| `/api/slice/jobs` | POST | `bed_size_mm` / `transform` / `slice_params`；越界 `400 {"detail":{"code":"out_of_bounds",...}}`；成功 `202` |
| `/api/slice/jobs/{id}` | GET | 进度、`layers_meta`（完成时全量，含 `z_mm`/`coverage_pct`） |
| `/api/slice/jobs/{id}/layers/{i}` | GET | 1-bit PNG，`1 = 喷射` |
| `/api/slice/jobs/{id}` | DELETE | 取消 + 删除任务目录；删除后 GET 返回 404 |

`candidate_faces`、GLB 与 `candidate_faces.json` 在首次导入时生成，缓存键为
`realpath + size + mtime`；同一文件二次打开 `cached: true` 且不重新解析 CAD。

## 缓存

`backend/.cache/models/<model_id>/{mesh.glb,candidate_faces.json,meta.json}`，
切片层位于 `backend/.cache/jobs/<job_id>/layers/`。可用 `BJAM_CACHE_DIR` 覆盖根目录；
`BJAM_MAX_UPLOAD_BYTES`、`BJAM_MAX_IMAGE_DIM`、`BJAM_MAX_IMAGE_PIXELS`、
`BJAM_MAX_JOB_LAYERS`（默认 10000）、`BJAM_MAX_JOB_DISK_BYTES`（默认 4 GiB）和
`BJAM_SLICE_WORKERS` 调整运行参数。取消时任务立即从查询中移除，运行任务在写入结束后
清理输出。正常关闭时后端清理本实例的任务目录。

## 测试与证据

```bash
cd backend
.venv/bin/pytest -q
.venv/bin/python scripts/v2_evidence.py
```

`scripts/v2_evidence.py` 写入 `/home/xiang/BJAM/.herdr-work/evidence/backend-v2-*`：
真实 STEP 打开/缓存命中/600 DPI 旋转 + 非均匀收缩切片、2000 层 50 μm 压测与取消清理。

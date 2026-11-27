# BJAM V1.0 后端

Python 3.12 + FastAPI + trimesh + cascadio(OpenCASCADE) + Pillow。

## 启动

```bash
cd backend
uv venv .venv --python 3.12
uv pip install --python .venv/bin/python -r requirements.txt
.venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8000
```

前端 Vite 开发服务器监听 `127.0.0.1:5173` 并将 `/api` 代理到 `http://127.0.0.1:8000`。
CORS 同时允许 `http://localhost:5173` 与 `http://127.0.0.1:5173`。

## 缓存

上传后的规范化 Binary STL（STL 真值）和切片 PNG 位于 `backend/.cache/`，
可用环境变量 `BJAM_CACHE_DIR` 覆盖。可用 `BJAM_MAX_UPLOAD_BYTES`、
`BJAM_SLICE_WORKERS`、`BJAM_SAVE_WORKERS` 调整运行参数。

## 测试

```bash
cd backend
.venv/bin/pytest
```

真实 CAD 联调脚本：

```bash
.venv/bin/python scripts/real_cad_check.py
```

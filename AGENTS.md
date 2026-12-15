# AGENTS.md — BJAM 3D 排版与切片预览系统

面向在本仓库协作的编码代理。动手前先读本文件与 `docs/PRD_v2.md`。

## 1. 项目定位与当前进度

- **产品定位**：面向金属粘结剂喷射（BJAM）工艺的离线 3D 排版与 1-bit 黑白位图切片预览软件（无支撑、支持三轴独立烧结收缩补偿）。
- **当前状态**：
  - **已完成（Web 内核，M2–M4 + M1 Web 侧）**：`.stl`/`.step` 解析与 `.glb` 缓存、3D 排版与选择底面、4 步矩阵变换、异步流式 1-bit PNG 切片、3D 实时剖切贴图与 2D 像素级双屏联动预览。
  - **待完成（桌面化交付，M1 桌面壳 + M5）**：`src-tauri/`（Tauri v2 Rust 外壳）、`backend/app/cli.py`（`--port 0` 动态端口握手 + `--parent-pid` Watchdog）、`backend/pyinstaller.spec` 与 `.github/workflows/build-windows.yml`（Windows 绿色便携版）。

## 2. 技术栈与目录结构

- **后端（`backend/`）**：Python **3.12+**（`uv` 管理）、FastAPI、Uvicorn、`trimesh`、`cascadio`（OpenCASCADE `.step`）、`shapely`、`numpy`、`Pillow`。
  - `app/main.py`：FastAPI 路由与 CORS
  - `app/config.py`：环境变量与缓存路径/预算限制
  - `app/schemas.py`：Pydantic v2 请求契约
  - `app/core/transform.py`：前后端对齐的 4 步矩阵、世界 AABB 与层几何
  - `app/core/loader.py`：STL/STEP 解析、中心归零、GLB 与 `candidate_faces.json` 永久缓存
  - `app/core/lay_on_face.py`：凸包共面聚类候选底面（按统一法向逐顶点校验 `<= 0.05 mm`）
  - `app/core/job_manager.py`：异步任务队列、进度、取消与目录清理
  - `app/engine/base.py` / `python_slicer.py`：`SlicerEngine` 协议与 V1 Python 切片实现
  - `rust_core/README.md`：V2 PyO3 替换边界说明（当前不实现 Rust 计算核）
- **前端（`frontend/`）**：Vue 3（Composition API + TypeScript）、Vite、Pinia、Three.js、Element Plus（`bun` / `npm` 均可，推荐 `bun`）。
  - `src/api/client.ts`：HTTP 请求封装（开发态 `/api` 代理至 `127.0.0.1:8000`）
  - `src/stores/slicerStore.ts`：全局排版、切片任务快照、图层原子发布与共享 LRU 缓存调度
  - `src/three/`：`SceneManager.ts`（按需渲染）、`ModelRig.ts`、`LayOnFaceOverlay.ts`、`SliceClipPreview.ts`
  - `src/components/`：`TopBar.vue`、`ParamPanel.vue`、`Viewport3D.vue`、`SliceViewer2D.vue`、`LayerSlider.vue`、`CommitNumberInput.vue`
  - `src/utils/`：`geometry.ts`、`slicing.ts`、`layerCache.ts`、`sliceRender.ts`、`numberInput.ts`
- **文档（`docs/`）**：`PRD_v2.md`（当前主规格）、`PRD_v1.md`（历史 MVP）、`perf_slice_preview_2026-11-28.md`。

## 3. 常用开发与验证命令

```bash
# 后端启动
cd backend
.venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8000

# 后端测试（含真实 STEP 用例，约 30s；隔离缓存避免污染本地 .cache）
cd backend
BJAM_CACHE_DIR=/tmp/bjam-test-cache .venv/bin/pytest -q
# 仅跑快速测试（跳过真实 STEP）
BJAM_CACHE_DIR=/tmp/bjam-test-cache .venv/bin/pytest -q -m "not real_cad"

# 前端启动
cd frontend
bun run dev

# 前端类型检查、单测与生产构建
cd frontend
npm run typecheck
npm run test
npm run build
```

> 本地根目录如存在 `A1侧吹挤出机固定.STEP`（已被 `.gitignore` 忽略），为只读真实测试夹具，严禁修改或提交。

## 4. 不可破坏的核心工程约束

1. **全局 Z-up 与 4 步矩阵顺序（前后端 1:1 严禁调换）**：
   - 场景初始化前必须 `THREE.Object3D.DEFAULT_UP.set(0, 0, 1)`。
   - 变换公式：`v_world = t + s ⊙ (R_xyz(rx, ry, rz) · (u · v_local))`（先统一缩放 `u`，再内旋 XYZ，再世界轴收缩补偿 `s`，最后世界平移 `t`）。
   - 贴底与居中只改平移 `t`，且必须基于补偿后的真实世界 AABB；允许合法悬空（`min.z > 0`），切片前严禁将 `z_min` 归零。
2. **几何与图像真值一致性**：
   - 归一化网格、GLB、候选面与切片必须共享同一量化顶点精度，避免首次导入与重启缓存重载层数不一致。
   - `rasterize_layer` 必须按包含深度（外环→孔→岛）绘制，并对多体 STEP 截面取并集，禁止按净面积 `polygon.area` 排序（会擦除薄框内的实体岛）。
   - 层采样高度：标准中点 `(i + 0.5) * h` 不超过 `z_max` 时直接采用，仅超出模型顶部时取截断区间 `[i*h, z_max]` 中点。
3. **3D/2D 切片预览约定**：
   - 后端基准 1-bit PNG 固定 `1 = 喷射`、`0 = 不喷`；反色（`white_jet`/`black_jet`）与镜像（`mirror_x`/`mirror_y`）在前端 0 ms 本地生效，不触发后端重切。
   - `ImageBitmap` 上传 WebGL 忽略 `UNPACK_FLIP_Y_WEBGL`，纹理统一 `flipY = false`，在 Shader 中显式翻转基准 V（`1.0 - vUv.y`）并按物理栅格尺寸对齐；`discard` 永远只按原始喷射位判断，`black_jet` 只换高亮色。
   - Preview 镜像需让 3D 剖切模型、幽灵轮廓与彩色贴面共用同一镜像中心，且不得污染 Prepare 态的真实排版坐标。
4. **前端性能与显存红线**：
   - 保持按需渲染（`OnDemandRenderLoop`），禁止常驻空转 `requestAnimationFrame`。
   - 共享图层 LRU 缓存受层数（30 层）与字节预算（512 MiB）双重限制；淘汰/切任务时必须调用 `bitmap.close()` 和 `texture.dispose()`；切到纯 2D 时释放 GPU 纹理。
   - 异步请求（切片提交、轮询、GLB 载入、切层）必须带请求代次/取消控制与快照隔离，防止迟到响应复活已取消任务或覆盖用户新编辑。

## 5. 范围边界与反过度设计原则

- **V1 明确不做**（见 `docs/PRD_v2.md` §3.2）：任何 FDM 概念（填充/支撑/挤出机）、ZIP/G-code/Klipper 输出、Clipper2 偏移、工艺预设管理、多模型同盘、2.5D 阶梯挤出预览。
- **定位是单人本地离线软件**：保持实现简单直接，不要引入面向公网多租户的过度防御（如 Session Token 鉴权、文件授权白名单、OpenAPI 代码生成流水线、服务端前端幂等映射表、WebGL 分块拼图 Shader 或多进程 Worker 池）。
- **改动验收**：修改后端后跑 `pytest -q`，修改前端后跑 `npm run typecheck`、`npm run test` 和 `npm run build`；如涉及 UI/3D 渲染改动，需在真实浏览器中目视验证。

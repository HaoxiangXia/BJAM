# AGENTS.md — BJAM 3D 排版与切片预览系统

面向在本仓库协作的编码代理。动手前先读本文件、`docs/PRD_v5.md`、`docs/PRD_v4.md`、`docs/UI_Design_System.md` 与 `docs/Architecture_Review_and_V5_Blueprint.md`。

## 1. 项目定位与当前进度

- **产品定位**：面向金属粘结剂喷射（BJAM）工艺的离线 3D 排版与 1-bit 黑白位图切片预览桌面软件（V4.0，无支撑、支持三轴独立烧结收缩补偿、壳体与 12 种填充、多实例阵列排版与产线切片包导出）。
- **当前状态**：
  - **V1–V2 内核与桌面化交付**：`.stl`/`.step` 解析与 `.glb` 缓存、3D 排版与选择底面、4 步矩阵变换、异步流式 1-bit PNG 切片、3D 实时剖切贴图、Tauri v2 Rust 外壳（`src-tauri/`）与 Windows CI（`.github/workflows/build-windows.yml`）已落地。
  - **V3.0–V3.1 界面重构与 Rust 加速核**：收敛为单一 3D 沉浸工作台、设计系统契约层与 6 个原子组件、三轴独立缩放、`bjam_rust_core` PyO3 + `rayon` 加速核（677 层 600 DPI 实测提速约 12.3x）。
  - **V4.0–V4.1 工艺、交互与止血修复**：壁/顶/底壳体厚度（均允许 `0`）、12 种 OrcaSlicer 风格填充图案与线宽、切片包 ZIP 导出（固化极性/镜像 + `manifest.json`）、3D 点到点测量尺与工艺分析、位置世界/对象坐标切换、Ctrl 多选刚体整体变换、模型组合/拆分（`Ctrl+G`/`Ctrl+Shift+G`）与右键菜单、会话隔离运行目录（`.cache/sessions/<runId>/`）及导出读租约、`PyInstaller --onedir` + Windows NSIS 安装包。
  - **V5-A & V5-B 架构跃迁（已落地）**：后端 `PlatePlan v5.0` / `plan_hash` / 精确 `valid_bit_count` & 行 `sha256` / 尾位清零 / 8 组合导出逐位 `XOR=0`；前端零框架依赖无界面工程引擎（`frontend/src/engine/`：`ProjectDocument` + 50 步 `CommandHistory` 补丁撤销彻底修复 P1-5）、多盘管理（切换/新建/删除/整组跨盘复制）与 `.bjam` 工程文件保存/打开。

## 2. 技术栈与目录结构

- **后端（`backend/`）**：Python **3.12+**（`uv` 管理）、FastAPI、Uvicorn、`trimesh`、`cascadio`（OpenCASCADE `.step`）、`shapely`、`numpy`、`Pillow`。
  - `app/cli.py`：Sidecar 启动入口（`--port 0` 握手、`--parent-pid` 跨平台 Watchdog）
  - `app/main.py`：FastAPI 路由与 CORS
  - `app/config.py`：环境变量、冻结态便携缓存路径与预算限制
  - `app/schemas.py`：Pydantic v2 请求契约
  - `app/core/transform.py`：前后端对齐的 4 步矩阵、世界 AABB 与层几何
  - `app/core/loader.py`：STL/STEP 解析、中心归零、GLB 与 `candidate_faces.json` 永久缓存
  - `app/core/lay_on_face.py`：凸包共面聚类候选底面（按统一法向逐顶点校验 `<= 0.05 mm`）
  - `app/core/plan.py`：V5-A `PlatePlan v5.0` 规范化、确定性 `plan_hash` 与整数顶/底层计算
  - `app/core/export.py`：切片包 ZIP 导出（固化极性/镜像 + 含 `plan_hash` / `valid_bit_count` / `raster_digest` 与多实例 `items` 清单的 `manifest.json`）
  - `app/core/job_manager.py`：异步任务队列、单件/多实例合并切片、进度、取消与目录清理
  - `app/engine/base.py` / `rust_slicer.py` / `python_slicer.py` / `infill.py`：`SlicerEngine` 协议、`RustSlicer`（默认 PyO3 加速核）、`PythonSlicer` 参考回退实现与壳体/12 种填充参考算法
  - `rust_core/`：`bjam_rust_core` PyO3 + `rayon` + `flate2` 1-bit PNG 切片加速内核（`abi3-py312`，通过 `BJAM_SLICER_ENGINE=auto|rust|python` 切换）
- **前端（`frontend/`）**：Vue 3（Composition API + TypeScript）、Vite、Pinia、Three.js（`bun` 优先，亦支持 `npm`）。
  - `src/styles/`：`tokens.css`（唯一视觉变量源）、`native-feel.css`
  - `src/api/client.ts`：HTTP 请求封装（Tauri 动态端口解析与浏览器 `/api` 代理兼容）
  - `src/engine/`：纯 TypeScript 无界面工程引擎（零 Vue/Pinia/Three.js 依赖），含 `projectDocument.ts`（多盘 `ProjectDocument` 与语义摘要）、`commandHistory.ts`（50 步增量补丁撤销/重做，不误回滚侧栏数值与显隐状态）、`projectFile.ts`（`.bjam` JSON 工程校验与读写）
  - `src/stores/slicerStore.ts`：多盘活动盘投影、切片任务快照、图层原子发布与共享 LRU 缓存调度
  - `src/three/`：`SceneManager.ts`（按需渲染、打印盘舞台与低饱和工业平移 Gizmo 重涂）、`ModelRig.ts`（异构多模型模板缓存、共享几何与 `aOutlineNormal` `1.5px` 外轮廓描边）、`SelectionOverlay.ts`（`Z=0` 蓝色投影底框与 8 顶点 L 形角标）、`RotationDialOverlay.ts`（单轴 `5°` 分级刻度盘与旋转不变半径）、`LayOnFaceOverlay.ts`、`SliceClipPreview.ts`、`MeasureTool.ts`（多实例表面点到点测量尺）
  - `src/components/ui/`：6 个原子基础组件（`UiSection`、`UiJoinedAxisInput`、`UiNumberInput`、`UiSegmented`、`UiButton`、`UiTelemetryStrip`）及开发期 `UiShowcase.vue`
  - `src/components/`：`TopBar.vue`（40px 无边框标题栏 + `.bjam` 工程读写）、`ParamPanel.vue`（Blender 扁平侧栏 + 多盘切换条 + 折叠组合大纲）、`Viewport3D.vue`、`ModelContextMenu.vue`、`LayerSlider.vue`、`StatusBar.vue`（24px 底栏，剖切态亦露出已导出文件名）、`CommitNumberInput.vue`
  - `src/utils/`：`geometry.ts`、`slicing.ts`、`layerCache.ts`（1-bit filter-0 PNG 紧致 R8 解码与 30 层 / 512 MiB `SharedLayerLruCache`）、`numberInput.ts`、`tauriRuntime.ts`
- **桌面壳与 CI（`src-tauri/`、`.github/workflows/`）**：Tauri v2 Rust 外壳（`src/lib.rs`、`tauri.conf.json`、`capabilities/default.json`）、`backend/pyinstaller.spec` 与 `build-windows.yml`。
- **文档（`docs/`）**：`PRD_v5.md`（当前 V5-A/V5-B 架构跃迁规格）、`Architecture_Review_and_V5_Blueprint.md`（全栈代码审查与 V5/V6 蓝图）、`PRD_v4.md` / `PRD_v3.md` / `PRD_v2.md` / `PRD_v1.md`（历史版本）、`UI_Design_System.md`（设计系统与原子组件契约）、`windows_acceptance_checklist.md`（Windows 真机验收标准）、`perf_slice_preview_2026-11-28.md`。

## 3. 常用开发与验证命令

```bash
# 后端启动
cd backend
.venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8000

# 构建并安装 Rust/PyO3 切片加速核（maturin）
cd backend
.venv/bin/maturin build --release --manifest-path rust_core/Cargo.toml --out rust_core/target/wheels
uv pip install --python .venv/bin/python --reinstall --no-deps rust_core/target/wheels/bjam_rust_core-*.whl

# 后端测试（含真实 STEP 用例，约 30s；隔离缓存避免污染本地 .cache）
cd backend
BJAM_CACHE_DIR=/tmp/bjam-test-cache .venv/bin/pytest -q
# 指定切片内核验证（默认 auto，有 bjam_rust_core 时优先走 rust）
BJAM_CACHE_DIR=/tmp/bjam-test-cache BJAM_SLICER_ENGINE=rust .venv/bin/pytest -q
BJAM_CACHE_DIR=/tmp/bjam-test-cache BJAM_SLICER_ENGINE=python .venv/bin/pytest -q -m "not real_cad"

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
   - 变换公式：`v_world = t + s ⊙ (R_xyz(rx, ry, rz) · (k ⊙ v_local))`（先局部三轴独立缩放 `k = (kx, ky, kz)`，再内旋 XYZ，再世界轴收缩补偿 `s`，最后世界平移 `t`）。
   - 贴底与居中只改平移 `t`，且必须基于补偿后的真实世界 AABB；多实例批量排版逐件校验补偿后世界 AABB，允许合法悬空与 Z 向阵列（`min.z > 0`），切片前严禁将 `z_min` 归零，并在世界坐标下通过 `bjam_body_face_ends` 复用多体并集切片。
2. **几何与图像真值一致性**：
   - 归一化网格、GLB、候选面与切片必须共享同一量化顶点精度，避免首次导入与重启缓存重载层数不一致。
   - `rasterize_layer` 必须按包含深度（外环→孔→岛）绘制，并对多体 STEP 截面取并集，禁止按净面积 `polygon.area` 排序（会擦除薄框内的实体岛）。
   - 层采样高度：标准中点 `(i + 0.5) * h` 不超过 `z_max` 时直接采用，仅超出模型顶部时取截断区间 `[i*h, z_max]` 中点。
3. **3D 切片预览约定**：
   - 后端基准 1-bit PNG 固定 `1 = 喷射`、`0 = 不喷`；反色（`white_jet`/`black_jet`）与镜像（`mirror_x`/`mirror_y`）在前端 0 ms 本地生效，不触发后端重切。
   - 前端优先将标准 1-bit filter-0 PNG 直解为紧致 `RedFormat`（R8，`unpackAlignment = 1`，`flipY = false`）`DataTexture`，在 `highp` Fragment Shader 中显式翻转基准 V（`1.0 - vUv.y`）、跳过每行首字节 filter `0` 按位提取原始喷射位并按物理栅格尺寸对齐（非标准 PNG 自动回退 `createImageBitmap`，同样 `flipY = false`）；`discard` 永远只按原始喷射位判断，`black_jet` 只换高亮色。
   - Preview 镜像需让 `previewGroup` 统一包裹主实例、额外实例与各自幽灵轮廓，与彩色贴面共用同一物理栅格镜像中心，且不得污染 Prepare 态的真实排版坐标；预览态必须严格消费冻结的 `sliceSnapshot.items`。
4. **前端性能与显存红线**：
   - 保持按需渲染（`OnDemandRenderLoop`），禁止常驻空转 `requestAnimationFrame`。
   - 共享图层 LRU 缓存受层数（30 层）与字节预算（512 MiB）双重限制；淘汰/切任务时必须调用 `image.close()`（统一覆盖 `Packed1BitLayer` 与 `ImageBitmap`）和 `texture.dispose()`；退出 3D 剖切预览时释放 GPU 纹理。
   - 后端壳体与填充滑动窗口缓存必须按字节对齐紧包围盒裁剪存储，受内存预算守卫（默认 `1 GiB`）与分批取消信号约束，严禁常驻全画布未压缩掩码。
   - 异步请求（切片提交、轮询、GLB 载入、切层、导出）必须带请求代次/取消控制与快照隔离，防止迟到响应复活已取消任务或覆盖用户新编辑。
5. **V4.0 工艺校验与 3D 交互红线**：
   - **壳体厚度校验**：`wall_thickness_mm` / `top_thickness_mm` / `bottom_thickness_mm` 均允许 `0`，但 `top_thickness_mm > 0` 或 `bottom_thickness_mm > 0` **必须是层厚（`layer_height_um / 1000`）的整数倍**（浮点容差 `1e-6`），前后端双重拦截。
   - **Undo / Redo 范围**：侧栏全部数值/参数修改**不入撤销栈**；仅 3D 视口直接操作（平移/旋转/选底面/居中/贴底/重置）与多模型同盘实例操作（追加模型/复制/阵列/排盘/删除）入栈；实例显隐眼睛开关为纯视口态、不标脏不入栈。
   - **异构多模型同盘与选中联动**：导入新模型默认**追加到当前打印盘**（显式「替换当前盘面模型」才清空）；左侧栏顶部为 `盘面模型 (N)` 大纲（文件名 + `STEP/STL` 微标 + 显隐眼睛），顶栏同步 `盘面 · N 个模型`；支持单击切换、空白/`Esc` 取消选中、`Ctrl/Cmd`+点击多选。
   - **旋转模式（`R`）与平移模式（`G`）交互**：
     - 旋转模式不挂载 `TransformControls` 原生 RGB 三轴环，完全由 `RotationDialOverlay` 单轴 `5°` 刻度盘驱动（旋转不变半径、盘内 `5°` 吸附 / 盘外自由旋转、旋转按钮正下方 `X/Y/Z` 切换条 + `X/Y/Z` 快捷键）；进入旋转态临时隐藏 `SelectionOverlay` 的底面蓝框与 8 角标，只留模型 `1.5px` 外轮廓蓝边。
     - 平移模式保留低饱和工业重涂的三轴箭头（悬停切 `--accent-primary`），并支持直接按住选中模型 3D 包围盒/底框做锁定当前 `Z` 的水平 `XY` 自由平移（多选同步移动）；直接拖拽在捕获阶段拦截 `pointerdown` 防止 `OrbitControls` 抢事件，且 `updateGizmoState()` 严禁在直接拖拽期间误调 `cancelGizmoDrag()`。

### UI 设计系统与组件复用铁律
- **严禁硬编码样式**：所有前端组件禁止手写 `#hex`/`rgba()` 颜色或裸 `border-radius`，必须引用 `frontend/src/styles/tokens.css` 中的 CSS 变量。
- **优先组合基础组件**：凡涉及折叠分区、三轴数值、单值数值、分段选择、按钮与遥测条，必须直接使用 `frontend/src/components/ui/` 中的原子组件，禁止在业务页私自重写同类原生控件。
- **主色与圆角配额**：全屏仅允许存在 1 个 `UiButton variant="primary"`；全站禁止 `9999px` 胶囊元素；所有浮层卡片统一 `1px solid var(--border-subtle)` 描边，禁止左侧高亮竖线。
- **原生桌面质感**：维持 `cursor: default`（禁 `cursor: pointer`）、全局 `user-select: none`（仅输入框放开）、无拖沓 `fade` 动效，且不在 V1 引入任何 FDM 概念或 2D 视图。

## 5. 范围边界与反过度设计原则

- **V4.0 明确不做**：任何 FDM 专属概念（挤出机/支撑/热床温度/G-code/Klipper）、2D 独立视图与喷嘴条带、Clipper2 轮廓偏移（待 V4.1+ 评估）。
- **定位是单人本地离线软件**：保持实现简单直接，不要引入面向公网多租户的过度防御（如 Session Token 鉴权、文件授权白名单、OpenAPI 代码生成流水线、服务端前端幂等映射表、WebGL 分块拼图 Shader 或多进程 Worker 池）。
- **改动验收**：修改后端后跑 `pytest -q`，修改前端后跑 `npm run typecheck`、`npm run test` 和 `npm run build`；如涉及 UI/3D 渲染改动，需在真实浏览器中目视验证。

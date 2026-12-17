# PRD：BJAM 金属粘结剂喷射 3D 排版与切片预览系统（V2.0 桌面版）

---

## 1. 项目背景与核心目标

本项目面向金属粘结剂喷射增材制造（BJAM）工艺，开发一套离线运行的 Windows 桌面端 3D 排版与自研切片预览软件。BJAM 工艺依靠粉末床自然承托零件、无需支撑结构，打印阶段需按 50~200 μm 层厚与 600~1200 dpi 分辨率将三维模型切分为逐层黑白位图以驱动多喷嘴阵列，且初坯在后续烧结中会产生高达 40% 以上的各向异性体积收缩（高度方向尤为明显），因此必须在切片前支持三轴独立缩放补偿。

**V1 核心闭环**：
`本地打开/拖入 .stl 或 .step` → `3D 打印盘排版（支持 OrcaSlicer 风格“选择底面”）与越界防呆` → `异步切片为 1-bit 黑白 PNG` → `3D 实时剖切贴图预览 + 2D 像素级检视双视图联动`

---

## 2. 桌面端架构与技术栈（Tauri v2 + Vue 3 + Python Sidecar）

### 2.1 技术选型

* **开发环境**：Linux（`bun` + `uv` + Rust 工具链），支持本地热重载开发。
* **桌面外壳**：**Tauri v2**（Rust，原生文件对话框 `@tauri-apps/plugin-dialog`、Webview 原生文件拖拽、Rust `std::process::Command` 自管 Sidecar 子进程生命周期与 Windows `CREATE_NO_WINDOW` 静默拉起）。
* **前端**：**Vue 3**（Composition API + TypeScript，Bun 管理）+ Vite + Pinia + **Three.js**（`OrbitControls`、`TransformControls`、`GLTFLoader`）+ Element Plus（暗色工业风主题）。
* **本地计算后端（Sidecar）**：**Python 3.12+**（`uv` 管理）+ FastAPI + Uvicorn + `trimesh` + `cascadio`（OpenCASCADE `.step` 解析）+ `shapely` + `networkx` + `numpy` + `pillow`。
* **架构演进预留**：后端必须通过抽象协议 `SlicerEngine` 隔离核心切片计算，V1 采用纯 Python 实现，仓库预留 `rust_core/`，便于 V2 使用 `PyO3 + maturin` 原地替换计算热路径而不改动上层代码。

### 2.2 Sidecar 生命周期与进程通信规范（核心防坑）

桌面端绝对禁止硬编码固定端口（防止端口冲突导致软件白屏），也禁止关闭窗口后遗留僵尸 Python 进程：

1. **动态端口握手**：
* Tauri 主进程启动时拉起 Python Sidecar，传入 `--port 0 --parent-pid {tauri_pid}`（打包态冷启动握手超时 60 秒）。
* Python 绑定 `127.0.0.1` 随机空闲端口后，向 `stdout` 输出单行 JSON 握手信号 `{"ready": true, "port": 54321}`（所有常规日志定向至 `stderr`）。
* Tauri Rust 端解析该端口号并存入应用状态，通过 Tauri Command `get_backend_url()` 暴露给 Vue 前端。


2. **防僵尸进程看门狗（Watchdog）**：
* 正常退出时，Tauri 在 `RunEvent::Exit` 中主动终止 Sidecar 子进程，并清理 `.cache/jobs` 与 `.cache/tmp` 临时目录（**保留 `.cache/models` 永久模型缓存**）。
* 异常崩溃兜底：Python 端启动独立后台守护线程，每 2 秒检查 `--parent-pid` 是否存活；一旦父进程消失，Python 清理 `jobs`/`tmp` 临时目录并主动退出。


3. **开发态与打包态一致**：
* 开发态（Linux）：`bun run dev` 可直接连接本地 `uv run` 启动的 FastAPI 服务（通过 Vite 代理或 `BJAM_BACKEND_URL` 环境变量指定端口），无需每次重打 Sidecar，保证秒级热更新；纯浏览器调试态支持通过 `POST /api/models/upload` 回退上传打开。
* 打包态（Windows 绿色版）：Python 后端经 `PyInstaller --onefile` 打包为单个可执行文件作为 Tauri `externalBin` Sidecar，随主程序绿色打包，无需用户安装 Python 环境，默认将 `.cache` 落盘在可执行文件同级目录。



---

## 3. 范围边界（Scope Guardrails）

### 3.1 V1 必须实现（In Scope）

1. 通过系统原生文件选择器或直接拖拽本地文件，导入 `.stl`（ASCII/Binary）与 `.step` / `.stp`，后端直接按本地路径读取并缓存为 `.glb`。
2. 前端可配置打印缸尺寸（$X/Y/Z$ mm），实时重绘 3D 边界框与底部标尺网格，配置持久化到本地。
3. 3D 排版交互：左键旋转视角、按住滚轮中键或右键平移台面、滚轮缩放；平移 Gizmo 的 **X/Y/Z 三轴始终显示且可拖动**（Z 不得因贴底策略被隐藏或禁用）、单轴旋转 Gizmo（仅绕 X / Y / Z 各自单轴旋转，禁止三轴自由轨迹球同时旋转）、左侧数值双向绑定、**OrcaSlicer 完整版“选择底面（Lay on Face）”**、实时越界标红（溢出提示仅在参数面板，不设顶部横幅）；**“水平居中 (X/Y)”与“贴合底面 (Z=0)”拆分独立操作**。旋转/统一缩放/世界轴收缩**操作进行中不贴底**，完成（Gizmo 鼠标释放或数值确认）后按补偿后真实世界 AABB 贴底；显式 Z 平移/Z 数值提交与 X/Y 平移保留高度，水平居中保留 Z，选择底面确认强制贴底；取消的操作不提交、不贴底。**不提供“自动贴底”开关。**
4. 全套切片参数面板：层厚、DPI、X/Y/Z 独立烧结收缩倍率、黑白极性反色、X/Y 镜像翻转。
5. 后端异步切面并流式落盘 1-bit 黑白 PNG，支持进度轮询与中途取消。
6. 仿 OrcaSlicer 的 `准备（Prepare） / 预览（Preview）` 双工作台；预览态提供 **3D 实时剖切贴图预览（方案 1）** 与 **2D 像素级查看器**，支持单视图切换与左右分屏联动。
7. 提供 GitHub Actions 工作流，在 `windows-latest` 上自动构建 **Windows 绿色便携版**（解压双击 `.exe` 运行，无需安装流程）。

### 3.2 V1 明确不做（Out of Scope — 严禁过度设计）

* **禁止**实现任何 FDM 概念（内外墙、填充图案、树状支撑、回抽、挤出机 E 轴）。
* **暂不做** 切片图像 ZIP 导出、G-code 生成、多喷嘴列掩码打包、双排偏移补偿、Klipper/Moonraker 对接（全部划入 V2）。
* **暂不做** `Clipper2` 轮廓/孔洞偏移与壳芯分离（划入 V2）。
* **暂不做** 设备/材料/工艺三层预设管理（划入 V2）。
* **暂不做** 多模型同盘排版（V1 仅单模型，Store 与数据结构预留数组扩展位）。
* **暂不做** 2.5D 阶梯挤出网格预览（已锁定方案 1 + 2D）。
* **暂不做** 极速冷启动优化（V1 先用 `--onefile` 绿色版跑通交付，后续版本再评估切换 `--onedir` 或安装包）。

---

## 4. Monorepo 目录结构

```text
bjam-slicer/
├── .github/
│   └── workflows/
│       └── build-windows.yml         # Windows 绿色便携版自动构建 CI
├── src-tauri/                        # Tauri v2 (Rust 外壳)
│   ├── src/
│   │   ├── main.rs
│   │   └── lib.rs                    # Sidecar 拉起、端口握手、退出清理、Tauri Commands
│   ├── binaries/                     # 存放 PyInstaller 产出的 Sidecar（加入 .gitignore）
│   ├── tauri.conf.json               # externalBin、窗口配置、权限与 portable 构建配置
│   └── Cargo.toml
├── frontend/                         # Bun + Vue 3 + TypeScript + Three.js
│   ├── src/
│   │   ├── api/
│   │   │   └── client.ts             # 通过 Tauri 获取动态 baseURL；封装请求与 AbortController
│   │   ├── stores/
│   │   │   └── slicerStore.ts        # 打印缸尺寸、模型状态、变换、切片参数、预览视图模式
│   │   ├── three/
│   │   │   ├── SceneManager.ts       # Z-up 场景、光照、打印缸、localClippingEnabled 开关
│   │   │   ├── ModelRig.ts           # 双层节点（外层世界平移+收缩，内层缩放+旋转）与 AABB
│   │   │   ├── LayOnFaceOverlay.ts   # 选择底面候选白色平面渲染、射线拾取与四元数对齐
│   │   │   └── SliceClipPreview.ts   # 3D 实时剖切平面 + Shader 透明叠加真实 1-bit 切片贴图
│   │   ├── components/
│   │   │   ├── TopBar.vue            # Prepare/Preview 切换、导入模型、选择底面、执行切片
│   │   │   ├── ParamPanel.vue        # 左侧参数面板（打印缸 / 变换 / 切片 / 收缩 / 极性镜像）
│   │   │   ├── Viewport3D.vue        # 3D 主视口（兼顾 Prepare 排版与 Preview 3D 剖切预览）
│   │   │   ├── SliceViewer2D.vue     # 2D Canvas 像素级查看器（缩放平移、即时反色镜像、条带线）
│   │   │   └── LayerSlider.vue       # 右侧垂直切层滑块 + 层号跳转 + HUD（不含播放功能）
│   │   └── App.vue
│   └── package.json
├── backend/                          # uv + Python 3.12 + FastAPI
│   ├── app/
│   │   ├── cli.py                    # Sidecar 启动入口（解析 --port/--parent-pid + Watchdog）
│   │   ├── main.py                   # FastAPI 路由注册与 CORS
│   │   ├── schemas.py                # Pydantic v2 请求/响应契约
│   │   ├── core/
│   │   │   ├── loader.py             # .stl/.step 解析、中心归零、GLB 永久缓存
│   │   │   ├── lay_on_face.py        # 凸包计算 + 共面聚类提取可放置候选底面
│   │   │   ├── transform.py          # 与前端 ModelRig 严格 1:1 对齐的 4 步矩阵变换
│   │   │   └── job_manager.py        # 异步任务队列、进度跟踪与取消标志
│   │   └── engine/
│   │       ├── base.py               # SlicerEngine Protocol（V2 换 Rust 的边界接口）
│   │       └── python_slicer.py      # V1 实现：trimesh 多平面切面 + Pillow 1-bit 落盘
│   ├── pyinstaller.spec              # 打包配置（显式收集 cascadio/OCP/shapely 动态库）
│   └── pyproject.toml
└── rust_core/                        # [V2 预留] PyO3 + maturin 加速模块说明

```

---

## 5. 几何与数学硬性约束（前后端 1:1 对齐规范）

1. **全局 Z-up 坐标系**：
* 打印盘位于 $Z = 0$ 的 $XY$ 平面，有效成型空间为 $[0, \text{bed}_X] \times [0, \text{bed}_Y] \times [0, \text{bed}_Z]$（单位 `mm`）。
* 前端初始化 Three.js 场景与相机前必须执行：`THREE.Object3D.DEFAULT_UP.set(0, 0, 1)`。


2. **网格归一化真值源**：
* 后端解析 `.stl` 或 `.step` 后，若为多实体 `trimesh.Scene` 必须合并为单一 `Trimesh`，并将包围盒中心（`bounding_box.centroid`）平移至原点 `(0, 0, 0)` 后落盘缓存为 `.glb`。前后端均以此归一化网格为唯一几何真值。


3. **四步矩阵变换顺序（严禁调换）**：
* 烧结收缩补偿必须沿**打印机世界坐标轴**生效，而非旋转前的模型局部轴。


* 前后端必须严格执行同一顺序：



$$\text{1. 统一缩放 } (u) \rightarrow \text{2. 绕原点旋转 } (R_x, R_y, R_z, \text{内旋 XYZ}) \rightarrow \text{3. 世界轴向收缩补偿 } (S_x, S_y, S_z) \rightarrow \text{4. 世界平移 } (T_x, T_y, T_z)$$

* 前端双层节点：内层 `mesh` 承接 `uniformScale` 与 `rotation (Euler 'XYZ')`，外层 `worldGroup` 承接 `shrinkageScale` 与 `position`。
* 后端 `transform.py`：`apply_scale(u)` → `euler_matrix(rx, ry, rz, axes='rxyz')` → `apply_scale([sx, sy, sz])` → `apply_translation([tx, ty, tz])`。

4. **切层与像素映射**：
* 物理像素间距：$\text{mm\_per\_px} = 25.4 / \text{DPI}$。
* 画布覆盖完整打印盘：$W = \lceil \text{bed}_X / \text{mm\_per\_px} \rceil$，$H = \lceil \text{bed}_Y / \text{mm\_per\_px} \rceil$。
* 第 $i$ 层优先使用标准中点 $z_i = (i + 0.5) \times h_{\text{layer}}$。仅当标准中点高于 $Z_{\max}$ 时，取该层截断区间 $[i \times h_{\text{layer}}, Z_{\max}]$ 的中点。
* **允许非零 $\min.z$（显式悬空）**：补偿后世界 AABB 的 $\min.z > 0$ 是合法排版；切片层仍从 $z = 0$ 起算，`total_layers` 仅由 $Z_{\max}$ 决定，**不得在切片前把 $z_{\min}$ 归零**；模型底部以下的层按空层生成。
* 后端基准 PNG 统一约定：`1`（白）= 喷射，`0`（黑）= 不喷；由于 $H = \lceil \text{bed}_Y / \text{mm\_per\_px} \rceil$ 可能存在像素向上取整余量，行索引按 `ceil` 后的物理栅格映射到世界 Y：`row = 0` 对应物理栅格顶边 $Y = H \times \text{mm\_per\_px}$（$\ge \text{bed}_Y$），`row = H - 1` 对应 $Y = 0$（俯视下方），前后端均按物理栅格尺寸 `W × mm_per_px`、`H × mm_per_px` 对齐贴图。



---

## 6. 核心功能与交互规格

### 6.1 整体工作台布局（仿 OrcaSlicer）

* **顶部工具栏（`TopBar`）**：
* 模式切换：**`准备 (Prepare)`** / **`预览 (Preview)`**（未完成切片时 `Preview` 置灰；切片完成后自动切入 `Preview`）。
* 常用按钮：打开文件、**选择底面（快捷键 `F`）**、**水平居中（X/Y）**、**贴合底面（Z=0）**、**执行切片**（运行时展示进度条与“取消”按钮）。
* 预览子视图切换（仅 `Preview` 态显示）：**`3D 切片`**（默认，在 3D 模型当前高度剖面直接高亮显示切片，不默认弹出侧边 2D 独立窗口）/ **`2D 像素`** / **`双屏联动`**（按需手动切换）。


* **左侧参数面板（固定宽约 320 px，可折叠分区）**：
* **打印缸设置**：`bedX`、`bedY`、`bedZ`（mm，默认 `200 × 200 × 150`，持久化到本地存储）。
* **模型变换**：位置 `X / Y / Z` (mm)、旋转 `Rx / Ry / Rz` (°，Gizmo 仅保留绕 X / Y / Z 单轴旋转环，禁用三轴自由轨迹球/屏幕法向旋转环)、统一缩放 (`%`，默认 `100`)、以及拆分的 **“水平居中 (X/Y)”** 与 **“贴合底面 (Z=0)”** 快捷按钮。**平移 Gizmo 的 X/Y/Z 三轴始终可用，Z 不被任何贴底策略隐藏或禁用；移除“自动贴底”开关。** 旋转/统一缩放/收缩操作进行中不贴底，完成（释放或数值确认）后按补偿后世界 AABB 贴底；显式 Z 平移/Z 数值提交与 X/Y 平移保留高度，水平居中保持 Z，手动贴合底面与选择底面确认强制贴底。**所有坐标、角度、缩放、收缩、打印缸尺寸、层厚/DPI 等数值输入框在键入编辑过程中仅修改草稿，不写入 store、不移动 3D 模型、不重算 AABB/越界、不标记待重切；仅在按 `Enter`、失焦或点击步进按钮确认后才提交生效**（按 `Esc` 撤销草稿还原旧值）。完整完成/取消语义见 §6.4。


* **切片工艺**：层厚 `layerHeightUm`（默认 `100 μm`，范围 `20 ~ 500`）、分辨率 `dpi`（默认 `600`，快捷值 `300 / 600 / 1200` 且支持自定义）。


* **烧结收缩补偿**：`scaleX`、`scaleY`、`scaleZ`（默认 `1.00 / 1.00 / 1.00`，步进 `0.01`，范围 `0.50 ~ 2.00`）。数值**确认提交**后 3D 视口与越界校验更新，并按 §6.4 完成贴底。
* **图像预览/输出选项**：黑白极性（单选：`白=喷射` / `黑=喷射`）、坐标系镜像（复选：`水平翻转 X`、`垂直翻转 Y`）。



### 6.2 本地模型直读与第一刀缓存

* 点击“打开文件”调用 Tauri 原生文件选择框（过滤 `*.stl;*.step;*.stp`），或直接将文件从资源管理器拖入窗口，获取本地绝对路径并发送给 Sidecar。
* 后端解析 `.step` 时默认公差 `tol_linear=0.01, tol_angular=0.1`，解析结果持久化缓存为 `.glb`（关联 `model_id`），后续所有重切操作直接读取 `.glb`，不再重复执行 OpenCASCADE 离散化。

### 6.3 选择底面（Lay on Face — OrcaSlicer 完整版）

采用与 OrcaSlicer 一致的**凸包共面聚类算法**，确保选出的每一个候选面都能在物理上稳妥贴合打印盘（自动过滤凹腔内面、曲面和微小倒角）：

* **后端候选面提取（`lay_on_face.py`）**：
1. 在归一化后的网格上计算三维凸包 `hull = mesh.convex_hull`。
2. 对凸包三角面进行共面聚类。候选三角面的法向夹角至多为 1.0°，每个顶点到簇代表平面的垂直距离至多为 0.05 mm。
3. 过滤面积过小的碎片面（保留面积大于凸包最大平面面积 0.5% 且大于 2.0 mm² 的平面；若为纯球体等极端曲面导致过滤后为空，则兜底保留面积最大的前 12 个凸包面）。
4. 将每个聚类面片合并为多边形（或返回归属该平面的三角面顶点集合 + 单位外法向量 `normal` + 平面中心 `centroid` + 面积 `area`），随模型加载响应或独立接口返回给前端。


* **前端交互（`LayOnFaceOverlay.ts`）**：
1. 点击“选择底面（F）”进入模式，自动隐藏平移/旋转 Gizmo。
2. 将候选面片作为半透明白色高亮网格叠加挂载到 `ModelRig` 的内层 `mesh` 上（开启 `polygonOffset` 避免与模型表面 Z-fighting 闪烁）。
3. 鼠标悬停在某个候选白色平面上时，该平面高亮为醒目橙色/天蓝色；按下 `Esc` 或再次点击按钮退出模式。
4. **点击确认对齐逻辑（防剪切关键细节）**：
* 取出被点击候选面的局部单位法向量 $\mathbf{n}_{\text{local}}$，乘以当前 `mesh` 的旋转四元数 $q_{\text{cur}}$（注意：**不包含外层非均匀收缩缩放**，避免非均匀缩放扭曲底面垂直度），得到旋转空间中的当前法向量 $\mathbf{n}_{\text{rot}}$。
* 计算将 $\mathbf{n}_{\text{rot}}$ 旋转至 $(0, 0, -1)$ 的最短四元数 $q_{\Delta}$（处理 $\mathbf{n}_{\text{rot}} \approx (0, 0, 1)$ 反向 180° 的奇异情况，固定绕 X 轴转 180°）。
* 更新 `mesh` 旋转为 $q_{\text{new}} = q_{\Delta} \cdot q_{\text{cur}}$，转回 `Euler 'XYZ'` 同步到右侧角度输入框。
* **强制贴底**：点击选择底面确认后，按 §5 四步矩阵顺序，以新的内层旋转、外层世界轴收缩与当前平移重算补偿后世界 AABB，并执行 `positionMm[2] -= box.min.z` 使 `box.min.z === 0`；随后退出“选择底面”模式并触发越界检测。该动作无条件强制，不受其他操作完成/取消策略影响。





### 6.4 变换提交、取消、贴底与越界校验

* **草稿不生效**：所有数值输入框（位置、旋转、统一缩放、收缩、打印缸、层厚/DPI）在键入或滚动过程中仅修改本地草稿文本；草稿不写入 Pinia/变换 store、不移动 3D 模型、不重算世界 AABB/越界、不标记「待重新切片」。`Enter`、失焦或步进按钮视为确认；`Esc` 丢弃草稿并还原旧值。
* **Gizmo 与 Z 轴**：准备态的平移 Gizmo 的 X/Y/Z 三轴始终显示且可拖动；`Z` 不得因贴底策略、悬空或越界状态被隐藏或禁用。允许拖到 $z<0$ 或超出 $bed_Z$，仅以**参数面板越界提示 + 模型标红 + 禁用切片**处理，不显示顶部横幅；选择底面模式按 §6.3 隐藏 Gizmo。
* **操作中不贴底**：旋转、统一缩放、收缩的拖动或数值草稿期间不修改 `positionMm[2]`，不做逐帧贴底、吸附或回弹；显式 Z 平移拖动期间同样不贴底。
* **操作完成**：
  * 平移 Gizmo 的 X/Y/Z 释放：提交当前 `position`；X/Y 平移保持当前高度，显式 Z 平移精确保留拖动后的 Z，不贴底。
  * 旋转 Gizmo 释放、旋转数值确认、统一缩放数值确认、任一收缩轴数值确认：提交变换后按**补偿后真实世界 AABB** 贴底：$\Delta z = -\min_z\big(t + s \odot (R_{xyz}\cdot(u\cdot v))\big)$，$t_z \leftarrow t_z + \Delta z$，使 $\min.z=0$（容差 `1e-3 mm`）。禁止使用局部轴或未收缩 AABB。若完成贴底后仍需指定悬空高度，应在该操作完成后再显式提交 Z。
  * 位置 X/Y/Z 数值确认：X/Y 保持当前 `Z`；Z 提交精确保留用户输入的 `positionMm[2]`（含步进按钮），不触发贴底，否则 Z 会被归零抵消。
  * 完成前后生效的 `position/rotation/uniform_scale/shrinkage` 均未变化（按各字段既有提交精度判断）时不触发贴底，避免无操作跳变。
* **操作取消**：数值 `Esc` 丢弃草稿；Gizmo 拖动被取消（`pointercancel`、拖动中 `Esc`、强制 detach）时恢复操作前 `position/rotation` 快照，不提交、不贴底、不标记「待重新切片」；AABB/越界保持操作前状态。
* **显式贴底/居中/选面**：手动「贴合底面 (Z=0)」仅调整 `t_z` 使 `min.z=0`；「水平居中 (X/Y)」仅调整 `t_x/t_y` 使补偿后 AABB 的水平中心位于打印缸中心（$t_x \leftarrow t_x + bed_X/2 - (min_x+max_x)/2$，$t_y$ 同理），`t_z` 原样保留；选择底面确认按 §6.3 强制贴底。
* **提交顺序**：应用变换（含范围钳制）→ 重算补偿后世界 AABB → 按上述策略调整 `t` → 再重算 AABB → 越界校验/标红 → 标记「待重新切片」。服务端仍独立执行二次越界校验。
* **越界校验**：任意已提交的位置、旋转、缩放、烧结收缩或打印缸尺寸变化后，基于补偿后世界 AABB 判断是否超出 $[0, \text{bed}_X] \times [0, \text{bed}_Y] \times [0, \text{bed}_Z]$（容差 `1e-3 mm`）；显式悬空或越界 Z 不被自动改写。
* **越界表现**：模型材质切为半透明警示红；**参数面板**显示各轴精确溢出毫米数等提示；**禁用“执行切片”按钮**；工具栏与参数区保留常规的 **“水平居中 (X/Y)”** 与 **“贴合底面 (Z=0)”** 按钮。**不显示顶部红色横幅**，也不在顶部重复弹出越界提示。服务端仍独立执行二次越界校验。

### 6.5 3D 实时剖切贴图预览（方案 1）+ 2D 像素级检视联动

在 `Preview` 模式下，右侧配备一根仿 OrcaSlicer 的垂直切层滑块（同时支持键盘 `↑`/`↓`、±1 步进按钮、输入框直接跳转；**不提供切片自动播放功能**），同时驱动以下两个视图：

* **1. 3D 实时剖切贴图视口（`SliceClipPreview.ts`）**：
* 开启 WebGL `renderer.localClippingEnabled = true`，以当前层中点高度 `currentZ`（即后端返回的 `layers_meta[index].z_mm`）设置水平剖切面 `THREE.Plane(new THREE.Vector3(0, 0, -1), currentZ)`，实时裁掉模型在 `currentZ` 以上的所有实体几何，清晰露出内部孔洞与悬垂腔体。
* **顶部幽灵轮廓开关（默认开启）**：可选在 `currentZ` 上方以极低透明度（如 10% 浅灰线框或透明体）保留被切掉的上半部分轮廓，帮助直观判断当前截面在整件里的空间位置。
* **真实 1-bit 切片图贴面**：在 `z = currentZ + 0.01 mm` 处放置一块覆盖打印盘 `[0, bedX] × [0, bedY]` 的水平 `PlaneGeometry`，将当前层的真实 1-bit PNG 作为纹理通过自定义 `THREE.ShaderMaterial` 渲染：
* 采样过滤强制设为 `THREE.NearestFilter`（近邻插值），近距离放大 3D 切面也能看清真实像素锯齿；
* 非喷射区域像素在 Fragment Shader 中直接 `discard`（完全透明），仅在实体截面区域显示高对比度高亮色（如亮青色或橙色）；
* 用户切换“水平/垂直镜像”时，Shader 即时翻转 UV 坐标（0 ms 生效，不重切）。




* **2. 2D 像素级检视器（`SliceViewer2D.vue`）**：
* 可通过顶部栏切换为全屏 2D，或与 3D 视口左右分屏同步联动。
* 支持光标中心滚轮缩放（`10% ~ 4000%`）、拖拽平移、双击自适应居中；放大倍率大于 100% 时强制 `ctx.imageSmoothingEnabled = false`。
* 黑白极性反色与 X/Y 镜像在前端 Canvas 层即时渲染（0 ms，不触发后端重切）。
* **HUD 与调试叠加**：显示当前层号、$Z$ 高度（mm）、画布像素宽高、当前层喷射覆盖率（%）；提供 **10 mm 标尺网格开关** 与 **多喷嘴条带参考线（Swath Grid）**（可输入喷嘴数，默认 `128`，按每 `numNozzles` 行像素绘制青色参考线）。



---

## 7. 本地 Sidecar API 契约

Sidecar 仅监听 `127.0.0.1:{dynamic_port}`。

| 接口 | 方法 | 请求核心内容 | 响应核心字段 |
| --- | --- | --- | --- |
| `/api/health` | `GET` | 无 | `{"status": "ok"}` |
| `/api/models/open` | `POST` | JSON: `{"file_path": "C:\\...\\part.step"}`（本地直读） | `model_id`, `filename`, `preview_mesh_url`, `raw_extents_mm`, `triangle_count`, `candidate_faces`（供选择底面） |
| `/api/models/upload` | `POST` | Multipart `file`（纯浏览器开发态回退接口） | 同 `/api/models/open` |
| `/api/models/{model_id}/mesh.glb` | `GET` | 无 | 缓存的归零二进制 `.glb` 文件流 |
| `/api/slice/jobs` | `POST` | JSON: `model_id`, `bed_size_mm`, `transform`（4 步参数）, `slice_params`（`layer_height_um`, `dpi`） | 服务端二次越界校验；返回 `202` + `job_id`, `status: "queued"` |
| `/api/slice/jobs/{job_id}` | `GET` | 无 | `status`, `completed_layers`, `total_layers`, `image_width_px`, `image_height_px`, `mm_per_px`, `layers_meta`（完成时含每层 `z_mm` 与 `coverage_pct`） |
| `/api/slice/jobs/{job_id}/layers/{index}` | `GET` | 无 | 单层 1-bit 无损 PNG 二进制流（`image/png`） |
| `/api/slice/jobs/{job_id}` | `DELETE` | 无 | 触发取消标志并清理服务端对应临时图层目录 |

*(注：`candidate_faces` 数组每项结构为 `{"id": 0, "normal": [nx, ny, nz], "centroid": [cx, cy, cz], "area": 120.5, "triangles": [[x1,y1,z1, x2,y2,z2, x3,y3,z3], ...]}`，前端可直接用 `THREE.BufferGeometry` 一次性渲染所有候选面，无需前端做复杂三角剖分。)*

---

## 8. 性能、显存与缓存红线

1. **两刀轻量缓存**：
* 后端仅在首次打开 `.step` / `.stl` 时解析并永久缓存 `.glb` 与 `candidate_faces`，后续任何排版与重切不再重复解析 CAD 文件。
* 前端切换黑白极性、X/Y 镜像或修改打印缸尺寸时，0 ms 本地生效，禁止触发后端重切。


2. **3D 与 2D 共享单份图层 LRU 缓存（防显存泄漏）**：
* 严禁一次性加载全部切片图。按当前层号按需拉取单层 PNG，拖动滑块时使用 `AbortController` 立即中止在途旧请求，停稳 60~80 ms 后静默预取前后各 3 层。
* 前端维护统一 LRU 缓存（容量上限 **30 层**），同时供 `SliceViewer2D`（`ImageBitmap`）和 `SliceClipPreview`（`THREE.Texture`）复用；淘汰旧层或切换新任务时，必须显式调用 `bitmap.close()` 和 `texture.dispose()` 释放内存与 GPU 显存。


3. **后端大任务内存上限**：
* 面对 2000 层（如 100 mm 高 / 50 μm 层厚）切片任务，后端采用流式逐层落盘（1-bit PNG，`compress_level=1`）并即时释放单层图像对象，服务端峰值内存不超过 2 GB。
* 切片渲染带孔多边形时必须正确处理嵌套岛屿（按外轮廓面积从大到小及孔洞层级绘制），防止内部通孔被错误填实。



---

## 9. GitHub Actions Windows 绿色便携版构建规范

仓库必须内置 `.github/workflows/build-windows.yml`（支持手动 `workflow_dispatch` 与打 `v*` Tag 自动触发），在 `runs-on: windows-latest` 上执行以下步骤：

1. 安装 Rust stable、Bun 与 `uv`（Python 3.12）。
2. 在 `backend/` 下使用 `uv sync` 安装依赖并运行 PyInstaller：
* 通过 `pyinstaller.spec` 打包单文件 `bjam-backend-x86_64-pc-windows-msvc.exe`（注意显式 `collect_all('cascadio')`、`collect_dynamic_libs('shapely')` 与 `trimesh` 隐藏导入，避免 `.step` 解析在干净 Windows 机器上缺失 DLL）。
* 将产出的 `.exe` 拷贝至 `src-tauri/binaries/`。


3. 在仓库根目录执行前端构建与 Tauri 打包（使用 `bun tauri build --no-bundle` 或仅产出免安装便携目录），将 `bjam-slicer.exe` 与其同级 Sidecar 打包为 `BJAM-Slicer-Windows-Portable.zip`（若需极致单文件，可在 CI 末尾追加 7-Zip SFX 自解压壳封装为单 `.exe`），上传为 GitHub Actions Artifact / Release 附件。

---

## 10. 分阶段实施里程碑与验收清单

请严格按 M1 → M5 顺序逐个里程碑实现并验收，每完成一个里程碑停止并汇报启动命令与验证方法：

* **M1：Tauri + Vue + Python Sidecar 骨架与本地直读**
* [ ] Linux 下 `uv`、`bun` 与 Tauri 开发态跑通，实现动态端口握手与父进程退出防僵尸 Watchdog。
* [ ] 通过原生文件框和拖拽分别打开带通孔的 `.stl` 与 `.step` 模型，后端落盘 `.glb` 并返回 `candidate_faces`；前端 Z-up 视口正常显示模型与可配置打印缸。


* **M2：排版交互、选择底面（完整版）与越界防呆**
* [ ] 3D 视口支持左键旋转、按住中键/右键平移台面、滚轮缩放；平移 Gizmo 的 X/Y/Z 三轴始终可拖动（Z 不被隐藏/禁用），单轴旋转 Gizmo（仅 X/Y/Z 单轴，无三轴自由旋转）与左侧数值双向同步；**无“自动贴底”开关**；旋转/统一缩放/收缩拖动中不贴底，释放/数值确认后按补偿后世界 AABB 贴底（`min.z=0`）；显式 Z 平移/Z 数值提交与 X/Y 平移保留高度；水平居中保持 Z；手动「贴合底面 (Z=0)」与选择底面强制贴底。
* [ ] 数值草稿（键入/滚动）不改变 store、3D、AABB、越界或「待重新切片」状态；`Esc`/取消恢复操作前变换且不贴底；`Enter`/失焦/步进提交后按 §6.4 执行且无操作跳变。
* [ ] 按 `F` 进入“选择底面”模式，模型凸包候选平面高亮为白色、悬停变色、点击后精准旋转朝下并强制贴底 $Z=0$（在存在非均匀收缩补偿时底面无倾斜畸变）。
* [ ] 越界时模型标红、参数面板显示精确溢出毫米数、禁用切片；**无顶部红色横幅/顶部越界弹窗**；「水平居中 (X/Y)」与「贴合底面 (Z=0)」在常规工具栏与参数区保持可用；显式悬空/越界 Z 不被自动改写。


* **M3：异步切片引擎与 1-bit 出图验证**
* [ ] 提交含旋转与非均匀收缩（如 `X:1.15, Y:1.15, Z:1.20`）的切片任务，进度正常更新、支持中途取消。
* [ ] 验证生成层数等于补偿后 $Z_{\max} / h_{\text{layer}}$，带孔截面的内部孔洞正确镂空，坐标方向与 3D 俯视图严格一致。
* [ ] 非零 $z_{\min}$ 悬空模型可提交切片：`transformed_bounds_mm.min[2] > 0` 原样保留，层仍从 $z=0$ 起算（底部空层），`total_layers = ceil(z_max/h)`，不得在切片前归零 $z_{\min}$。


* **M4：3D 实时剖切贴图预览 + 2D 像素级联动工作台**
* [ ] 切片完成自动进入 `Preview` 态，支持 `3D 切片 / 2D 像素 / 双屏联动` 切换。
* [ ] 拖动右侧垂直滑块时，3D 模型实时按当前层高度剖切，切口处严丝合缝贴合真实 1-bit 切片图（非喷射区透明、像素锐利无模糊），上方幽灵轮廓可开关。
* [ ] 2D Canvas 支持 4000% 像素级放大、0 ms 反色/镜像、10 mm 网格与 128 喷嘴条带参考线；快速拖动 500+ 层滑块无掉帧，无内存/显存泄漏。


* **M5：PyInstaller 打包与 GitHub Actions Windows 绿色版出包**
* [ ] 完成 `pyinstaller.spec` 配置并通过 GitHub Actions `windows-latest` 成功构建绿色便携包。
* [ ] 在无 Python 环境的干净 Windows 10/11 机器上双击 `.exe` 直接启动，完整跑通 `.step` 导入 → 选择底面 → 切片 → 3D/2D 预览，关闭窗口后任务管理器无残留 Python 进程。


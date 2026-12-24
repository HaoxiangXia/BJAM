# PRD：BJAM 金属粘结剂喷射 3D 排版与切片预览系统（V3.0 桌面版）

> **版本演进说明**：本文档在 [PRD_v2.md](./PRD_v2.md) 完成桌面化闭环（Tauri v2 + Python Sidecar + Windows 绿色便携版）的基础上，正式定型 **V3.0（`3.0.0`）** 产品与界面规格。UI 设计系统与原子组件契约详见 [UI_Design_System.md](./UI_Design_System.md)，Windows 真机回归标准详见 [windows_acceptance_checklist.md](./windows_acceptance_checklist.md)。

---

## 1. 项目定位与 V3.0 核心升级

本项目面向金属粘结剂喷射增材制造（BJAM）无支撑粉末床工艺，提供离线运行的 Windows 桌面端 3D 排版、各向异性烧结收缩补偿与 1-bit 黑白位图切片 3D 实时剖切预览软件。

**V3.0 核心闭环**：
`原生打开 / 拖入 .stl 或 .step` → `单一沉浸式 3D 打印盘排版（选择底面 F + 四步变换 + 越界防呆）` → `异步流式切片为 1-bit 黑白 PNG` → `3D 实时水平剖切贴图预览 + 右下角层状态遥测`

### 相对 V2.0 的关键升级

| 维度 | V2.0 | V3.0（本版正式规格） |
| :--- | :--- | :--- |
| **工作台模式** | `准备 / 预览` 双模式切换 + 2D 像素视图 / 双屏联动 | **单一沉浸式 3D 工作台**（移除 2D 视图与模式切换分页，通过 `clipPreviewEnabled` 自动/手动开合 3D 剖切） |
| **视觉与组件体系** | 卡片嵌套表单 + Element Plus 默认混合样式 | **Blender 扁平高密度侧栏 + 6 个原子基础组件（`components/ui/`）+ 纯自定义暗色样式契约（`tokens.css` + `native-feel.css`，已移除 Element Plus）** |
| **窗口与原生质感** | 系统默认标题栏（46px 顶栏）+ 视口底中悬浮条 | **40px 无边框一体化原生标题栏（`decorations: false` + 窗控按钮）+ 24px 窗口最底缘原生状态栏 + 全套 Native-Feel（禁小手光标、禁误选、首帧显窗防白屏）** |
| **3D 打印盘与质感** | 基础渐隐网格 + 浅灰模型 | **清晰网格 + 高亮十字中线（`-Z` 仰视呈透明网格、实心底板背面剔除）+ 贴地透视刻度数 + 偏置带箭头三轴（`X/Y/Z` 字母始终正对视角）+ 贴地尺寸标注 + 深枪灰哑光金属模型** |
| **版本号口径** | 2.0.0 | **全仓统一 `3.0.0`（界面展示 `v3.0`）** |

---

## 2. 桌面端架构与 Sidecar 规范

- **桌面外壳**：**Tauri v2**（Rust、`@tauri-apps/plugin-dialog` 原生文件框、Webview 原生拖拽、`std::process::Command` 自管 Sidecar 子进程生命周期与 Windows `CREATE_NO_WINDOW` 静默启动）。
- **前端**：Vue 3（Composition API + TypeScript，Bun 管理）+ Vite + Pinia + Three.js + 自定义样式契约层（`tokens.css` / `native-feel.css`）。
- **本地计算后端（Sidecar）**：Python 3.12+（`uv` 管理）+ FastAPI + Uvicorn + `trimesh` + `cascadio` + `shapely` + `networkx` + `numpy` + `pillow`，经 `PyInstaller --onefile` 打包为 `bjam-backend-<target-triple>`。
- **动态端口与防僵尸看门狗**：
  - Tauri 启动 Sidecar 传入 `--port 0 --parent-pid {tauri_pid} --cache-dir <exe同级/.cache>`，冷启动握手超时 **60 秒**；
  - Python 预绑定 `127.0.0.1` 随机空闲端口并向 `stdout` 输出单行 JSON `{"ready": true, "port": <port>}`（常规日志全走 `stderr`）；
  - 正常退出时 Tauri `RunEvent::Exit` 终止 Sidecar；异常退出时 Python 守护线程每 2 秒巡检 `--parent-pid`（Windows 用 `OpenProcess + WaitForSingleObject`），父进程消失即清理 `.cache/jobs` 与 `.cache/tmp`（**保留 `.cache/models` 永久缓存**）并主动退出。
- **开发态与打包态一致**：开发态支持 `bun run dev`（Vite `/api` 代理）或 `BJAM_BACKEND_URL` 环境变量直连本地 FastAPI；纯浏览器调试态保留 `POST /api/models/upload` 回退接口。

---

## 3. 范围边界（V3.0 In Scope vs V3.1+ Out of Scope）

### 3.1 V3.0 必须交付（In Scope）
1. **本地直读与第一刀永久缓存**：`.stl`（ASCII/Binary）与 `.step` / `.stp` 原生打开与拖拽导入，归一化并永久缓存为 `mesh.glb` + `candidate_faces.json` + `meta.json`。
2. **单一沉浸式 3D 工作台与设计系统**：
   - `40px` 一体化无边框原生标题栏（左品牌 `BJAM // OS v3.0` + 文件选择器、中部留空可拖拽/双击最大化、右无边框 `UiTelemetryStrip` + 全屏唯一实心蓝 `UiButton(primary)`「开始切片」+ 原生窗控按钮 + 底缘 `2px` 蓝进度线）。
   - `280px` 可折叠 Blender 扁平左侧栏（文件摘要头 + 条件越界告警条 + 5 个扁平 `UiSection`：`模型变换`、`打印缸尺寸`、`切片工艺`、`烧结收缩补偿`、`喷射与镜像`；5 处连体三格输入 `UiJoinedAxisInput`：`位置 (mm)`、`旋转 (°)`、`缩放 (%)`、`成型空间 (mm)`、`世界轴向`，数值左对齐紧跟轴标，草稿隔离提交）。其中 `模型变换` 将原单值「统一缩放」替换为 `缩放 (%)` 三格连体输入（`[X] [Y] [Z]`，范围 `1%–1000%`，默认 `100%`），并在 `缩放 (%)` 标签同行右侧放置紧凑 `[🔒 等比]` 切换按钮（默认开启，维持 1080p 一屏无滚动）：开启时修改任一轴会按当前三轴比例同步缩放其余两轴（如 `100 / 200 / 100` 改 `X` 为 `150` 时 `Y/Z` 同步变为 `300 / 150`）；关闭时 X/Y/Z 三轴完全独立拉伸。本版 3D 视口不新增缩放 Gizmo。
   - `Viewport3D` 全出血 3D 视口：顶部居中纯图标毛玻璃工具条（选择/移动/旋转/选底面 `F`/水平居中/贴合底面/剖切预览开关/重置视角）、右上角视角立方体与正交/透视/适配/辅助显示（幽灵轮廓或线框）按钮、右侧无外框悬浮 `LayerSlider`（无自动播放）、右下角统一 `1px` 细灰描边「当前层状态」遥测卡（Z 高度、覆盖率、画布像素、缓存命中与层覆盖率分布折线，**严禁左蓝线**）。
   - `24px` 窗口最底缘全宽原生状态栏 `StatusBar.vue`（左动态快捷键 / 中当前层信息 / 右缓存与系统状态）。
3. **高精度 3D 打印盘舞台与金属质感**：`10 mm / 50 mm` 网格 + 高亮十字中线 + 贴地透视刻度数 + 偏置带箭头 `X/Y/Z` 三轴 + 贴地尺寸标注 + 极淡化立体边界框 + 深枪灰哑光金属模型材质。从 `+Z` 俯视维持深色实心底板与清晰网格现状；从 `-Z` 仰视时，实心底板 `plate` 采用 `THREE.FrontSide` 背面剔除，网格 Shader 通过 `gl_FrontFacing` 去除背面填充、仅保留完全透明背景上的 `10 mm / 50 mm` 网格线与高亮十字中线，便于透视检查模型底面。偏置三轴末端的 `X / Y / Z` 三个字母使用 `THREE.Sprite`（Billboard），在旋转视角及切换透视/正交相机时始终正对镜头且字形端正；贴地刻度数字（`50, 100...`）与底边尺寸标注（如 `200 × 200 × 200 mm`）维持贴地不变。
4. **桌面原生质感（Native-Feel）**：全局 `cursor: default`、全局 `user-select: none`（输入框除外）、拦截非输入区右键菜单与生产态浏览器刷新/缩放热键、`visible: false` + `#0D0F12` + 首帧 `show()` 防白屏、零拖沓折叠/切换动画、全局快捷键闭环（`Ctrl+O`/`F`/`G`/`R`/`P`/`↑`/`↓`/`Esc`/`Enter`）。
5. **Windows 绿色便携版自动化构建**：GitHub Actions `windows-latest` 自动构建并产出 `BJAM-Slicer-Windows-Portable.zip`（`bjam-slicer.exe` + `bjam-backend.exe`）。

### 3.2 V3.0 明确不做（留待 V3.1+）
- 任何 FDM 概念（内外墙、填充、支撑、挤出机、热床温度）、2D 像素独立视图、喷嘴条带调试线（`numNozzles`）。
- 切片图像 ZIP 导出、G-code / Klipper 对接、多喷嘴掩码打包、`Clipper2` 轮廓偏移、工艺预设管理、多模型同盘、`rust_core`（PyO3）计算核替换、NSIS 安装包 + `--onedir` 极速冷启动改造。

---

## 4. 几何、图像与显存硬性约束（与 V2 内核严格一致）

1. **全局 Z-up 与 4 步矩阵顺序（严禁调换）**：
   - `THREE.Object3D.DEFAULT_UP.set(0, 0, 1)`。
   - 变换顺序：`v_world = t + s ⊙ (R_xyz(rx, ry, rz) · (k ⊙ v_local))`，其中 `k = (kx, ky, kz)`（`kx, ky, kz > 0`，默认 `(1, 1, 1)`）为先于旋转 `R_xyz` 施加的模型局部三轴缩放，与旋转后施加的世界轴烧结收缩补偿 `s` 正交解耦（避免旋转后局部拉伸产生斜切变形）。
   - **选底面（`F`）法向修正**：存在非等比缩放 `k` 时，候选底面局部法向 `n_local` 必须先按 `normalize(n_local / k)` 修正再计算贴底旋转，确保拉伸后的模型仍能严格平贴底面。
   - **贴底与悬空语义**：旋转 / 缩放（等比或单轴） / 收缩确认提交后按补偿后真实世界 AABB 贴底（`min.z = 0`）；显式 Z 平移/数值提交与 X/Y 平移保留高度（允许 `min.z > 0` 悬空，切片前严禁将 `z_min` 归零）；水平居中保持 Z；选底面（`F`）确认强制贴底；`Esc`/取消不提交、不贴底、不标脏；草稿键入期不改 store。
   - **越界表现**：模型变警示红、**左侧文件摘要下方展开越界告警条**、「开始切片」禁用；**严禁在页面顶部弹出红色横幅提示越界**；服务端仍独立执行二次越界校验。
2. **切层与像素映射**：
   - $\text{mm\_per\_px} = 25.4 / \text{DPI}$，$W = \lceil \text{bed}_X / \text{mm\_per\_px} \rceil$，$H = \lceil \text{bed}_Y / \text{mm\_per\_px} \rceil$；
   - 第 $i$ 层采样高度取 $(i + 0.5) \times h$，仅超出 $Z_{\max}$ 时取 $[i \times h, Z_{\max}]$ 中点；
   - 基准 PNG 固定 `1` = 喷射、`0` = 不喷；`row = 0` 对应物理栅格顶边 $Y = H \times \text{mm\_per\_px}$，前后端按物理栅格尺寸对齐；按包含深度绘制嵌套孔岛并取多体 STEP 并集。
3. **3D 剖切预览与显存红线**：
   - 剖切面高度取 `layers_meta[index].z_mm`；纹理 `flipY = false` + `NearestFilter`，Shader 显式翻转基准 V（`1.0 - vUv.y`），`discard` 只按原始喷射位判断，`black_jet` 只切换高亮色，0 ms 本地反色/镜像且共用同一物理栅格镜像中心。
   - 按需渲染（`OnDemandRenderLoop`）；共享图层 LRU 缓存受 **30 层** 与 **512 MiB** 双重上限限制，退出剖切或切任务时释放 `THREE.Texture` 并 `bitmap.close()`；拖动层滑块用 `AbortController` 中止在途旧请求，停稳后静默预取前后各 3 层。

---

## 5. 本地 Sidecar API 契约

Sidecar 仅监听 `127.0.0.1:{dynamic_port}`，CORS 放行开发态 Vite 源与 Tauri WebView Origin（`http://tauri.localhost`、`https://tauri.localhost`、`tauri://localhost`）：

| 接口 | 方法 | 请求核心内容 | 响应核心字段 |
| --- | --- | --- | --- |
| `/api/health` | `GET` | 无 | `{"status": "ok", "version": "3.0.0", "cascadio_available", "ocp_available"}` |
| `/api/models/open` | `POST` | JSON: `{"file_path": "..."}` | `model_id`, `filename`, `format`, `preview_mesh_url`, `raw_extents_mm`, `triangle_count`, `cached`, `candidate_faces`, `warnings` |
| `/api/models/upload` | `POST` | Multipart `file`（纯浏览器开发态回退） | 同 `/api/models/open` |
| `/api/models/{model_id}/mesh.glb` | `GET` | 无 | 缓存的归零二进制 `.glb` 文件流 |
| `/api/slice/jobs` | `POST` | JSON: `model_id`, `bed_size_mm`, `transform`（含 `scale: {x, y, z}`，各轴 `> 0` 默认 `{1, 1, 1}`；兼容旧 `uniform_scale`，缺失 `scale` 时展开到三轴）, `slice_params` | 服务端二次越界校验；返回 `202` + `job_id`, `status: "queued"` |
| `/api/slice/jobs/{job_id}` | `GET` | 无 | `status`, `progress`, `completed_layers`, `total_layers`, `image_width_px`, `image_height_px`, `mm_per_px`, `transformed_bounds_mm`, `layers_meta` |
| `/api/slice/jobs/{job_id}/layers/{index}` | `GET` | 无 | 单层 1-bit 无损 PNG 二进制流（`image/png`） |
| `/api/slice/jobs/{job_id}` | `DELETE` | 无 | 取消任务并清理对应临时图层目录 |

---

## 6. V3.0 验收清单

- [ ] **设计系统与桌面质感**：`tokens.css` / `native-feel.css` + 6 个原子组件完整复用；零硬编码色值、零 `cursor: pointer`、零 `9999px` 胶囊、右下角卡片无左蓝线、无顶部越界红条。
- [ ] **布局与视觉复刻**：`40px` 无边框标题栏（含窗控按钮与 `v3.0`）+ `280px` 5 组扁平侧栏（1080p 一屏无滚动）+ `24px` 底部状态栏；3D 打印盘清晰呈现十字中线、贴地透视刻度数、偏置带箭头 `X/Y/Z` 三轴与深枪灰金属模型质感。
- [ ] **三轴独立缩放与等比锁定**：侧栏 `缩放 (%)` 三格连体输入 + 同行 `[🔒 等比]` 切换按钮（默认开启），开启时按当前三轴比例联动、关闭时独立拉伸；前后端 `v_world = t + s ⊙ (R_xyz · (k ⊙ v_local))` 对齐且兼容旧 `uniform_scale` 请求；非等比缩放后选底面（`F`）经 `normalize(n_local / k)` 修正法向仍平贴底面。
- [ ] **打印缸 `-Z` 透明网格与正对视角轴标**：从 `+Z` 俯视底板与网格保持原样，从 `-Z` 仰视实心底板背面剔除、仅呈透明背景上的网格线与十字中线；偏置三轴 `X / Y / Z` 字母（`THREE.Sprite`）在旋转视角与切换透视/正交相机时始终端正朝向镜头，贴地刻度与底边尺寸标注维持贴地不变。
- [ ] **端到端闭环与回归**：后端 `pytest -q`（`version == "3.0.0"`）通过；前端 `bun run typecheck && bun run test && bun run build` 通过；Windows CI 成功产出 V3.0 绿色便携包并在真机复核 T1–T7（含原生拖入遮罩）。

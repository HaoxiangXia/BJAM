# PRD：BJAM 金属粘结剂喷射 3D 排版与切片预览系统（V4.0 桌面版）

> **版本演进说明**：本文档承接 [PRD_v3.md](./PRD_v3.md)（单一沉浸式 3D 工作台与设计系统）与 `v3.1.0`（Rust/PyO3 切片加速核 `bjam_rust_core`），正式定型 **V4.0** 的工艺、交互与产线交付规格。UI 视觉变量与原子组件契约详见 [UI_Design_System.md](./UI_Design_System.md)。

---

## 1. V4.0 核心升级总览

| 维度 | V3.0 / V3.1 | V4.0（本版规格） |
| :--- | :--- | :--- |
| **切片计算核** | V3.0 纯 Python → V3.1 `bjam_rust_core`（PyO3 + `rayon`） | 保持双引擎（`auto \| rust \| python`），在 Rust/Python 双核上扩展壳体与填充 |
| **截面内部结构** | 纯实心 1-bit 截面 | **壁厚 + 顶层厚 + 底层厚（均允许 `0`）+ 12 种 OrcaSlicer 风格填充 + 填充线宽** |
| **排版容量** | 单模型单件 | **同盘多实例 / `N×M×K` 3D 阵列复制 + 自动排盘 + 3D 间距/碰撞预警 + 统一盘面切片** |
| **操作历史** | 无 | **50 步场景级 Undo / Redo（`Ctrl+Z` / `Ctrl+Y` / `Ctrl+Shift+Z`）**，覆盖变换、复制、阵列、排盘、删除 |
| **交付与导出** | 仅 `.cache/jobs` 内预览 | **`POST /api/slice/jobs/{job_id}/export` 导出 ZIP 切片包**（固化极性/镜像 + `manifest.json`） |
| **测量与分析** | 仅层覆盖率折线 | **3D 点到点测量尺（`M`）+ `工艺分析` 面板**（生坯体积、烧结重量、粘结剂估算、层覆盖率突变预警） |
| **桌面端分发** | `PyInstaller --onefile` 便携包 | **`PyInstaller --onedir` 极速冷启动 + Windows NSIS 安装包 + 绿色便携包双产物** |

---

## 2. 壳体与 12 种 OrcaSlicer 风格填充规格

### 2.1 `slice_params` 参数扩展（向后兼容，未传参退化为全实心）

| 字段 | 范围 | 默认值 | 语义说明 |
| :--- | :--- | :--- | :--- |
| `wall_thickness_mm` | `[0.0, 50.0]` | 后端 `0.0` / 前端 `1.2` | 2D 精确欧氏内缩壁厚，`0` 时不强制生成侧壁 |
| `top_thickness_mm` | `[0.0, 50.0]` | 后端 `0.0` / 前端 `1.0` | 外露上表面（含中间台阶面与桥接顶面）封盖厚度，`0` 时敞开 |
| `bottom_thickness_mm` | `[0.0, 50.0]` | 后端 `0.0` / 前端 `1.0` | 外露下表面（含悬空底面）封底厚度，`0` 时敞开 |
| `infill_density_pct` | `[0.0, 100.0]` | `100.0` | 扣除侧壁与顶底壳后的填充占比；`100%` 走全实心快速路径 |
| `infill_pattern` | 12 种枚举 | `"grid"` | 内部填充图案 |
| `infill_line_width_mm` | `[0.05, 10.0]` | `0.4` | 填充筋宽度（用于反推图案间距与 3D 隐式壁厚） |

### 2.2 壳体合成公式

$$\text{Interior}_i = \text{Eroded}_i \cap \left(\bigcap_{k=1}^{n_{\text{top}}} S_{i+k}\right) \cap \left(\bigcap_{k=1}^{n_{\text{bot}}} S_{i-k}\right)$$

$$\text{Final}_i = (S_i \setminus \text{Interior}_i) \cup (\text{Interior}_i \cap P_i)$$

其中 $n_{\text{top}} = \lceil \text{top} / h \rceil$，$n_{\text{bot}} = \lceil \text{bottom} / h \rceil$（容差 `1e-9`）。Rust 内核在紧包围盒上执行精确 Felzenszwalb-Huttenlocher 2D EDT 并通过滑动窗口缓存跨层位运算求交；Python 回退核使用 `scipy.ndimage.distance_transform_edt` 与向量化 NumPy 保持公式一致。

### 2.3 首批完整 12 种填充形状

| 值 | 中文名 | 特性 |
| :--- | :--- | :--- |
| `grid` | 网格 | $\pm 45^\circ$ 正交双线网 |
| `rectilinear` | 交错直线 | 偶/奇层交替 $+45^\circ$ / $-45^\circ$ 平行线 |
| `aligned_rectilinear` | 平行直线 | 所有层同向 $+45^\circ$ 平行线 |
| `triangles` | 三角形 | $0^\circ / 60^\circ / 120^\circ$ 三向网格 |
| `tri_hexagon` | 三角六边 | Kagome 拼铺（第三向平移半周期） |
| `honeycomb` | 蜂窝 | 正六边形蜂窝壁 |
| `gyroid` | 螺旋体 | 3D 极小曲面（按梯度归一化等壁厚） |
| `cubic` | 立方体 | 3D 角立立方晶格 |
| `3d_honeycomb` | 3D 蜂窝 | Z 向三角波连续调制交错蜂窝壁 |
| `concentric` | 同心圆 | 复用 2D EDT 生成等距轮廓环 |
| `cross_hatch` | 交叉斜线 | Z 向分段交替 + 侧向渐变偏移 |
| `octagram_spiral` | 八角星 | 周期性八角星同心环 |

---

## 3. 同模型多实例 / 阵列批量排版与场景级撤销/重做

- **后端契约**：`POST /api/slice/jobs` 新增可选 `items: [{model_id, transform}]`（上限 200 件，向后兼容旧单件 `model_id + transform`）。后端已原生支持异构多 `model_id` 在世界坐标下合并并记录各实体的 `bjam_body_face_ends`，复用既有 `RustSlicer` / `PythonSlicer` 多体并集切片路径，**无需改动 `bjam_rust_core`**。
- **前端排版能力**（V4.0 实现**同模型多实例**复制、`N×M×K` 3D 阵列与自动排盘；异构多 `model_id` 混排待后续版本接入 UI）：
  - 维护 `instances: PlateInstance[]` 与 `selectedInstanceId`，未选中实例共享同一份 `BufferGeometry`（零显存倍增），支持视口点击切换选中。
  - 支持 `复制 +1`、`N×M×K` 3D 阵列复制（含件间间距 `gapMm`）、`自动排盘`（2D/3D 货架装箱）与 `删除`。
  - **3D 间距/碰撞检测**：逐对计算补偿后世界 AABB 最小间距（默认门槛 `2.0 mm`），违规实例高亮琥珀色并在侧栏提示；任一实例越界时阻塞切片。
- **场景级 Undo / Redo**：50 步历史栈保存 `{instances, selectedInstanceId}` 完整深拷贝，仅覆盖 **3D 视口直接操作**（Gizmo 拖拽移动/旋转、选底面、居中、贴底、重置）与 **多实例排版动作**（复制 +1、`N×M×K` 阵列复制、自动排盘、删除实例）。**侧栏全部数值与选项参数调整（位置/旋转/缩放/收缩/打印缸/切片工艺/壳体填充/粉体密度）以及查看态（相机视角、正交/透视、线框/幽灵、测量点、切层游标、极性/镜像开关）均不入栈**。

---

## 4. 切片包交付与 3D 测量 / 工艺分析

- **切片包导出（`POST /api/slice/jobs/{job_id}/export`）**：
  - 接受 `{polarity, mirror_x, mirror_y, output_path?}`：将当前前端极性（`white_jet`/`black_jet`）与 X/Y 镜像真正固化进导出的 1-bit PNG（`ZIP_STORED` 零二次压缩开销），同时写入 `manifest.json`（版本、参数、壳体填充、边界、层元数据与粘结剂统计）。
  - Tauri 桌面态通过 `@tauri-apps/plugin-dialog` `save()` 直写本地绝对路径；浏览器态流式下载 `.zip`。
- **3D 点到点测量尺（`M`）**：`MeasureTool.ts` 在模型表面射线拾取起点/终点，浮层 HUD 显示欧氏距离与 `ΔX / ΔY / ΔZ`。
- **工艺分析**：模型导入时缓存并暴露 `volume_mm3`（`loader.py`），前端 `工艺分析` 分区实时计算**生坯体积（`cm³`）**、**烧结重量（`g`，按可调粉体密度，默认 316L `7.9 g/cm³`）**、**估算粘结剂（`mL`）**、**峰值覆盖率（`%`）**与相邻层覆盖率突变预警（`> 15%`）。

---

## 5. 桌面端分发与冷启动提速

- `backend/pyinstaller.spec` 默认切换为 **`--onedir`**（保留 `BJAM_PYINSTALLER_MODE=onefile` 兼容分支），消除每次启动往 `%TEMP%` 解压数百 MB 的延迟。
- `src-tauri/src/lib.rs` 优先查找 `--onedir` 路径（`exe同级/bjam-backend/bjam-backend.exe`、`resources/bjam-backend/`），再回退旧 `--onefile` 路径。
- `.github/workflows/build-windows.yml` 同时产出并挂载：
  - `BJAM-Slicer-Windows-Setup.exe`（NSIS 安装包，`currentUser`，中/英文）
  - `BJAM-Slicer-Windows-Portable.zip`（含 `bjam-slicer.exe` + `bjam-backend/` 目录）

---

## 6. 范围红线（维持不变）

- 仍为**面向金属 BJAM 无支撑粉末床的离线单人桌面软件**：不引入 FDM 挤出机/支撑/热床/G-code 概念，不引入多租户鉴权或复杂公网防御设施。
- 设计系统铁律不变：严禁硬编码色值/裸圆角、优先复用 `components/ui/`、全屏唯一 `UiButton variant="primary"`、禁用 `cursor: pointer` 与 `9999px` 胶囊元素。

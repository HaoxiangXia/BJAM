# PRD：BJAM 3D 排版与切片预览系统（V5.0 架构跃迁版）

> **版本演进说明**：本文档承接 [PRD_v4.md](./PRD_v4.md) 与 [Architecture_Review_and_V5_Blueprint.md](./Architecture_Review_and_V5_Blueprint.md)，正式定义 **V5.0** 前两期核心里程碑（**V5-A 契约与观测**、**V5-B 无界面工程引擎 / 多盘 / `.bjam` 工程文件**）的工程规格与验收标准。UI 视觉变量与原子组件契约沿用 [UI_Design_System.md](./UI_Design_System.md)。

---

## 1. V5-A：切片契约与可观测性（后端 + Rust 内核）

### 1.1 `PlatePlan` 与 `RasterSet` 索引契约（向后兼容 V4 API）
- **单盘冻结计划（`PlatePlan`）**：
  - 每次提交切片任务生成结构化规范计划摘要，包含：`plan_schema_version`（`"v5.0"`）、`plan_hash`（基于规范化 `items`、`slice_params`、`build_volume`、引擎与算法版本的 SHA-256 十六进制摘要）、`engine_name`（实际执行的 `"rust"` 或 `"python"`，严禁静默切核不记录）、`algorithm_version`、整数化 `top_layers` / `bottom_layers`。
- **层元数据与精确喷射统计（`LayerMeta` 扩展）**：
  - 保留既有 `index`、`z_mm`、`coverage_pct`、`width_px`、`height_px`，新增：
    - `valid_bit_count: int`：精确喷射像素计数（1-bit 有效位之和，不经百分位舍入失真；`coverage_pct` 由 `valid_bit_count` 派生）。
    - `row_bytes: int`：每行有效字节跨度 `ceil(width_px / 8)`。
    - `sha256: str`：该层规范 1-bit 位图内容的 SHA-256 摘要。
  - 任务级元数据新增 `plan_hash`、`engine_name`、`algorithm_version`、`total_valid_bits: int`、`raster_digest: str`（所有层按序号排序后的聚合摘要）。
- **硬性不变量校验**：
  - 层号严格从 `0..total_layers-1` 连续唯一；
  - 所有 1-bit PNG 每行末尾超出 `width_px` 的填充尾位必须严格为 `0`；
  - `body_face_ends` 必须非空、非递减且末项严格等于总面数（Rust 与 Python 双端校验）；
  - 变换矩阵、包围盒与切片参数严禁出现非有限值（`NaN`/`Inf`）。
- **导出包与旧版 8 组合位级兼容**：
  - `manifest.json` 写入 `plan_schema_version`、`plan_hash`、`engine_name`、`algorithm_version`、`total_valid_bits`、`raster_digest` 及每层 `valid_bit_count` / `sha256`。
  - 覆盖 `{white_jet, black_jet} × {mirror_x: false|true} × {mirror_y: false|true}` 全部 8 种导出组合的逆向解码验证，还原后规范喷射位与原层逐位一致（`XOR == 0`）。

---

## 2. V5-B：无界面工程引擎、多盘与 `.bjam` 工程文件（前端）

### 2.1 无界面工程文档与命令历史（`frontend/src/engine/`）
- **`ProjectDocument`（纯 TypeScript，零 Vue/Three.js 依赖）**：
  - 字段：`schemaVersion: 1`、`activePlateId: string`、`plates: PlateDocument[]`（每盘独立保存 `id`、`name`、`buildVolume`、`instances`、`groups`、`nextGroupSeq`、`sliceParams`、`displayOptions`）、`assets`（模型元数据映射）。
  - 提供确定性语义摘要函数 `computeProjectDigest(doc)`，用于 Undo/Redo 与 `.bjam` 往返一致性校验。
- **Command Patch 撤销引擎（`CommandHistory`，上限 50 步）**：
  - 取代 V4 全盘实例深拷贝快照，改为可逆命令补丁（`apply` / `revert`）。
  - **严格所有权边界（修复 V4 P1-5）**：
    - 入栈：3D 视口直接操作（平移/旋转/选底面/居中/贴底/重置）、实例与排版动作（追加/复制/阵列/排盘/删除/组合/拆分）、多盘动作（新建盘/删除盘/跨盘复制）。
    - **绝不入栈且不被撤销误回滚**：侧栏全部数值与参数编辑、实例/组合显隐眼睛开关、相机/查看态。例如「复制 → 隐藏原件 → 侧栏改原件 X → 撤销复制」后，原件仍保持隐藏且保持新 X 坐标。
  - 跨盘复合命令（如复制实例到另一盘）具备原子回滚能力。

### 2.2 多盘（Multi-Plate）与 `.bjam` 工程文件
- **多盘管理**：
  - 支持在左侧栏顶部 `盘面模型` 分区管理多张打印盘：切换当前盘（`盘 1`、`盘 2`…）、`+ 新建盘`、删除多余盘（至少保留 1 盘）、将选中模型/组合复制到目标盘。
  - 切盘时自动清理旧盘 3D 剖切预览纹理并切换到目标盘的实例、组合与工艺参数。
- **`.bjam` 工程文件保存与打开**：
  - 顶栏文件菜单提供 **「保存工程 (.bjam)」** 与 **「打开工程 (.bjam)」**（兼容浏览器下载/上传与 Tauri 原生对话框）。
  - 校验失败或损坏的 `.bjam` 文件必须安全拒绝并保留当前完整工程状态，不破坏用户现有盘面。
  - 严格遵守 `UI_Design_System.md`：仅用 `tokens.css` 变量、复用 `components/ui/`、严禁硬编码色值/裸圆角/`cursor: pointer`。

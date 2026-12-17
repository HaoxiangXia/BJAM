# BJAM 前端设计系统与基础组件实施指南（Agent 执行规格）

> **阅读对象**：负责执行 `HaoxiangXia/BJAM` 前端重构的 Coding Agent。
> **核心目标**：建立代码级的视觉单一真相源（Single Source of Truth）。**必须先完成样式契约层、6 个原子基础组件和活体预览页的搭建与验收，再拼装或重构业务页面**，严禁逐页手写散装样式或硬编码色值。

---

## 1. 强约束与红线（Hard Guardrails）

在编写或修改任何 `frontend/src/` 文件时，必须严格遵守以下不可违背的规则：

1. **禁止硬编码视觉值**：业务组件与基础组件内禁止手写 `#hex`、`rgb()`/`rgba()` 颜色或裸数字 `border-radius`，必须引用 `src/styles/tokens.css` 中的 CSS 变量。
2. **唯一主强调色配额**：全屏任意时刻**最多只允许存在 1 个** `UiButton` 的 `variant="primary"`（右上角「开始切片」）。其他选中态、激活态一律使用 `1px solid var(--border-focus)` + `var(--accent-soft)`，禁止滥用实心蓝色块。
3. **绝对去胶囊化**：全站禁止 `border-radius: 9999px` 或 `50%` 的胶囊按钮/徽章（仅 `6px × 6px` 状态指示圆点允许圆形）。
4. **严格去 FDM 化 & 去 2D 化**：V1 面向金属 BJAM 无支撑粉末床工艺，严禁出现内外墙、填充、支撑、加热温度、喷嘴条带（`numNozzles`）及 2D 像素视图相关 UI。
5. **去“网页套壳感”**：所有交互控件默认使用 `cursor: default`（严禁给按钮、折叠头、工具图标加 `cursor: pointer`）；UI 壳层全局 `user-select: none`；面板折叠与模式切换零延迟瞬时响应（禁止 `fade` 动效与 `> 100ms` 过渡）。
6. **统一细描边原则**：所有浮层卡片（含右下角「当前层状态」卡）四边统一 `1px solid var(--border-subtle)`，严禁添加左侧蓝色强调竖线。

---

## 2. 执行顺序（必须按阶段推进）

Agent 必须严格按以下 4 个阶段顺序执行，**禁止跳过 Phase 1–2 直接改写业务页面**：

- **Phase 1 — 建立样式契约层**：创建 `tokens.css`、`native-feel.css`、`element-override.css` 并在 `main.ts` 按顺序引入。
- **Phase 2 — 封装 6 个原子基础组件**：在 `frontend/src/components/ui/` 下实现 6 个组件并统一通过 `index.ts` 导出。
- **Phase 3 — 搭建开发期活体基准页**：创建 `UiShowcase.vue`（通过 `?showcase=1` 访问），集中渲染全部 6 个组件的所有状态供视觉验收。
- **Phase 4 — 拼装重构业务层 & 固化 `AGENTS.md`**：用基础组件替换 `ParamPanel.vue`、`TopBar.vue`、`StatusBar.vue` 中的旧 DOM 结构，并将第 7 节约束写入仓库根目录 `AGENTS.md`。

---

## 3. Phase 1：样式契约层规格（`frontend/src/styles/`）

在 `frontend/src/main.ts` 中按以下固定顺序引入：
1. `element-plus/theme-chalk/dark/css-vars.css`（并在 `index.html` 的 `<html>` 标签加 `class="dark"`）
2. `./styles/tokens.css`
3. `./styles/element-override.css`
4. `./styles/native-feel.css`

### 3.1 `tokens.css`（唯一视觉变量源）

```css
:root {
  /* 背景景深（三层深炭灰） */
  --bg-canvas: #0D0F12;
  --bg-shell: #14171C;
  --bg-card: #1B1F26;
  --bg-input: #111419;
  --bg-hover: #232832;
  --bg-hud: rgba(20, 23, 28, 0.78);

  /* 边框与分割线 */
  --border-subtle: rgba(255, 255, 255, 0.08);
  --border-divider: rgba(255, 255, 255, 0.06);
  --border-control: rgba(255, 255, 255, 0.11);
  --border-focus: #3B82F6;

  /* 唯一主强调色与克制语义色 */
  --accent-primary: #3B82F6;
  --accent-hover: #2563EB;
  --accent-soft: rgba(59, 130, 246, 0.14);
  --status-ready: #22C55E;
  --status-warning: #F59E0B;
  --status-danger: #EF4444;
  --status-danger-soft: rgba(239, 68, 68, 0.12);

  /* 文字层级 */
  --text-primary: #E6EDF3;
  --text-secondary: #8B949E;
  --text-muted: #6E7681;

  /* 字体与圆角阶梯（禁止 9999px） */
  --font-sans: 'Inter', 'PingFang SC', 'Microsoft YaHei', 'Noto Sans SC', sans-serif;
  --font-mono: 'JetBrains Mono', 'SF Mono', 'Consolas', monospace;
  --radius-xs: 4px;
  --radius-sm: 6px;
  --radius-md: 10px;

  /* 标准尺寸 */
  --topbar-height: 40px;
  --statusbar-height: 24px;
  --sidebar-width: 280px;
  --control-height: 26px;
}
```

### 3.2 `native-feel.css`（桌面原生质感硬规则）

```css
html, body, #app {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  background: var(--bg-canvas);
  color: var(--text-primary);
  font-family: var(--font-sans);
  font-size: 12px;
  overflow: hidden;
  overscroll-behavior: none;
  user-select: none;
  -webkit-user-select: none;
  cursor: default;
}

input, textarea, [contenteditable='true'] {
  user-select: text;
  -webkit-user-select: text;
  cursor: text;
}

button, [role='button'], summary, select, label {
  cursor: default;
}

.tabular-nums {
  font-variant-numeric: tabular-nums;
  font-feature-settings: 'tnum' 1;
}
```

### 3.3 `element-override.css`

仅用于兜底低频 Element Plus 组件（Dropdown、Tooltip、Slider 轨道），将 `--el-color-primary`、`--el-bg-color`、`--el-fill-color-blank`、`--el-border-color`、`--el-border-radius-base` 全部映射到 `tokens.css` 变量。

---

## 4. Phase 2：6 个原子基础组件接口规范（`frontend/src/components/ui/`）

所有组件必须使用 Vue 3 `<script setup lang="ts">`，支持 `disabled` / `readonly` 状态，并统一在 `frontend/src/components/ui/index.ts` 导出。

### 4.1 `UiSection.vue`（Blender 扁平折叠分区）
- **视觉规范**：全宽无卡片外框，底色透明（透出 `--bg-shell`），顶部 `1px solid var(--border-divider)`；标题栏高 `28px`，左置 `▾ / ▸` 折叠箭头 + `12px` 半粗标题；内容区 `padding: 6px 12px 10px`，`gap: 6px`；展开/收起瞬时切换无动画。
- **Props**：
  - `title: string`（必填）
  - `defaultOpen?: boolean`（默认 `true`）
  - `collapsible?: boolean`（默认 `true`）
- **Slots**：`default`（分区内容）、`extra`（标题栏右侧可选微标）。

### 4.2 `UiJoinedAxisInput.vue`（Blender 连体三格坐标条）
- **视觉规范**：3 列等宽融合为一条 `height: var(--control-height)`、`--bg-input` 底色、`1px solid var(--border-control)` 外框、`--radius-xs`（`4px`）圆角条，格间仅 `1px solid var(--border-divider)` 竖线分隔；每格左侧内嵌轴标（`11px` `--text-muted`），右侧为数值输入（`tabular-nums`）。
- **核心交互**：内部必须复用现有 `CommitNumberInput` 的草稿隔离逻辑（输入中不污染 store，Enter / 失焦提交，Esc 还原）。
- **Props**：
  - `label?: string`（可选行标题，如 `位置 (mm)`、`世界轴向`）
  - `axes: Array<{ key: string; prefix: string; value: number; min?: number; max?: number; step?: number; precision?: number; suffix?: string }>`（长度固定为 3）
  - `disabled?: boolean`
- **Events**：`commit(payload: { key: string; value: number })`

### 4.3 `UiNumberInput.vue`（单值紧凑数值框）
- **视觉规范**：单行左右结构（左标签 `--text-secondary`，右输入框 `height: var(--control-height)`、`--bg-input`、`--radius-xs`），单位（`mm` / `μm` / `%` / `层`）内嵌在输入框右侧 `--text-muted`；同样遵循草稿隔离提交。
- **Props**：`label: string`、`modelValue: number`、`unit?: string`、`min?: number`、`max?: number`、`step?: number`、`precision?: number`、`readonly?: boolean`、`disabled?: boolean`
- **Events**：`commit(value: number)`

### 4.4 `UiSegmented.vue`（紧凑连体多选/双选条）
- **视觉规范**：`height: var(--control-height)`、`--bg-input` 容器、`--radius-xs` 圆角；选项间 `1px` 分割线；**激活项严格使用 `1px solid var(--border-focus)` + `var(--accent-soft)` + `--text-primary` 文字，严禁实心蓝背景**。
- **Props**：
  - `modelValue: string | number`
  - `options: Array<{ label: string; value: string | number; disabled?: boolean }>`
  - `disabled?: boolean`
- **Events**：`update:modelValue(value: string | number)`

### 4.5 `UiButton.vue`（全站统一按钮）
- **视觉规范**：严格限定 4 种 `variant`，均使用 `cursor: default` 与 `--radius-sm`（`6px`，`toggle` 使用 `--radius-xs` `4px`）：
  - `primary`：唯一允许使用 `--accent-primary` 实心底 + 白字（仅用于右上角「开始切片」）；
  - `toggle`：用于 `X 轴镜像` / `Y 轴镜像` 等开关，未激活 `--bg-input` + `--border-control`，激活态 `1px solid var(--border-focus)` + `--accent-soft`；
  - `icon`：用于顶部悬浮工具栏与窗口控制，透明底，悬停 `--bg-hover`，激活态 `--accent-soft` + `--border-focus`；
  - `danger`：用于「取消切片」，`--status-danger-soft` 底 + `1px solid var(--status-danger)` 边 + `--status-danger` 字。
- **Props**：`variant: 'primary' | 'toggle' | 'icon' | 'danger'`、`active?: boolean`、`disabled?: boolean`、`title?: string`（用于 Tooltip）

### 4.6 `UiTelemetryStrip.vue`（无胶囊遥测指标行）
- **视觉规范**：无外框、无背景、无胶囊圆角；按 `1px solid var(--border-subtle)` 竖线分隔各项；首项可选带 `6px × 6px` 状态圆点（`ready` 绿 / `busy` 蓝 / `error` 红），全部数值强制 `.tabular-nums`。
- **Props**：
  - `status?: { tone: 'ready' | 'busy' | 'warning' | 'error'; text: string }`
  - `items: Array<{ label?: string; value: string }>`
  - `compact?: boolean`（`true` 时用于 `24px` 底部状态栏，`11px` 字号）

---

## 5. Phase 3：开发期活体基准页（`UiShowcase.vue`）

- 在 `App.vue` 入口检测 `window.location.search.includes('showcase=1')`（仅 `import.meta.env.DEV` 下生效），命中时渲染 `UiShowcase.vue`。
- 页面在 `--bg-canvas` 底板上并列展示：
  1. 全部 Color / Border / Radius Tokens 色块与字号阶梯；
  2. `UiSection` 展开/折叠态；
  3. `UiJoinedAxisInput` 默认/聚焦/禁用态（模拟位置、旋转、烧结收缩补偿）；
  4. `UiNumberInput` 普通/只读/带单位态；
  5. `UiSegmented` 2 选（极性）与 3 选（DPI）态；
  6. `UiButton` 全部 4 种变体（默认/激活/禁用）；
  7. `UiTelemetryStrip` 顶栏常规态与底栏紧凑态。
- **验收门禁**：Phase 3 完成后需先在浏览器打开 `?showcase=1` 确认无像素偏移、无硬编码杂色、无 `cursor: pointer`，再进入 Phase 4。

---

## 6. Phase 4：业务页组件装配映射表

| 业务组件 | 装配方式（仅允许组合 `components/ui/`） | 重点清理项 |
| :--- | :--- | :--- |
| **`ParamPanel.vue`** | 顶部文件摘要 + 5 个 `UiSection`（`模型变换`、`打印缸尺寸`、`切片工艺`、`烧结收缩补偿`、`喷射与镜像`）+ 4 个 `UiJoinedAxisInput` + 3 个 `UiNumberInput` + 2 个 `UiSegmented` + 2 个 `UiButton(toggle)` | 删除所有旧 `.card` 嵌套边框、删除「喷嘴条带 128」控件 |
| **`TopBar.vue`** | `40px` 一体化标题栏（`data-tauri-drag-region`）+ `UiTelemetryStrip` + 唯一 `UiButton(primary)` + 右侧窗口控制 `UiButton(icon)` + 底缘 `2px` 进度线 | 删除 `准备/预览` 切换器、删除遥测区外边框 |
| **`StatusBar.vue`** | 新增底部固定 `24px` 栏，左/中/右各放置 `UiTelemetryStrip(compact)` | 同步删除 `Viewport3D.vue` 底部居中悬浮条 |
| **`Viewport3D.vue` & `LayerSlider.vue`** | 顶部居中纯图标悬浮栏改用 `UiButton(icon)`；右下角「当前层状态」卡保留统一 `1px` `--border-subtle` 描边，停靠在底栏上方 `12px` | 彻底移除 `SliceViewer2D.vue` 引用及双屏分栏逻辑 |

---

## 7. 固化到仓库根目录 `AGENTS.md` 的永久规则片段

Phase 4 完成后，将以下片段直接追加至仓库根目录 `AGENTS.md` 的前端工程约束章节，防止后续任意 Agent 会话破坏视觉一致性：

```markdown
### UI 设计系统与组件复用铁律
- **严禁硬编码样式**：所有前端组件禁止手写 `#hex`/`rgba()` 颜色或裸 `border-radius`，必须引用 `frontend/src/styles/tokens.css` 中的 CSS 变量。
- **优先组合基础组件**：凡涉及折叠分区、三轴数值、单值数值、分段选择、按钮与遥测条，必须直接使用 `frontend/src/components/ui/` 中的原子组件，禁止在业务页私自重写同类原生控件。
- **主色与圆角配额**：全屏仅允许存在 1 个 `UiButton variant="primary"`；全站禁止 `9999px` 胶囊元素；所有浮层卡片统一 `1px solid var(--border-subtle)` 描边，禁止左侧高亮竖线。
- **原生桌面质感**：维持 `cursor: default`（禁 `cursor: pointer`）、全局 `user-select: none`（仅输入框放开）、无拖沓 `fade` 动效，且不在 V1 引入任何 FDM 概念或 2D 视图。
```

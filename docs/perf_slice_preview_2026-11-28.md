# 性能诊断报告：切片预览卡顿与 CPU 打满

| 文档属性 | 内容 |
| --- | --- |
| **日期** | 2026-11-28 |
| **现象** | 切片预览期间整机 CPU 90%+，网页交互非常卡 |
| **结论** | 后端计算量不大（45 ms/层），卡顿由前端常驻渲染、`slice_workers=2` 吃满双核、swap 满三方叠加造成 |
| **已修复** | `backend/app/config.py`：`slice_workers` 默认值按核数自适应（见 §5） |
| **状态** | 后端已修，需重启 uvicorn 生效；前端渲染循环为遗留项（§6） |

---

## 1. 环境事实

| 项 | 值 |
| --- | --- |
| CPU 核数 | **2**（`nproc`） |
| 内存 | 15.5 GB，诊断时已用 13.8 GB |
| Swap | 2 GB，诊断时 **2048/2048 MB 满** |
| 后端 | uvicorn（`app.main:app`，127.0.0.1:8000），`Settings.slice_workers = 2`（旧默认） |
| 前端 | Vite dev server（127.0.0.1:5173） |
| 复现模型 | `A1侧吹挤出机固定.STEP`，23,968 面 |

## 2. 复现方法

通过无头 Chromium 驱动真实前端页面走完整流程：上传 STEP → 准备 → 选择底面 → 执行切片（200×200×150 缸、600 DPI、100 μm 层厚 → 440 层 @ 4725×4725 px 画布）→ 打开双屏联动预览 → 跳层 200/440。全程 `vmstat` 每秒采样，另用页面 `evaluate` 往返延迟量化事件循环饥饿程度。

## 3. 测量数据

### 3.1 后端单层成本（机器空闲时的微基准）

分解自 `app/engine/python_slicer.py` 的逐层流水线（section → 光栅化 → 1-bit PNG 编码）：

| 阶段 | 耗时/层 |
| --- | --- |
| `section_multiplane`（trimesh 截面） | 3.3 ms |
| `rasterize_layer`（含像素覆盖率统计） | 22.5 ms |
| `encode_1bit_png`（手写扫描线打包 + zlib-1） | 18.9 ms |
| **合计** | **45 ms** |

换算总计算量：677 层（50 μm，历史最大任务）≈ **30 s 单线程 CPU**；440 层（100 μm，本次复现）≈ 20 s。**后端的绝对计算量很小，"性能要求过分"不成立。**

### 3.2 页面事件循环延迟（`evaluate("1+1")` 往返 ×20）

| 场景 | 平均 | p95 | 最大 |
| --- | --- | --- | --- |
| 切片运行中 | 508 ms | 1482 ms | 1789 ms |
| 切片结束、后端空闲 | 381 ms | 435 ms | 469 ms |

后端空闲时页面依然延迟 ~380 ms——说明**页面自身就是负载**。

### 3.3 进程级 CPU 归因（瞬时采样）

| 进程/线程 | 占用 | 说明 |
| --- | --- | --- |
| chrome 渲染进程（前端页面） | **136–138% 持续** | 切片结束后不下降；rAF 仅 7 fps |
| uvicorn 主线程 + 事件循环 | 0% | |
| uvicorn 切片工作线程 | 运行时忙，任务完成后 0% | |
| **关闭页面后整机 CPU** | 95% → **20%** | 前端页面是最大 CPU 户的直接证据 |

### 3.4 内存压力

vmstat 采样期间出现 6.9 MB/s 的 swap-out 峰值；swap 区已满。诊断机的常驻负载（Edge、MaiBot、QQ、vscode-server 等）已把物理内存吃紧，任何新增分配（如打开预览页）都会引发换页抖动，放大所有延迟。

## 4. 根因分析

```mermaid
flowchart LR
    A[2核机器] --> B["slice_workers=2<br/>纯Python切片受GIL限制<br/>双线程无吞吐收益<br/>却占满全部核"]
    A --> C["前端常驻渲染循环<br/>双屏联动 3D+2D<br/>软件渲染下 ~1.4核"]
    D["swap 满<br/>内存抖动"] --> E[一切延迟放大]
    B & C & D --> F["页面事件循环 400–1500 ms<br/>切片预览非常卡"]
```

三条各自独立、同时发生的因素：

1. **`slice_workers=2` 在 2 核 + GIL 环境下是负收益。** 切片流水线以纯 Python 代码为主（PIL 绘制、trimesh 截面调度），线程池双 worker 无法绕过 GIL 扩展吞吐；实测佐证：440 层理论 ~10 s（双线程）/ ~20 s（单线程）CPU，实际墙钟 ~3.5 min——多出来的时间几乎全是与页面渲染争核与换页等待。它唯一确定的效果是把两个核全部占满，饿死同机的浏览器与 uvicorn 事件循环。
2. **前端渲染循环常驻。** 预览页（尤其双屏联动）持续重绘 3D 视口与 2D 像素画布；在软件渲染（无头 Chromium/SwiftShader）下实测 136% CPU、7 fps。用户真实 Edge 有 GPU 加速，3D 部分成本会低一些，但常驻重绘结构相同。
3. **整机内存压力是放大器。** swap 打满后，任何进程的内存分配都可能触发抖动，把毫秒级卡顿放大到秒级。

## 5. 已实施修复

`backend/app/config.py`：

```python
def _default_slice_workers() -> int:
    """One worker on 1-2 core machines: slicing is GIL-bound pure Python, so
    a second thread adds no throughput there and only starves the UI."""
    return max(1, min(2, (os.cpu_count() or 2) - 1))
```

- 数据类默认与 `from_env()` 缺省值均改用 `_default_slice_workers()`；`BJAM_SLICE_WORKERS` 环境变量覆盖行为不变。
- 行为变化仅在 ≤2 核机器上：2 核 → 1 worker；≥4 核 → 2 worker（与旧默认一致），切片工作站不受影响。

**验证**：本机 `Settings.from_env().slice_workers == 1`；`pytest tests/test_jobs_lifecycle.py` 4 passed（该测试对 worker 数无依赖，已确认）。

**生效方式**：重启 uvicorn。预期 677 层任务 ~30–40 s 完成，切片期间页面保持可用（让出一个核给浏览器与事件循环）。

## 6. 遗留项与建议

| 项 | 建议 | 优先级 |
| --- | --- | --- |
| 前端常驻渲染循环 | three.js 改 render-on-demand（仅相机/场景变化时重绘），双屏联动模式下收益明显 | 中（前端仓库改动） |
| 整机内存/swap | 非本项目造成；属环境问题，清理常驻大进程可显著降低整体延迟 | 提示 |
| 切片吞吐 | 若未来上多核工作站且需要更快切片，正道是 Rust/PyO3 内核（`backend/rust_core/README.md` 已预留边界）而非加 Python 线程 | 低 |
| 应急旋钮 | 无需改代码：启动时 `BJAM_SLICE_WORKERS=1` | — |

## 7. 局限性说明

- 页面 CPU（136%）在无头软件渲染下测得，用户带 GPU 的浏览器上会低一些；事件循环延迟、核数、swap、后端各项数字不受此影响。
- "GIL 限制双线程扩展性"基于流水线代码形态（纯 Python 为主）与墙钟/CPU 时间差的旁证，未做逐段 GIL 释放点分析；即便部分段释放 GIL，2 核机器上双 worker 挤占 UI 的结论不变。
- 440 层任务墙钟时间（~3.5 min）是在页面同时抢占 1.4 核、swap 抖动的条件下测得，不代表后端修复后的孤立性能（后者见 §5 预期）。

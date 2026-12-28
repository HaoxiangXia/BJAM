# BJAM 全栈架构审查与 V5 破坏性重构蓝图

**第 1 轮决策稿 · 2026-12-28 · 基线 `v4.1.0` / `c05fa65`**

建议把 **“一张盘在给定几何、采样规则和工艺下究竟要喷哪些点”** 定为 V5 的核心契约。工程可编辑，切片输入冻结，喷射数据可重放，机器执行有独立回执。先让同一输入在原框架中可检验，再逐段换掉实现。用一个验收场景贯穿全程：两个盘复用同一 STEP，A 盘有局部加密和排粉孔，B 盘保留原件。移动 A 的修改器后，B 的层摘要必须相同。换喷头只重编受影响的设备数据。任一异常点都能回查到盘、层、实例、规则和实际执行的 Pass。

| 决策 | 建议 | 依据与否决条件 |
| --- | --- | --- |
| 近期发布 | 先处理无声改变制造结果、导出冲突和跨会话清理 | 第 1 节 P0。不能判定结果时给出可定位的失败 |
| V5 产品 | 一份工程、多张独立盘、共享资产、局部覆盖、可撤销的跨盘操作 | 第 2 节。V4 进出一趟出现未声明的几何或喷射位变化即阻断迁移 |
| V5 技术 | Tauri + Vue/Three.js，独立 Rust 库，按需隔离 STEP 转换，Python 暂作桥接与差分参考 | 先迁出数据契约，再迁出执行。以第 5 节实验决定是否收回进程边界 |
| V6 机器 | 离线编译设备包，机侧执行器协调运动与喷头控制板，优先验证位置触发 | 只有解码回放、运动误差和故障注入均达标的设备配置才能进入联机试制 |

**证据口径**　行号相对仓库根目录、按上述提交计。标“内存复现”的结论来自 Node 加载实际 TypeScript store 和 Pinia，以合成顶点、模拟传输和资源替身驱动公开 action。其余现状来自源码、测试断言或注明的算例。静态反例仍需在目标构建复跑。未启动服务、运行完整测试套件、测量真机 RSS/GPU 或接通打印机。文中的时间、成本和阈值是规划和验收建议。V4 的离线边界见 `docs/PRD_v4.md:114-117`，设备控制只在后续版本独立启用。

## 1. V4.1 全栈审计

### 1.1 沿一次任务追踪所有权

| 路径 | 值得保留的实现 | V5 需要承接的边界 |
| --- | --- | --- |
| 导入与候选面 | `backend/app/core/loader.py:115-144,198-255,527-591` 的 `_clean_mesh / _normalise / load_step / _store` 在中心化后统一到 float32 精度，STEP 转 mm，保存体分界，元数据最后写入。`backend/app/core/lay_on_face.py:73-142` 的 `compute_candidate_faces` 对共面簇逐顶点检查 0.05 mm | 同一份规范网格驱动候选面、显示、AABB 和切片，区分 CAD 源、离散化结果与渲染派生物 |
| 变换与层计划 | `frontend/src/utils/geometry.ts:31-54,93-176,333-385`、`frontend/src/three/ModelRig.ts:551-592` 的 `applyTransform` 和 `backend/app/core/transform.py:45-54,94-143,146-177` 的 `transform_matrix / layer_z` 对齐 Z-up、局部缩放→内旋 XYZ→世界补偿→平移，按世界最高点排层 | 贴底只动平移，保留合法悬空和前导空层。是否喷射与屏幕可见性独立。参见 `docs/PRD_v3.md:60-72` |
| 请求与任务 | `frontend/src/stores/slicerStore.ts:417-460,2897-3015` 的 `previewSnapshot / startSlice / pollJobStatus` 冻结每件变换、代次隔离、清理迟到 POST。`backend/app/schemas.py:63-108,111-137` 兼容 `uniform_scale` 和单件输入。`backend/app/main.py:151-181` 解析后在线程池准备 | 保留旧请求适配器、前后端双校验。快照升级为带输入摘要和语义版本的单盘计划 |
| 切片 | `backend/app/engine/base.py:20-61` 的 `SliceSpec / LayerSlice / SlicerEngine` 已建立逐层产出接口。`backend/app/core/job_manager.py:77-131,427-465,489-509` 只在完成态复制排序元数据，取消后由 writer 完成回调清理 | 当前接口直接接收 trimesh、threading.Event、目录并返回 PNG 路径。下一步抽出纯几何输入和独立输出端 |
| 预览 | `frontend/src/three/SceneManager.ts:8-8,27-95,541-563` 的 `OnDemandRenderLoop` 合并帧且阻尼收敛后停绘。`frontend/src/utils/layerCache.ts:50-163` 直解 filter-0 紧致 R8，`frontend/src/three/SliceClipPreview.ts:15-47,112-177` 以原位裁剪，`frontend/src/three/ModelRig.ts:594-608` 在统一父组镜像 | 取整后物理栅格中心、顶行朝 +Y、MSB 优先、反色只变高亮、释放协议。`docs/perf_slice_preview_2026-11-28.md:65-80,99-112` 的常驻渲染归因属于历史双屏场景 |
| 交付与桌面 | `backend/app/core/export.py:26-38,64-121` 的 `_bake_layer_png / export_slice_zip` 固化镜像与极性，ZIP 内逐层存储，临时文件替换目标。`src-tauri/src/lib.rs:160-245` 与 `backend/app/cli.py:186-214,233-261` 实现动态端口、监听后握手、stderr 环形摘要 | 保留 V4 包读取及离线便携体验。设备作业需自带坐标定义、绑定版本、数据完整性与可恢复边界 |

### 1.2 P0 · 无声改变输出或破坏另一任务的风险

P0 以结果错误、作业丢失和错误发布为标准，优先于吞吐优化。每条末尾给出最小回归条件。

**P0-1　同一块薄件，加一件更高的模型可能整件消失。** `backend/app/core/job_manager.py:347-415` 的 `prepare_batch` 合并世界网格。`backend/rust_core/src/lib.rs:1053-1097,1124-1138,1228-1238,1279-1291` 在两个路径都用整网格 `mesh_z_max` 决定 `use_ge`。`intersect_body` 对各顶点统一用 `>=` 或 `>` 分类，见 `backend/rust_core/src/lib.rs:176-221`。这使本来互不相交的两件在截面边界上相互影响。

- 静态反例选用二进制精确值。层厚 250 μm，A 为覆盖多个像素的封闭方块，Z 范围 [0, 0.125] mm，首层中点恰等于顶面。单独切 A 用 `>=`，侧面三角形给出顶边闭环。远处加入顶高 0.5 mm 的 B 后，首层仍为 0.125 mm，A 的顶点全判为 `>` 假，整件没有边。与“加入 B 后末层采样平面变了”是两种情况，后者由 `backend/app/core/transform.py:162-177` 的整盘截断规则决定。
- 先定义独立制造件在共面位置的取侧约定。建议同一采样平面上，互不相交实例满足 `slice(A+B)|ROI_A = slice(A)`。保留件内接缝的半开取侧，在**实例**顶端应用顶面特例，保留实例到实体的两级范围。直接改成每个 body 取顶可能把同件台阶采成下侧。把上述样例、共享水平缝、不同高度悬空件、实心和壳体路径做成交叉金样。`backend/tests/test_rust_slicer.py:215-254` 允许大小两个方形，`backend/tests/test_slice_imaging.py:160-172` 验证单件末层，均需追加约束。

**P0-2　校验和执行对同一厚度可以相差一整层。** `frontend/src/utils/slicing.ts:115-143` 与 `backend/app/schemas.py:95-108` 允许比值偏差 ≤1e-6。`backend/app/engine/infill.py:12-30` 和 `backend/rust_core/src/lib.rs:15-17,143-155` 仅在偏差 <1e-9 时吸附，否则向上取整。API 输入 `h=0.1 mm, top=0.30000005 mm` 得 `3.0000005`，校验通过，执行 4 层。侧栏常规舍入缩小此触发面，见 `frontend/src/stores/slicerStore.ts:2595-2605`。在请求解析时一次性得出整数 `topLayers/bottomLayers`，窗口、两核、清单共用。覆盖 0、3、3±5e-7 和超容差值。壁厚保持连续值。

**P0-3　一个桌面会话退出可以清掉另一个会话的层。** `src-tauri/src/lib.rs:60-87,277-286,357-394` 的 `BackendState::cleanup_runtime_dirs` 遍历 exe 同级共享 `.cache/jobs` 和 `tmp`，Exit 即执行，外部 URL 分支也会走 Exit。`backend/app/cli.py:145-183` 在父进程丢失时先遍历同样的目录，随后等主线程。两个同目录进程 A、B 并行时，A 退出即可触达 B 的活动文件。`backend/tests/test_jobs_lifecycle.py:93-129` 保护的是进程内 JobManager 的 writer。
  
建议共享 `models`，易失目录改成 `sessions/<runId>/{jobs,tmp}`，由启动方发放唯一根和所有权，外部后端自行管理。正常退出先停止接单再排空读写者，超时仅回收本会话。冷启动按所有者锁回收孤儿。验收覆盖双开、强杀 A、B 继续读层并导出、A 重启和模型缓存复用。

**P0-4　导出与重切存在文件竞争，同时可把 UI 锁在导出中。** `frontend/src/components/TopBar.vue:344-376` 同时暴露两个动作。`frontend/src/stores/slicerStore.ts:469-477,2749-2768,2943-2948,3025-3086` 的 `canStartSlice` 允许导出中重切，`resetCurrentJobState` abort 后清空控制器，旧 `finally` 按身份检查跳过 `exportingSlice=false`。内存复现中，挂起下载时两个布尔量均为 true，重置并等待旧 Promise 完成后 busy 仍为 true。
  
`backend/app/main.py:205-238` 取出 completed 记录后把打包交给线程。`backend/app/core/export.py:105-121` 逐层读，目标临时名固定；`backend/app/core/job_manager.py:485-502` 的 delete 只等待切片 future。客户端中止不等于打包线程已停，旧层可在导出中被删，同名并发写也会共用临时名。请求入口原子取得读租约，delete 先令记录对新读者不可见，最后一个读者释放后才删目录。目标目录生成唯一临时文件，同一最终路径串行提交，记录导出完成或撤销的确定结果。前端 reset 同步释放 busy，旧回调只能改自己代次。验收在读第 2 层、最终替换前分别注入取消、重切、磁盘满和同名写，旧包或完整新包应可解码，随后可再次导出。

### 1.3 P1 · 预览、编辑和资源上界

| 问题与依据 | 影响、复现与修复方向 |
| --- | --- |
| **P1-1 剖切面与纹理错层**。`frontend/src/stores/slicerStore.ts:221-233,638-669,686-792` 的 `currentLayerZMm` 优先目标元数据，纹理取 displayed。`frontend/src/components/Viewport3D.vue:744-755,1547-1561` 一起传入 `updateSliceClipState` | `frontend/src/utils/__tests__/slicerLifecycle.spec.ts:112-145,149-220` 明确断言 0→1→2→3 时允许 Z 到 0.35、位图到 1。此行为保持连续反馈，但可把孔显示到错误高度。滑块单独显示目标和加载中，剖面、纹理、覆盖率取同一个 `DisplayedFrame(job,index,z,texture,meta)`。保留单槽追最新，延迟时仍只发布完整帧 |
| **P1-2 关闭后重开卡住，追加绕过释放**。`frontend/src/stores/slicerStore.ts:518-545,754-790,825-849,2656-2705` 的 `stopLayerRequests`、`setClipPreviewEnabled`、`applyLoadedModel` | 内存复现：首次取层未回，关→开，fetch 累计 1 次，`loadingLayer=true`、纹理空。abort 路径未重置 loading。另一例在已显示层时追加，先直接写 false，后续 setter 同值早退，纹理仍挂，dispose 计数 0，最终清理才变 1。所有出口走同一幂等释放函数，断言关闭后无活动解码所有者、无 GPU 引用，重开能重新取层 |
| **P1-3 阵列的对象范围与容量**。`frontend/src/components/ParamPanel.vue:124-156,662-686`、`frontend/src/stores/slicerStore.ts:1721-1836,469-477` 的 `generateArrayCopies` 检查单元数 ≤100，两分支均替换 `instances`；`backend/app/schemas.py:118-137` 上限 200 件 | 内存复现：3 件选 2 件做 2×1×1，得到 4 件，余件消失。`frontend/src/utils/__tests__/slicerLogic.spec.ts:2043-2073` 固定了这个旧行为，`docs/windows_acceptance_checklist.md:112-125` 也按整盘替换验收。短期标明“替换整盘”并预览移除数。3 件全选做 10×10×1，小件能容纳时生成 300 件且允许提交。统一预判最终件数，覆盖追加和复制。V5 默认仅替换选集，旧模式显式保留 |
| **P1-4 组合可被快捷键局部改坏**。右键分支 `frontend/src/components/Viewport3D.vue:344-349,1904-1915` 检查单选；`handleKeyDown` 和工具栏见同文件 `1246-1252,1639-1649`。`frontend/src/stores/slicerStore.ts:868-881,2043-2062` 只检查顶点并改主实例 | 内存复现：两件成组后 `toggleLayOnFace()` 仍进入选面，提交 +X 法向后两件 Y 角为 90°、0°。把“单选、可见、已加载、空闲”写入统一命令前置条件，入口和提交都校验。删除后重新选中也须按组扩展，见 `frontend/src/stores/slicerStore.ts:1873-1895` |
| **P1-5 撤销连带回滚无关编辑**。`frontend/src/stores/slicerStore.ts:156-174,1188-1296,1371-1433,2164-2179` 的 `captureSceneSnapshot / restoreSceneSnapshot` 包含 visible 和整盘变换，组合本身不标脏，撤销一律标脏 | 内存复现：复制，隐藏原件，选中原件侧栏 X 从 100 改 31，再撤销复制，原件恢复可见且 X=100。50 步 × 200 件可达 10,000 条实例快照，复制的是元数据与变换，顶点仍共享。首要收益是字段所有权和撤销语义。`docs/PRD_v4.md:74-78,89-90` 规定侧栏和眼睛不入栈；迁移方案见 2.3 |
| **P1-6 变换和渲染相互驱动**。`frontend/src/components/Viewport3D.vue:381-469,757-817,1352-1392,1464-1514` 由 pointer、proxy、store、深 watch 回到 rig。`frontend/src/stores/slicerStore.ts:272-350,944-980,2432-2529` 反复算 AABB 和 find | 全盘诊断代价约 `O(ΣV实例 + N²)`，200 件有 19,900 对，100 个 10 万顶点实例一次扫描即 1,000 万点。`frontend/src/three/ModelRig.ts:222-330` 的 `syncExtraInstances` 清空、递归克隆普通件、选中描边和 ghost，几何共享但对象和绘制仍按实例增长。`frontend/src/three/SelectionOverlay.ts:139-165` 重建角标。先固定拖动开始的支点、按脏 ID 更新，再测批绘制 |
| **P1-7 缓存根集失控**。`frontend/src/stores/slicerStore.ts:104-126,1838-1895,2629-2654,2656-2715` 删除实例保留模型与顶点，`frontend/src/components/Viewport3D.vue:871-929` 用整个 registry 作 keep 集；`frontend/src/three/ModelRig.ts:380-440,519-529` 另存扁平顶点与模板 | 反复追加不同件再删除，超出 50 步历史仍会保留。后端 `backend/app/core/loader.py:324-334,398-443,555-582` 同样持有加载后的 mesh，启动读全部候选面。以文档、历史、活动任务和显示帧为根，分别预算 CPU/GPU，可重新加载的资源优先驱逐。异构模板缺失时 `ModelRig.ts:238-241` 会借用当前模型，改为空占位并禁用拾取 |
| **P1-8 拷贝和取消发生得太晚**。`backend/app/main.py:151-173` 先准备再回 202，`backend/app/core/job_manager.py:347-415,417-425` 每件展开世界顶点、复制面并 concatenate，`backend/app/engine/rust_slicer.py:64-95,101-130` 再 `tobytes`，`backend/rust_core/src/lib.rs:1053-1138,1170-1223` 再变换、建 TriRef、复制范围 | 10 万面、5 万顶点 × 200 件，单份展开的 f64 顶点和 i64 面即约 687 MiB，尚有合并、字节副本和 Rust 分配。取消在预热 32 层、出图 16 层的批间观察，`backend/app/core/job_manager.py:437-447` 的磁盘检查发生在写入后。先计费再展开，返回可取消的 preparing 状态，批内检查取消并按字节限并发 |
| **P1-9 结果追溯与统计失真**。`backend/app/core/loader.py:72-88,92-112,493-512` 的体积可退回求和，指纹只含路径、大小和时间；`backend/app/core/job_manager.py:441-447` 覆盖率先舍入两位。`frontend/src/stores/slicerStore.ts:1978-2041`、`backend/app/core/export.py:48-103` 用比例 0.12 估算粘结剂 | 同尺寸同时间换内容可能复用旧几何。多体重叠、空心件和已脏任务会混用设计体积与旧作业统计，见 `frontend/src/components/ParamPanel.vue:943-991`。200 mm 方盘 600 DPI 上每层 1,000 点只占约 0.00448%，舍入后为零。保存精确点数、版本与估算方法，显示时再舍入，按任务摘要绑定统计。喷液量最终来自实际滴数与标定滴量 |

### 1.4 容量反例与算法边界

**1 GiB 是窗口估算门槛。** `backend/app/config.py:57-80` 和 `backend/app/core/job_manager.py:183-233` 的 `_build_job_record` 对非实心估计 `ceil(cropW/8) × cropH × min(L,T+B+64)`。实际字节跨度还取决于起始列余数。`backend/rust_core/src/lib.rs:570-650,1228-1277,1383-1430,1561-1584` 的 `compute_solid_mask / compute_edt_and_erode` 先分配全图位缓冲再裁剪，EDT 另分配带空边的 f64 网格，并行逐层运行。`backend/app/engine/python_slicer.py:165-206,216-231,260-337` 的历史掩码已压紧，当前层仍有全图布尔数组、索引和坐标向量，`backend/app/engine/infill.py:33-51` 还会填边求距离。

按 `frontend/src/utils/slicing.ts:5-25,54-76` 的 200 mm 方盘、满幅包围盒、100 μm 层厚、上下各 1 mm、≥84 层、非实心且侧壁 >0 计算。MiB 按 2²⁰ 字节。假设八个内部层同时处于 EDT，实际并发由调度决定。

| DPI | 栅格边长 | 单层紧致位图，含行 filter | 84 层估计窗口，无 filter | 单个 EDT | 8 份 EDT 合计 | 单层 RGBA 估算 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 600 | 4,725 | 2.67 MiB | 223.70 MiB | 170.48 MiB | 1.33 GiB | 85.17 MiB |
| 1,200 | 9,449 | 10.66 MiB | 894.71 MiB | 681.47 MiB | 5.32 GiB | 340.59 MiB |

- **预检可以通过而运行时超预算。** 上表第二行窗口通过 1 GiB。建议按 `固定网格 + 缓存实占 + 并行槽 × (EDT + 轮廓 + 编码临时区) + 在途输出` 预留全局额度，超额依次减并发、减批、选经过验证的分块路径、拒绝。单张掩码字节数用 `(r1-r0) × (ceil(c1/8)-floor(c0/8))`，c1 为开区间上界。
- **512 MiB LRU 也有旁路。** `frontend/src/utils/layerCache.ts:110-140,165-201,203-264` 与 `frontend/src/stores/slicerStore.ts:547-575,630-669` 先解出 bitmap 再缩放；reserve 超额只能清其他条目。以 300 mm 方盘、1,200 DPI、实心为例，14,174²=200,902,276 像素，通过默认后端尺寸限制。若设备上限 8,192，R8 高度超限，回退 RGBA 估算 766.38 MiB。先看尺寸与剩余预算，再决定紧致预览或后端生成有明确降采样标记的预览副本。生产始终读原始位。
- **同一任务可能只在镜像或反色导出时失败。** `backend/app/core/export.py:26-38` 的默认路径直通，变换路径调用 `Image.open`。`backend/pyproject.toml:10-14` 固定的本机 Pillow 13.0.0 源码 `PIL/Image.py:85-85,3577-3595,3693-3693` 默认超过 178,956,970 像素抛出 `DecompressionBombError`，上例正好跨线。用已验证行宽的位流反转行序、镜像有效位并清尾位，或在导出前明确报告能力上限。保持通用解码器的保护。

**P1-10　两个引擎的几何语义与测试容差。** `backend/app/engine/python_slicer.py:83-128` 依赖 `polygons_full` 生成的包含关系和遍历顺序，再交给 Pillow 画外环与孔，独立体做 OR。`backend/rust_core/src/lib.rs:78-110,158-221,229-342,401-490` 按 1e-5 mm 网格键合并交点，剥开放尾、奇度图贪心取环，再按像素中心半开扫描配对，对各体 OR。`backend/tests/test_rust_slicer.py:70-81` 接受 1 px 边界差，600 DPI 下约 42.33 μm。`backend/tests/test_shell_infill.py:211-250,302-321` 多处比较中层覆盖率或百分比容差，细桥断裂仍可能通过。`backend/app/engine/rust_slicer.py:133-147` 的 auto 会因环境选核。生产任务应固定引擎和算法版本，双核做差分定位，同核做位级复现。记录剥离边数、开环长度、薄壁消失和受影响层，让用户能回到几何源。

**P1-11　几何被过早合并。** `backend/app/core/loader.py:172-195,210-245` 的 `_step_bodies` 依赖闭合、绕向、包围盒与一个腔体顶点，失败可整体返回 part；`load_step` 合并图元、展开场景并只留下体面终点。`backend/rust_core/src/lib.rs:1098-1122` 接受不递减且 ≤ 面数的 ends，遗漏尾段时会跳过尾面。`compute_solid_mask` 在 `backend/rust_core/src/lib.rs:1244-1277` 已 OR 到共同位图，`slice_shell_infill_chunk` 在 `1416-1549` 才套一份参数。按件覆盖必须把身份带到区域合成阶段。导入时校验非空、有序、末项等于总面数，保存装配节点、体归属和降级原因。

### 1.5 P2 · 工程可维护性与持续交付

| 现状与证据 | 迁移时的验证 |
| --- | --- |
| **职责集中与多处定义**。`frontend/src/stores/slicerStore.ts:86-241,3094-3233` 共 3,233 行；`frontend/src/components/Viewport3D.vue:51-148,1323-1562` 共 2,298 行；`frontend/src/components/ParamPanel.vue:71-118,196-226,280-320,838-894` 共 1,425 行。参数枚举还在 `frontend/src/stores/slicerStore.ts:2561-2584`、`backend/app/schemas.py:9-22` 和 `backend/rust_core/src/lib.rs:25-61`。`SceneManager.resetOrbitPointerState` 与 `cancelGizmoDrag` 依赖私有字段，见 `frontend/src/three/SceneManager.ts:520-539`、`frontend/src/components/Viewport3D.vue:572-608` | 先迁出无 Vue 的命令、参数描述与手势状态机。测试三端支持集相等，菜单与键盘同权。`frontend/src/components/ParamPanel.vue:528-551,593-602` 及 `frontend/src/components/Viewport3D.vue:1817-1845` 仍有原生按钮，随分区迁移复用原子组件并保留键盘语义，见 `docs/UI_Design_System.md:8-18,127-175` |
| **启动重复建图、握手后缺失失效通知**。`backend/app/cli.py:223-234` 导入后再次 `create_app`，`backend/app/main.py:34-55,266-266` 在模块末尾也建 app。`backend/app/core/loader.py:401-443` 每次加载索引和候选面。`src-tauri/src/lib.rs:220-245,307-354` 握手后保留 Ready，`frontend/src/utils/tauriRuntime.ts:13-48` 缓存成功 URL | 拆 factory 和 ASGI 入口，启动只扫一次。桌面壳监视 child，发布 `backendEpoch` 并使旧 URL 失效。重启重新打开规范资产，旧 session 作业转为失联，禁止把未知结果当成功 |
| **版本错位**。`frontend/package.json:1-11`、`backend/pyproject.toml:1-5`、`src-tauri/tauri.conf.json:1-10` 为 4.1.0。`package.json:1-5`、`backend/app/config.py:10-10`、`backend/rust_core/Cargo.toml:1-13` 为 4.0.0，`frontend/src/components/TopBar.vue:252-252` 显示 v4.0，`backend/tests/test_health.py:7-16` 固定旧值。导出取 APP_VERSION | 构建注入 productVersion、commit；另记 engine、schema、导入器和 profile 版本。CI 解包验证产品版本一致，允许内核独立版本并检查兼容范围 |
| **CI 触发和测试路径**。`.github/workflows/build-windows.yml:3-18,34-78,90-101,137-169` 由手动或标签触发，工具链含 latest，运行排除 real_cad 的测试、onedir 冒烟、前端检查及 NSIS/便携打包。`backend/pyinstaller.spec:31-57,76-125` 条件收集 Rust。`scripts/ci-smoke-sidecar.ps1:232-257,285-325,333-379` 开 STL/STEP，切 STL 并导出，握手等 120 s，壳在 `src-tauri/src/lib.rs:12-13` 等 60 s | 冒烟补 60 s 硬截止和实际安装后的 WebView2 路径。`backend/tests/conftest.py:106-115` 直接构造默认 auto Settings，单改环境变量无法证明 API fixture 走指定核；显式注入并断言实际引擎。`backend/tests/test_real_step.py:59-60,191-192` 可因夹具缺失跳过。PR 用可分发的合成 STEP，受控环境做真实 CAD 门禁，分别报告运行和跳过数 |
| **性能验证盲区**。`backend/tests/test_rust_slicer.py:275-299` 在首个 yield 后置取消标志，`backend/tests/test_shell_infill.py:324-343` 用极小限额测拒绝，`frontend/src/utils/__tests__/slicerLogic.spec.ts:442-497,680-703` 覆盖调度与材质。`docs/windows_acceptance_checklist.md:159-174,177-214` 把 ANGLE、退出和安装交给人工 | 增加批内取消至最后写入延迟、并发峰值、解码到真实像素回读、双进程互不清理、取消重试与故障退出。记录明确机型、驱动和输入摘要，避免把测试计数当成吞吐证明 |

## 2. 终局架构与 V5 切入点

### 2.1 四种寿命不同的数据

```mermaid
flowchart TD
  UI["Vue 对象树、参数面板、命令入口"] -->|意图| Doc["Headless ProjectEngine · 唯一可写工程"]
  Doc -->|ChangeSet| Scene["SceneProjection · Three.js / 选择 / HUD"]
  Scene -->|拾取 ID、拖动意图| UI
  CAD["按需 STEP 转换器"] --> Assets["规范资产库 · 内容寻址"]
  Assets --> Doc
  Assets --> Scene
  Doc -->|冻结单盘| Plan["PlatePlan · 几何与工艺输入"]
  Plan --> Core["Rust 截面、区域、壳体、填充、剂量"]
  Core --> Raster["RasterSet · 带坐标的逻辑喷射数据"]
  Raster --> Preview["DisplayedFrame · 有限缓存"]
  Preview --> Scene
  Raster --> Legacy["V4 兼容 PNG / ZIP"]
  Raster --> Compiler["DeviceCompiler + Profile + Calibration"]
  Compiler --> Package["PrintJob · 运动计划、帧、校验清单"]
  Package --> Runner["机侧执行器 · 日志与联锁"]
  Runner --> Motion["Klipper 运动"]
  Runner --> Head["喷头板缓冲与点火"]
  Motion -->|位置或同步触发| Head
  Head -->|执行回执| Runner
  Runner -->|只读状态| UI
```

| 对象 | 可变性与所有者 | 持久化与失效 |
| --- | --- | --- |
| `ProjectDocument` | 编辑引擎单写，多盘引用资产。Vue 保存草稿、选择、相机等会话投影 | `.bjam` 是恢复依据。文档修订用于并发检查，视口变化不会使切片失效 |
| `PlatePlan` | 某盘某次解析的不可变值，含最终实例矩阵、实体边界、规则、层高表和预算需求 | 规范化字段后计算 `planHash`。排除名称、选择和无关盘。撤销到相同内容可复用产物 |
| `RasterSet` | 单一切片核发布，预览、导出、分析和机型编译器独立读取 | `rasterKey = H(planHash, kernelBuild, rasterSemantics, samplingPolicy)`。暂存到分层索引，全部完成且校验通过才可发布为完整集 |
| `PrintJob / RunLog` | 前者由设备编译器冻结，后者由机侧按实际事件追加 | `jobKey = H(rasterRoot, mapping, deviceProfile, calibration, compilerBuild)`。每次执行另发 `runId`，恢复依赖持久回执和机械状态 |

这里的 H 是带类型和长度的规范序列化内容摘要。稳定字段排序，显式单位，拒绝非有限数，统一负零。区分“请求了什么”和“实际产出了什么”。`rasterRoot` 从有序层索引、原始有效位、尺寸和 Z 得出，屏蔽压缩器与时间戳差异。层厚或影响栅格的喷头 DPI 变动从 Plan 开始，坏嘴表、双向偏移和方向校准从设备编译开始，导出极性只影响兼容包。若滴量标定参与剂量算法，拆开保存物理剂量场和滴数场，让该标定使滴数及下游失效。

### 2.2 支柱 B · 工程、装配与多盘

**把共享定义、摆放实例和制造域分开。** 可借鉴 OrcaSlicer 的对象、体类型与实例分工。BJAM 的“制造域”定义为同一套外壳下共同求并集的一组实体。UI 组合只约束选取、排布和组级默认值。用户显式执行“融合”才改变壳体边界。参照 OrcaSlicer 上游 `src/libslic3r/Model.hpp` 的 `ModelVolumeType / ModelObject`。

```text
Project {schema, units, assets, definitions, profiles, plates}
  Asset {assetId, sourceDigest, meshDigest, importRecipe, sourceToLocal, bodyRanges}
  Definition {defId, assemblyChildren[], parts[], featureStack[], revision}
    Part {partId, assetRef, bodyIds, localMatrix, role, targetIds, overrides}
    role = Solid | Negative | Modifier
  Plate {plateId, bedFrame, processRef, buildDomain, placements[], groups[], ruleOrder[]}
    Placement {instanceId, defRef, transform, printEnabled, overrides, partPatches}
    Group {groupId, parentId?, memberIds, locked, overrides}
  Session {activePlate, selectionIds, eye, camera, gesture, desiredLayer}
```

- 定义允许复用并防环。装配子节点保存原坐标系，展开时组合到定义局部坐标。一个 placement 属于一张盘，实例和成员以稳定 ID 引用，显示名和树行号可变。装配导入需保留部件名、单位、局部放置和源引用。明确“编辑此定义的所有副本”和“仅此件独立化”，后者写时复制定义，网格按摘要共享。
- 变换按 `T · S_world · R_XYZ · K_local · M_part` 求值，`M_part` 先进入定义坐标。归零时记逆映射，禁止把中心化重复应用到装配。非均匀补偿下 `S·Q·R` 与 `Q·S·R` 一般不同。例如 X 补偿 1.5，局部 X 单位向量经 Z 转 90° 再补偿，长度为 1；已补偿后再转，长度为 1.5。`frontend/src/stores/slicerStore.ts:1143-1179,2485-2529` 当前旋转中心位置与姿态后重新应用 S。V5 沿用该四步物理语义，组合中心按世界支点转，面板显示补偿后包络变化。需要严格保持已补偿间隙时先作约束校验，冲突时提示重新排布。避免悄悄把剪切分解成 XYZ 和比例。
- 对象树从“盘 → 组合或实例 → 装配路径 → 正件/负件/修改器”投影。默认组锁定，进入编辑层级才选子件。眼睛只影响视口，独立的“参与切片”进入工程、计划和历史。多选混合值显示来源与覆盖计数，可单字段恢复继承。隐藏仍参与切片的件在提交摘要中列出。沿用单一 3D 工作台、唯一主按钮、连体轴输入与草稿提交，设计依据见 `docs/UI_Design_System.md:12-17,131-175,193-200`。
- 每盘管理自己的边界、层计划、任务状态和最后可用预览。跨盘移动是一次原子命令，先在目标盘解析设备可用范围、材料和层高倍数，重新计算补偿世界 AABB，冲突可留在待排区并阻止该件进入已批准任务。源盘同步移除或全部回滚。复制生成新实例 ID 并重映射所属负件、修改器和组，保持资产引用。仅活动盘挂载详细场景，其他盘只缓存摘要。
- 排版从 `frontend/src/stores/slicerStore.ts:1897-1971` 的分组货架法起步。按兼容配置分桶，锚定件、装配和组合做不可拆块，先测试候选朝向与世界补偿，再按包络降序试盘、行和 Z 层。空间索引筛候选对，再用 BVH 距离/相交及封闭体包含检测复核。区分 AABB 每轴阈值与真正最小距离。锁定 Z、间距、可排粉路径和机器可达性为约束，按未放件数、盘数、最高层数、估算扫描长度依次优化。固定种子和 ID 破平局，限时输出最佳方案与未放原因，预览确认后一次提交。

**工程格式。** 以 ZIP 容器的 `.bjam` 为首选编辑格式。`project.json` 存 schema、最低 reader、单位、坐标约定、稳定 ID 和各文件摘要。`assets/<digest>/` 存可复现的规范网格、实体范围、源到局部矩阵，可选原 STEP/STL。`plates/<id>.json`、`profiles/<id>.json` 存解析前的稀疏覆盖和锁定的预设版本。缩略和派生缓存可删，操作历史默认仅本会话。离线打开应可从规范网格重切。导入器配方含版本、焊接、离散公差和量化策略，重离散产生可审阅的新资产版本。

保存走同目录临时文件、逐项摘要检查、同步、原子替换。自动恢复使用上次完整检查点和有长度、序号、校验的命令尾日志。加载先限解包总量、验证引用及文件摘要，逐版迁移内存副本，验证成功后另存。未知必需特性只允许受限查看和导出兼容子集。测试覆盖断电残尾、丢资产、重名、跨盘引用和旧版本回读。

**3MF 互通。** 第一版按盘映射 Core 的 resources、components、build item 和 transform。单元转换和矩阵约定用非对称件往返验证。普通交换件烘焙负件并附损失清单，修改器、层规则、校准和多盘关系由 BJAM 命名空间扩展保存。缺少扩展会改变制造意义时使用 `requiredextensions`，可选信息可忽略时提供有效 Core 回退。未验证的外部切片器仅承诺几何子集。依据为 3MF Consortium《3MF Core Specification》`model`、`resources`、`components`、`build` 和扩展属性。

### 2.3 Headless 编辑器和命令历史

第一版用纯 TypeScript 模块隔离 ProjectEngine，单测可脱离 DOM、Vue、Three.js 和 Tauri 运行。Rust 负责制造几何及计划复核。若日后迁为原生 UI，再以同一命令金样把写入端整体迁走，任一时刻仅有一个编辑器持有工程写权限。

```text
dispatch(Command {id, baseRevision, targets, kind, payload, historyPolicy})
  -> validate(references, capability, selection, budget)
  -> reduce(document) -> {forwardPatch, inversePatch, touchedFields, dirtyDomains}
  -> commit once -> {revision, changeSet, invalidatedPlateIds}
  -> project TreeView / SceneDiff / Diagnostics / JobAvailability

beginGesture(ids, pivot, baseRevision) -> preview(deltaFromStart)*
                                      -> commit(one command) | cancel(discard draft)
```

1. `MoveSelection / Group / Array / TransferPlate / ApplyFeature` 记录受影响 ID、旧值、新值及必要的引用。结构删除保存可重建子树和引用计数，几何操作保留前后资产摘要。撤销成组只恢复成员关系。拖动累计角、5° 吸附和 XY 锁 Z 在手势草稿计算；pointercancel、Esc、失焦和切盘走统一取消。异步布尔返回时核对目标版本，迟到结果仅可进入缓存。
2. 兼容模式沿用 50 步及侧栏不入栈。无历史数值修改仍是可验证命令，改变工程修订。同字段的后续绝对赋值视作新基线，屏蔽旧逆补丁对该字段的写入，并使冲突 redo 失效。相对操作只在数学上可逆且目标仍存在时重放。涉及组合支点、贴底或删除的不可拆事务遇到冲突时保留新编辑，跳过整条旧命令并告知原因。眼睛、相机与选择独立于数据补丁。V5 新增的修改器创建、删除和工程结构操作进入历史。
3. 例：复制 B → 改 A 的 X → 隐藏 A → 撤销复制，只删除 B。移动整个组 → 侧栏改其中一件的补偿并贴底 → 撤销时先检查耦合字段。`docRevision` 只作代次，`planHash` 决定重切。纯分组且无工艺覆盖时撤销不影响切片。50 步另配建议 32 MiB 补丁预算，引入检查点前先测序列化实占，避免把资源缓存计入命令。
4. `ParamPanel` 订阅字段、来源和诊断，`Viewport3D` 只组装指针适配器与场景投影。`JobController` 持有每盘代次、取消与导出读租约。`LayerPresenter` 独占 `desired / inFlight / displayed` 和 LRU，关闭时先清状态再释放。`SceneProjection` 按稳定 ID 应用增删改，选中改变只更新样式与代理锚点。统一拾取策略过滤不可见祖先、轮廓和辅助面，修复 `frontend/src/components/Viewport3D.vue:261-299,1107-1149` 测量直接取第一交点而菜单/选择另做过滤的差异。

### 2.4 按件和局部工艺的可计算定义

| 参数范围 | 允许的变更与冲突处理 |
| --- | --- |
| 机器与盘 | 可用空间、XY 栅格、层厚表、粉体和供液系统兼容性属于整盘。不同层高或互斥材料拆到兼容盘。机器硬限在解析后复验 |
| 制造域 | 正件与明确的融合体决定外边界。负件必须指定目标域，在局部或盘坐标绑定，影响目标的几何与开孔 |
| 规则覆盖 | 逐字段从工艺预设 → 工程 → 盘 → 组外到内 → 定义/零件 → 实例及实例内零件补丁 → 目标内修改器。缺省继承，显式 0 有效。同级按保存的 priority 决定，相同优先级、相交、同字段异值时报告具体区域并阻止提交 |
| 可局部化属性 | V5 首批允许密度、图案、线宽、剂量倍率。壁/顶/底先允许按制造域，后续局部壳厚按真实外表面的距离判定。缩放补偿在几何阶段生效，禁止对同一连续体做无过渡的局部矩阵跳变 |

**区域算法。** 确定各层共同采样平面，保留每个正件的原始归属。对同一制造域 d 和层 i，按下式处理，使用 RLE 区间或带标签的紧致 tile，仅在交叠区建立多值候选。

```text
S[d,i] = Union(positive sections of d) minus Union(negatives targeting d)
R[d,i,q] = S[d,i] intersect cells whose resolved property set is q
I[d,i] = erode(S[d,i], wall) intersect all upper T and lower B masks of d
J[d,i,q] = R[d,i,q] intersect ((S[d,i] minus I[d,i]) union (I[d,i] intersect Pattern(q)))
```

- 规则区域必须互斥且并回 S。先在完整实体上算壳，再从区域取样。修改器边缘不产生虚假内壁，也不能把孔填回来。窗口越出层表视作空集，T/B 为 0 时对应交项为全集。用世界栅格或显式图案原点固定相位，跨 tile、跨线程、跨层一致。V4 单规则的退化公式见 `docs/PRD_v4.md:34-40`。
- 重叠制造件默认报告碰撞，允许显式融合后再求统一壳，内部冲突要求选定规则。旧请求用 `legacy_union` 在全盘一次合成，保留 V4 历史效果。例：A 30% 网格，域内 M 改为 80%，N 钻孔，邻件 B 10%。`M∩N` 为零，M 边界没有封墙，B 不受 A 的负件影响。重叠测试断言每格至多一个剂量归属，拒绝隐式累加。
- 变更层 j 的实体截面会影响本域 `[j-T, j+B]` 的外露判断，取旧/新包络与窗口并集。仅修改填充时复用几何、EDT 和壳。改变 Z 上界要比较旧新采样表，尤其原截断末层。图案依赖绝对层号时，重编号使后续图案失效。局部更新与全量重算逐位比对。
- 布尔切割、平面切分、带轴线/直径/深度的排粉孔都保存为有序特征。预览可做截面差，导出实体走验证过的网格布尔。修复报告记录开放边、非流形边、自交、体积与薄特征变化；自动去退化和焊接有公差，填孔须避免封死设计孔。排粉分析把最终喷射实体的补集做带净空约束的 3D 外部连通测试，考虑跨层邻接、有效孔径和姿态。输出封闭粉腔与最窄通道，试件清粉结果再反校阈值。

### 2.5 支柱 C · 谁拥有生产内核

当前可切开的接缝是 `backend/app/engine/rust_slicer.py:58-130` 与 `backend/rust_core/src/lib.rs:945-1004,1170-1224` 的 PyO3 会话。把会话下的几何、栅格、工艺、编码变成无 Python 依赖的库。以同一库服务旧适配器与新桌面入口，避免一次重写 UI、STEP、切片和部署。

| 路线 | 收益 | 真实成本和失败域 | 选择条件 |
| --- | --- | --- | --- |
| A · 全 Rust 主程序、单进程，进程内绑定 OCCT / Clipper2 / Manifold | 去掉 Python 解释器、HTTP 与切片边界的序列化。共享 Rust 资产句柄，调试一条任务链 | 这些原生库仍带 C/C++ 构建与 ABI 维护，单 exe 还需验证链接、运行库和资源分发。CAD 原生崩溃与大分配可终止编辑会话。需接替导入、清洗、候选面、体积、导出全链 | 若封装可复现、故障影响可接受、安装/冷启有显著净收益，再评估。单安装包可以包含独立转换器 |
| B · **Rust 主核 + 按需 STEP 转换 Sidecar** | 普通 STL、缓存命中、切片和预览无需常驻 Python。转换器可独立重启、升级，导入失败隔离。逐步移除双核 | 需要定义 MeshBundle、临时目录、进度、超时、失败回收。过渡用 Python+cascadio 保留现状，保真装配另做 OCCT XDE 转换器。内核进程内 OOM 仍需预算守卫 | 推荐路线。离线验证 STEP 结构、回读稳定性和 Windows 包后切换默认。先测后决定是否把切片放入单个独立 Rust worker |
| C · 保持 Python + Rust | 复用 FastAPI、trimesh、Shapely、SciPy、现有测试和浏览器开发路径，短期改动最少 | `backend/pyinstaller.spec:31-57` 的依赖收集、两套算法、进程管理、转换复制和部署矩阵持续存在。完整 Python 回退需额外内存与语义审计 | 适合阶段 1 和 B 未通过对照时。优先将 Python 约束为测试参考和导入适配器，生产包明确声明所用引擎 |

**库边界与接口草案。** 以下名称表示逻辑边界。先在同一工作区按模块拆分，跨进程只传小型控制消息及有所有权的文件引用。

```text
Importer.convert(source, recipe, cancellation) -> MeshBundle | ImportDiagnostics
MeshBundle = {schema, unit, sourceToLocal, assembly, meshes, bodyRanges, warnings, digest}
Kernel.prepare(PlatePlan, AssetResolver, Budget) -> PreparedPlan | ValidationReport
Kernel.slice(PreparedPlan, CancelFlag, LayerSink) -> LayerIndex | JobError
LayerSink.write(LayerKey, zSample, zInterval, rasterView, validBitCount, diagnostics)
ArtifactStore.acquire(rasterRoot) -> ReadLease
DeviceCompiler.compile(ReadLease, Profiles, Calibration) -> PrintJob | DeviceConflicts
```

- **STEP 与资产。** 每次转换写唯一暂存目录，按配置约定 little-endian 顶点/索引、单位、体面范围和装配实例表，文件校验后原子登记。V4 模式先按已有 float32 离散化再提升 f64 运算。高精度模式另立资产及精度版本，渲染仍可用局部原点 f32，精确 AABB 和拾取复核回到规范几何。OCCT `STEPCAFControl_Reader` 可作为保留名称和装配的候选，须实测外部引用、重复实例及单位。导入器崩溃时仅移除暂存结果，源文件和当前工程仍可用。
- **内核调度。** `backend/rust_core/src/lib.rs:176-195` 当前按体 Z 范围剔除后，每层遍历该体所有三角形。预计算实例世界 Z 区间，按层块建立三角形进入/退出事件，块内维护活动集。近乎贯穿全高的三角形用跨度记录，避免复制到每层。重复姿态共享线性变换与面表，纯平移移动查询平面和 XY 原点。非整数像素平移在世界坐标重采样。以当前全扫描作为正确性对照，密集退化场景可以回退。
- **取消与发布。** 计划阶段拿预算票据，计算阶段每批面、若干扫描行、相邻层交集和编码块检查取消。任务只共享一个受控线程预算，区分准备、切片、导出和预览读取。以索引唯一性、层数、范围、有效位和摘要全部通过为完成条件。拒绝乱序重复层冒充完成。进度事件含 epoch、jobId、plateId、revision、sequence。预览可消费完成的单层，完整集提交前禁止生成生产包。
- **传输。** 桌面控制面用 Tauri 命令/事件，浏览器开发保留本地 HTTP 适配器。大网格、层数据由只读二进制通道传输，显式测量 WebView 复制次数。`frontend/src/api/client.ts:199-209,233-246,272-289` 现在 GLB 取 ArrayBuffer、层和整包取 Blob；浏览器导出为大包时设置流式写出能力检测与容量提示。生产任务不依赖前端把 GLB 解析完才能进行几何校验。

### 2.6 轮廓、EDT、布尔和渲染的边界

| 技术 | 适用位置 | 代价、保底与验证 |
| --- | --- | --- |
| 当前二维 EDT | 基准像素壳、同心填充、喷射点距离。当前 `backend/rust_core/src/lib.rs:510-650` 计算到背景像素中心的距离 | 栅格精确度受 DPI 限制。半径 r 的阈值腐蚀可用带 `ceil(r/p)+1` halo 的块，只写中心。**同心图案用完整距离的周期值**，相同 halo 不保证相位。用全局行列变换或整域 EDT，内存不足时降并发 |
| Clipper2 | 保留矢量轮廓，负件和修改器分区、尺寸补偿、排粉孔偏置、薄壁诊断 | 先闭环、统一外孔绕向、清理相交并集，再按量化单位和连接方式偏置。记录公差、锐角限制和消失的细桥。矢量内缩后栅格化与先光栅再 EDT 一般不可交换。作为显式版本化工艺，比较孔径、连通和最大轮廓误差。依据为 Clipper2 官方 `ClipperOffset` Notes 1–5 |
| Manifold / OCCT | 前者用于经验证的流形三角网格布尔，后者处理 STEP 结构与可选 B-rep 运算 | 保留输入、操作谱系和失败报告。开放 STL 先诊断，失败时可限于预览并明确标注缺陷。依据为 Manifold《About Manifold》、OCCT《STEPCAFControl_Reader》及现有 `backend/app/core/loader.py:72-88` 的可选 union |
| 增量 Three.js / InstancedMesh | 先按 ID 复用节点和材质，再按几何、材质、渲染 pass 分批。异构件按资产分桶，活跃件可单独挂载 | 校验 `instanceId↔slot` 重排、多选描边、幽灵裁剪、父组镜像、非均匀法线和透明排序。高异构场景收益有限。依据为 Three.js 官方 `InstancedMesh` 与 `frontend/src/three/ModelRig.ts:118-124,270-329` |
| BVH / WebGPU | BVH 按资产加速局部射线查询和距离复核，顶层包围盒索引筛实例。WebGPU 留作批量计算、可视化实验 | 拾取在局部求交后回到世界比较距离。精确 AABB 可用规范凸包极值，平移直接偏移旧界。先量主线程几何和 draw call，设备能力探测失败回 WebGL。移植 R8 位提取、轮廓和裁剪后做像素回读；生产位图须通过跨设备确定性验证 |

**UI 路线。** Tauri + WebView 延续现有原子控件、原生文件框和交互金样，首轮专注减少主线程分配。egui 适合快速验证工具与诊断界面，需重新实现文本编辑、焦点、IME 和视口融合。GPUI 可验证 GPU 绘制的桌面树表，需评估自定义 3D 合成、事件和平台打包。Slint 适合声明式设备面板，需实测复杂树、键盘与原生渲染表面集成。对照各项目官方 egui、GPUI《Views and Elements》、Slint《Overview / Backends and Renderers》。建议只有增量场景和二进制通道完成后，目标 Windows 硬件仍连续两次达不到交互预算，且剖析定位到 WebView，才投入同一场景的原生原型。用选取、拖动、数值提交、撤销和真实剖切五条路径一起比较。

## 3. 整机闭环 · 从喷射位到可核对的机器动作

**第 2 轮续写 · 设备与实现决策。** 本节给出 BJAM 拟议的中间格式、板级能力与验收约束。V4 的现有出发点是 `backend/app/engine/base.py:41-61` 的 `LayerSlice` 和 `backend/app/core/export.py:26-38,64-118` 的烘焙 ZIP。它们提供层高、覆盖率和图像，机器还需要物理行进方向、喷嘴几何、剂量、时序、约束和可追溯的执行结果。由设备编译器消费第 2 节的 RasterSet，独立于工程编辑、预览 LRU 和桌面进程寿命。

### 3.1 三份 Profile 与一个明确的坐标系

以供粉缸、成型缸、铺粉滚筒和横扫喷头为首个机械配置。Oasis 3DP 项目公开的原型使用 HP45，适合作为机构及位置联动参考。HP 803 系列中的具体热喷墨型号和工业压电头各建独立适配器。HP 消耗品规格可核对热喷墨类别，喷嘴地址表、驱动波形及适配粘结剂的滴量均需来自对应硬件资料和台架标定。以下 256 喷嘴、4 喷嘴等均为协议算例。资料依据见本节末 [M1]–[M2]。

| 配置与所有者 | 最小字段及单位 | 编译与执行时检查 |
| --- | --- | --- |
| `MachineProfile` · 整机 | 成型区及 XY/Z 行程 mm、床坐标到机坐标的刚性变换、允许方向、禁入区、原点传感器、编码器 counts/mm、运动学、速度 mm/s、加减速度 mm/s²、稳定时间、回程、喷头停靠与清洗位置 | 验证喷头外形、滚筒和缸位互斥、两侧预留、返程净空、可达 Y 以及失能停机路径。设备坐标映射随装夹版本冻结 |
| `MachineProfile.powder` · 粉床 | 两缸有效面积 mm²、螺杆量化步距、行程余量、供粉体积倍率、粉材与铺粉配方、滚筒方向/转速、铺粉速度、回程高度、沉降时间、过载反馈 | 每层供粉、成型下降、滚筒行走、回位、沉降分别记账。验证剩余行程和废粉容量。禁止喷头与铺粉机构同时占用冲突区 |
| `HeadProfile` · 喷头及驱动板 | 型号、硬件修订、N、各列原生节距、有效 DPI、阵列朝向。每嘴 `{id, bank, address, slot, phase, dx_um, dy_um, channel}`。帧布局、字节序、保留位、板端缓冲和触发模式 | 验证通道映射完整、各相位总线互斥、最大并发、相邻点间最小恢复时间、最大列频、最大连发和滑动窗口占空比。固件报告 frame ABI 与 head map 摘要 |
| `HeadProfile.drive` · 固件能力 | 热喷墨使用合格脉冲配方 ID、允许脉宽范围 μs、相位间隔、驱动能量和冷却上限。压电使用波形 ID、灰阶滴型表、最小周期、供液及温度窗口 | 板端按自身硬限复验，过热、传感失效、欠压、缺液或看门狗超时撤销点火使能。未标定能力只开放模拟。任务仅引用经过验证的配方 ID |
| `Calibration` · 机头组合 | 绑定机器、喷头、板版本、液体批次、温度/速度范围、有效期、喷头倾角、单双向 X 残差、Y 步进、逐嘴修正、飞行延迟、滴量 pL、坏嘴表、剂量 LUT | 编译锁定摘要与适用域。换头、换向、速度越出标定段或喷嘴失效要求重新编译受影响的 Pass，运行中只允许在可验证的边界切换版本 |

**粉量闭环。** 设本层物理铺粉厚度 h，成型及供粉有效面积分别为 Aᵦ、A𝒻，标定后供粉倍率 k 已包含松装和损耗。成型缸下降 h，供粉缸上升 `k · Aᵦ · h / A𝒻`，按累计目标量化到步数，残差跨层保留。等面积、h=0.1 mm、k=1.2 的算例每层上升 0.12 mm。每层回报目标位、到位信号、滚筒负载与清空状态。先确定首层是已铺好还是需铺，再定义第 0 层动作，避免多降一次。`backend/app/core/transform.py:169-177` 的截断末层是采样规则，固定层厚设备仍按配方铺一层。悬空模型下的空层跳过喷射，保留供粉和铺粉。`backend/tests/test_batch_nesting.py:39-56` 的中间空层可直接转为此项金样。

**坐标链。** 逻辑点 `(c,r)` 的像素中心为 `x=(c+½)·pₓ`、`y=(H−r−½)·pᵧ`，`p=25.4/DPI`，单位 mm。顶行从物理栅格 +Y 侧开始，`j=H−1−r` 是由下至上的行号。`frontend/src/three/SliceClipPreview.ts:27-46,112-120` 中的 V 翻转和父组镜像属于显示。旧 ZIP 已按 `backend/app/core/export.py:26-38` 烘焙过。导入旧包要逐项读取 `display`，从 `black_jet` 恢复逻辑 1，再逆掉已烘焙镜像，保留原交付朝向为显式映射策略。若用户要复现原交付，将该策略应用一次。缺少极性或方向依据时进入待确认态。驱动位高低有效由板级映射独立处理。

600 DPI、200 mm 床的 W=4,725，物理栅格宽 200.025 mm。误用床宽镜像会偏 25 μm，约 0.59 px。先在 W×H 整数索引域处理镜像，再变换到机坐标，验证包括最末像素中心、液滴足迹及偏置在内的可喷范围。禁止把越界点挤到边缘。V1 设备编译仅接受保持正交栅格的离散方向变换和已标定平移，任意仿射重采样必须重新生成经审核的逻辑栅格。

### 3.2 位图、灰度和守恒的 Pass 分配

一个 **Swath** 表示同一 Y 覆盖带。一个 **Pass** 表示机头沿 X 的一次有方向扫掠。同一带可有多个 Y 微移、方向与喷嘴集合。作业的可寻址单元为 `(layer, swath, pass, block)`。

1. **从原始位到要求剂量。** 标准 1-bit 层按行去 filter，用 `byte[c>>3] & (0x80 >> (c&7))` 取喷射位，末字节无效位清零。与 `backend/rust_core/src/lib.rs:345-362,914-932` 的位顺序一致。1-bit 首版每个 1 对应一次规定滴型。灰度场声明 0 的语义、位深和单位，按材料、层厚、表面/内部和喷头标定 LUT 映射到目标体积。二值头用固定种子的蓝噪声或误差扩散量化到整数滴数，扩散只在可喷区域内跨 tile 传递，孔和域外始终 0。压电多滴型可用有限的合格体积组合逼近。分别记录目标剂量、量化剂量和可执行剂量。
2. **枚举候选行。** 按 `yPass + dy[n]` 映射到 `(j+½)pᵧ`，只接受残差达标的行。偶、奇列以实测 `(dx,dy)` 查表，槽号按 `slot[n]` 排列。例：单列节距 2pᵧ 时，两个相差 pᵧ 的 Y 起点补齐偶、奇行。若双列本身已交错到 pᵧ，就用合成后的间距排带。按并集算有效带宽，重叠 o 行的等距头步进 `(N有效−o)pᵧ`；第一带、尾带和坏嘴单独裁剪。对各目标行生成覆盖表，零候选行应增加补偿 Pass 或拒绝。
3. **分配羽化与多 Pass。** 重叠区给邻带互补权重，端点归一化后每点权重和为 1。对已量化的每一滴按 `(rasterRoot,layer,c,r,dropIndex)` 确定性选择一个可行 Pass 与喷嘴，可用顺序累积权重区间。相邻像素用交错分布分散带缝。坏嘴先剔除，再在满足 Y 误差的候选中重分配。多滴须满足同嘴最小间隔、bank 并发、热和剂量上限，冲突依次换嘴、换相、增加 Pass、重编较低速度。禁止按位 OR 两个指向同一嘴同一时刻的滴而静默少喷。
4. **补偿 X，再按运动排序。** 令方向 d=±1，平台匀速绝对值 v，正向 X 增大。设 `b[n,d]` 为该方向的有符号残余落点偏差，`τ[n]` 为驱动到落点的等效延迟，量纲为秒。以目标机坐标 X 求机头触发位置 `Xfire = X − dx[n] − b[n,d] − d·v·τ[n]`。若标定表已包含飞行项，则该项置零并标注模型。用 `s=d·(Xfire−Xstart)` 把正反扫都变成单调行程。整数偏移移列，分数偏移分到板端可实现的相位格，实际残差计入误差预算。反扫从同一物理嘴表重新求解。仅倒转字节顺序会把列间偏移和动态延迟的符号混为一谈。
5. **调度并验证。** 先得逻辑点火集合，再由头适配器映射为 bank、地址、相位与物理掩码。按方向预留最早和最晚触发位置，包含超出图像两侧的列偏置。统计列周期内所有装载、锁存、触发、恢复的最坏时长；超过列周期或最小相位间隔即不可编译。反向解码器独立重放，逐点核对 `Σ assignedDrops = quantizedDrops`，不同滴型用体积和与允许误差。报告未覆盖、重复、坏嘴、越界和热超限计数，要求全部为零。

**可手算的四嘴金样。** 用无延迟虚拟头，Y 方向 n=0…3 对应 j=0…3，奇数嘴位于正 X 多一列。引脚位序 `slot=[2,0,3,1]`，slot 0 为首字节最高位。目标四滴 `(c,j)=[(2,0),(3,1),(2,2),(4,3)]`。去掉共同的半像素原点后，得到下表。

| 喷嘴 n | 目标列 | dx / pₓ | 机头列 | 物理掩码 |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 2 | 0 | 2 | `20` |
| 1 | 3 | 1 | 2 | `80` |
| 2 | 2 | 0 | 2 | `10` |
| 3 | 4 | 1 | 3 | `40` |

若该板允许前三嘴同时点火，按机头列 0…5 发送的十六进制字节为 `00 00 B0 40 00 00`，反向走 5…0 为 `00 00 40 B0 00 00`。反解先查 slot 的逆置换，再把 dx 加回，正反都还原四滴。若 n=1 与 n=2 互斥，B0 要拆相并补偿相位时间引入的 X 位移，无法满足时拆 Pass。用 9 位宽尾列、双镜像、错行、尾带、空带和禁用 n=1 扩充测试。

### 3.3 从掩码到设备数据流

**拟议 `BJPF/1` 中间格式。** 将规则节距的触发点按方向排列，固定每列 `phaseCount × maskBytes` 字节。各 phase 的延迟、选址表和合格波形在已绑定的帧布局中定义，额外滴型需独立位平面或新 ABI。硬件适配层可将这种可审计的列计划翻译为某块板的原生总线帧。下表为建议的 64 字节小端块头，掩码内部固定 MSB 优先。

| 偏移 | 字段 | 约束 |
| --- | --- | --- |
| 0–7 | magic[4]、version u16、flags u16 | `BJPF`、1，flags 表示方向、时钟/位置模式、压缩方式。未知必需位拒绝 |
| 8–23 | layer、swath、pass、seq 各 u32 | 全部从 0 起，seq 在 Pass 内连续，绑定外层 jobKey 与运行 epoch |
| 24–39 | firstTick i64、stepNum u32、stepDen u32 | firstTick 为此 Pass 的参考 tick，块内用索引表给出的全局起列 q₀，步长为正有理数，分母 >0。时间模式用相对 tick，开扫时绑定时钟原点 |
| 40–47 | columnCount u32、maskBytes u16、phaseCount u16 | 含空列。有效布局由 frame ABI 定义，分段间保持同一节距与相位 |
| 48–63 | rawLen、payloadLen、rawCRC32、headerCRC32 各 u32 | 检查乘法上界和解码上限，rawLen 必须等于列数×相位数×每相字节。头校验覆盖前 60 字节，原始数据校验覆盖解压内容 |

- 第 q 列触发 tick 由 `firstTick + sign·round((q₀+q)·stepNum/stepDen)` 计算，绝对位置计数时 sign=d，时间或已按方向归一化的行程计数时 sign=+1。半整数舍入规则随版本固定，使用宽整数或保余数 DDA。分块、跳空列、反向时都沿用同一 Pass 原点。若多个列量化到同 tick 违反板端时序，重新规划。
- 原始模式与 `SKIP(k) / DATA(k,bytes)` 二选一。记录头为 opcode u8 和 k u32，k>0。SKIP 解出 k 个零列，列游标和运动时钟同步前进。仅首末空白可在重算起止点和预留后缩短扫程。中段空白默认持续匀速。遇到足够长的空段，可比较新增加减速、稳定和再次对位成本后切成独立 Pass。压缩结果大于原始时存原始，每块独立解码和验证。
- 机侧先按块或整 Pass 解压至受限双缓冲，执行前校验布局、列数、CRC、首末坐标、热约束和传输余量。板端有空槽才推送，`RECEIVED / VERIFIED / ARMED / FIRED / DONE` 分开记录。首版推荐整 Pass 就绪后才 ARM。缓存不足时先切成可独立完成的扫程，再考虑真正的连续流。数据欠载时立即撤销点火门控，禁止沿用上一列内容。

**带宽与工时算例。** 取 200×200 mm、600 DPI、每滴 1 bit、单相 256 个有效喷嘴、无重叠、无额外偏移、200 mm/s。`fcol = v/pₓ ≈ 4,724.41 Hz`，每列约 211.667 μs。每列 32 B，原始峰值约 151,181 B/s 或 1.21 Mbit/s。单 Pass 的 4,725 列占 151,200 B，双缓冲至少 302,400 B，尚需留出固件、索引和传输空间。8N1 串口仅净载荷就要求约 1.51 Mbaud，另需协议和抖动余量。用最坏稠密图、实测链路净带宽 ≥2 倍消费速率作为流式试验条件，不能依赖压缩比。

全层 `ceil(4725/256)=19` 个单向有效扫程，末带 117 行，原始帧 2,872,800 B。1,000 层约 2.68 GiB。匀速喷射时间约 19 s/层，1,000 层仅扫描已约 5.28 h。两次完整覆盖约翻倍。双向可省空回时间，仍需换带和方向校准。若连续流最坏补数间隔 80 ms，板端至少需要约 12.1 kB 有效余量，再加一个解码块及调度余量。实际排程逐 Pass 求和，加入铺粉、稳定、等待、清洁和受控停机时间。

### 3.4 运动与点火的同步插补

Klipper 的 ToolHead 前瞻队列决定各段起止速度，匀速段可能为零。运动 MCU 依据计划时钟执行预排的步进事件。可借鉴其 `print_time` 与 MCU clock 映射、Klippy 扩展机制，以及 Paintress 的“机侧预装条带，运动 MCU 在指定位置发起始边沿，喷头板按固定间隔执行”。硬件起始边沿与持续测量位移的编码器有不同误差来源。资料依据见 [M3]–[M5]。

| 方案 | 实现和时间所有者 | 可观测性与故障边界 |
| --- | --- | --- |
| 直线编码器逐列位置触发 | 机头位移进入板端正交计数器。预置首列和终列，按有理数节距越过阈值取下一列，仅在允许方向、速度窗口和有效扫程点火 | 能跟随实际速度波动。量化、尺误差、读头安装误差和飞行延迟仍存在。丢边、方向反转、速度异常、超窗或看门狗超时撤销使能 |
| STEP/DIR 位置代理 | 对笛卡尔 X 直驱轴统计有效步沿和方向。耦合运动学需从有关电机还原 X，实测方向建立时间、微步配置和比例。起点与归零、坐标偏移一致 | 成本低，观测到指令位移。打滑、皮带弹性和失步须用外部测量发现。例：80 step/mm 时半步量化 6.25 μm，已占 600 DPI 四分之一像素预算的 59% |
| Klipper 定时起点 + 板端匀速时基 | 固件双缓冲预装。Klippy 扩展在已知匀速窗口关联触发。可用 MCU 硬件沿建立 t₀，或让具备同步时钟的喷头 MCU 预排绝对 tick。每列用 `t₀ + q·pₓ/v` 加相位延迟 | 起始边沿减少跨设备起点误差，后续速度偏差和相对时基误差沿扫程积累。改速、暂停、限速和轨迹重排使未执行计划失效。外接板需同步机制或硬件沿，普通 USB 到达时间无法提供 t₀ |

**几何预留。** 从静止到 v、恒加速度 a，至少需要 `v²/(2a)` 的距离。取 v=200 mm/s、a=2,000 mm/s²，单侧 10 mm，再加 10 ms 稳定窗 2 mm。两侧各预留 12 mm 时，200.025 mm 栅格已经需要约 224.025 mm 行程，另加列偏置、板端门控、方向残差及机械余量。按所有 `Xfire` 的最小最大值向外扩，逐方向验证。只有 5 mm 加速距离时，即使不计稳定窗，速度上限也只有约 141.4 mm/s。短行程和三角速度曲线必须降低目标速度或延长扫程后重新编译。时间路径须检查前瞻后的匀速区覆盖所有点火相位，扫程中禁止改变倍率。

**量化预算。** 提议将落点误差限设为 pₓ/4，资格测试按第 5.3 节收敛。下表的等效时间是把全部误差留给时间项的理论上界。真实系统还要扣除机械和喷头项。

| DPI / 速度 | 列距 | 列周期 | pₓ/4 | 等效时间上界 |
| --- | ---: | ---: | ---: | ---: |
| 600 / 200 mm/s | 42.33 μm | 211.67 μs | 10.58 μm | 52.92 μs |
| 1,200 / 200 mm/s | 21.17 μm | 105.83 μs | 5.29 μm | 26.46 μs |
| 600 / 400 mm/s | 42.33 μm | 105.83 μs | 10.58 μm | 26.46 μs |

- 时间路径保守界 `Eₜ ≤ E固定 + v·|δt₀| + L·|相对频偏| + |∫(v实际−v计划)dt| + E取整`。同一误差不可在速度和时钟项重复计入。连续 200 mm、相对频偏 50 ppm 就有 10 μm，若残余速度偏差同向为 0.1%，再加 200 μm。把 211.667 μs 固定取整为 212 μs，跨 4,724 个间距累计约 315 μm。绝对索引或余数累加可把取整误差限制在单个 tick 量级。
- 编码器路径保守界 `Eₓ ≤ E固定 + 0.5/countsPerMm + E尺 + v·|δt门控| + |δv|·τ`，长度统一为 mm。例：200 counts/mm 的半计数量化 2.5 μm，5 μs 门控抖动在 200 mm/s 下为 1 μm，留约 7.08 μm 给标定、机械和液滴。STEP 代理还需要额外的指令与实位差。PID 跟随和驱动时基都不能替代独立落点测量。
- 运动计划仅存相对行程和相位。机侧每次 ARM 重新绑定 `motionEpoch, clockEpoch, passSeq`。若采用时钟同步，维护 `boardTick = a·printTime + b` 及残差上界，处理计数器回绕、断线和重启，超出误差预算立即禁止新 ARM。所有时间关键事件已经在板上排队后方可发起扫掠。桌面、HTTP 与 WebSocket 只管理任务和观测状态。

### 3.5 设备包与 Moonraker 联机

建议 `.bjamjob` 是可离线拷贝、可在机侧独立验收的目录或 ZIP64。工程文件负责可编辑性，RasterSet 负责复核喷射意图，作业包只绑定一个确定的设备配置和一张盘。现有 `backend/app/core/export.py:64-103` 的 schema 1 仍走兼容导出。下面是设备包的最小契约，字段名用于设计评审。

| 产物 | 必需内容与校验 |
| --- | --- |
| `print_job.json` | schema、编译器与 kernel build、plateId、planHash、rasterRoot、jobKey、profile/校准摘要、headId/board ABI、单位、坐标与镜像、有效宽高、层数、采样表摘要、滴型、总滴数、预计耗液、时间和各成员字节数与 SHA-256。成员表排除清单自身，jobKey 由规范内容计算 |
| `layers.idx` 与 `passes.idx` | 每层 zSample、物理铺粉量、首 Pass 和数量，每次扫掠的 Y、方向、起止 X、恒速窗、预留、触发方式、相位表 ID、首列、块偏移、长度、列数、滴数。范围连续无重叠，所有索引在文件内 |
| `motion.plan` 与 `motion.gcode` | 结构化运动计划是生成源，宏骨架引用 layer 和 pass ID。两者都绑定同一计划摘要。首版由已安装的机侧模块执行，拒绝缺模块、缺能力及不匹配的宏版本 |
| `fire.bin`、`profiles/` | 逐块 BJPF 或明确声明的原生编码，附冻结的机器几何、头布局、热约束、校准和材料配方。接收端按本机硬限复核。每层可独立读取和回放 |
| 机侧 `RunLog` | 独立于只读任务包，追加 runId、启动 epoch、粉床步、ARM、首末计数、各相位累计脉冲、温度/负载极值、异常、提交点、固件与配方 ID。区分已发电信号和经测量确认的液滴 |

示意宏序列由 BJAM 扩展注册。参数只传 ID，位置、帧和限值从已校验的同一任务读取。扩展负责预留、运动队列与板端确认的屏障。

```text
BJAM_LOAD JOB=<jobKey>
BJAM_PREPARE_LAYER L=<layer>
BJAM_STAGE_PASS L=<layer> S=<swath> P=<pass>
BJAM_SWEEP L=<layer> S=<swath> P=<pass>
BJAM_VERIFY_PASS L=<layer> S=<swath> P=<pass>
BJAM_COMMIT_LAYER L=<layer>
BJAM_FINISH JOB=<jobKey>
```

**单层事务。** `PrepareLayer` 先核实上一层处于已提交状态，喷头失能停靠，按配方执行缸动作→滚筒铺粉→回位确认→等待沉降。`StagePass` 核实方向、数据和缓冲，`Sweep` 按规划窗口 ARM、加速、门控、减速并在扫程外硬失能，`VerifyPass` 同时核实运动完成和喷头板的末列、脉冲计数、异常码。全部 Pass 完成后满足工艺等待才写 `LayerCommitted`。空层也有明确的 `PowderReady` 与提交记录。移动到下一层前持久化。板端热保护和急停直接抑制点火，运动侧按对应故障策略停机，恢复需重新核实机构位置。

**联机边界。** `DeviceAdapter` 暴露 `probe / stage / verify / start / observe / pauseAtBoundary / abort / reconcile`，离线模拟器和在线实现共用同一接口。标准 Moonraker 能力按官方《Printer Administration》和《File Management》实现，BJAM 新增部分由机侧执行器与 Klippy 扩展承接 [M3]、[M6]。

| 步骤 | 机侧和主机分工 | 失败处理 |
| --- | --- | --- |
| 探测 | 查询 `printer.info`、`printer.objects.list/query`，核实自定义状态对象、固件和设备能力。执行器报告实际挂载的机头、校准、联锁、空间和当前 run | 版本、硬件或能力不符则仅允许查看。重启即废弃旧时钟和 ARM |
| 暂存 | 通过 `POST /server/files/upload` 上传受支持的宏文件。二进制作业通过执行器的分块暂存接口或可移动介质入库，按摘要去重，校验后原子发布 | 断点续传只重发尚未验证的数据块。机侧在 ARM 前完整持有本 Pass |
| 启动 | 一次 `printer.gcode.script` 调用已注册的 `BJAM_START`，由执行器取得独占执行权，以 `jobKey + runId + commandSeq` 防止重复启动。传输与解压在 Klippy reactor 之外 | 命令响应仅表示调用结果。超时先查询 run 日志，严禁自动重发会产生机械动作的命令 |
| 观测 | WebSocket `printer.objects.subscribe` 接收初始状态与 `notify_status_update` 增量，追踪运动、互锁和自定义进度。运动队列、板端回执与实际传感分栏记录 | 断线先重订阅取得快照，再按运行 epoch 和序号补日志。桌面失联时，健康的机侧按策略停在下一个可验证边界 |
| 暂停与中止 | 正常暂停在已验证扫程或已提交层。机侧与板端失联、急停、过温、传感故障或欠载时由本地硬件撤销使能并锁存 fault | 已 ARM 且缺 DONE 的扫程进入 `Uncertain`。单凭 HTTP 成功、位置到达或命令序号无法证明已喷液，禁止自动重复喷射、再铺粉或直接跳层 |

**恢复的物理边界。** 接收、校验和查询可重试。粉缸运动、滚筒通过和点火具有不可逆后果。掉电发生在“物理动作完成、回执落盘之前”时，记录 `Uncertain`，要求根据缸位、传感器、板端持久计数和粉床可用性判定。首版仅在完整层提交、位置可重建、工艺允许停顿、机头及配方一致时支持恢复，否则终止该次运行并保留证据。生产追溯记录环境、喷嘴测试、试片尺寸、实际耗液与烧结后偏差，形成下一版收缩和剂量标定，禁止回改执行中的配方。

**技术依据与可核查范围**

- [M1] Ytec 3D《Oasis 3DP》，Current specs、How 3DP works。借鉴双缸供粉、铺粉与喷墨分工。
- [M2] HP《HP 803 2-pack Economy Black Ink Cartridges (3YP94AA) All tech specs》，Print technology。此处仅据其界定喷头技术类别。
- [M3] Klipper《Code overview》，Code flow of a move command、Adding a host module、Time。可沿 `klippy/toolhead.py`、`klippy/clocksync.py`、`src/stepper.c` 复核前瞻、时基和步进队列。
- [M4] Paintress《System architecture》《Firing and timing》，硬件起始触发和匀速区内等间隔点火。
- [M5] Paintress《Design rationale》《Daemon》《Safety》，条带暂存、帧布局匹配、缓冲和硬件验证边界。BJAM 的编码与错误预算需独立验收。
- [M6] Moonraker《External API / Printer Administration》，Query、Subscribe、Run a GCode；《External API / File Management》，File upload。文中 `BJAM_*`、板端事件和 RunLog 均为拟新增协议。

## 4. 现实迁移路线 · 小团队与 AI 编码代理

以下按两名工程师、可调用编码代理、已有 Windows 验证机估算。人日含评审和验证，硬件到货及耗材试验另排。预算超出时缩小同批变更范围。每次切换默认实现都保留可读的旧输入、可比较的输出和上一个发布入口。

### 4.1 阶段 1 · V4.1.x，1–2 周

**目标为可验证的补丁版本。** 第 1 周先把下列四类内存复现变成失败断言。第 2 周闭合跨进程、导出和几何边界。以下为后续修复任务单，本轮交付范围为审计与设计。

| 修复单 | 复现和涉及符号 | 最小修复边界 | 应通过的回归断言 |
| --- | --- | --- | --- |
| F1 · 预览退出与重开 | P1-2。`frontend/src/stores/slicerStore.ts:518-545,754-790,825-849,2656-2705`。首次请求未回就关→开，实测请求数 1 且卡在 loading。另一条路径是显示成功后追加模型，退出时 dispose=0 | 一个 `closePreview` 统一收回 loading、活动请求、预取、显示帧和纹理。先失效代次，再中止，迟到解码只回收自身。追加也调用此出口。独立引入 desired 与 displayed 的读取接口 | 关开后第二次取层，旧响应晚到也不会覆盖。追加时纹理恰释放一次，CPU 图像按预算复用。延迟 0→1→3 时滑块到 3，实际纹理和剖面始终同层。更新 `frontend/src/utils/__tests__/slicerLifecycle.spec.ts:112-220` 旧断言时保留单槽追最新 |
| F2 · 导出 busy 和文件读写竞态 | P0-4。`frontend/src/stores/slicerStore.ts:2749-2768,3025-3086`。挂起下载后 reset，旧 finally 返回后 busy 仍为 true | 客户端为每次导出建独立状态并在 reset 同步收回，禁止旧代次写新路径。后端 `backend/app/main.py:205-238`、`backend/app/core/job_manager.py:485-502`、`backend/app/core/export.py:105-121` 增加记录读租约、唯一临时名和同目标互斥。浏览器和本地路径共用提交协议 | 第一次导出挂起→重切→第二次导出→第一次晚到，第二次状态正确。分别注入取消、删除和文件锁，原有目标可读，临时文件在最后一个使用者释放后清除 |
| F3 · 组内单件选底面 | P1-4。`frontend/src/components/Viewport3D.vue:1246-1252,1639-1649`、`frontend/src/stores/slicerStore.ts:868-881,2043-2062`。两件成组施加 +X 面，Y 角实测 90° 与 0° | 提取 `canLayOnFace`，菜单、工具栏、F、直接 action 共用。记录进入时的实例 ID 和资产版本。选集变化、隐藏或切任务立即取消，提交前再次校验。保留单件局部法向缩放修正 | 成组、多选、空选、载入中和隐藏件均无法进入或提交。进入后切组再点击旧候选面，矩阵、历史、dirty 均保持原值。单件提交只入一次历史 |
| F4 · 盘面数量越过后端上限 | P1-3。`frontend/src/stores/slicerStore.ts:469-477,1631-1726,1752-1786,2656-2695`。3 件 ×100 单元实测 300 件且 ready=true，`backend/app/schemas.py:118-137` 最多 200 | 所有增件动作先计算结果数，整盘阵列为 `选中件数×单元数`，保留余件模式再加未选件数。复制、批量追加和提交共用上限。容量失败在分配新 ID 和组前返回带原因的诊断。V4 明示整盘替换 | 覆盖 199、200、201、300 件和多文件连续追加。失败无半成阵列、无历史项。旧 3 选 2 生成 4 件的行为仍可按原模式调用。V5 新模式生成 5 件并保留未选 ID |

**另一个已复现的数据回滚问题**（P1-5）应随第一批历史修正处理。`frontend/src/stores/slicerStore.ts:1188-1296` 中把 visible 移出全量还原；复制、删除和组合先改成只补回结构与受影响实例的历史项。断言“复制→隐藏原件→侧栏改 X=31→撤销复制”后仅剩原件、X=31、保持隐藏，redo 也满足。暂时仍用旧快照的其他动作要列出同字段冲突，按 2.3 的事务规则迁移。此项与“新侧栏数值不入栈”的既有验收同时验证。

| 顺序 | 估算 | 工作量控制与退出条件 |
| --- | ---: | --- |
| 第 1–2 天 | 3 人日 | 复现 F1–F4、P1-5 和两条几何静态反例，记录快照和金样。确认同一采样平面顶端取侧策略，冻结旧版结果作对照 |
| 第 3–5 天 | 6 人日 | F1、F3、F4、导出状态、结构历史最小修正。预览测试保留旧交互吞吐并重定图层读数。恢复、取消、重复提交三种时序均跑 |
| 第 6–8 天 | 6 人日 | 读租约、临时文件和会话目录隔离。P0-2 的容差解析统一，P0-1 引入实例范围并对接缝做对照。若取侧语义仍有争议，先拦截会丢件的输入并列出受影响实例，单独发布算法版本 |
| 第 9–10 天 | 4 人日 | 双开退出、取消重切、Windows 安装与便携抽验，核对版本链。用容量表对大画布和并发 EDT 做保守预检，收集峰值。预算约 19 人日，重写渲染器和编译器排入下一阶段 |

**发布门槛。** 后续实现者在隔离缓存跑后端 `pytest -q`，显式确认依赖 Rust 的测试实际用核，再跑 Python 参考矩阵。前端执行 `npm run typecheck`、`npm run test`、`npm run build`，真实浏览器和 Windows WebView2 复核切层、阵列、组与镜像。复用 `backend/tests/test_models.py:49-81`、`backend/tests/test_jobs_lifecycle.py:93-129`、`backend/tests/test_export_and_analytics.py:27-100` 的缓存、writer 和烘焙用例。每个 P0 有可回归的修复或能定位输入的硬拦截；结果差异有单独的语义版本和变更说明。

### 4.2 阶段 2 · V5.0，预计 12–18 周

采用按用户路径逐段替换。每一段都能从打开文件走到一份可回放的输出。时间区间是两人小组串联依赖的规划估算，第 5 节实验失败时重新估算。

| 里程碑 | 周数 | 可交付的端到端路径 | 退路和验收 |
| --- | ---: | --- | --- |
| V5-A · 契约与观测 | 1–2 | V4 请求 → `legacy_union PlatePlan` → 原 PyO3 → 带原始点数、语义版本和摘要的 RasterSet 索引。补齐层号唯一、尾位、非有限值、体终点校验 | 仍由原 `SlicerEngine` 供图。旧 ZIP 读取适配器覆盖白/黑、XY 的 8 种组合，兼容输出解码后逐位比较 |
| V5-B · 无界面工程引擎 | 2–3 | 单盘实例迁入 ProjectDocument，再建第二盘。旧 Pinia 成为只读投影和命令入口。支持 `.bjam` 保存、断电恢复、复制到另一盘、撤销、重开和重切 | 工程校验失败保留最后完整快照。至少 100 组固定种子的随机命令序列，每组 50 步内 undo/redo 后工程语义摘要一致。跨盘失败要两盘一起回滚 |
| V5-C · Rust 库与资源调度 | 3–4 | 从 `backend/rust_core/src/lib.rs:945-1224` 剥出 PyO3 adapter。先沿用旧输入，再接共享 MeshBundle、实例级范围、Z 活动集、预算票据和独立输出端。旧入口与 Tauri 调用同一库 | 同语义固定金样 1/2/多线程逐位一致。失败退旧 writer 与旧适配器。新任务记录实际引擎，禁止静默切核 |
| V5-D · 局部制造语义 | 3–4 | 按盘、组、件和修改器解析规则。先正负件与局部填充，再排粉孔、切割、修复报告。多盘装箱尊重锁定件和材料兼容性。3MF 先做单盘几何互通 | 新功能超出旧版表示力时保留原工程，提供带损失清单的副本。测试交叠、多体空腔、孔穿修改器、组级继承、Z 阵列和窗口增量等价 |
| V5-E · 视口与分发 | 3–5 | 按 ID 增量场景、共享 BVH、重复件按需实例化。完成 STEP 独立转换器、按需拉起、缓存命中免启动。用受控 Windows 包验证安装、便携和恢复 | 按 5.1 决定默认部署。保留已验证的 WebGL 路径。若装配结构无法恢复，显示扁平导入诊断，允许用户从原文件重新导入 |

**V4 数据如何过来。** `backend/app/core/loader.py:374-395,424-466` 可读 schema 2/3 的模型记录，`backend/app/core/job_manager.py:155-173` 提供每件变换，`backend/app/core/export.py:64-103` 的清单记录 items、工艺和显示选项。按可恢复程度制定迁移：

- 活跃 V4 工作台可通过一次性导出桥保存完整实例、组合、姿态、盘和参数。已关闭的旧会话仅从存在的缓存和交付包恢复。`frontend/src/utils/slicing.ts:145-180` 持久化的打印缸信息可作默认值。
- 旧 GLB 缓存只读复核单位、体分界、候选面和摘要后进入新资产库，保存旧 modelId 到 digest 的映射。缺源 STEP 时保留已离散网格；无法可靠还原的装配树明确标记为扁平。按需迁移，校验通过前旧目录独立保留。
- 旧清单与资产都能对应时恢复一张盘，按 items 顺序生成新实例 ID，应用原四步变换。文件名只用于提示，旧随机 ID 仅在原缓存内解析。缺失网格时打开为只读栅格作业，可以回放和检查。组合、修改器和源 CAD 标识缺失时保持未知。任何重切都记录新 planHash，并附新旧层差异报告。

**通用性能实验。** 在相同的 Windows x64 8 核、16 GiB 参考机上记录 CPU、GPU、WebView2 版本。每组至少 5 次冷启动、20 次热运行，交互采集 ≥1,000 帧；冷启动看中位数与最坏值，交互看 p50/p95/p99。拟定目标如下。

| 场景 | 观测与通过条件 |
| --- | --- |
| 200 件重复资产，每件 10 万顶点；另测 20 件不同资产 | 主线程拖动帧耗时 p95 ≤33 ms，选中到首帧 p95 ≤100 ms。静止阻尼收敛后无常驻绘制。固定相机、描边和幽灵开关，记录 draw calls、每帧新建对象和 CPU/GPU 字节 |
| 600 DPI、200 mm 方盘、实心及 30% gyroid；1,200 DPI 满幅 EDT 压力组 | 记录准备、截面、合成、写盘与峰值 RSS。兼容路径耗时中位数 ≤旧 Rust 版本的 1.10 倍，建议切片器 4 GiB 全局工作预算，超额预检拒绝或降并发。取消到最后写入 p95 ≤500 ms，另报最大值 |
| 切层和模型生命周期 | 600 DPI 热缓存拖动到帧发布 p95 ≤50 ms，冷层 p95 ≤200 ms，记录设备回退。50 轮打开、追加、删除、历史淘汰、预览关闭后，活动纹理数回到基线，清空可驱逐缓存后驻留增量 ≤10% |
| 几何与工艺金样 | 固定方块、斜壁、孔岛、悬空薄片、相交体、共面台阶、0 壳、12 种图案、异构阵列。逐层比较索引、Z、点数、有效位 XOR、连通分量、孔数、最小桥宽。兼容模式除已批准差异外 XOR=0 |

### 4.3 阶段 3 · V6.0，按硬件证据逐级放行

| 顺序和粗估 | 交付 | 进入下一步所需证据 |
| --- | --- | --- |
| H0 · 离线编译和模拟，2–3 周 | `RasterSet → PrintJob → 独立解码器 → 落点重建`。接虚拟头、坏嘴、单扫/双扫、灰度、多 Pass 和热预算模型 | 合成 1,000 个随机小层，覆盖非字节对齐和分数偏移。全部有效滴有归属，禁止区零点火。尾块损坏、跨作业拼接、缺块和错误校准全部拒绝 |
| H1 · 空载运动与无液假负载，2–4 周 | 运动 MCU、喷头板、逻辑分析仪、独立位置基准。执行 5.3 的位置/时钟 A/B，记录时基、门控、双缓冲和故障状态 | 10,000 次扫掠无漏列、重列、越窗触发。对欠载、复位、卡高触发、重放命令、急停逐项注入，故障后无额外授权点火，状态可追溯 |
| H2 · 单头单向试片，2–4 周 | 经确认的头与液体，先做格点、单点、阶调、直线和条带接缝，再做双向和坏嘴补偿。量测真实滴量与落点 | 按机头和速度建立标定域。给出 X/Y 偏差、方向差、漏嘴率、接缝剂量分布与预估/称量差。单向达标后才允许双向；超域回退单向或降速 |
| H3 · 双缸联调及联机，3–6 周 | 空载缸位→铺粉试验→单层→多层→整盘。机侧执行器、Moonraker 插件接口和断网重连按 3.5 实现 | 先完成 100 层铺粉记录，再做 3 个连续完整作业。层厚、供粉、绿坯与烧结后尺寸按选定试件工艺窗口签收。验证中断时无重复点火和重复铺粉，已提交层可查询 |
| H4 · 产线追溯，持续 | 工程、切片根、设备包、装机配置、执行日志、粉末批次、清粉和烧结检验关联。按班次输出差异 | 随机抽取一层能从实测异常定位到候选喷嘴、帧、实例和规则。新标定在验证批通过后应用到后续工单 |

**小团队协作界面。** 一人负责工程与桌面，一人负责内核与设备。每轮只让编码代理处理边界清晰的单个变更，例如“给定旧 ZIP 清单，还原规范位图并通过八种方向组合”，输入附最小反例、允许修改范围、旧结果、预期差异和回退入口。几何规则、采样边界、机器使能及故障恢复由人审定。生产实现和独立解码器使用不同的测试预言，禁止从待测输出自动刷新金样。每个里程碑交付一条可从正常入口操作的路径与一份可复算的测量记录。

## 5. Top 3 高风险架构赌注 · 反证与回退门槛

每项先冻结比较对象和失败条件，再做小规模原型。下列数值是建议的试验标准，需以目标机和试片实测校准。

### 5.1 赌注一 · 路线 B 的 STEP 进程隔离值得承担部署复杂度吗

**支持单 exe 的最强理由。** 一个用户、一个离线安装包，若主要工作量是频繁批量 STEP 导入，反复拉起转换器、写 MeshBundle、再打开文件可能比直接传内存更慢。崩溃隔离也覆盖不到 Rust 内核自身的超大 EDT 分配。如果转换器仍依赖完整 Python 科学计算栈，B 可能同时付出两种部署成本。当前 `backend/app/cli.py:223-234` 重复建 app、`backend/app/core/loader.py:411-443` 启动扫描和 `backend/app/engine/rust_slicer.py:67-95` 的字节复制都会干扰比较，先单独测出这些成本。

**区分三个变量。** 单文件交付、进程边界、语言边界分别决策。做 A/B/C 三种装配，A 为内嵌相同版本 OCCT 的 Rust 桌面宿主，B 为同一个 OCCT 转换库由独立进程加载，C 为消除重复启动后的 V4 Python 桥。另记 B 的 Python+cascadio 过渡实现。A 与 B 使用同一套离散参数、资产格式、UI 和切片内核，避免把解析器变化算成 IPC 收益。

| 反证实验 | 观测 | 决策 |
| --- | --- | --- |
| 20 个单体、10 个重复装配、10 个多体/空腔、10 个异常 CAD，冷启、热开、同批连续导入各跑 5 次 | 单位、装配路径、实体归属、变换、层数、孔岛和位图。A/B 相同算法同参数要求规范结果相同。对旧核按已批准差异表核对 | 任何无解释的漏体、孔闭合或装配错位先退旧导入器，保留 Rust 切片接口。几何有效性优先于时间 |
| 同盘导入 30 个小件与一份大装配，Windows 安装版和便携版各测 | 分段记录 spawn、parse、序列化、重载、首帧、总 RSS、安装字节、升级回滚步骤。缓存命中须 0 次启动转换器 | B 的批导入 p95 ≤1.15×A、峰值 ≤1.25×A 时倾向保留隔离。若超标，试批内复用一个进程、只读映射和提前卸载，再复测 |
| 在第 3 件解析中途让转换器退出、超时和产生截断包，再冷启动 | 已打开的两件可编辑，工程已提交修订可恢复，临时资产不会被下次命中。注入过程记录恢复耗时和失败目录 | B 应只损失当前未提交的导入。A 须演示隔离替代能力，例如崩溃后恢复到最后已提交命令并精确指出失败资产。未通过则保留 B |
| 在干净 Windows 环境各完成两次构建、一次升级、一次回滚 | 原生 DLL、运行库、包大小、冷启和排障人日。独立记录单 exe 是否真的无需旁侧运行库 | 若优化后 B 在主要工作负载仍慢 >25%，且 A 故障恢复过关、安装体积或启动时间至少下降 20%，再批准 A。介于阈值之间按两版维护成本决定 |

**可逆落点。** `Importer.convert → MeshBundle` 是稳定接缝。切换只影响下一次导入，已验证资产可继续编辑。若两种新导入方式都失败，V5 继续用 Python 转换器和独立 Rust 生产核。禁止让去 Python 的目标阻塞多盘工程和修改器发布。

### 5.2 赌注二 · Clipper2 矢量偏置是否应替换栅格 EDT

**两方都存在必败输入。** 现有 `backend/rust_core/src/lib.rs:585-648` 在采样后的实心像素上算距离，1 px 空边到最外排像素中心距离为 1 px。以轴对齐边、窗口内足够厚的实体、顶底 0、填充 0、壁厚 0.6p 为例，判断 `distance > 0.6p` 会把首排也判为内部，结果无强制侧壁。若几何边贴像素格线，连续轮廓向内偏 0.6p 后，首排中心距边仅 0.5p，应留下一排。600 DPI 下两者只差一排，就可能决定这一壁是否连通。把两种结果都叫“精确壁厚”会掩盖这种工艺差异。

反过来，细桥宽度约 2w、带尖角和几乎相切的环在内缩时可能断开、分裂或消失。量化、轮廓修复及 miter/round 连接方式都会改变结果，几何本身也可能确实容不下内壳。Clipper2 不能从已丢失的开放截面恢复设计意图。矢量偏置也无法直接给出 `concentric` 所需的整域连续距离值，见 `backend/rust_core/src/lib.rs:836-836,1423-1430,1532-1540`。统一替换同时改变壁、同心线与性能，难以定位收益来源。

**对照设计。** 共享同一截面图、层计划和最终像素中心采样器。A 用当前 EDT，B 用整数轮廓整理→目标域布尔→矢量偏置→一次栅格化，C 用矢量分区和开孔、原始外轮廓栅格化后 EDT。初试整数单位 1 μm，再以更细单位复核拓扑敏感件，计算最大坐标、乘积中间值和库容许范围。保留外孔绕向、连接策略、修复前后轮廓和偏置结果。顶底窗口采用同一输入对照。

- **矩阵**：300/600/1,200 DPI，栅格原点平移 0、¼、½、¾ px，角度 0°、17°、45°。覆盖 `w/p = 0, 0.4, 0.6, 1, 1.5, 2, 10`，圆孔、斜壁、薄桥、U 槽、接触台阶、相切岛、锯齿和 200 件稀疏阵列。固定机器上测耗时、顶点数、异常环、内存及 1/多线程确定性。
- **独立预言**：直线和圆用解析距离判断像素归属，复杂件用高分辨率覆盖积分并单列边界不确定带。输出孔口的最小内接宽度、连通分量、Euler 特征、边界距离 p95、最薄有效壁和点数。分别记录“几何应消失”“离散后不可表示”“算法意外丢失”。旧版差分用有效位 XOR，工艺正确性用设计目标和实测。
- **准入**：兼容模式保持 EDT 与批准的旧版金样。只有在可打印的保留孔和桥零意外拓扑变化、同核重复输出完全一致、目标偏置试件的边界 p95 误差相对 EDT 至少改善 25%、端到端耗时 ≤1.3× 且满足内存票据时，才把 B 作为新工艺候选。基线误差为零的组要求持平。试印同时核对生坯和烧结后孔径，材料扩散大于算法收益时优先标定剂量。
- **回退**：只要有一处未解释的拓扑变化、修复不稳定或过度膨胀，保留 C 或 A。将失败定位到 layer、domain、ring 和规则。无法表示的壁必须报告，另立最小单排壁策略并版本化。禁止在不同层间静默切换偏置算法。对 EDT 内存超标单独验证带 halo 分块，要求与全幅算法逐位相等。

### 5.3 赌注三 · 位置触发是否比 Klipper 时钟同步更可靠

**先反驳默认方案。** 低价编码器若只有 40 有效 counts/mm，半计数量化就有 12.5 μm，已经超过 600 DPI 的 10.58 μm 目标。电机侧编码器量到的转角还可能遗漏皮带伸缩。反之，只要平台在有效区足够匀速、每带重定起点、时基稳定，起始沿加板端定时可以减少布线和标定项。在 200 mm 扫程上，若只剩 5 μm 可供速度和时钟累计误差，两项合计约需 ≤25 ppm；缩短到 25 mm 后可放宽到约 200 ppm，但增加了对位与换段开销。降速能减小时序抖动对应的距离，固定相对频偏的全程漂移仍与长度成正比。

**同一运动、三路影子触发。** 用一条已校准且独立于被测编码器的直线位置基准，统一记录运动 MCU 起始沿、编码器、STEP/DIR、喷头板输出和实测落点。先接假负载，同时记录三套候选事件。再只启用一条路径做液滴试片。分别测“触发时的实际 X”和“落点 X”，区分机械、时钟与飞行时间。采集精度目标 ≤总误差预算的 1/5。用一组试片标定，另一组盲测，避免在验收数据上拟合方向偏移。

| 对照 | 主动改变 | 预期能推翻的假设 |
| --- | --- | --- |
| 持续位置触发 / STEP 代理 / 起始沿定时 / 已同步 MCU 时间戳 | 25、100、200 mm 长度，正反向，允许的 100、200、400 mm/s 子集，冷机与热稳态 | 若误差随长度近似线性增长，优先检查时基和速度。固定方向差优先检查回差与飞行项。与尺栅周期同频的误差优先检查位置量化 |
| 恒速窗边缘、短扫、回程、大负载 | 规划速度夹限、加速距离不足、前瞻调整、临时倍率改变 | 若轨迹中匀速窗消失，时间模式必须在 ARM 前拒绝。位置模式也要满足喷嘴恢复和有效速度范围 |
| 故障和背压 | 注入丢边、反向、触发卡高、计数器回绕、连接断开、延迟补数、过温、板复位和重复启动 | 看门狗、硬件门控及运行 epoch 应阻断错位复用。日志能辨别未启动、已完成和执行结果未知 |
| 真实液滴 | 单嘴点列、满幅格点、单双向交替、条带接缝、密集热负载 | 即使电信号完美，喷嘴偏斜、液体状态和飞行时间也可使落点失败。单独统计漏滴、滴量与方向残差 |

**决策阈值。** 对每个机型、速度、方向和温度段单独判断，记录每组样本量、最大漂移和异常尾部。建议正常工作域落点绝对误差 p99 ≤0.25 px，最大 ≤0.5 px，双向均值之差 ≤0.125 px。10,000 次扫掠中零漏列、重复列、越窗点火与未授权重启。任何安全故障都应由本地硬件进入受控失能，异常 Pass 单独封存。零故障样本只代表这次资格试验，后续按批次持续记录。

1. 时间方案全域达标且对最大误差预算留有至少 20% 余量时，允许低成本机型采用硬件起始沿加板端定时。纯跨 MCU 时间戳另需实测时钟映射残差及重同步上界。任一模式只对已验收长度和速度开放。
2. 长扫漂移或换向超限时转直线编码器。若仅 STEP 代理达标，需要独立实位测量证明在允许负载下的跟随误差。出现未经检测的失步，撤销该机型的 STEP 资格。
3. 位置与时间均失败时，先用单向、短带、较低速度或更低目标 DPI 重编并复测。若故障属于门控、传感或无法确定已喷区域，停在离线编译和台架模式。相同 `RasterSet` 可重用，变更映射和时序须生成新的 `jobKey`。

**下一次架构评审需要三份实物证据。** 同一批 STEP 的 A/B 导入与故障恢复记录、一组包含亚像素平移和薄桥的 EDT/矢量逐层差分、同一条扫程的实际位置与点火时间对照。它们分别决定部署边界、生产几何语义和首台机器的同步方案。

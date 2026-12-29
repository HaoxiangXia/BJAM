import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRenderer, nextTick } from 'vue'
import * as api from '../../api/client'
import App from '../../App.vue'
import ParamPanel from '../../components/ParamPanel.vue'
import StatusBar from '../../components/StatusBar.vue'
import TopBar from '../../components/TopBar.vue'
import { useSlicerStore } from '../../stores/slicerStore'
import type { SliceJobStatusResponse, UploadedModel } from '../../types/slicer'

const tauriMocks = vi.hoisted(() => ({
  windowApi: {
    show: vi.fn(async () => {}),
    minimize: vi.fn(async () => {}),
    toggleMaximize: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    isMaximized: vi.fn(async () => false),
    onResized: vi.fn(async () => vi.fn()),
  },
}))

vi.mock('../../utils/tauriRuntime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/tauriRuntime')>()
  return {
    ...actual,
    isTauriRuntime: () => true,
    minimizeCurrentWindow: tauriMocks.windowApi.minimize,
    toggleMaximizeCurrentWindow: tauriMocks.windowApi.toggleMaximize,
    closeCurrentWindow: tauriMocks.windowApi.close,
    isCurrentWindowMaximized: tauriMocks.windowApi.isMaximized,
    onCurrentWindowResized: tauriMocks.windowApi.onResized,
  }
})

class HostNode {
  readonly children: HostNode[] = []
  readonly props: Record<string, unknown> = {}
  readonly style: Record<string, string> = {}
  parent: HostNode | null = null
  text: string

  constructor(readonly tag: string, text = '') {
    this.text = text
  }

  *nodes(): Iterable<HostNode> {
    yield this
    for (const child of this.children) yield* child.nodes()
  }

  dispatch(handler: string, event: unknown) {
    const listener = this.props[handler]
    const listeners = Array.isArray(listener) ? listener : [listener]
    for (const entry of listeners) {
      if (typeof entry === 'function') entry(event)
    }
  }

  focus() {}

  blur() {}
}

function insertNode(node: HostNode, parent: HostNode, anchor?: HostNode | null) {
  node.parent = parent
  parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, node)
}

const renderer = createRenderer<HostNode, HostNode>({
  createElement: (tag) => new HostNode(tag),
  createText: (text) => new HostNode('#text', text),
  createComment: (text) => new HostNode('#comment', text),
  setText: (node, text) => {
    node.text = text
  },
  setElementText: (node, text) => {
    node.text = text
  },
  patchProp: (node, key, _previous, value) => {
    node.props[key] = value
    if (key === 'style' && value && typeof value === 'object') {
      Object.assign(node.style, value)
    }
  },
  insert: insertNode,
  insertStaticContent: (content, parent, anchor) => {
    const node = new HostNode('#static', content)
    insertNode(node, parent, anchor)
    return [node, node]
  },
  remove: (node) => {
    if (!node.parent) return
    node.parent.children.splice(node.parent.children.indexOf(node), 1)
    node.parent = null
  },
  parentNode: (node) => node.parent,
  nextSibling: (node) => {
    if (!node.parent) return null
    return node.parent.children[node.parent.children.indexOf(node) + 1] ?? null
  },
})

function nodesOf(host: HostNode): HostNode[] {
  return [...host.nodes()]
}

function textOf(host: HostNode): string {
  return nodesOf(host)
    .map((node) => node.text)
    .join('')
}

function inputByLabel(host: HostNode, label: string): HostNode {
  return nodesOf(host).find(
    (node) => node.tag === 'input' && node.props['aria-label'] === label,
  )!
}

function sectionByTitle(host: HostNode, title: string): HostNode {
  const titleNode = nodesOf(host).find(
    (node) => node.props.class === 'ui-section-title' && textOf(node) === title,
  )
  let cursor = titleNode?.parent ?? null
  while (cursor && cursor.props.class !== 'ui-section') {
    cursor = cursor.parent
  }
  return cursor!
}

function sectionContentByTitle(host: HostNode, title: string): HostNode {
  const section = sectionByTitle(host, title)
  return nodesOf(section).find((node) => node.props.class === 'ui-section-content')!
}

function mount(component: unknown, pinia = createPinia()) {
  setActivePinia(pinia)
  const host = new HostNode('root')
  const app = renderer.createApp(component as never).use(pinia)
  app.mount(host)
  return { host, app, pinia }
}

const model: UploadedModel = {
  model_id: 'mdl_p4',
  filename: 'impeller_v4.step',
  format: 'step',
  preview_mesh_url: '/api/models/mdl_p4/mesh.glb',
  raw_extents_mm: [20, 20, 20],
  triangle_count: 12,
  is_watertight: true,
  cached: false,
  candidate_faces: [],
  warnings: [],
}

const completedJob: SliceJobStatusResponse = {
  job_id: 'job_p4',
  model_id: 'mdl_p4',
  status: 'completed',
  progress: 1,
  completed_layers: 3,
  total_layers: 3,
  image_width_px: 4725,
  image_height_px: 4725,
  mm_per_px: 25.4 / 600,
  error: null,
  layers_meta: [],
  transformed_bounds_mm: { min: [0, 0, 0], max: [20, 20, 20], size: [20, 20, 20] },
}

function populateModelStore(store: ReturnType<typeof useSlicerStore>) {
  store.uploadedModel = model
  store.onPreviewMeshLoaded(
    new Float32Array([
      -10, -10, -10,
      10, -10, -10,
      10, 10, -10,
      -10, 10, -10,
      -10, -10, 10,
      10, -10, 10,
      10, 10, 10,
      -10, 10, 10,
    ]),
    store.loadRevision,
  )
  store.centerXY(true)
  store.dropToBed(true)
  return store
}

function setupModelStore(pinia = createPinia()) {
  setActivePinia(pinia)
  return populateModelStore(useSlicerStore())
}

beforeEach(() => {
  vi.clearAllMocks()
  const windowTarget = Object.assign(new EventTarget(), {
    __TAURI_INTERNALS__: {},
    location: { search: '' },
  })
  vi.stubGlobal('window', windowTarget)
  vi.stubGlobal('document', new EventTarget())
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Phase 4 business assembly', () => {
  it('ParamPanel renders five flat sections and isolates joined-axis drafts', async () => {
    const pinia = createPinia()
    const store = setupModelStore(pinia)
    const initialX = store.transform.position_mm.x
    const { host, app } = mount(ParamPanel, pinia)
    try {
      const sectionTitles = nodesOf(host)
        .filter((node) => node.props.class === 'ui-section-title')
        .map((node) => textOf(node))
      expect(sectionTitles).toEqual([
        '盘面模型 (0)',
        '批量排版',
        '模型变换',
        '打印缸尺寸',
        '切片工艺',
        '壳体与填充',
        '烧结收缩补偿',
        '喷射与镜像',
        '工艺分析',
      ])
      expect(textOf(host)).not.toContain('文件:')
      expect(textOf(host)).not.toMatch(/\u55b7\u5634/)
      expect(textOf(host)).toContain('300')
      expect(textOf(host)).toContain('600')
      expect(textOf(host)).toContain('1200')

      const positionX = inputByLabel(host, '位置 (mm) X')
      positionX.dispatch('onFocus', new Event('focus'))
      positionX.dispatch('onInput', { target: { value: '25.5' } })
      expect(store.transform.position_mm.x).toBe(initialX)
      positionX.dispatch('onBlur', new Event('blur'))
      await nextTick()
      expect(store.transform.position_mm.x).toBe(25.5)

      positionX.dispatch('onFocus', new Event('focus'))
      positionX.dispatch('onInput', { target: { value: '99' } })
      positionX.dispatch('onKeydown', {
        key: 'Escape',
        preventDefault() {},
        stopPropagation() {},
      })
      await nextTick()
      expect(store.transform.position_mm.x).toBe(25.5)
      expect(positionX.props.value).toBe('25.5')

      // 3-axis scale joined input + proportional lock toggle button (default locked)
      const scaleLockBtn = nodesOf(host).find(
        (node) => node.tag === 'button' && node.props['aria-label'] === '等比缩放锁定',
      )!
      expect(scaleLockBtn).toBeDefined()
      expect(scaleLockBtn.props['aria-pressed']).toBe(true)

      const scaleX = inputByLabel(host, '缩放 (%) X')
      const scaleY = inputByLabel(host, '缩放 (%) Y')
      const scaleZ = inputByLabel(host, '缩放 (%) Z')
      expect(scaleX).toBeDefined()
      expect(scaleY).toBeDefined()
      expect(scaleZ).toBeDefined()

      // Unlock -> stretch Y independently to 200%
      scaleLockBtn.dispatch('onClick', new Event('click'))
      await nextTick()
      expect(scaleLockBtn.props['aria-pressed']).toBe(false)
      scaleY.dispatch('onFocus', new Event('focus'))
      scaleY.dispatch('onInput', { target: { value: '200' } })
      scaleY.dispatch('onBlur', new Event('blur'))
      await nextTick()
      expect(store.transform.scale).toEqual({ x: 1, y: 2, z: 1 })

      // Re-lock -> changing X to 150% proportionally scales Y/Z to 300% / 150%
      scaleLockBtn.dispatch('onClick', new Event('click'))
      await nextTick()
      expect(scaleLockBtn.props['aria-pressed']).toBe(true)
      scaleX.dispatch('onFocus', new Event('focus'))
      scaleX.dispatch('onInput', { target: { value: '150' } })
      scaleX.dispatch('onBlur', new Event('blur'))
      await nextTick()
      expect(store.transform.scale).toEqual({ x: 1.5, y: 3, z: 1.5 })

      // Shell thickness allows 0 and infill controls unlock strictly in (0, 100)
      const wallInput = inputByLabel(host, '壳体厚度 (mm) 壁')
      const topInput = inputByLabel(host, '壳体厚度 (mm) 顶')
      const bottomInput = inputByLabel(host, '壳体厚度 (mm) 底')
      wallInput.dispatch('onFocus', new Event('focus'))
      wallInput.dispatch('onInput', { target: { value: '0' } })
      wallInput.dispatch('onBlur', new Event('blur'))
      topInput.dispatch('onFocus', new Event('focus'))
      topInput.dispatch('onInput', { target: { value: '0' } })
      topInput.dispatch('onBlur', new Event('blur'))
      bottomInput.dispatch('onFocus', new Event('focus'))
      bottomInput.dispatch('onInput', { target: { value: '0' } })
      bottomInput.dispatch('onBlur', new Event('blur'))
      await nextTick()
      expect(store.sliceParams.wall_thickness_mm).toBe(0)
      expect(store.sliceParams.top_thickness_mm).toBe(0)
      expect(store.sliceParams.bottom_thickness_mm).toBe(0)

      const gyroidBtn = nodesOf(host).find(
        (node) => node.tag === 'button' && textOf(node).includes('螺旋体'),
      )!
      const concentricBtn = nodesOf(host).find(
        (node) => node.tag === 'button' && textOf(node).includes('同心圆'),
      )!
      const patternButtons = nodesOf(host).filter(
        (node) => node.tag === 'button' && String(node.props.class).includes('pattern-btn'),
      )
      expect(patternButtons).toHaveLength(12)
      expect(gyroidBtn.props.disabled).toBe(true)
      expect(concentricBtn.props.disabled).toBe(true)
      expect(inputByLabel(host, '填充线宽').props.disabled).toBe(true)

      const densityInput = inputByLabel(host, '填充密度')
      densityInput.dispatch('onFocus', new Event('focus'))
      densityInput.dispatch('onInput', { target: { value: '25' } })
      densityInput.dispatch('onBlur', new Event('blur'))
      await nextTick()
      expect(store.sliceParams.infill_density_pct).toBe(25)
      expect(gyroidBtn.props.disabled).toBe(false)
      expect(concentricBtn.props.disabled).toBe(false)
      expect(inputByLabel(host, '填充线宽').props.disabled).toBe(false)

      store.sliceJob = completedJob
      store.clipPreviewEnabled = true
      gyroidBtn.dispatch('onClick', new Event('click'))
      await nextTick()
      expect(store.sliceParams.infill_pattern).toBe('gyroid')
      expect(store.clipPreviewEnabled).toBe(false)

      concentricBtn.dispatch('onClick', new Event('click'))
      await nextTick()
      expect(store.sliceParams.infill_pattern).toBe('concentric')

      store.sliceSubmitting = true
      await nextTick()
      expect(inputByLabel(host, '位置 (mm) X').props.disabled).toBe(true)
      expect(inputByLabel(host, '缩放 (%) X').props.disabled).toBe(true)
      expect(scaleLockBtn.props.disabled).toBe(true)
      expect(inputByLabel(host, '层厚').props.disabled).toBe(true)
      expect(wallInput.props.disabled).toBe(true)
      expect(densityInput.props.disabled).toBe(true)
      expect(inputByLabel(host, '填充线宽').props.disabled).toBe(true)
      expect(gyroidBtn.props.disabled).toBe(true)
      const mirrorX = nodesOf(host).find(
        (node) => node.tag === 'button' && textOf(node).includes('X 轴镜像'),
      )
      expect(mirrorX?.props.disabled).toBe(true)
    } finally {
      app.unmount()
    }
  })

  it('StatusBar uses compact telemetry strips for hints, layer state and cache status', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const store = useSlicerStore()
    const { host, app } = mount(StatusBar, pinia)
    try {
      const strips = nodesOf(host).filter(
        (node) =>
          String(node.props.class).includes('ui-telemetry') &&
          String(node.props.class).includes('compact'),
      )
      expect(strips).toHaveLength(3)
      expect(textOf(host)).toContain('F 选底面')
      expect(textOf(host)).toContain('未生成切片')
      expect(textOf(host)).toContain('拖入 .STL / .STEP 模型开始排版')
      expect(textOf(host)).toContain('图层缓存')
      expect(textOf(host)).toContain('0/30')
      expect(textOf(host)).toContain('待导入')

      populateModelStore(store)
      store.sliceJob = completedJob
      store.clipPreviewEnabled = true
      store.currentLayerIndex = 1
      await nextTick()
      expect(textOf(host)).toContain('当前层 2 / 3')
      expect(textOf(host)).toContain('1-bit 位图切片')
      expect(textOf(host)).toContain('4725 × 4725 px')
      expect(textOf(host)).toContain('就绪')

      store.lastExportPath = 'C:\\BJAM\\输出\\盘2_slices.zip'
      await nextTick()
      expect(textOf(host)).toMatch(/当前层 2 \/ 3.*已导出 盘2_slices\.zip/)

      store.layOnFaceActive = true
      await nextTick()
      expect(textOf(host)).toContain('点击高亮平面贴底')
    } finally {
      app.unmount()
    }
  })

  it('TopBar assembles bare telemetry, one primary CTA and Tauri window controls', async () => {
    const pinia = createPinia()
    const store = setupModelStore(pinia)
    store.sliceJob = completedJob
    const { host, app } = mount(TopBar, pinia)
    try {
      await nextTick()
      await Promise.resolve()

      const header = nodesOf(host).find((node) => node.tag === 'header')!
      expect('data-tauri-drag-region' in header.props).toBe(true)
      expect(header.props.onDblclick).toBeUndefined()
      const brandStatic = nodesOf(host).find(
        (node) => node.tag === '#static' && node.text.includes('class="brand"'),
      )
      expect(brandStatic?.text).toContain('data-tauri-drag-region')
      expect(textOf(host)).toContain('v4.1')

      expect(
        nodesOf(host).some((node) => String(node.props.class).includes('ui-telemetry')),
      ).toBe(true)
      expect(nodesOf(host).some((node) => node.props.class === 'telemetry-strip')).toBe(false)

      const primaryButtons = nodesOf(host).filter(
        (node) =>
          node.tag === 'button' && String(node.props.class).includes('variant-primary'),
      )
      expect(primaryButtons).toHaveLength(1)
      expect(textOf(primaryButtons[0])).toContain('开始切片')

      const windowButtons = nodesOf(host).filter(
        (node) =>
          node.tag === 'button' && String(node.props.class).includes('window-control-btn'),
      )
      expect(windowButtons).toHaveLength(3)

      const minimize = windowButtons.find((node) => node.props['aria-label'] === '最小化')!
      const maximize = windowButtons.find((node) => node.props['aria-label'] === '最大化')!
      const close = windowButtons.find((node) => node.props['aria-label'] === '关闭')!
      minimize.dispatch('onClick', new Event('click'))
      maximize.dispatch('onClick', new Event('click'))
      close.dispatch('onClick', new Event('click'))
      await Promise.resolve()
      await Promise.resolve()

      expect(tauriMocks.windowApi.minimize).toHaveBeenCalledOnce()
      expect(tauriMocks.windowApi.toggleMaximize).toHaveBeenCalledOnce()
      expect(tauriMocks.windowApi.close).toHaveBeenCalledOnce()

      const exportBtn = nodesOf(host).find(
        (node) => node.tag === 'button' && node.props['aria-label'] === '导出切片包',
      )
      expect(exportBtn).toBeDefined()
    } finally {
      app.unmount()
    }
  })

  it('supports Undo/Redo history and computes process analytics', () => {
    const pinia = createPinia()
    const store = setupModelStore(pinia)
    store.uploadedModel = { ...model, volume_mm3: 8000 }
    const startX = store.transform.position_mm.x

    expect(store.canUndo).toBe(false)
    expect(store.canRedo).toBe(false)

    // Sidebar parameter edits MUST NOT enter the Undo/Redo stack
    store.setPositionAxis('x', startX + 10)
    store.setRotationDeg('z', 15)
    store.setScaleAxisPct('x', 200)
    store.setShrinkageAxis('x', 1.1)
    store.updateSliceParam('layer_height_um', 120)
    store.setBuildVolume({ x: 220 })
    store.setPowderDensity(8.0)
    expect(store.canUndo).toBe(false)
    expect(store.canRedo).toBe(false)
    expect(store.processAnalytics.rawVolumeCm3).toBeCloseTo(8.0, 4)
    expect(store.processAnalytics.sinteredMassG).toBeCloseTo(64.0 * 8.0, 2)

    // Reset build volume & scale without history, then test 3D viewport ops entering history
    store.setBuildVolume({ x: 200 })
    store.setScaleAxisPct('x', 100)
    const beforeGizmoX = store.transform.position_mm.x
    store.beginGizmoTransform()
    store.syncTransformFromGizmo(
      { x: beforeGizmoX + 25, y: store.transform.position_mm.y, z: store.transform.position_mm.z + 10 },
      { ...store.transform.rotation_deg },
    )
    store.finishGizmoTransform('translate')
    expect(store.canUndo).toBe(true)

    store.centerXY()
    const centeredX = store.transform.position_mm.x
    expect(centeredX).toBeCloseTo(100, 3)

    store.dropToBed()
    expect(store.bottomZ).toBeCloseTo(0, 3)

    store.undoTransform() // undo dropToBed
    expect(store.bottomZ).toBeCloseTo(10, 3)
    expect(store.canRedo).toBe(true)

    store.undoTransform() // undo centerXY
    expect(store.transform.position_mm.x).toBeCloseTo(beforeGizmoX + 25, 3)

    store.undoTransform() // undo gizmo drag
    expect(store.transform.position_mm.x).toBeCloseTo(beforeGizmoX, 3)

    store.redoTransform() // redo gizmo drag
    expect(store.transform.position_mm.x).toBeCloseTo(beforeGizmoX + 25, 3)
  })

  it('supports batch nesting, 3D array copy, collision detection and scene-level Undo/Redo', () => {
    const pinia = createPinia()
    const store = setupModelStore(pinia)
    store.uploadedModel = { ...model, volume_mm3: 8000 }

    store.cloneSelectedInstance(0)
    expect(store.instances).toHaveLength(2)
    expect(store.instanceDiagnostics.collisionCount).toBeGreaterThan(0)

    // Undo clone -> back to 1 instance
    store.undoTransform()
    expect(store.instances).toHaveLength(1)
    expect(store.instanceDiagnostics.collisionCount).toBe(0)

    // 2x2x1 array with 4mm gap -> 4 well-spaced instances, 4x total mass
    store.generateArrayCopies(2, 2, 1, 4)
    expect(store.instances).toHaveLength(4)
    expect(store.instanceDiagnostics.collisionCount).toBe(0)
    expect(store.processAnalytics.sinteredMassG).toBeCloseTo(4 * 8.0 * 7.9, 1)

    // Delete one -> 3 instances, undo restores 4
    const targetId = store.instances[1].id
    store.removeInstance(targetId)
    expect(store.instances).toHaveLength(3)
    store.undoTransform()
    expect(store.instances).toHaveLength(4)

    // Move #1 via sidebar (not recorded), then autoArrangeInstances must record & undo/redo cleanly
    store.setPositionAxis('x', 40)
    const beforeArrangeX = store.instances[0].transform.position_mm.x
    store.autoArrangeInstances(5)
    expect(store.instances).toHaveLength(4)
    expect(store.instanceDiagnostics.collisionCount).toBe(0)
    const afterArrangeX = store.instances[0].transform.position_mm.x
    expect(afterArrangeX).not.toBeCloseTo(beforeArrangeX, 3)

    store.undoTransform()
    expect(store.instances[0].transform.position_mm.x).toBeCloseTo(beforeArrangeX, 3)
    store.redoTransform()
    expect(store.instances[0].transform.position_mm.x).toBeCloseTo(afterArrangeX, 3)
  })

  it('isolates multi-instance preview snapshot and exits preview when selecting another instance', async () => {
    const pinia = createPinia()
    const store = setupModelStore(pinia)
    store.generateArrayCopies(2, 1, 1, 4)
    expect(store.instances).toHaveLength(2)
    const firstPosX = store.instances[0].transform.position_mm.x
    const secondPosX = store.instances[1].transform.position_mm.x
    const secondId = store.instances[1].id

    vi.spyOn(api, 'createSliceJob').mockResolvedValue({
      job_id: 'job_multi',
      status: 'queued',
      estimated_layers: 2,
      image_width_px: 20,
      image_height_px: 20,
    })
    vi.spyOn(api, 'fetchSliceJobStatus').mockResolvedValue({
      ...completedJob,
      job_id: 'job_multi',
      status: 'completed',
      total_layers: 2,
      completed_layers: 2,
      layers_meta: [
        { index: 0, z_mm: 0.05, coverage_pct: 10 },
        { index: 1, z_mm: 0.15, coverage_pct: 10 },
      ],
    })
    vi.spyOn(api, 'fetchSliceLayerBlob').mockResolvedValue(new Blob())
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 20, height: 20, close: vi.fn() } as ImageBitmap)))

    await store.startSlice()
    // Simulate poll completion by setting completed job directly and enabling preview
    store.sliceJob = {
      ...completedJob,
      job_id: 'job_multi',
      status: 'completed',
      total_layers: 2,
      completed_layers: 2,
      layers_meta: [
        { index: 0, z_mm: 0.05, coverage_pct: 10 },
        { index: 1, z_mm: 0.15, coverage_pct: 10 },
      ],
    }
    store.setClipPreviewEnabled(true)
    expect(store.clipPreviewEnabled).toBe(true)
    expect(store.viewTransform.position_mm.x).toBeCloseTo(firstPosX, 3)
    expect(store.viewExtraInstances).toHaveLength(1)
    expect(store.viewExtraInstances[0].transform.position_mm.x).toBeCloseTo(secondPosX, 3)

    // Mutating live instances while preview stays active must not alter frozen viewExtraInstances
    store.instances[1].transform.position_mm.x = 180
    expect(store.viewExtraInstances[0].transform.position_mm.x).toBeCloseTo(secondPosX, 3)

    // Selecting another instance exits clip preview so modelRig & extras switch back to live state
    store.selectInstance(secondId)
    expect(store.clipPreviewEnabled).toBe(false)
    expect(store.selectedInstanceId).toBe(secondId)
    expect(store.viewTransform.position_mm.x).toBeCloseTo(180, 3)
  })

  it('cloneSelectedInstance uses real rotated AABB bounds and avoids existing instances', () => {
    const pinia = createPinia()
    const store = setupModelStore(pinia)
    // Asymmetric vertices along X/Y: x in [-5, 15] (width=20, origin shifted -5 from center)
    store.onPreviewMeshLoaded(
      new Float32Array([
        -5, -5, -5,
        15, -5, -5,
        15, 5, -5,
        -5, 5, -5,
        -5, -5, 5,
        15, -5, 5,
        15, 5, 5,
        -5, 5, 5,
      ]),
      store.loadRevision,
    )
    store.setBuildVolume({ x: 80, y: 80, z: 40 })
    store.centerXY(true)
    store.dropToBed(true)

    store.cloneSelectedInstance(4)
    expect(store.instances).toHaveLength(2)
    expect(store.instanceDiagnostics.anyOutOfBounds).toBe(false)
    expect(store.instanceDiagnostics.collisionCount).toBe(0)

    // Re-select #1 and clone again: must skip occupied #2 slot rather than overlapping
    store.selectInstance(store.instances[0].id)
    store.cloneSelectedInstance(4)
    expect(store.instances).toHaveLength(3)
    expect(store.instanceDiagnostics.anyOutOfBounds).toBe(false)
    expect(store.instanceDiagnostics.collisionCount).toBe(0)
  })

  it('surfaces exportError in StatusBar and clears it via store action', async () => {
    const pinia = createPinia()
    const store = setupModelStore(pinia)
    store.sliceJob = completedJob
    store.exportError = '磁盘空间不足'

    const { host, app } = mount(StatusBar, pinia)
    try {
      await nextTick()
      expect(textOf(host)).toContain('导出失败')
      expect(textOf(host)).toContain('磁盘空间不足')
      store.clearExportError()
      await nextTick()
      expect(textOf(host)).not.toContain('导出失败')
    } finally {
      app.unmount()
    }
    expect(typeof App).toBe('object')
  })

  it('supports heterogeneous multi-model append, independent volume, Undo/Redo, preview snapshot and explicit replace', async () => {
    const pinia = createPinia()
    const store = setupModelStore(pinia)
    const modelA: UploadedModel = { ...model, model_id: 'mdl_a', filename: 'partA.step', volume_mm3: 8000 }
    const modelB: UploadedModel = {
      ...model,
      model_id: 'mdl_b',
      filename: 'partB.stl',
      format: 'stl',
      raw_extents_mm: [10, 10, 10],
      volume_mm3: 1000,
    }
    const vertsA = new Float32Array([
      -10, -10, -10, 10, -10, -10, 10, 10, -10, -10, 10, -10,
      -10, -10, 10, 10, -10, 10, 10, 10, 10, -10, 10, 10,
    ])
    const vertsB = new Float32Array([
      -5, -5, -5, 5, -5, -5, 5, 5, -5, -5, 5, -5,
      -5, -5, 5, 5, -5, 5, 5, 5, 5, -5, 5, 5,
    ])

    // Seed model A via openModelByPath
    vi.spyOn(api, 'openModelByPath')
      .mockResolvedValueOnce(modelA)
      .mockResolvedValueOnce(modelB)
      .mockResolvedValueOnce({ ...modelB, model_id: 'mdl_c', filename: 'partC.stl' })

    await store.handleOpenLocalPath('/partA.step', { append: false })
    store.onPreviewMeshLoaded(vertsA, store.loadRevision, modelA.model_id)
    expect(store.instances).toHaveLength(1)
    expect(store.processAnalytics.sinteredMassG).toBeCloseTo(8.0 * 7.9, 2)

    // Importing second model WITHOUT explicit append=false appends and keeps model A
    await store.handleOpenLocalPath('/partB.stl')
    store.onPreviewMeshLoaded(vertsB, store.loadRevision, modelB.model_id)
    expect(store.instances).toHaveLength(2)
    expect(store.instances.map((i) => i.modelId)).toEqual(['mdl_a', 'mdl_b'])
    expect(store.instanceDiagnostics.collisionCount).toBe(0)
    expect(store.instanceDiagnostics.anyOutOfBounds).toBe(false)
    expect(store.processAnalytics.sinteredMassG).toBeCloseTo((8.0 + 1.0) * 7.9, 2)
    expect(store.canStartSlice).toBe(true)

    // Slice heterogeneous items and verify preview snapshot preserves both modelIds
    const sliceSpy = vi.spyOn(api, 'createSliceJob').mockResolvedValue({
      job_id: 'job_hetero',
      status: 'queued',
      estimated_layers: 2,
      image_width_px: 20,
      image_height_px: 20,
    })
    vi.spyOn(api, 'fetchSliceJobStatus').mockResolvedValue({
      ...completedJob,
      job_id: 'job_hetero',
      model_id: 'mdl_a',
      status: 'completed',
      total_layers: 2,
      completed_layers: 2,
      layers_meta: [
        { index: 0, z_mm: 0.05, coverage_pct: 10 },
        { index: 1, z_mm: 0.15, coverage_pct: 10 },
      ],
    })
    vi.spyOn(api, 'fetchSliceLayerBlob').mockResolvedValue(new Blob())
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 20, height: 20, close: vi.fn() } as ImageBitmap)))

    await store.startSlice()
    expect(sliceSpy.mock.calls[0][0].items?.map((item) => item.model_id)).toEqual(['mdl_a', 'mdl_b'])
    store.sliceJob = {
      ...completedJob,
      job_id: 'job_hetero',
      model_id: 'mdl_a',
      status: 'completed',
      total_layers: 2,
      completed_layers: 2,
      layers_meta: [
        { index: 0, z_mm: 0.05, coverage_pct: 10 },
        { index: 1, z_mm: 0.15, coverage_pct: 10 },
      ],
    }
    store.setClipPreviewEnabled(true)
    expect(store.viewPrimaryModelId).toBe('mdl_a')
    expect(store.viewExtraInstances).toHaveLength(1)
    expect(store.viewExtraInstances[0].modelId).toBe('mdl_b')

    // Undo appending model B -> back to model A only, Redo restores model B
    store.undoTransform()
    expect(store.instances).toHaveLength(1)
    expect(store.uploadedModel?.model_id).toBe('mdl_a')
    store.redoTransform()
    expect(store.instances).toHaveLength(2)
    expect(store.uploadedModel?.model_id).toBe('mdl_b')

    // Explicit replace clears existing plate
    await store.handleOpenLocalPath('/partC.stl', { append: false })
    expect(store.instances).toHaveLength(1)
    expect(store.uploadedModel?.model_id).toBe('mdl_c')
    expect(Object.keys(store.modelsById)).toEqual(['mdl_c'])
  })

  it('supports single-select, deselect, Ctrl+click multi-select, group Gizmo move + undo, and batch delete', async () => {
    const pinia = createPinia()
    const store = setupModelStore(pinia)
    store.generateArrayCopies(3, 1, 1, 4)
    expect(store.instances).toHaveLength(3)
    const [i1, i2, i3] = store.instances

    // Single select switches to only i2
    store.selectInstance(i2.id)
    expect(store.selectedInstanceId).toBe(i2.id)
    expect(store.selectedInstanceIds).toEqual([i2.id])

    // Ctrl+click toggles i3 into multi-selection
    store.toggleSelectInstance(i3.id)
    expect(store.selectedInstanceId).toBe(i3.id)
    expect(store.selectedInstanceIds).toEqual([i2.id, i3.id])
    expect(store.isInstanceSelected(i1.id)).toBe(false)
    expect(store.isInstanceSelected(i2.id)).toBe(true)
    expect(store.isInstanceSelected(i3.id)).toBe(true)

    // Multi-select Gizmo drag moves both i2 and i3 by exact delta, leaves i1 untouched, undoes in 1 step
    const before1X = i1.transform.position_mm.x
    const before2X = i2.transform.position_mm.x
    const before3X = i3.transform.position_mm.x
    store.beginGizmoTransform()
    store.syncTransformFromGizmo(
      { x: before3X + 12.5, y: i3.transform.position_mm.y, z: i3.transform.position_mm.z },
      { ...i3.transform.rotation_deg },
    )
    store.finishGizmoTransform('translate')
    expect(store.instances[0].transform.position_mm.x).toBeCloseTo(before1X, 3)
    expect(store.instances[1].transform.position_mm.x).toBeCloseTo(before2X + 12.5, 3)
    expect(store.instances[2].transform.position_mm.x).toBeCloseTo(before3X + 12.5, 3)

    store.undoTransform()
    expect(store.instances[1].transform.position_mm.x).toBeCloseTo(before2X, 3)
    expect(store.instances[2].transform.position_mm.x).toBeCloseTo(before3X, 3)
    store.redoTransform()
    expect(store.instances[1].transform.position_mm.x).toBeCloseTo(before2X + 12.5, 3)
    expect(store.instances[2].transform.position_mm.x).toBeCloseTo(before3X + 12.5, 3)

    // Batch delete removes selected subset (2 of 3) in 1 step
    store.removeSelectedInstances()
    expect(store.instances).toHaveLength(1)
    expect(store.instances[0].id).toBe(i1.id)
    store.undoTransform()
    expect(store.instances).toHaveLength(3)

    // Clear selection keeps uploadedModel active while disabling per-instance transform controls
    store.clearSelection()
    expect(store.selectedInstanceId).toBeNull()
    expect(store.selectedInstanceIds).toEqual([])
    expect(store.uploadedModel).not.toBeNull()
    expect(store.canStartSlice).toBe(true)

    // Ctrl+click toggles i1 back in, clicking again deselects cleanly
    store.toggleSelectInstance(i1.id)
    expect(store.selectedInstanceIds).toEqual([i1.id])
    store.toggleSelectInstance(i1.id)
    expect(store.selectedInstanceIds).toEqual([])
    expect(store.selectedInstanceId).toBeNull()

    // Refuses to delete all instances if all are selected
    store.selectInstance(store.instances[0].id)
    store.toggleSelectInstance(store.instances[1].id)
    store.toggleSelectInstance(store.instances[2].id)
    store.removeSelectedInstances()
    expect(store.instances).toHaveLength(3)

    // ParamPanel chip Ctrl+click & warning display for non-multiple shell thickness
    const { host, app } = mount(ParamPanel, pinia)
    try {
      store.clearSelection()
      await nextTick()
      expect(textOf(host)).toContain('未选中模型')
      store.updateSliceParam('layer_height_um', 100)
      store.updateSliceParam('top_thickness_mm', 1.05)
      await nextTick()
      expect(store.shellThicknessBlocked).toBe(true)
      expect(store.canStartSlice).toBe(false)
      expect(textOf(host)).toContain('壳体厚度校验失败')
      store.updateSliceParam('top_thickness_mm', 0)
      store.updateSliceParam('bottom_thickness_mm', 0)
      await nextTick()
      expect(store.shellThicknessBlocked).toBe(false)
      expect(store.canStartSlice).toBe(true)
    } finally {
      app.unmount()
    }
  })

  it('blocks slicing and updates TopBar/StatusBar when top or bottom thickness is not a layer multiple', async () => {
    const pinia = createPinia()
    const store = setupModelStore(pinia)
    store.updateSliceParam('layer_height_um', 25)
    store.updateSliceParam('top_thickness_mm', 0.075)
    store.updateSliceParam('bottom_thickness_mm', 0.05)
    expect(store.sliceParams.top_thickness_mm).toBeCloseTo(0.075, 4)
    expect(store.shellThicknessBlocked).toBe(false)
    expect(store.canStartSlice).toBe(true)

    store.updateSliceParam('bottom_thickness_mm', 0.06)
    expect(store.shellThicknessBlocked).toBe(true)
    expect(store.canStartSlice).toBe(false)

    const top = mount(TopBar, pinia)
    const status = mount(StatusBar, pinia)
    try {
      await nextTick()
      expect(textOf(top.host)).toContain('参数错误')
      expect(textOf(status.host)).toContain('壳体厚度非层厚整数倍')
    } finally {
      top.app.unmount()
      status.app.unmount()
    }
  })

  it('syncs ParamPanel 盘面模型 (N) outliner, visibility eye toggle, and TopBar count label', async () => {
    const pinia = createPinia()
    const store = setupModelStore(pinia)
    const modelA: UploadedModel = { ...model, model_id: 'mdl_a', filename: 'impeller_v4.step', format: 'step', volume_mm3: 5000 }
    const modelB: UploadedModel = { ...model, model_id: 'mdl_b', filename: 'gear_ring.stl', format: 'stl', volume_mm3: 3000 }
    vi.spyOn(api, 'openModelByPath')
      .mockResolvedValueOnce(modelA)
      .mockResolvedValueOnce(modelB)

    await store.handleOpenLocalPath('/impeller_v4.step', { append: false })
    await store.handleOpenLocalPath('/gear_ring.stl')

    const panel = mount(ParamPanel, pinia)
    const top = mount(TopBar, pinia)
    try {
      await nextTick()
      expect(textOf(panel.host)).toContain('盘面模型 (2)')
      expect(textOf(panel.host)).toContain('impeller_v4.step')
      expect(textOf(panel.host)).toContain('gear_ring.stl')
      expect(textOf(panel.host)).toContain('STEP')
      expect(textOf(panel.host)).toContain('STL')
      expect(textOf(top.host)).toContain('盘面 · 2 个模型')

      const rows = nodesOf(panel.host).filter((node) =>
        String(node.props.class ?? '').includes('plate-model-row'),
      )
      expect(rows).toHaveLength(2)
      expect(String(rows[1].props.class)).toContain('selected')

      // Click first row -> single-select modelA
      rows[0].dispatch('onClick', { ctrlKey: false, metaKey: false })
      await nextTick()
      expect(store.selectedInstanceIds).toEqual([store.instances[0].id])
      expect(String(rows[0].props.class)).toContain('selected')

      // Ctrl+click second row -> multi-select both
      rows[1].dispatch('onClick', { ctrlKey: true, metaKey: false })
      await nextTick()
      expect(store.selectedInstanceIds).toEqual([store.instances[0].id, store.instances[1].id])

      // Toggle visibility eye on first row (does not mark slice dirty or enter undo stack)
      const eyeBtns = nodesOf(panel.host).filter((node) =>
        String(node.props.class ?? '').includes('plate-eye-btn'),
      )
      expect(eyeBtns).toHaveLength(2)
      eyeBtns[0].dispatch('onClick', { stopPropagation() {} })
      await nextTick()
      expect(store.isInstanceVisible(store.instances[0].id)).toBe(false)
      expect(String(rows[0].props.class)).toContain('hidden')
      expect(eyeBtns[0].props['aria-pressed']).toBe(false)
      eyeBtns[0].dispatch('onClick', { stopPropagation() {} })
      await nextTick()
      expect(store.isInstanceVisible(store.instances[0].id)).toBe(true)
    } finally {
      panel.app.unmount()
      top.app.unmount()
    }
  })

  it('renders collapsible group rows in ParamPanel with whole-group selection and visibility', async () => {
    const pinia = createPinia()
    const store = setupModelStore(pinia)
    store.generateArrayCopies(3, 1, 1, 10)
    const [i1, i2, i3] = store.instances
    store.toggleSelectInstance(i2.id)
    store.groupSelectedInstances()
    const gid = i1.groupId!
    expect(gid).toBeTruthy()
    store.clearSelection()

    const panel = mount(ParamPanel, pinia)
    try {
      await nextTick()
      expect(textOf(panel.host)).toContain('盘面模型 (3)')
      expect(textOf(panel.host)).toContain('组合 1 (2)')

      const groupRows = () =>
        nodesOf(panel.host).filter((node) =>
          String(node.props.class ?? '').includes('plate-group-row'),
        )
      const memberRows = () =>
        nodesOf(panel.host).filter((node) =>
          String(node.props.class ?? '').includes('group-member-row'),
        )
      const ungroupedRows = () =>
        nodesOf(panel.host).filter((node) => {
          const cls = String(node.props.class ?? '')
          return (
            cls.includes('plate-model-row') &&
            !cls.includes('plate-group-row') &&
            !cls.includes('group-member-row')
          )
        })

      expect(groupRows()).toHaveLength(1)
      expect(memberRows()).toHaveLength(2)
      expect(ungroupedRows()).toHaveLength(1)

      // Expanded member rows are indented and never expose a per-member eye button
      for (const row of memberRows()) {
        expect(
          nodesOf(row).some((node) =>
            String(node.props.class ?? '').includes('plate-eye-btn'),
          ),
        ).toBe(false)
      }
      const groupEye = () =>
        nodesOf(groupRows()[0]).find((node) =>
          String(node.props.class ?? '').includes('plate-eye-btn'),
        )!
      expect(groupEye().props['aria-pressed']).toBe(true)

      // Collapse / expand via the arrow button
      const collapseBtn = () =>
        nodesOf(groupRows()[0]).find((node) =>
          String(node.props.class ?? '').includes('group-collapse-btn'),
        )!
      expect(collapseBtn().props['aria-expanded']).toBe(true)
      collapseBtn().dispatch('onClick', { stopPropagation() {} })
      await nextTick()
      expect(memberRows()).toHaveLength(0)
      expect(collapseBtn().props['aria-expanded']).toBe(false)
      collapseBtn().dispatch('onClick', { stopPropagation() {} })
      await nextTick()
      expect(memberRows()).toHaveLength(2)

      // Clicking a member row selects the whole group
      memberRows()[1].dispatch('onClick', { ctrlKey: false, metaKey: false })
      await nextTick()
      expect(store.selectedInstanceIds).toEqual([i1.id, i2.id])
      expect(String(groupRows()[0].props.class)).toContain('selected')

      // Ctrl+clicking the parent row toggles the whole group off
      groupRows()[0].dispatch('onClick', { ctrlKey: true, metaKey: false })
      await nextTick()
      expect(store.selectedInstanceIds).toEqual([])
      expect(String(groupRows()[0].props.class)).not.toContain('selected')

      // Ctrl+clicking the parent row adds the whole group; ungrouped rows stay independent
      groupRows()[0].dispatch('onClick', { ctrlKey: true, metaKey: false })
      await nextTick()
      expect(store.selectedInstanceIds).toEqual([i1.id, i2.id])
      ungroupedRows()[0].dispatch('onClick', { ctrlKey: true, metaKey: false })
      await nextTick()
      expect(store.selectedInstanceIds).toEqual([i1.id, i2.id, i3.id])
      memberRows()[0].dispatch('onClick', { ctrlKey: true, metaKey: false })
      await nextTick()
      expect(store.selectedInstanceIds).toEqual([i3.id])

      // Group-level eye hides / shows every member without touching ungrouped rows
      groupEye().dispatch('onClick', { stopPropagation() {} })
      await nextTick()
      expect(store.isGroupVisible(gid)).toBe(false)
      expect(i1.visible).toBe(false)
      expect(i2.visible).toBe(false)
      expect(i3.visible).toBe(true)
      expect(String(groupRows()[0].props.class)).toContain('hidden')
      expect(groupEye().props['aria-pressed']).toBe(false)
      groupEye().dispatch('onClick', { stopPropagation() {} })
      await nextTick()
      expect(store.isGroupVisible(gid)).toBe(true)
      expect(i1.visible).toBe(true)
      expect(i2.visible).toBe(true)

      // Any out-of-bounds member marks the parent row out-of-bounds
      store.selectInstance(i1.id)
      store.setPositionAxis('x', -100)
      await nextTick()
      expect(String(groupRows()[0].props.class)).toContain('out-of-bounds')
    } finally {
      panel.app.unmount()
    }
  })

  it('highlights active rotate axis cell in ParamPanel and updates StatusBar hint in rotate mode', async () => {
    const pinia = createPinia()
    const store = setupModelStore(pinia)
    const panel = mount(ParamPanel, pinia)
    const status = mount(StatusBar, pinia)
    try {
      store.setGizmoMode('translate')
      await nextTick()
      expect(textOf(status.host)).toContain('拖动选框/模型 水平平移 · 拖动箭头 单轴移动 · Esc 取消')

      store.setGizmoMode('rotate')
      store.setActiveRotateAxis('z')
      await nextTick()
      expect(textOf(status.host)).toContain('拖动刻度盘 5°吸附 · 盘外拖动 自由旋转 · Esc 取消')
      const activeCells = nodesOf(panel.host).filter((node) =>
        String(node.props.class ?? '').includes('ui-axis-cell') &&
        String(node.props.class ?? '').includes('is-active'),
      )
      expect(activeCells).toHaveLength(1)
      expect(textOf(activeCells[0])).toContain('Z')

      store.setGizmoMode('view')
      await nextTick()
      expect(store.activeRotateAxis).toBeNull()
      expect(textOf(status.host)).toContain('F 选底面')
    } finally {
      panel.app.unmount()
      status.app.unmount()
    }
  })

  it('orders 批量排版 above 模型变换 and auto-expands only on the <=1 -> >1 transition', async () => {
    const pinia = createPinia()
    const store = setupModelStore(pinia)
    const { host, app } = mount(ParamPanel, pinia)
    try {
      const titles = nodesOf(host)
        .filter((node) => node.props.class === 'ui-section-title')
        .map((node) => textOf(node))
      expect(titles.indexOf('批量排版')).toBeLessThan(titles.indexOf('模型变换'))
      expect(titles[0]).toBe('盘面模型 (0)')

      const batchContent = () => sectionContentByTitle(host, '批量排版')
      const batchHeader = () =>
        nodesOf(sectionByTitle(host, '批量排版')).find((node) => node.tag === 'button')!
      expect(batchContent().style.display).toBe('none')

      // 0 -> 2 instances (primary + clone) auto-expands the batch section
      store.cloneSelectedInstance(3)
      await nextTick()
      expect(store.instances).toHaveLength(2)
      expect(batchContent().style.display).not.toBe('none')

      // Manual collapse is preserved when the plate grows 2 -> 3
      batchHeader().dispatch('onClick', new Event('click'))
      await nextTick()
      expect(batchContent().style.display).toBe('none')

      store.cloneSelectedInstance(3)
      await nextTick()
      expect(store.instances).toHaveLength(3)
      expect(batchContent().style.display).toBe('none')

      // User can still expand manually
      batchHeader().dispatch('onClick', new Event('click'))
      await nextTick()
      expect(batchContent().style.display).not.toBe('none')
    } finally {
      app.unmount()
    }

    // A plate with exactly one instance also defaults collapsed on mount
    const singlePinia = createPinia()
    const singleStore = setupModelStore(singlePinia)
    singleStore.generateArrayCopies(1, 1, 1, 3)
    expect(singleStore.instances).toHaveLength(1)
    const single = mount(ParamPanel, singlePinia)
    try {
      expect(sectionContentByTitle(single.host, '批量排版').style.display).toBe('none')
    } finally {
      single.app.unmount()
    }
  })

  it('shows the 200-instance plate capacity warning in the sidebar', async () => {
    const pinia = createPinia()
    const store = setupModelStore(pinia)
    const base = {
      id: 'inst_1',
      label: '#1',
      modelId: model.model_id,
      transform: {
        position_mm: { x: 100, y: 100, z: 0 },
        rotation_deg: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 },
        shrinkage: { x: 1, y: 1, z: 1 },
      },
      visible: true,
      groupId: null,
    }
    store.instances = Array.from({ length: 200 }, (_, index) => ({
      ...base,
      id: `inst_${index + 1}`,
      label: `#${index + 1}`,
    }))
    store.selectedInstanceId = store.instances[0].id
    store.selectedInstanceIds = [store.instances[0].id]

    const { host, app } = mount(ParamPanel, pinia)
    try {
      await nextTick()
      expect(textOf(host)).toContain('盘面已达到 200 件上限')
    } finally {
      app.unmount()
    }
  })

  it('switches position between world and object coordinates and applies relative object offsets', async () => {
    const pinia = createPinia()
    const store = setupModelStore(pinia)
    const initialX = store.transform.position_mm.x
    const initialZ = store.transform.position_mm.z
    const { host, app } = mount(ParamPanel, pinia)
    try {
      const modeButtons = nodesOf(host).filter(
        (node) => node.tag === 'button' && node.props.role === 'radio',
      )
      const worldBtn = modeButtons.find((node) => textOf(node) === '世界')!
      const objectBtn = modeButtons.find((node) => textOf(node) === '对象')!
      expect(worldBtn).toBeDefined()
      expect(objectBtn).toBeDefined()
      expect(worldBtn.props['aria-checked']).toBe(true)
      expect(objectBtn.props['aria-checked']).toBe(false)

      const positionX = inputByLabel(host, '位置 (mm) X')
      const positionY = inputByLabel(host, '位置 (mm) Y')
      const positionZ = inputByLabel(host, '位置 (mm) Z')
      expect(positionX.props.value).toBe(initialX.toFixed(1))
      expect(positionZ.props.value).toBe(initialZ.toFixed(1))

      // Switch to object coordinates: all three axes display 0.0
      objectBtn.dispatch('onClick', new Event('click'))
      await nextTick()
      expect(worldBtn.props['aria-checked']).toBe(false)
      expect(objectBtn.props['aria-checked']).toBe(true)
      expect(positionX.props.value).toBe('0.0')
      expect(positionY.props.value).toBe('0.0')
      expect(positionZ.props.value).toBe('0.0')

      // Commit +10 on X -> world position increases by 10, input resets to 0.0
      positionX.dispatch('onFocus', new Event('focus'))
      positionX.dispatch('onInput', { target: { value: '10' } })
      positionX.dispatch('onBlur', new Event('blur'))
      await nextTick()
      expect(store.transform.position_mm.x).toBeCloseTo(initialX + 10, 3)
      expect(positionX.props.value).toBe('0.0')

      // Re-entering the same value applies another relative offset and resets again
      positionX.dispatch('onFocus', new Event('focus'))
      positionX.dispatch('onInput', { target: { value: '10' } })
      positionX.dispatch('onBlur', new Event('blur'))
      await nextTick()
      expect(store.transform.position_mm.x).toBeCloseTo(initialX + 20, 3)
      expect(positionX.props.value).toBe('0.0')

      // Negative Z offset via Enter, then ArrowUp steps one more unit
      positionZ.dispatch('onFocus', new Event('focus'))
      positionZ.dispatch('onInput', { target: { value: '-5' } })
      positionZ.dispatch('onKeydown', { key: 'Enter', preventDefault() {} })
      await nextTick()
      expect(store.transform.position_mm.z).toBeCloseTo(initialZ - 5, 3)
      expect(positionZ.props.value).toBe('0.0')

      positionZ.dispatch('onFocus', new Event('focus'))
      positionZ.dispatch('onKeydown', { key: 'ArrowUp', preventDefault() {} })
      await nextTick()
      expect(store.transform.position_mm.z).toBeCloseTo(initialZ - 4, 3)
      expect(positionZ.props.value).toBe('0.0')
      positionZ.dispatch('onBlur', new Event('blur'))

      // Sidebar coordinate edits never enter undo history
      expect(store.canUndo).toBe(false)

      // Switching back to world shows the latest absolute coordinates
      worldBtn.dispatch('onClick', new Event('click'))
      await nextTick()
      expect(positionX.props.value).toBe((initialX + 20).toFixed(1))
      expect(positionZ.props.value).toBe((initialZ - 4).toFixed(1))

      // Arrow-key stepping in world coordinates updates the displayed absolute value
      positionX.dispatch('onFocus', new Event('focus'))
      positionX.dispatch('onKeydown', { key: 'ArrowUp', preventDefault() {} })
      await nextTick()
      expect(store.transform.position_mm.x).toBeCloseTo(initialX + 21, 3)
      expect(positionX.props.value).toBe((initialX + 21).toFixed(1))
    } finally {
      app.unmount()
    }
  })

  it('applies object-coordinate offsets to every selected instance without entering undo history', async () => {
    const pinia = createPinia()
    const store = setupModelStore(pinia)
    store.generateArrayCopies(3, 1, 1, 4)
    expect(store.instances).toHaveLength(3)
    const [i1, i2, i3] = store.instances
    store.selectInstance(i2.id)
    store.toggleSelectInstance(i3.id)
    expect(store.selectedInstanceIds).toEqual([i2.id, i3.id])
    expect(store.canUndo).toBe(true)

    const { host, app } = mount(ParamPanel, pinia)
    try {
      const objectBtn = nodesOf(host).find(
        (node) => node.tag === 'button' && node.props.role === 'radio' && textOf(node) === '对象',
      )!
      objectBtn.dispatch('onClick', new Event('click'))
      await nextTick()

      const before1X = i1.transform.position_mm.x
      const before2X = i2.transform.position_mm.x
      const before3X = i3.transform.position_mm.x

      const positionX = inputByLabel(host, '位置 (mm) X')
      expect(positionX.props.value).toBe('0.0')
      positionX.dispatch('onFocus', new Event('focus'))
      positionX.dispatch('onInput', { target: { value: '10' } })
      positionX.dispatch('onBlur', new Event('blur'))
      await nextTick()

      expect(store.instances[0].transform.position_mm.x).toBeCloseTo(before1X, 3)
      expect(store.instances[1].transform.position_mm.x).toBeCloseTo(before2X + 10, 3)
      expect(store.instances[2].transform.position_mm.x).toBeCloseTo(before3X + 10, 3)
      expect(store.transform.position_mm.x).toBeCloseTo(before3X + 10, 3)
      expect(positionX.props.value).toBe('0.0')

      // The offset did not add an undo step: one undo reverts the 3x1 array copy
      store.undoTransform()
      expect(store.instances).toHaveLength(1)
    } finally {
      app.unmount()
    }
  })

  it('shows the group center and applies sidebar transform edits to every selected instance', async () => {
    const pinia = createPinia()
    const store = setupModelStore(pinia)
    store.generateArrayCopies(2, 1, 1, 10)
    const [i1, i2] = store.instances
    store.selectInstance(i1.id)
    store.toggleSelectInstance(i2.id)
    expect(store.selectedInstanceIds).toEqual([i1.id, i2.id])

    const { host, app } = mount(ParamPanel, pinia)
    try {
      const positionX = inputByLabel(host, '位置 (mm) X')
      const positionY = inputByLabel(host, '位置 (mm) Y')
      const positionZ = inputByLabel(host, '位置 (mm) Z')
      // World coordinates display the union AABB center (i1 85 / i2 115 -> 100)
      expect(positionX.props.value).toBe('100.0')
      expect(positionY.props.value).toBe('100.0')
      expect(positionZ.props.value).toBe('10.0')

      // World position commit translates the group by the delta from its center
      positionX.dispatch('onFocus', new Event('focus'))
      positionX.dispatch('onInput', { target: { value: '120' } })
      positionX.dispatch('onBlur', new Event('blur'))
      await nextTick()
      expect(store.instances[0].transform.position_mm.x).toBeCloseTo(105, 3)
      expect(store.instances[1].transform.position_mm.x).toBeCloseTo(135, 3)
      expect(positionX.props.value).toBe('120.0')

      // Object coordinates keep 0.0 and offset all selected instances by the delta
      const objectBtn = nodesOf(host).find(
        (node) => node.tag === 'button' && node.props.role === 'radio' && textOf(node) === '对象',
      )!
      const worldBtn = nodesOf(host).find(
        (node) => node.tag === 'button' && node.props.role === 'radio' && textOf(node) === '世界',
      )!
      objectBtn.dispatch('onClick', new Event('click'))
      await nextTick()
      expect(positionX.props.value).toBe('0.0')
      positionX.dispatch('onFocus', new Event('focus'))
      positionX.dispatch('onInput', { target: { value: '10' } })
      positionX.dispatch('onBlur', new Event('blur'))
      await nextTick()
      expect(store.instances[0].transform.position_mm.x).toBeCloseTo(115, 3)
      expect(store.instances[1].transform.position_mm.x).toBeCloseTo(145, 3)
      expect(positionX.props.value).toBe('0.0')

      worldBtn.dispatch('onClick', new Event('click'))
      await nextTick()
      expect(positionX.props.value).toBe('130.0')

      // Uniform scale about the group center scales spacing and every instance
      const scaleX = inputByLabel(host, '缩放 (%) X')
      scaleX.dispatch('onFocus', new Event('focus'))
      scaleX.dispatch('onInput', { target: { value: '200' } })
      scaleX.dispatch('onBlur', new Event('blur'))
      await nextTick()
      expect(store.instances[0].transform.scale).toEqual({ x: 2, y: 2, z: 2 })
      expect(store.instances[1].transform.scale).toEqual({ x: 2, y: 2, z: 2 })
      expect(store.instances[0].transform.position_mm.x).toBeCloseTo(100, 3)
      expect(store.instances[1].transform.position_mm.x).toBeCloseTo(160, 3)
      expect(positionZ.props.value).toBe('20.0')
      expect(scaleX.props.value).toBe('200.0')

      // Rotation commit rotates the whole group about the union center
      const rotationZ = inputByLabel(host, '旋转 (°) Z')
      rotationZ.dispatch('onFocus', new Event('focus'))
      rotationZ.dispatch('onInput', { target: { value: '90' } })
      rotationZ.dispatch('onBlur', new Event('blur'))
      await nextTick()
      expect(store.instances[0].transform.rotation_deg.z).toBeCloseTo(90, 2)
      expect(store.instances[1].transform.rotation_deg.z).toBeCloseTo(90, 2)
      expect(store.instances[0].transform.position_mm.x).toBeCloseTo(130, 3)
      expect(store.instances[0].transform.position_mm.y).toBeCloseTo(70, 3)
      expect(store.instances[1].transform.position_mm.x).toBeCloseTo(130, 3)
      expect(store.instances[1].transform.position_mm.y).toBeCloseTo(130, 3)
      expect(rotationZ.props.value).toBe('90')
      expect(positionY.props.value).toBe('100.0')

      // Shrinkage applies to every selected instance
      const shrinkX = inputByLabel(host, '世界轴向 Sx')
      shrinkX.dispatch('onFocus', new Event('focus'))
      shrinkX.dispatch('onInput', { target: { value: '1.2' } })
      shrinkX.dispatch('onBlur', new Event('blur'))
      await nextTick()
      expect(store.instances[0].transform.shrinkage.x).toBeCloseTo(1.2, 2)
      expect(store.instances[1].transform.shrinkage.x).toBeCloseTo(1.2, 2)
      expect(shrinkX.props.value).toBe('1.20')

      // None of the sidebar edits entered undo history: one undo reverts the array copy
      store.undoTransform()
      expect(store.instances).toHaveLength(1)
    } finally {
      app.unmount()
    }
  })
})

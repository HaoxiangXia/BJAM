import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRenderer, nextTick } from 'vue'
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
  store.centerXY()
  store.dropToBed()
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
        '模型变换',
        '打印缸尺寸',
        '切片工艺',
        '壳体与填充',
        '烧结收缩补偿',
        '喷射与镜像',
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
    } finally {
      app.unmount()
    }
  })
})

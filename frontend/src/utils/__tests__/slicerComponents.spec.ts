import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createRenderer, nextTick } from 'vue'
import App from '../../App.vue'
import CommitNumberInput from '../../components/CommitNumberInput.vue'
import LayerSlider from '../../components/LayerSlider.vue'
import { useSlicerStore } from '../../stores/slicerStore'
import type { SliceJobStatusResponse } from '../../types/slicer'

vi.mock('../../components/ParamPanel.vue', () => ({ default: { render: () => null } }))
vi.mock('../../components/TopBar.vue', () => ({ default: { render: () => null } }))
vi.mock('../../three/SceneManager', async (original) => {
  const { Scene } = await import('three')
  return {
    ...await original<typeof import('../../three/SceneManager')>(),
    SceneManager: class {
      scene = new Scene()
      renderer = { domElement: new EventTarget(), capabilities: { maxTextureSize: 4096 } }
      transformControls = Object.assign(new EventTarget(), {
        detach: vi.fn(),
        getHelper: () => ({ visible: true }),
        enabled: false,
        mode: 'view',
        dragging: false,
        showX: true,
        showY: true,
        showZ: true,
      })
      orbitControls = { enabled: true }
      resetOrbitPointerState = vi.fn()
      rebuildBuildChamber = vi.fn()
      setCameraView = vi.fn()
      toggleProjectionMode = vi.fn(() => 'orthographic')
      setActive = vi.fn()
      requestRender = vi.fn()
      dispose = vi.fn()
    },
  }
})

const completedJob: SliceJobStatusResponse = {
  job_id: 'job_ui', model_id: 'model_ui', status: 'completed', progress: 1,
  completed_layers: 3, total_layers: 3, image_width_px: 20, image_height_px: 20,
  mm_per_px: 0.05, error: null, layers_meta: [],
  transformed_bounds_mm: { min: [0, 0, 0], max: [1, 1, 0.3], size: [1, 1, 0.3] },
}

class HostNode {
  readonly children: HostNode[] = []
  readonly props: Record<string, unknown> = {}
  readonly style = { display: '' }
  readonly clientWidth = 0
  readonly clientHeight = 0
  parent: HostNode | null = null

  constructor(readonly tag: string) {}

  *nodes(): Iterable<HostNode> {
    yield this
    for (const child of this.children) yield* child.nodes()
  }

  dispatch(handler: string, event: unknown) {
    const listener = this.props[handler] as ((event: unknown) => void) | undefined
    listener?.(event)
  }
}

function insertNode(node: HostNode, parent: HostNode, anchor?: HostNode | null) {
  node.parent = parent
  parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, node)
}

const renderer = createRenderer<HostNode, HostNode>({
  createElement: (tag) => new HostNode(tag),
  createText: () => new HostNode('#text'),
  createComment: () => new HostNode('#comment'),
  setText: () => {},
  setElementText: () => {},
  patchProp: (node, key, _previous, value) => { node.props[key] = value },
  insert: insertNode,
  insertStaticContent: (_content, parent, anchor) => {
    const node = new HostNode('#static')
    insertNode(node, parent, anchor)
    return [node, node]
  },
  remove: (node) => {
    if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1)
    node.parent = null
  },
  parentNode: (node) => node.parent,
  nextSibling: (node) => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
})

beforeEach(() => {
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('commits an edited numeric field but ignores focus and blur on a rounded display value', async () => {
  const onCommit = vi.fn()
  const host = new HostNode('root')
  const app = renderer.createApp(CommitNumberInput, { modelValue: 12.345, precision: 2, onCommit })
  app.mount(host)
  try {
    const input = [...host.nodes()].find((node) => node.tag === 'input')!
    expect(input.props.value).toBe('12.35')
    input.dispatch('onFocus', new Event('focus'))
    input.dispatch('onBlur', new Event('blur'))
    expect(onCommit).not.toHaveBeenCalled()

    input.dispatch('onFocus', new Event('focus'))
    input.dispatch('onInput', { target: { value: '18.25' } })
    expect(onCommit).not.toHaveBeenCalled()
    input.dispatch('onBlur', new Event('blur'))
    await nextTick()
    expect(onCommit).toHaveBeenCalledOnce()
    expect(onCommit).toHaveBeenCalledWith(18.25)
    expect(input.props.value).toBe('18.25')
  } finally {
    app.unmount()
  }
})

it('exposes the same one-based layer number as the click-to-edit readout and zeros before ready', async () => {
  const pinia = createPinia()
  const store = useSlicerStore(pinia)
  store.sliceJob = { ...completedJob, status: 'running', progress: 0, completed_layers: 0 }
  const host = new HostNode('root')
  const app = renderer.createApp(LayerSlider).use(pinia)
  app.mount(host)
  try {
    const slider = [...host.nodes()].find((node) => node.props.role === 'slider')!
    const readoutButton = [...host.nodes()].find((node) => node.props.class === 'readout-btn')!
    const expectLayer = (min: number, max: number, now: number) => {
      expect(slider.props).toMatchObject({ 'aria-valuemin': min, 'aria-valuemax': max, 'aria-valuenow': now })
    }
    expectLayer(0, 0, 0)

    store.sliceJob = completedJob
    await nextTick()
    expectLayer(1, 3, 1)

    readoutButton.dispatch('onClick', new Event('click'))
    await nextTick()
    const jumpInput = [...host.nodes()].find((node) => node.props['aria-label'] === '层号跳转')!
    expect(jumpInput.props.value).toBe('1')
    jumpInput.dispatch('onFocus', new Event('focus'))
    jumpInput.dispatch('onInput', { target: { value: '3' } })
    jumpInput.dispatch('onBlur', new Event('blur'))
    await nextTick()
    expect(store.currentLayerIndex).toBe(2)
    expectLayer(1, 3, 3)
  } finally {
    app.unmount()
  }
})

it('renders the current layer telemetry card and hides the coverage chart without layer metadata', async () => {
  const pinia = createPinia()
  const store = useSlicerStore(pinia)
  store.clipPreviewEnabled = true
  store.sliceJob = completedJob
  const host = new HostNode('root')
  const app = renderer.createApp(LayerSlider).use(pinia)
  app.mount(host)
  try {
    const telemetry = [...host.nodes()].find((node) => node.props.class === 'layer-telemetry')!
    expect(telemetry).toBeTruthy()
    expect([...telemetry.nodes()].some((node) => node.props.class === 'coverage-chart')).toBe(false)

    store.sliceJob = {
      ...completedJob,
      layers_meta: [
        { index: 0, z_mm: 0.05, coverage_pct: 12.5 },
        { index: 1, z_mm: 0.15, coverage_pct: 38.4 },
        { index: 2, z_mm: 0.25, coverage_pct: 22.1 },
      ],
    }
    await nextTick()
    const chart = [...host.nodes()].find((node) => node.props.class === 'coverage-chart')!
    expect(chart).toBeTruthy()
    const line = [...chart.nodes()].find(
      (node) => node.tag === 'path' && node.props.class === 'chart-line',
    )
    expect(String(line?.props.d)).toContain('C')
  } finally {
    app.unmount()
  }
})

it('mounts a single 3D workbench and reveals the layer HUD only during clip preview', async () => {
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useSlicerStore()
  vi.spyOn(store, 'checkHealth').mockResolvedValue()
  const host = new HostNode('root')
  const app = renderer.createApp(App).use(pinia)
  app.mount(host)
  try {
    await vi.dynamicImportSettled()
    await nextTick()
    const nodes = [...host.nodes()]
    expect(nodes.filter((node) => node.props.class === 'viewport-3d')).toHaveLength(1)
    expect(nodes.some((node) => node.props.class === 'layer-slider')).toBe(false)
    expect(nodes.some((node) => String(node.props.class).includes('pane-2d'))).toBe(false)

    store.sliceJob = completedJob
    store.clipPreviewEnabled = true
    await nextTick()
    expect([...host.nodes()].filter((node) => node.props.class === 'layer-slider')).toHaveLength(1)
  } finally {
    app.unmount()
  }
})

it('renders only the foundation showcase when showcase=1 is present', async () => {
  const windowTarget = new EventTarget() as EventTarget & { location: { search: string } }
  windowTarget.location = { search: '?showcase=1' }
  vi.stubGlobal('window', windowTarget)
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useSlicerStore()
  const checkHealth = vi.spyOn(store, 'checkHealth').mockResolvedValue()
  const host = new HostNode('root')
  const app = renderer.createApp(App).use(pinia)
  app.mount(host)
  try {
    await vi.dynamicImportSettled()
    await nextTick()
    const nodes = [...host.nodes()]
    expect(nodes.some((node) => String(node.props.class).includes('showcase-page'))).toBe(true)
    expect(nodes.some((node) => node.props.class === 'viewport-3d')).toBe(false)
    expect(checkHealth).not.toHaveBeenCalled()
  } finally {
    app.unmount()
  }
})

it('consumes the viewport drop before the application window can upload it again', () => {
  const windowTarget = new EventTarget()
  vi.stubGlobal('window', windowTarget)
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useSlicerStore()
  const upload = vi.spyOn(store, 'handleModelUpload').mockResolvedValue()
  vi.spyOn(store, 'checkHealth').mockResolvedValue()
  const host = new HostNode('root')
  const app = renderer.createApp(App).use(pinia)
  app.mount(host)
  try {
    const viewport = [...host.nodes()].find((node) => node.props.class === 'viewport-3d')!
    const file = { name: 'part.step' }
    const createDrop = () => Object.assign(new Event('drop', { bubbles: true, cancelable: true }), {
      dataTransfer: { files: [file] },
    })
    const drop = createDrop()
    viewport.dispatch('onDrop', drop)
    if (!drop.cancelBubble) windowTarget.dispatchEvent(drop)
    expect(drop.defaultPrevented).toBe(true)
    expect(upload).toHaveBeenCalledOnce()
    expect(upload).toHaveBeenCalledWith(file)
    windowTarget.dispatchEvent(createDrop())
    expect(upload).toHaveBeenCalledTimes(2)
  } finally {
    app.unmount()
  }
})

it('ignores Viewport3D shortcuts when modifiers are held or while slicing is in progress', () => {
  const windowTarget = new EventTarget()
  vi.stubGlobal('window', windowTarget)
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useSlicerStore()
  vi.spyOn(store, 'checkHealth').mockResolvedValue()
  const host = new HostNode('root')
  const app = renderer.createApp(App).use(pinia)
  app.mount(host)
  try {
    store.uploadedModel = {
      model_id: 'model_ui',
      filename: 'part.step',
      format: 'step',
      preview_mesh_url: '',
      raw_extents_mm: [10, 10, 10],
      triangle_count: 12,
      is_watertight: true,
      cached: false,
      candidate_faces: [],
      warnings: [],
    }
    store.sliceJob = completedJob

    const dispatchKey = (key: string, extra: Record<string, boolean> = {}) => {
      windowTarget.dispatchEvent(
        Object.assign(new Event('keydown', { cancelable: true }), {
          key,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          ...extra,
        }),
      )
    }

    dispatchKey('r', { ctrlKey: true })
    dispatchKey('f', { ctrlKey: true })
    dispatchKey('p', { ctrlKey: true })
    expect(store.gizmoMode).toBe('view')
    expect(store.layOnFaceActive).toBe(false)
    expect(store.clipPreviewEnabled).toBe(false)

    store.sliceJob = { ...completedJob, status: 'running', progress: 0.4 }
    dispatchKey('f')
    dispatchKey('g')
    dispatchKey('r')
    dispatchKey('p')
    expect(store.gizmoMode).toBe('view')
    expect(store.layOnFaceActive).toBe(false)
    expect(store.clipPreviewEnabled).toBe(false)

    store.sliceJob = completedJob
    dispatchKey('r')
    expect(store.gizmoMode).toBe('rotate')
  } finally {
    app.unmount()
  }
})

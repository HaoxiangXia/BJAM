import { createPinia, setActivePinia } from 'pinia'
import * as THREE from 'three'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createRenderer, h, nextTick, ref } from 'vue'
import App from '../../App.vue'
import CommitNumberInput from '../../components/CommitNumberInput.vue'
import LayerSlider from '../../components/LayerSlider.vue'
import Viewport3D from '../../components/Viewport3D.vue'
import { useSlicerStore } from '../../stores/slicerStore'
import { ModelRig } from '../../three/ModelRig'
import { SceneManager } from '../../three/SceneManager'
import type { SliceJobStatusResponse } from '../../types/slicer'

vi.mock('../../components/ParamPanel.vue', () => ({ default: { render: () => null } }))
vi.mock('../../components/TopBar.vue', () => ({ default: { render: () => null } }))
vi.mock('../../three/SceneManager', async (original) => {
  const { PerspectiveCamera, Scene } = await import('three')
  type MockTransformControls = EventTarget & {
    detach: ReturnType<typeof vi.fn>
    attach: ReturnType<typeof vi.fn>
    getHelper: () => { visible: boolean }
    enabled: boolean
    mode: string
    dragging: boolean
    showX: boolean
    showY: boolean
    showZ: boolean
    setMode: (mode: string) => void
  }
  class MockSceneManager {
    static last: MockSceneManager | null = null

    scene = new Scene()
    camera = new PerspectiveCamera(50, 800 / 600, 0.1, 1000)
    renderer = {
      domElement: Object.assign(new EventTarget(), {
        getBoundingClientRect: () => ({
          left: 0,
          top: 0,
          right: 800,
          bottom: 600,
          width: 800,
          height: 600,
        }),
      }),
      capabilities: { maxTextureSize: 4096 },
    }
    transformControls: MockTransformControls
    orbitControls = { enabled: true }
    resetOrbitPointerState = vi.fn()
    rebuildBuildChamber = vi.fn()
    setCameraView = vi.fn()
    toggleProjectionMode = vi.fn(() => 'orthographic')
    setActive = vi.fn()
    requestRender = vi.fn()
    dispose = vi.fn()

    constructor() {
      const tc = Object.assign(new EventTarget(), {
        detach: vi.fn(),
        attach: vi.fn(),
        getHelper: () => ({ visible: true }),
        enabled: false,
        mode: 'view',
        dragging: false,
        showX: true,
        showY: true,
        showZ: true,
        setMode: (mode: string) => {
          tc.mode = mode
        },
      })
      this.transformControls = tc
      this.camera.position.set(100, 100, 200)
      this.camera.lookAt(100, 100, 0)
      this.camera.updateMatrixWorld(true)
      MockSceneManager.last = this
    }
  }
  return {
    ...await original<typeof import('../../three/SceneManager')>(),
    SceneManager: MockSceneManager,
  }
})

vi.mock('../../three/ModelRig', async () => {
  const THREE = await import('three')
  class MockModelRig {
    static instances: MockModelRig[] = []

    readonly modelNode = new THREE.Group()
    readonly gizmoProxy = new THREE.Object3D()
    readonly extraRoot = new THREE.Group()
    private loadedObject: THREE.Object3D | null = null
    private templates = new Map<string, THREE.Object3D>()
    private activeModelId: string | null = null

    constructor(scene: THREE.Scene) {
      scene.add(this.modelNode)
      scene.add(this.extraRoot)
      scene.add(this.gizmoProxy)
      const mesh = new THREE.Mesh(
        new THREE.BoxGeometry(20, 20, 20),
        new THREE.MeshBasicMaterial(),
      )
      this.loadedObject = mesh
      this.modelNode.add(mesh)
      MockModelRig.instances.push(this)
    }

    setOutlineViewportSize() {}

    hasModel() {
      return this.loadedObject !== null
    }

    hasModelTemplate(modelId: string) {
      return this.templates.has(modelId)
    }

    getActiveModelId() {
      return this.activeModelId
    }

    getModelObject() {
      return this.loadedObject
    }

    getExtraInstancesRoot() {
      return this.extraRoot
    }

    syncExtraInstances(
      extras: Array<{
        id: string
        modelId?: string
        transform: {
          position_mm: { x: number; y: number; z: number }
          rotation_deg: { x: number; y: number; z: number }
          scale: { x: number; y: number; z: number }
          shrinkage: { x: number; y: number; z: number }
        }
        visible?: boolean
      }>,
    ) {
      this.extraRoot.clear()
      for (const extra of extras) {
        const world = new THREE.Group()
        world.visible = extra.visible !== false
        world.position.set(
          extra.transform.position_mm.x,
          extra.transform.position_mm.y,
          extra.transform.position_mm.z,
        )
        world.scale.set(
          extra.transform.shrinkage.x,
          extra.transform.shrinkage.y,
          extra.transform.shrinkage.z,
        )
        const mesh = new THREE.Mesh(
          new THREE.BoxGeometry(20, 20, 20),
          new THREE.MeshBasicMaterial(),
        )
        mesh.userData.instanceId = extra.id
        mesh.rotation.set(
          THREE.MathUtils.degToRad(extra.transform.rotation_deg.x),
          THREE.MathUtils.degToRad(extra.transform.rotation_deg.y),
          THREE.MathUtils.degToRad(extra.transform.rotation_deg.z),
        )
        world.add(mesh)
        this.extraRoot.add(world)
      }
      this.extraRoot.updateMatrixWorld(true)
    }

    registerModelTemplate(modelId: string, object: THREE.Object3D) {
      this.templates.set(modelId, object)
      return new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0])
    }

    setActiveModel(modelId: string | null) {
      this.activeModelId = modelId
      return true
    }

    pruneUnusedTemplates() {}

    setModelObject(object: THREE.Object3D | null) {
      this.loadedObject = object
    }

    applyTransform(transform: {
      position_mm: { x: number; y: number; z: number }
      rotation_deg: { x: number; y: number; z: number }
      shrinkage: { x: number; y: number; z: number }
    }) {
      this.modelNode.position.set(
        transform.position_mm.x,
        transform.position_mm.y,
        transform.position_mm.z,
      )
      this.modelNode.scale.set(
        transform.shrinkage.x,
        transform.shrinkage.y,
        transform.shrinkage.z,
      )
      this.modelNode.rotation.set(
        THREE.MathUtils.degToRad(transform.rotation_deg.x),
        THREE.MathUtils.degToRad(transform.rotation_deg.y),
        THREE.MathUtils.degToRad(transform.rotation_deg.z),
      )
      this.gizmoProxy.position.copy(this.modelNode.position)
      this.gizmoProxy.rotation.copy(this.modelNode.rotation)
      this.modelNode.updateMatrixWorld(true)
    }

    setPreviewMirror() {}

    syncFromGizmoProxy() {
      this.modelNode.position.copy(this.gizmoProxy.position)
      this.modelNode.rotation.copy(this.gizmoProxy.rotation)
      this.modelNode.updateMatrixWorld(true)
      return {
        position: this.gizmoProxy.position.clone(),
        rotationDeg: new THREE.Vector3(
          THREE.MathUtils.radToDeg(this.gizmoProxy.rotation.x),
          THREE.MathUtils.radToDeg(this.gizmoProxy.rotation.y),
          THREE.MathUtils.radToDeg(this.gizmoProxy.rotation.z),
        ),
      }
    }

    setOutOfBounds() {}

    setWireframe() {}

    setPrimaryVisible() {}

    setSelectionOutlineEnabled() {}

    setClipPlanes() {}

    setGhostVisible() {}

    dispose() {}
  }
  return { ModelRig: MockModelRig }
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
  text: string

  constructor(readonly tag: string, text = '') {
    this.text = text
  }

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
  createText: (text) => new HostNode('#text', text),
  createComment: (text) => new HostNode('#comment', text),
  setText: (node, text) => {
    node.text = text
  },
  setElementText: (node, text) => {
    node.text = text
  },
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
  ;(ModelRig as unknown as { instances: unknown[] }).instances = []
  ;(SceneManager as unknown as { last: unknown }).last = null
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('commits an edited numeric field but ignores focus and blur on a rounded display value', async () => {
  const value = ref(12.345)
  const onCommit = vi.fn((next: number) => {
    value.value = next
  })
  const host = new HostNode('root')
  const app = renderer.createApp({
    setup: () => () =>
      h(CommitNumberInput, {
        modelValue: value.value,
        precision: 2,
        onCommit,
      }),
  })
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

type SceneManagerMock = {
  camera: THREE.PerspectiveCamera
  renderer: { domElement: EventTarget }
}

function setupViewportContext() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useSlicerStore()
  store.setBuildVolume({ x: 200, y: 200, z: 150 })
  store.uploadedModel = {
    model_id: 'mdl_vp',
    filename: 'box.stl',
    format: 'stl',
    preview_mesh_url: '',
    raw_extents_mm: [20, 20, 20],
    triangle_count: 12,
    is_watertight: true,
    cached: false,
    candidate_faces: [],
    warnings: [],
  }
  const makeTransform = (x: number) => ({
    position_mm: { x, y: 100, z: 0 },
    rotation_deg: { x: 0, y: 0, z: 0 },
    scale: { x: 1, y: 1, z: 1 },
    shrinkage: { x: 1, y: 1, z: 1 },
  })
  store.instances = [
    { id: 'inst_a', label: '#1', modelId: 'mdl_vp', transform: makeTransform(100), visible: true },
    { id: 'inst_b', label: '#2', modelId: 'mdl_vp', transform: makeTransform(160), visible: true },
  ]
  store.onPreviewMeshLoaded(
    new Float32Array([-10, -10, -10, 10, -10, -10, 10, 10, 10]),
    store.loadRevision,
  )
  store.selectedInstanceId = 'inst_a'
  store.selectedInstanceIds = ['inst_a']
  const host = new HostNode('root')
  const app = renderer.createApp(Viewport3D).use(pinia)
  app.mount(host)
  return { pinia, store, host, app }
}

function getSceneManagerMock(): SceneManagerMock {
  return (SceneManager as unknown as { last: SceneManagerMock | null }).last!
}

function projectWorldToClient(camera: THREE.Camera, x: number, y: number, z: number) {
  const ndc = new THREE.Vector3(x, y, z).project(camera)
  return {
    clientX: ((ndc.x + 1) / 2) * 800,
    clientY: ((-ndc.y + 1) / 2) * 600,
  }
}

function dispatchRightClick(
  dom: EventTarget,
  windowTarget: EventTarget,
  clientX: number,
  clientY: number,
  options: { downX?: number; downY?: number; pointerId?: number } = {},
) {
  const pointerId = options.pointerId ?? 1
  dom.dispatchEvent(
    Object.assign(new Event('pointerdown', { cancelable: true }), {
      button: 2,
      clientX: options.downX ?? clientX,
      clientY: options.downY ?? clientY,
      pointerId,
    }),
  )
  windowTarget.dispatchEvent(
    Object.assign(new Event('pointerup', { cancelable: true }), {
      button: 2,
      clientX,
      clientY,
      pointerId,
    }),
  )
}

function findMenu(host: HostNode): HostNode | undefined {
  return [...host.nodes()].find((node) => node.props.role === 'menu')
}

function findMenuItem(host: HostNode, action: string): HostNode | undefined {
  return [...host.nodes()].find((node) => node.props['data-action'] === action)
}

function hostText(host: HostNode): string {
  return [...host.nodes()]
    .map((node) => node.text)
    .join('')
}

it('intercepts native canvas contextmenu and opens the model menu on a short right click', async () => {
  const { store, host, app } = setupViewportContext()
  try {
    await nextTick()
    store.setGizmoMode('translate')
    await nextTick()
    const sceneMgr = getSceneManagerMock()
    const dom = sceneMgr.renderer.domElement
    const windowTarget = window as unknown as EventTarget
    const center = projectWorldToClient(sceneMgr.camera, 100, 100, 0)

    const native = new Event('contextmenu', { cancelable: true })
    dom.dispatchEvent(native)
    expect(native.defaultPrevented).toBe(true)

    dispatchRightClick(dom, windowTarget, center.clientX + 10, center.clientY + 4, {
      downX: center.clientX,
      downY: center.clientY,
    })
    await nextTick()
    expect(findMenu(host)).toBeUndefined()

    dispatchRightClick(dom, windowTarget, center.clientX + 4, center.clientY, {
      downX: center.clientX,
      downY: center.clientY,
    })
    await nextTick()
    expect(findMenu(host)).toBeDefined()

    windowTarget.dispatchEvent(new Event('wheel'))
    await nextTick()
    expect(findMenu(host)).toBeUndefined()

    dispatchRightClick(dom, windowTarget, 5, 5)
    await nextTick()
    expect(findMenu(host)).toBeUndefined()
  } finally {
    app.unmount()
  }
})

it('does not open the model menu while slicing, in clip preview, or in measure mode', async () => {
  const { store, host, app } = setupViewportContext()
  try {
    await nextTick()
    store.setGizmoMode('translate')
    await nextTick()
    const sceneMgr = getSceneManagerMock()
    const dom = sceneMgr.renderer.domElement
    const windowTarget = window as unknown as EventTarget
    const center = projectWorldToClient(sceneMgr.camera, 100, 100, 0)

    store.sliceJob = { ...completedJob, status: 'running', progress: 0.4 }
    await nextTick()
    dispatchRightClick(dom, windowTarget, center.clientX, center.clientY)
    await nextTick()
    expect(findMenu(host)).toBeUndefined()

    store.sliceJob = completedJob
    store.clipPreviewEnabled = true
    await nextTick()
    dispatchRightClick(dom, windowTarget, center.clientX, center.clientY)
    await nextTick()
    expect(findMenu(host)).toBeUndefined()

    store.clipPreviewEnabled = false
    await nextTick()
    const measureButton = [...host.nodes()].find(
      (node) => node.props['aria-label'] === '点到点测量',
    )!
    measureButton.dispatch('onClick', new Event('click'))
    await nextTick()
    dispatchRightClick(dom, windowTarget, center.clientX, center.clientY)
    await nextTick()
    expect(findMenu(host)).toBeUndefined()
  } finally {
    app.unmount()
  }
})

it('links right-click selection and exposes group menu props', async () => {
  const { store, host, app } = setupViewportContext()
  try {
    await nextTick()
    store.setGizmoMode('translate')
    await nextTick()
    const sceneMgr = getSceneManagerMock()
    const dom = sceneMgr.renderer.domElement
    const windowTarget = window as unknown as EventTarget
    const extraPoint = projectWorldToClient(sceneMgr.camera, 160, 100, 0)

    dispatchRightClick(dom, windowTarget, extraPoint.clientX, extraPoint.clientY)
    await nextTick()
    expect(store.selectedInstanceIds).toEqual(['inst_b'])
    expect(store.selectedInstanceId).toBe('inst_b')
    expect(hostText(host)).toContain('复制 +1')
    expect(findMenuItem(host, 'lay_on_face')?.props.disabled).toBeFalsy()
    expect(findMenuItem(host, 'delete')?.props.disabled).toBeFalsy()

    windowTarget.dispatchEvent(new Event('wheel'))
    await nextTick()
    expect(findMenu(host)).toBeUndefined()

    store.selectInstance('inst_a')
    store.toggleSelectInstance('inst_b')
    await nextTick()
    const primaryPoint = projectWorldToClient(sceneMgr.camera, 100, 100, 0)
    dispatchRightClick(dom, windowTarget, primaryPoint.clientX, primaryPoint.clientY)
    await nextTick()
    expect(store.selectedInstanceIds).toEqual(['inst_a', 'inst_b'])
    expect(hostText(host)).toContain('复制选中组')
    expect(hostText(host)).toContain('隐藏选中模型')
    expect(findMenuItem(host, 'lay_on_face')?.props.disabled).toBe(true)
    expect(findMenuItem(host, 'delete')?.props.disabled).toBe(true)
  } finally {
    app.unmount()
  }
})

it('closes the model menu on outside pointerdown, Escape, and blocked state changes', async () => {
  const { store, host, app } = setupViewportContext()
  try {
    await nextTick()
    store.setGizmoMode('translate')
    await nextTick()
    const sceneMgr = getSceneManagerMock()
    const dom = sceneMgr.renderer.domElement
    const windowTarget = window as unknown as EventTarget
    const center = projectWorldToClient(sceneMgr.camera, 100, 100, 0)

    const openMenu = async () => {
      dispatchRightClick(dom, windowTarget, center.clientX, center.clientY)
      await nextTick()
      expect(findMenu(host)).toBeDefined()
    }

    await openMenu()
    windowTarget.dispatchEvent(new Event('pointerdown'))
    await nextTick()
    expect(findMenu(host)).toBeUndefined()

    await openMenu()
    windowTarget.dispatchEvent(
      Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' }),
    )
    await nextTick()
    expect(findMenu(host)).toBeUndefined()

    await openMenu()
    store.sliceJob = { ...completedJob, status: 'running', progress: 0.2 }
    await nextTick()
    expect(findMenu(host)).toBeUndefined()

    store.sliceJob = completedJob
    await nextTick()
    await openMenu()
    store.clipPreviewEnabled = true
    await nextTick()
    expect(findMenu(host)).toBeUndefined()
  } finally {
    app.unmount()
  }
})

it('dispatches all nine model context menu actions', async () => {
  const { store, host, app } = setupViewportContext()
  try {
    await nextTick()
    store.setGizmoMode('translate')
    await nextTick()
    const sceneMgr = getSceneManagerMock()
    const dom = sceneMgr.renderer.domElement
    const windowTarget = window as unknown as EventTarget
    const center = projectWorldToClient(sceneMgr.camera, 100, 100, 0)

    const spies = {
      centerXY: vi.spyOn(store, 'centerXY').mockImplementation(() => {}),
      dropToBed: vi.spyOn(store, 'dropToBed').mockImplementation(() => {}),
      toggleLayOnFace: vi.spyOn(store, 'toggleLayOnFace').mockImplementation(() => {}),
      resetTransform: vi.spyOn(store, 'resetTransform').mockImplementation(() => {}),
      setGizmoMode: vi.spyOn(store, 'setGizmoMode').mockImplementation(() => {}),
      cloneSelectedInstance: vi
        .spyOn(store, 'cloneSelectedInstance')
        .mockImplementation(() => {}),
      hideSelectedInstances: vi
        .spyOn(store, 'hideSelectedInstances')
        .mockImplementation(() => {}),
      removeSelectedInstances: vi
        .spyOn(store, 'removeSelectedInstances')
        .mockImplementation(() => {}),
    }

    const cases: Array<[string, keyof typeof spies, string?]> = [
      ['center', 'centerXY'],
      ['drop_to_bed', 'dropToBed'],
      ['lay_on_face', 'toggleLayOnFace'],
      ['reset_transform', 'resetTransform'],
      ['mode_translate', 'setGizmoMode', 'translate'],
      ['mode_rotate', 'setGizmoMode', 'rotate'],
      ['clone', 'cloneSelectedInstance'],
      ['hide', 'hideSelectedInstances'],
      ['delete', 'removeSelectedInstances'],
    ]

    for (const [action, spyName, arg] of cases) {
      dispatchRightClick(dom, windowTarget, center.clientX, center.clientY)
      await nextTick()
      const item = findMenuItem(host, action)
      expect(item, action).toBeDefined()
      item!.dispatch('onClick', new Event('click'))
      await nextTick()
      expect(spies[spyName], action).toHaveBeenCalled()
      if (arg) expect(spies[spyName], action).toHaveBeenCalledWith(arg)
      expect(findMenu(host), action).toBeUndefined()
      spies[spyName].mockClear()
    }
  } finally {
    app.unmount()
  }
})

it('passes group props and dispatches group/ungroup from the model context menu', async () => {
  const { store, host, app } = setupViewportContext()
  try {
    await nextTick()
    store.setGizmoMode('translate')
    await nextTick()
    const sceneMgr = getSceneManagerMock()
    const dom = sceneMgr.renderer.domElement
    const windowTarget = window as unknown as EventTarget
    const primaryPoint = projectWorldToClient(sceneMgr.camera, 100, 100, 0)

    // Single selection: both group and ungroup are disabled
    dispatchRightClick(dom, windowTarget, primaryPoint.clientX, primaryPoint.clientY)
    await nextTick()
    expect(findMenuItem(host, 'group')?.props.disabled).toBe(true)
    expect(findMenuItem(host, 'ungroup')?.props.disabled).toBe(true)
    windowTarget.dispatchEvent(new Event('wheel'))
    await nextTick()
    expect(findMenu(host)).toBeUndefined()

    // Two ungrouped models selected: group enabled, ungroup disabled
    store.selectInstance('inst_a')
    store.toggleSelectInstance('inst_b')
    await nextTick()
    dispatchRightClick(dom, windowTarget, primaryPoint.clientX, primaryPoint.clientY)
    await nextTick()
    expect(findMenuItem(host, 'group')?.props.disabled).toBe(false)
    expect(findMenuItem(host, 'ungroup')?.props.disabled).toBe(true)

    const groupSpy = vi.spyOn(store, 'groupSelectedInstances')
    findMenuItem(host, 'group')!.dispatch('onClick', new Event('click'))
    await nextTick()
    expect(groupSpy).toHaveBeenCalledTimes(1)
    const gid = store.instances[0].groupId
    expect(gid).toBeTruthy()
    expect(store.instances[1].groupId).toBe(gid)
    expect(findMenu(host)).toBeUndefined()
    groupSpy.mockRestore()

    // Grouped selection: group disabled, ungroup enabled and dispatchable
    dispatchRightClick(dom, windowTarget, primaryPoint.clientX, primaryPoint.clientY)
    await nextTick()
    expect(findMenuItem(host, 'group')?.props.disabled).toBe(true)
    expect(findMenuItem(host, 'ungroup')?.props.disabled).toBe(false)

    const ungroupSpy = vi.spyOn(store, 'ungroupSelectedInstances')
    findMenuItem(host, 'ungroup')!.dispatch('onClick', new Event('click'))
    await nextTick()
    expect(ungroupSpy).toHaveBeenCalledTimes(1)
    expect(store.instances.every((inst) => !inst.groupId)).toBe(true)
    expect(findMenu(host)).toBeUndefined()
    ungroupSpy.mockRestore()
  } finally {
    app.unmount()
  }
})

it('toggles HUD group and ungroup buttons with selection and slicing state', async () => {
  const { store, host, app } = setupViewportContext()
  try {
    await nextTick()
    const findButton = (label: string) =>
      [...host.nodes()].find((node) => node.props['aria-label'] === label)
    const groupBtn = () => findButton('组合')!
    const ungroupBtn = () => findButton('拆分')!

    expect(groupBtn()).toBeDefined()
    expect(ungroupBtn()).toBeDefined()
    expect(groupBtn().props.disabled).toBe(true)
    expect(ungroupBtn().props.disabled).toBe(true)

    store.toggleSelectInstance('inst_b')
    await nextTick()
    expect(groupBtn().props.disabled).toBe(false)
    expect(ungroupBtn().props.disabled).toBe(true)

    groupBtn().dispatch('onClick', new Event('click'))
    await nextTick()
    const gid = store.instances[0].groupId
    expect(gid).toBeTruthy()
    expect(store.instances[1].groupId).toBe(gid)
    expect(groupBtn().props.disabled).toBe(true)
    expect(ungroupBtn().props.disabled).toBe(false)

    ungroupBtn().dispatch('onClick', new Event('click'))
    await nextTick()
    expect(store.instances.every((inst) => !inst.groupId)).toBe(true)
    expect(groupBtn().props.disabled).toBe(false)
    expect(ungroupBtn().props.disabled).toBe(true)

    store.sliceJob = { ...completedJob, status: 'running', progress: 0.2 }
    await nextTick()
    expect(groupBtn().props.disabled).toBe(true)
    expect(ungroupBtn().props.disabled).toBe(true)
  } finally {
    app.unmount()
  }
})

it('handles Ctrl/Cmd+G and Ctrl+Shift+G group shortcuts without hijacking plain G', async () => {
  const { store, app } = setupViewportContext()
  try {
    await nextTick()
    const windowTarget = window as unknown as EventTarget
    const dispatchKey = (key: string, extra: Record<string, boolean> = {}) => {
      const event = Object.assign(new Event('keydown', { cancelable: true }), {
        key,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        ...extra,
      })
      windowTarget.dispatchEvent(event)
      return event
    }

    // Plain G still switches to translate mode
    dispatchKey('g')
    expect(store.gizmoMode).toBe('translate')
    store.setGizmoMode('view')

    // Ctrl+G with a single selection is intercepted but does not group
    const singleGroup = dispatchKey('g', { ctrlKey: true })
    expect(singleGroup.defaultPrevented).toBe(true)
    await nextTick()
    expect(store.instances.every((inst) => !inst.groupId)).toBe(true)
    expect(store.gizmoMode).toBe('view')

    // Ctrl+G groups the multi-selection without triggering translate mode
    store.toggleSelectInstance('inst_b')
    const groupEvent = dispatchKey('g', { ctrlKey: true })
    expect(groupEvent.defaultPrevented).toBe(true)
    await nextTick()
    const gid = store.instances[0].groupId
    expect(gid).toBeTruthy()
    expect(store.instances[1].groupId).toBe(gid)
    expect(store.gizmoMode).toBe('view')

    // Plain G still works while a group exists
    dispatchKey('g')
    expect(store.gizmoMode).toBe('translate')
    expect(store.instances[0].groupId).toBe(gid)
    store.setGizmoMode('view')

    // Ctrl+Shift+G ungroups
    const ungroupEvent = dispatchKey('g', { ctrlKey: true, shiftKey: true })
    expect(ungroupEvent.defaultPrevented).toBe(true)
    await nextTick()
    expect(store.instances.every((inst) => !inst.groupId)).toBe(true)
    expect(store.gizmoMode).toBe('view')

    // Cmd (meta) variants work too
    dispatchKey('g', { metaKey: true })
    await nextTick()
    expect(store.instances[0].groupId).toBeTruthy()
    dispatchKey('g', { metaKey: true, shiftKey: true })
    await nextTick()
    expect(store.instances.every((inst) => !inst.groupId)).toBe(true)

    // While slicing, Ctrl+G is intercepted but ignored
    store.sliceJob = { ...completedJob, status: 'running', progress: 0.2 }
    const slicingGroup = dispatchKey('g', { ctrlKey: true })
    expect(slicingGroup.defaultPrevented).toBe(true)
    await nextTick()
    expect(store.instances.every((inst) => !inst.groupId)).toBe(true)
  } finally {
    app.unmount()
  }
})

it('syncs extra selected instance meshes in real time during multi-select dial rotation', async () => {
  const { store, app } = setupViewportContext()
  try {
    await nextTick()
    store.selectInstance('inst_a')
    store.toggleSelectInstance('inst_b')
    store.setGizmoMode('rotate')
    await nextTick()
    expect(store.selectedInstanceIds).toEqual(['inst_a', 'inst_b'])
    expect(store.selectedInstanceId).toBe('inst_b')

    const sceneMgr = getSceneManagerMock()
    const dom = sceneMgr.renderer.domElement
    const windowTarget = window as unknown as EventTarget
    const rig = (ModelRig as unknown as {
      instances: Array<{ getExtraInstancesRoot: () => THREE.Group }>
    }).instances.at(-1)!
    const extraRoot = rig.getExtraInstancesRoot()
    expect(extraRoot.children).toHaveLength(1)

    const start = projectWorldToClient(sceneMgr.camera, 157, 100, 0.06)
    const end = projectWorldToClient(sceneMgr.camera, 130, 127, 0.06)

    dom.dispatchEvent(
      Object.assign(new Event('pointerdown', { cancelable: true }), {
        button: 0,
        clientX: start.clientX,
        clientY: start.clientY,
        pointerId: 9,
      }),
    )
    windowTarget.dispatchEvent(
      Object.assign(new Event('pointermove', { cancelable: true }), {
        button: 0,
        clientX: end.clientX,
        clientY: end.clientY,
        pointerId: 9,
      }),
    )
    await nextTick()

    const extra = store.instances.find((inst) => inst.id === 'inst_a')!
    expect(extra.transform.position_mm.x).toBeCloseTo(130, 2)
    expect(extra.transform.position_mm.y).toBeCloseTo(70, 2)
    expect(extra.transform.rotation_deg.z).toBeCloseTo(90, 1)

    const extraWorld = extraRoot.children[0]
    expect(extraWorld.position.x).toBeCloseTo(130, 2)
    expect(extraWorld.position.y).toBeCloseTo(70, 2)
    const extraMesh = extraWorld.children[0]
    expect(THREE.MathUtils.radToDeg(extraMesh.rotation.z)).toBeCloseTo(90, 1)

    windowTarget.dispatchEvent(
      Object.assign(new Event('pointerup', { cancelable: true }), {
        button: 0,
        clientX: end.clientX,
        clientY: end.clientY,
        pointerId: 9,
      }),
    )
    await nextTick()
    expect(store.instances.find((inst) => inst.id === 'inst_a')!.transform.position_mm.z).toBeCloseTo(
      10,
      2,
    )
    expect(extraRoot.children[0].position.z).toBeCloseTo(10, 2)
  } finally {
    app.unmount()
  }
})

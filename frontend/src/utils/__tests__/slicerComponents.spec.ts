import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createRenderer, nextTick } from 'vue'
import App from '../../App.vue'
import CommitNumberInput from '../../components/CommitNumberInput.vue'
import LayerSlider from '../../components/LayerSlider.vue'
import SliceViewer2D from '../../components/SliceViewer2D.vue'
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
      transformControls = new EventTarget()
      rebuildBuildChamber = vi.fn()
      setCameraView = vi.fn()
      setActive = vi.fn()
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

it('exposes the same one-based layer number as the jump input and zeros before the job is ready', async () => {
  const pinia = createPinia()
  const store = useSlicerStore(pinia)
  store.sliceJob = { ...completedJob, status: 'running', progress: 0, completed_layers: 0 }
  const host = new HostNode('root')
  const app = renderer.createApp(LayerSlider).use(pinia)
  app.mount(host)
  try {
    const slider = [...host.nodes()].find((node) => node.props.role === 'slider')!
    const jumpInput = [...host.nodes()].find((node) => node.props['aria-label'] === '层号跳转')!
    const expectLayer = (min: number, max: number, now: number) => {
      expect(slider.props).toMatchObject({ 'aria-valuemin': min, 'aria-valuemax': max, 'aria-valuenow': now })
      expect(jumpInput.props.value).toBe(String(now))
    }
    expectLayer(0, 0, 0)

    store.sliceJob = completedJob
    await nextTick()
    expectLayer(1, 3, 1)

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

it('keeps canvas info and the expanded Swath controls in the shared top HUD', async () => {
  const pinia = createPinia()
  useSlicerStore(pinia).sliceJob = completedJob
  const host = new HostNode('root')
  const app = renderer.createApp(SliceViewer2D).use(pinia)
  app.mount(host)
  try {
    const hud = [...host.nodes()].find((node) => node.props.class === 'hud-top')!
    const tools = hud.children.find((node) => node.props.class === 'hud-right')!
    expect(hud.children.some((node) => node.props.class === 'hud-left mono')).toBe(true)
    const swath = tools.children[1].children.filter((node) => node.tag === 'button')[1]
    swath.dispatch('onClick', new Event('click'))
    await nextTick()
    const nozzle = [...host.nodes()].find((node) => node.props['aria-label'] === 'Swath 喷嘴数')
    expect(nozzle?.props.value).toBe('128')
    expect([...tools.nodes()]).toContain(nozzle)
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

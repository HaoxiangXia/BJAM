import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createRenderer, nextTick } from 'vue'
import App from '../../App.vue'
import { useSlicerStore } from '../../stores/slicerStore'

const tauriMocks = vi.hoisted(() => ({
  dragHandlerRef: {
    current: null as
      | ((payload: { type: string; paths?: string[] }) => void)
      | null,
  },
  unlistenDrag: vi.fn(),
  windowApi: {
    show: vi.fn(async () => {}),
  },
}))

vi.mock('../../utils/tauriRuntime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/tauriRuntime')>()
  return {
    ...actual,
    isTauriRuntime: () => true,
    showCurrentWindow: tauriMocks.windowApi.show,
    onCurrentWebviewDragDrop: async (
      handler: (payload: { type: string; paths?: string[] }) => void,
    ) => {
      tauriMocks.dragHandlerRef.current = handler
      return tauriMocks.unlistenDrag
    },
  }
})

vi.mock('../../components/ParamPanel.vue', () => ({ default: { render: () => null } }))
vi.mock('../../components/TopBar.vue', () => ({ default: { render: () => null } }))
vi.mock('../../components/Viewport3D.vue', () => ({ default: { render: () => null } }))
vi.mock('../../components/LayerSlider.vue', () => ({ default: { render: () => null } }))
vi.mock('../../components/StatusBar.vue', () => ({ default: { render: () => null } }))
vi.mock('../../components/ui/UiShowcase.vue', () => ({ default: { render: () => null } }))

class HostNode {
  readonly children: HostNode[] = []
  readonly props: Record<string, unknown> = {}
  parent: HostNode | null = null

  constructor(readonly tag: string) {}

  *nodes(): Iterable<HostNode> {
    yield this
    for (const child of this.children) yield* child.nodes()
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
  patchProp: (node, key, _previous, value) => {
    node.props[key] = value
  },
  insert: insertNode,
  insertStaticContent: (_content, parent, anchor) => {
    const node = new HostNode('#static')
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

async function flushPromises() {
  for (let index = 0; index < 6; index += 1) {
    await Promise.resolve()
  }
  await nextTick()
}

function fileDragEvent(type: string) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', {
    value: { types: ['Files'], files: [{ name: 'part.step' }] },
  })
  return event
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  tauriMocks.dragHandlerRef.current = null
  const windowTarget = Object.assign(new EventTarget(), {
    __TAURI_INTERNALS__: {},
    location: { search: '' },
  })
  vi.stubGlobal('window', windowTarget)
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 1
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('keeps the Tauri drag overlay visible across enter -> leave -> over and clears it on drop/blur', async () => {
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useSlicerStore()
  vi.spyOn(store, 'checkHealth').mockResolvedValue()
  const upload = vi.spyOn(store, 'handleModelUpload').mockResolvedValue()
  const openPath = vi.spyOn(store, 'handleOpenLocalPath').mockResolvedValue()

  const host = new HostNode('root')
  const app = renderer.createApp(App).use(pinia)
  app.mount(host)
  try {
    await flushPromises()
    expect(tauriMocks.dragHandlerRef.current).toBeTypeOf('function')
    const dragHandler = tauriMocks.dragHandlerRef.current!

    dragHandler({ type: 'enter' })
    expect(store.externalDragOver).toBe(true)

    dragHandler({ type: 'leave' })
    vi.advanceTimersByTime(100)
    expect(store.externalDragOver).toBe(true)

    dragHandler({ type: 'over' })
    vi.advanceTimersByTime(200)
    expect(store.externalDragOver).toBe(true)

    dragHandler({ type: 'leave' })
    vi.advanceTimersByTime(149)
    expect(store.externalDragOver).toBe(true)
    vi.advanceTimersByTime(1)
    expect(store.externalDragOver).toBe(false)

    const windowTarget = window as unknown as EventTarget
    const domDragOver = fileDragEvent('dragover')
    windowTarget.dispatchEvent(domDragOver)
    expect(domDragOver.defaultPrevented).toBe(true)
    expect(store.externalDragOver).toBe(true)

    windowTarget.dispatchEvent(fileDragEvent('drop'))
    expect(upload).not.toHaveBeenCalled()

    dragHandler({ type: 'drop', paths: ['C:\\models\\part.step'] })
    expect(store.externalDragOver).toBe(false)
    expect(openPath).toHaveBeenCalledWith('C:\\models\\part.step')

    dragHandler({ type: 'enter' })
    windowTarget.dispatchEvent(new Event('blur'))
    expect(store.externalDragOver).toBe(false)
  } finally {
    app.unmount()
  }

  await flushPromises()
  expect(tauriMocks.unlistenDrag).toHaveBeenCalledOnce()
})

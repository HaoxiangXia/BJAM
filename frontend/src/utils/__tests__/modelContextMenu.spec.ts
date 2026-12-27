import { compileScript, parse } from '@vue/compiler-sfc'
import { transformSync } from 'esbuild'
import * as Vue from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ModelContextMenuSource from '../../components/ModelContextMenu.vue?raw'
import type { ModelContextMenuAction } from '../../components/ModelContextMenu.vue'

const { createRenderer, nextTick } = Vue

function loadModelContextMenu() {
  const { descriptor, errors } = parse(ModelContextMenuSource, {
    filename: 'ModelContextMenu.vue',
  })
  if (errors.length > 0) throw errors[0]

  const compiled = compileScript(descriptor, {
    id: 'model-context-menu-test',
    inlineTemplate: true,
  })
  const code = transformSync(compiled.content, {
    loader: 'ts',
    format: 'cjs',
    target: 'es2020',
  }).code
  const moduleRecord = { exports: {} as { default?: unknown } }
  const requireModule = (id: string) => {
    if (id === 'vue') return Vue
    throw new Error(`Unexpected runtime import: ${id}`)
  }

  new Function('require', 'module', 'exports', code)(
    requireModule,
    moduleRecord,
    moduleRecord.exports,
  )
  return moduleRecord.exports.default
}

const ModelContextMenu = loadModelContextMenu()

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

function mount(props: Record<string, unknown> = {}) {
  const host = new HostNode('root')
  const app = renderer.createApp(ModelContextMenu as never, {
    visible: true,
    x: 24,
    y: 24,
    selectedCount: 1,
    canLayOnFace: true,
    canDelete: true,
    ...props,
  })
  app.mount(host)
  return { host, app }
}

function nodesOf(host: HostNode): HostNode[] {
  return [...host.nodes()]
}

function textOf(host: HostNode): string {
  return nodesOf(host)
    .map((node) => node.text)
    .join('')
}

function hasClass(node: HostNode, className: string): boolean {
  return String(node.props.class ?? '')
    .split(/\s+/)
    .includes(className)
}

function menuNode(host: HostNode): HostNode | undefined {
  return nodesOf(host).find((node) => node.props.role === 'menu')
}

function menuItems(host: HostNode): HostNode[] {
  return nodesOf(host).filter((node) => node.props.role === 'menuitem')
}

function menuItemByAction(host: HostNode, action: ModelContextMenuAction): HostNode {
  return menuItems(host).find((node) => node.props['data-action'] === action)!
}

beforeEach(() => {
  vi.stubGlobal('window', new EventTarget())
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('ModelContextMenu', () => {
  it('renders only while visible and exposes accessible menu semantics', () => {
    const hidden = mount({ visible: false })
    try {
      expect(menuNode(hidden.host)).toBeUndefined()
      expect(menuItems(hidden.host)).toHaveLength(0)
    } finally {
      hidden.app.unmount()
    }

    const shown = mount({ visible: true })
    try {
      const menu = menuNode(shown.host)
      expect(menu).toBeDefined()
      expect(menu?.props['aria-label']).toBe('模型操作')
      expect(menu?.props.tabindex).toBe('-1')
    } finally {
      shown.app.unmount()
    }
  })

  it('renders all four groups with eleven ordered menu items and shortcuts', () => {
    const { host, app } = mount({ selectedCount: 1, activeTool: 'translate' })
    try {
      const items = menuItems(host)
      expect(items.map((node) => node.props['data-action'])).toEqual([
        'center',
        'drop_to_bed',
        'lay_on_face',
        'reset_transform',
        'mode_translate',
        'mode_rotate',
        'group',
        'ungroup',
        'clone',
        'hide',
        'delete',
      ])
      expect(
        nodesOf(host)
          .filter((node) => hasClass(node, 'menu-label'))
          .map(textOf),
      ).toEqual([
        '居中',
        '贴底',
        '选择底面',
        '重置变换',
        '移动',
        '旋转',
        '组合',
        '拆分',
        '复制 +1',
        '隐藏模型',
        '删除',
      ])
      expect(
        nodesOf(host)
          .filter((node) => hasClass(node, 'menu-shortcut'))
          .map(textOf),
      ).toEqual(['F', 'G', 'R', 'Ctrl+G', 'Ctrl+Shift+G', 'Del'])
      expect(
        nodesOf(host).filter((node) => node.props.role === 'separator'),
      ).toHaveLength(3)
      expect(hasClass(menuItemByAction(host, 'mode_translate'), 'active')).toBe(true)
      expect(hasClass(menuItemByAction(host, 'mode_rotate'), 'active')).toBe(false)
    } finally {
      app.unmount()
    }
  })

  it('disables group and ungroup by default with titles and blocks their clicks', () => {
    const onAction = vi.fn()
    const onClose = vi.fn()
    const { host, app } = mount({ selectedCount: 2, onAction, onClose })
    try {
      const groupItem = menuItemByAction(host, 'group')
      const ungroupItem = menuItemByAction(host, 'ungroup')

      expect(groupItem.props.disabled).toBe(true)
      expect(groupItem.props['aria-disabled']).toBe('true')
      expect(groupItem.props.title).toBe('请先选择 2 个及以上未同组模型')
      expect(ungroupItem.props.disabled).toBe(true)
      expect(ungroupItem.props['aria-disabled']).toBe('true')
      expect(ungroupItem.props.title).toBe('当前选中项未包含组合')

      groupItem.dispatch('onClick', new Event('click'))
      ungroupItem.dispatch('onClick', new Event('click'))
      expect(onAction).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
    } finally {
      app.unmount()
    }
  })

  it('enables group and ungroup when allowed and emits action then close', () => {
    const onAction = vi.fn()
    const onClose = vi.fn()
    const { host, app } = mount({
      selectedCount: 2,
      canGroup: true,
      canUngroup: true,
      onAction,
      onClose,
    })
    try {
      const groupItem = menuItemByAction(host, 'group')
      const ungroupItem = menuItemByAction(host, 'ungroup')

      expect(groupItem.props.disabled).toBe(false)
      expect(groupItem.props.title).toBeUndefined()
      expect(ungroupItem.props.disabled).toBe(false)
      expect(ungroupItem.props.title).toBeUndefined()

      groupItem.dispatch('onClick', new Event('click'))
      expect(onAction).toHaveBeenLastCalledWith('group')
      expect(onClose).toHaveBeenCalledTimes(1)

      ungroupItem.dispatch('onClick', new Event('click'))
      expect(onAction).toHaveBeenLastCalledWith('ungroup')
      expect(onClose).toHaveBeenCalledTimes(2)
    } finally {
      app.unmount()
    }
  })

  it('switches instance action copy between single and multi selection', () => {
    const single = mount({ selectedCount: 1 })
    try {
      expect(textOf(menuItemByAction(single.host, 'clone'))).toContain('复制 +1')
      expect(textOf(menuItemByAction(single.host, 'hide'))).toContain('隐藏模型')
    } finally {
      single.app.unmount()
    }

    const multi = mount({ selectedCount: 3 })
    try {
      expect(textOf(menuItemByAction(multi.host, 'clone'))).toContain('复制选中组')
      expect(textOf(menuItemByAction(multi.host, 'hide'))).toContain('隐藏选中模型')
    } finally {
      multi.app.unmount()
    }
  })

  it('disables lay-on-face and delete with titles and blocks their clicks', () => {
    const onAction = vi.fn()
    const onClose = vi.fn()
    const { host, app } = mount({
      selectedCount: 3,
      canLayOnFace: false,
      canDelete: false,
      onAction,
      onClose,
    })
    try {
      const layOnFace = menuItemByAction(host, 'lay_on_face')
      const deleteItem = menuItemByAction(host, 'delete')

      expect(layOnFace.props.disabled).toBe(true)
      expect(layOnFace.props['aria-disabled']).toBe('true')
      expect(layOnFace.props.title).toBe('多选时不可用')
      expect(deleteItem.props.disabled).toBe(true)
      expect(deleteItem.props['aria-disabled']).toBe('true')
      expect(deleteItem.props.title).toBe('盘面至少保留 1 个模型')

      layOnFace.dispatch('onClick', new Event('click'))
      deleteItem.dispatch('onClick', new Event('click'))
      expect(onAction).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
    } finally {
      app.unmount()
    }
  })

  it('emits action then close for every enabled item and prevents native contextmenu', () => {
    const onAction = vi.fn()
    const onClose = vi.fn()
    const { host, app } = mount({
      selectedCount: 2,
      canLayOnFace: true,
      canDelete: true,
      canGroup: true,
      canUngroup: true,
      onAction,
      onClose,
    })
    try {
      const actions: ModelContextMenuAction[] = [
        'center',
        'drop_to_bed',
        'lay_on_face',
        'reset_transform',
        'mode_translate',
        'mode_rotate',
        'group',
        'ungroup',
        'clone',
        'hide',
        'delete',
      ]
      for (const action of actions) {
        menuItemByAction(host, action).dispatch('onClick', new Event('click'))
        expect(onAction).toHaveBeenLastCalledWith(action)
      }
      expect(onAction).toHaveBeenCalledTimes(actions.length)
      expect(onClose).toHaveBeenCalledTimes(actions.length)

      const contextMenuEvent = Object.assign(
        new Event('contextmenu', { cancelable: true }),
        { preventDefault: vi.fn(), stopPropagation: vi.fn() },
      )
      menuNode(host)?.dispatch('onContextmenu', contextMenuEvent)
      expect(contextMenuEvent.preventDefault).toHaveBeenCalledTimes(1)
      expect(contextMenuEvent.stopPropagation).toHaveBeenCalledTimes(1)
    } finally {
      app.unmount()
    }
  })

  it('closes on Escape only while visible', async () => {
    const hiddenClose = vi.fn()
    const hidden = mount({ visible: false, onClose: hiddenClose })
    try {
      window.dispatchEvent(
        Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' }),
      )
      expect(hiddenClose).not.toHaveBeenCalled()
    } finally {
      hidden.app.unmount()
    }

    const onClose = vi.fn()
    const { app } = mount({ visible: true, onClose })
    try {
      const event = Object.assign(
        new Event('keydown', { cancelable: true }),
        {
          key: 'Escape',
          preventDefault: vi.fn(),
          stopPropagation: vi.fn(),
        },
      )
      window.dispatchEvent(event)
      await nextTick()
      expect(onClose).toHaveBeenCalledTimes(1)
      expect(event.preventDefault).toHaveBeenCalledTimes(1)
      expect(event.stopPropagation).toHaveBeenCalledTimes(1)
    } finally {
      app.unmount()
    }
  })

  it('clamps the menu inside container bounds', () => {
    const clamped = mount({
      x: 280,
      y: 380,
      containerWidth: 300,
      containerHeight: 400,
    })
    try {
      const menu = menuNode(clamped.host)!
      expect(menu.style.left).toBe('80px')
      expect(menu.style.top).toBe('47px')
    } finally {
      clamped.app.unmount()
    }

    const lowerBound = mount({
      x: -20,
      y: -12,
      containerWidth: 300,
      containerHeight: 400,
    })
    try {
      const menu = menuNode(lowerBound.host)!
      expect(menu.style.left).toBe('8px')
      expect(menu.style.top).toBe('8px')
    } finally {
      lowerBound.app.unmount()
    }

    const inBounds = mount({
      x: 40,
      y: 30,
      containerWidth: 300,
      containerHeight: 400,
    })
    try {
      const menu = menuNode(inBounds.host)!
      expect(menu.style.left).toBe('40px')
      expect(menu.style.top).toBe('30px')
    } finally {
      inBounds.app.unmount()
    }
  })
})

import { createRenderer, h, nextTick } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import {
  UiButton,
  UiJoinedAxisInput,
  UiNumberInput,
  UiSection,
  UiSegmented,
  UiTelemetryStrip,
} from '../../components/ui'
import type { UiAxisField } from '../../components/ui'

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

function mount(component: unknown, props: Record<string, unknown> = {}) {
  const host = new HostNode('root')
  const app = renderer.createApp(component as never, props)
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

function inputByLabel(host: HostNode, label: string): HostNode {
  return nodesOf(host).find(
    (node) => node.tag === 'input' && node.props['aria-label'] === label,
  )!
}

describe('UI foundation atoms', () => {
  it('UiSection toggles without animation and respects collapsible', async () => {
    const { host, app } = mount(UiSection, { title: '模型变换' })
    try {
      const header = nodesOf(host).find((node) => node.tag === 'button')!
      const content = nodesOf(host).find((node) => node.props.class === 'ui-section-content')!
      expect(textOf(host)).toContain('模型变换')
      expect(content.style.display).not.toBe('none')

      header.dispatch('onClick', new Event('click'))
      await nextTick()
      expect(content.style.display).toBe('none')
    } finally {
      app.unmount()
    }

    const fixed = mount(UiSection, { title: '固定分区', collapsible: false })
    try {
      const header = nodesOf(fixed.host).find((node) => node.tag === 'button')!
      expect(header.props.disabled).toBe(true)
      expect(textOf(fixed.host)).toContain('固定分区')
    } finally {
      fixed.app.unmount()
    }
  })

  it('UiJoinedAxisInput commits after blur and Enter, and cancels on Escape', async () => {
    const axes: UiAxisField[] = [
      { key: 'x', prefix: 'X', value: 0, step: 1, precision: 2 },
      { key: 'y', prefix: 'Y', value: 0, step: 1, precision: 2 },
      { key: 'z', prefix: 'Z', value: 0, step: 1, precision: 2 },
    ]
    const onCommit = vi.fn()
    const { host, app } = mount(UiJoinedAxisInput, {
      label: '位置 (mm)',
      axes,
      onCommit,
    })
    try {
      const input = inputByLabel(host, '位置 (mm) X')
      input.dispatch('onFocus', new Event('focus'))
      input.dispatch('onInput', { target: { value: '12.5' } })
      expect(onCommit).not.toHaveBeenCalled()
      input.dispatch('onBlur', new Event('blur'))
      await nextTick()
      expect(onCommit).toHaveBeenCalledWith({ key: 'x', value: 12.5 })

      onCommit.mockClear()
      input.dispatch('onFocus', new Event('focus'))
      input.dispatch('onInput', { target: { value: '8' } })
      input.dispatch('onKeydown', { key: 'Enter', preventDefault() {} })
      await nextTick()
      expect(onCommit).toHaveBeenCalledWith({ key: 'x', value: 8 })

      onCommit.mockClear()
      input.dispatch('onFocus', new Event('focus'))
      input.dispatch('onInput', { target: { value: '99' } })
      input.dispatch('onKeydown', {
        key: 'Escape',
        preventDefault() {},
        stopPropagation() {},
      })
      await nextTick()
      expect(onCommit).not.toHaveBeenCalled()
      expect(input.props.value).toBe('0.00')
    } finally {
      app.unmount()
    }
  })

  it('UiNumberInput supports draft commit, units, readonly and disabled states', async () => {
    const onCommit = vi.fn()
    const { host, app } = mount(UiNumberInput, {
      label: '层厚',
      modelValue: 100,
      unit: 'μm',
      precision: 0,
      onCommit,
    })
    try {
      const input = inputByLabel(host, '层厚')
      input.dispatch('onFocus', new Event('focus'))
      input.dispatch('onInput', { target: { value: '125' } })
      expect(onCommit).not.toHaveBeenCalled()
      input.dispatch('onBlur', new Event('blur'))
      await nextTick()
      expect(onCommit).toHaveBeenCalledWith(125)
      expect(textOf(host)).toContain('μm')
    } finally {
      app.unmount()
    }

    const readonly = mount(UiNumberInput, {
      label: '切片总数',
      modelValue: 1500,
      unit: '层',
      readonly: true,
    })
    try {
      expect(textOf(readonly.host)).toContain('1500')
      expect(textOf(readonly.host)).toContain('层')
      expect(nodesOf(readonly.host).some((node) => node.tag === 'input')).toBe(false)
    } finally {
      readonly.app.unmount()
    }

    const disabled = mount(UiNumberInput, {
      label: '禁用输入',
      modelValue: 128,
      disabled: true,
    })
    try {
      expect(inputByLabel(disabled.host, '禁用输入').props.disabled).toBe(true)
    } finally {
      disabled.app.unmount()
    }
  })

  it('UiSegmented emits selections, marks active option, and supports radio keyboard navigation', () => {
    const onUpdate = vi.fn()
    const { host, app } = mount(UiSegmented, {
      modelValue: 600,
      ariaLabel: '分辨率 (DPI)',
      options: [
        { label: '300', value: 300 },
        { label: '600', value: 600 },
        { label: '1200', value: 1200, disabled: true },
      ],
      'onUpdate:modelValue': onUpdate,
    })
    try {
      const group = nodesOf(host).find((node) => node.props.role === 'radiogroup')
      expect(group).toBeDefined()
      expect(group?.props['aria-label']).toBe('分辨率 (DPI)')
      const buttons = nodesOf(host).filter((node) => node.tag === 'button')
      expect(buttons[0].props.role).toBe('radio')
      expect(buttons[0].props.tabindex).toBe(-1)
      expect(buttons[1].props.tabindex).toBe(0)
      expect(buttons[2].props.tabindex).toBe(-1)
      expect(buttons[1].props['aria-checked']).toBe(true)
      expect(buttons[0].props['aria-checked']).toBe(false)
      expect(String(buttons[1].props.class)).toContain('active')

      buttons[1].dispatch('onKeydown', Object.assign(new Event('keydown', { cancelable: true }), { key: 'ArrowRight' }))
      expect(onUpdate).toHaveBeenCalledWith(300)
      onUpdate.mockClear()

      buttons[0].dispatch('onKeydown', Object.assign(new Event('keydown', { cancelable: true }), { key: 'ArrowLeft' }))
      expect(onUpdate).toHaveBeenCalledWith(600)
      onUpdate.mockClear()

      buttons[0].dispatch('onClick', new Event('click'))
      expect(onUpdate).toHaveBeenCalledWith(300)
      onUpdate.mockClear()
      buttons[2].dispatch('onClick', new Event('click'))
      expect(onUpdate).not.toHaveBeenCalled()
    } finally {
      app.unmount()
    }
  })

  it('UiButton applies variants, active state and disabled state', () => {
    const { host, app } = mount({
      render: () =>
        h(UiButton, { variant: 'primary', disabled: true }, { default: () => '开始切片' }),
    })
    try {
      const button = nodesOf(host).find((node) => node.tag === 'button')!
      expect(String(button.props.class)).toContain('variant-primary')
      expect(button.props.disabled).toBe(true)
      expect(textOf(host)).toContain('开始切片')
    } finally {
      app.unmount()
    }

    const commandIcon = mount({
      render: () =>
        h(UiButton, { variant: 'icon', title: '关闭' }, { default: () => '×' }),
    })
    try {
      const button = nodesOf(commandIcon.host).find((node) => node.tag === 'button')!
      expect(button.props['aria-pressed']).toBeUndefined()
    } finally {
      commandIcon.app.unmount()
    }

    const toggleIcon = mount({
      render: () =>
        h(UiButton, { variant: 'icon', active: false, title: '移动' }, { default: () => 'G' }),
    })
    try {
      const button = nodesOf(toggleIcon.host).find((node) => node.tag === 'button')!
      expect(button.props['aria-pressed']).toBe(false)
    } finally {
      toggleIcon.app.unmount()
    }

    const toggle = mount({
      render: () =>
        h(UiButton, { variant: 'toggle', active: true }, { default: () => 'X 轴镜像' }),
    })
    try {
      const button = nodesOf(toggle.host).find((node) => node.tag === 'button')!
      expect(String(button.props.class)).toContain('active')
      expect(button.props['aria-pressed']).toBe(true)
    } finally {
      toggle.app.unmount()
    }
  })

  it('UiTelemetryStrip renders status dots, separators and compact mode', () => {
    const { host, app } = mount(UiTelemetryStrip, {
      status: { tone: 'ready', text: '就绪' },
      items: [{ label: '总层数', value: '1500 层' }],
    })
    try {
      const text = textOf(host)
      expect(text).toContain('就绪')
      expect(text).toContain('1500 层')
      expect(
        nodesOf(host).some((node) => String(node.props.class).includes('tone-ready')),
      ).toBe(true)
      expect(
        nodesOf(host).some((node) => node.props.class === 'ui-telemetry-divider'),
      ).toBe(true)
    } finally {
      app.unmount()
    }

    const compact = mount(UiTelemetryStrip, {
      status: { tone: 'busy', text: '切片中' },
      items: [{ value: '18/30' }],
      compact: true,
    })
    try {
      expect(String(nodesOf(compact.host).find((node) => node.props.role === 'list')?.props.class)).toContain(
        'compact',
      )
    } finally {
      compact.app.unmount()
    }
  })
})

<script lang="ts">
export type ModelContextMenuAction =
  | 'center'
  | 'drop_to_bed'
  | 'lay_on_face'
  | 'reset_transform'
  | 'mode_translate'
  | 'mode_rotate'
  | 'group'
  | 'ungroup'
  | 'clone'
  | 'hide'
  | 'delete'
</script>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from 'vue'

interface ModelContextMenuProps {
  visible: boolean
  x: number
  y: number
  containerWidth?: number
  containerHeight?: number
  selectedCount: number
  canLayOnFace: boolean
  canDelete: boolean
  canGroup?: boolean
  canUngroup?: boolean
  activeTool?: 'translate' | 'rotate' | 'lay_on_face' | 'measure' | null
}

interface ContextMenuItem {
  action: ModelContextMenuAction
  label: string
  shortcut?: string
  disabled?: boolean
  title?: string
  active?: boolean
  danger?: boolean
}

interface ContextMenuGroup {
  id: string
  items: ContextMenuItem[]
}

const MENU_WIDTH_PX = 212
const MENU_HEIGHT_PX = 345
const CONTAINER_PADDING_PX = 8

const props = withDefaults(defineProps<ModelContextMenuProps>(), {
  canGroup: false,
  canUngroup: false,
})

const emit = defineEmits<{
  (e: 'action', action: ModelContextMenuAction): void
  (e: 'close'): void
}>()

const isMultiSelection = computed(() => props.selectedCount > 1)

const menuGroups = computed<ContextMenuGroup[]>(() => [
  {
    id: 'pose',
    items: [
      { action: 'center', label: '居中' },
      { action: 'drop_to_bed', label: '贴底' },
      {
        action: 'lay_on_face',
        label: '选择底面',
        shortcut: 'F',
        disabled: !props.canLayOnFace,
        title: props.canLayOnFace ? undefined : '多选时不可用',
        active: props.canLayOnFace && props.activeTool === 'lay_on_face',
      },
      { action: 'reset_transform', label: '重置变换' },
    ],
  },
  {
    id: 'mode',
    items: [
      {
        action: 'mode_translate',
        label: '移动',
        shortcut: 'G',
        active: props.activeTool === 'translate',
      },
      {
        action: 'mode_rotate',
        label: '旋转',
        shortcut: 'R',
        active: props.activeTool === 'rotate',
      },
    ],
  },
  {
    id: 'instance',
    items: [
      {
        action: 'group',
        label: '组合',
        shortcut: 'Ctrl+G',
        disabled: !props.canGroup,
        title: props.canGroup ? undefined : '请先选择 2 个及以上未同组模型',
      },
      {
        action: 'ungroup',
        label: '拆分',
        shortcut: 'Ctrl+Shift+G',
        disabled: !props.canUngroup,
        title: props.canUngroup ? undefined : '当前选中项未包含组合',
      },
      {
        action: 'clone',
        label: isMultiSelection.value ? '复制选中组' : '复制 +1',
      },
      {
        action: 'hide',
        label: isMultiSelection.value ? '隐藏选中模型' : '隐藏模型',
      },
    ],
  },
  {
    id: 'danger',
    items: [
      {
        action: 'delete',
        label: '删除',
        shortcut: 'Del',
        disabled: !props.canDelete,
        title: props.canDelete ? undefined : '盘面至少保留 1 个模型',
        danger: true,
      },
    ],
  },
])

function clampToContainer(value: number, containerSize: number | undefined, menuSize: number): number {
  if (!Number.isFinite(value)) return CONTAINER_PADDING_PX
  if (containerSize === undefined || !Number.isFinite(containerSize) || containerSize <= 0) {
    return value
  }
  const maximum = Math.max(CONTAINER_PADDING_PX, containerSize - menuSize - CONTAINER_PADDING_PX)
  return Math.min(Math.max(value, CONTAINER_PADDING_PX), maximum)
}

const menuStyle = computed(() => {
  const left = clampToContainer(props.x, props.containerWidth, MENU_WIDTH_PX)
  const top = clampToContainer(props.y, props.containerHeight, MENU_HEIGHT_PX)
  return {
    left: `${left}px`,
    top: `${top}px`,
  }
})

function selectItem(item: ContextMenuItem) {
  if (item.disabled) return
  emit('action', item.action)
  emit('close')
}

function closeMenu() {
  emit('close')
}

function onWindowKeyDown(event: KeyboardEvent) {
  if (!props.visible || event.key !== 'Escape') return
  event.preventDefault()
  event.stopPropagation()
  closeMenu()
}

onMounted(() => {
  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', onWindowKeyDown, true)
  }
})

onBeforeUnmount(() => {
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', onWindowKeyDown, true)
  }
})
</script>

<template>
  <div
    v-if="visible"
    class="model-context-menu"
    role="menu"
    aria-label="模型操作"
    tabindex="-1"
    :style="menuStyle"
    @contextmenu.prevent.stop
    @keydown.esc.stop.prevent="closeMenu"
  >
    <template v-for="(group, groupIndex) in menuGroups" :key="group.id">
      <div v-if="groupIndex > 0" class="menu-separator" role="separator" />
      <button
        v-for="item in group.items"
        :key="item.action"
        type="button"
        class="menu-item"
        :class="{ active: item.active, danger: item.danger }"
        role="menuitem"
        :disabled="item.disabled"
        :aria-disabled="item.disabled ? 'true' : undefined"
        :title="item.title"
        :data-action="item.action"
        @click="selectItem(item)"
      >
        <span class="menu-label">{{ item.label }}</span>
        <span v-if="item.shortcut" class="menu-shortcut">{{ item.shortcut }}</span>
      </button>
    </template>
  </div>
</template>

<style scoped>
.model-context-menu {
  position: absolute;
  z-index: 80;
  width: 212px;
  padding: 4px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-card);
  box-shadow: var(--shadow-hud);
  cursor: default;
  user-select: none;
}

.menu-separator {
  height: 1px;
  margin: 4px 2px;
  background: var(--border-divider);
}

.menu-item {
  width: 100%;
  height: 28px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-primary);
  font-size: var(--font-size-caption);
  text-align: left;
  white-space: nowrap;
  cursor: default;
}

.menu-item:hover:not(:disabled),
.menu-item:focus-visible:not(:disabled) {
  background: var(--bg-hover);
}

.menu-item.active:not(:disabled) {
  border-color: var(--border-focus);
  background: var(--accent-soft);
  color: var(--text-primary);
}

.menu-item.danger:not(:disabled) {
  color: var(--status-danger);
}

.menu-item.danger:hover:not(:disabled),
.menu-item.danger:focus-visible:not(:disabled) {
  background: var(--status-danger-soft);
}

.menu-item:disabled {
  opacity: 0.42;
  color: var(--text-muted);
}

.menu-label {
  overflow: hidden;
  text-overflow: ellipsis;
}

.menu-shortcut {
  flex: none;
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: var(--font-size-micro);
}

.menu-item.danger:not(:disabled) .menu-shortcut {
  color: var(--status-danger);
}
</style>

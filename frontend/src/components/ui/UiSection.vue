<script setup lang="ts">
import { computed, ref } from 'vue'

const props = withDefaults(
  defineProps<{
    title: string
    defaultOpen?: boolean
    open?: boolean
    collapsible?: boolean
  }>(),
  {
    defaultOpen: true,
    open: undefined,
    collapsible: true,
  },
)

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
}>()

const internalOpen = ref(props.defaultOpen)
const isOpen = computed(() => (props.open === undefined ? internalOpen.value : props.open))

function toggle() {
  if (!props.collapsible) return
  const next = !isOpen.value
  if (props.open === undefined) {
    internalOpen.value = next
  }
  emit('update:open', next)
}
</script>

<template>
  <section class="ui-section">
    <button
      type="button"
      class="ui-section-header"
      :disabled="!collapsible"
      :aria-expanded="isOpen"
      @click="toggle"
    >
      <span class="ui-section-arrow" aria-hidden="true">
        {{ collapsible ? (isOpen ? '▾' : '▸') : '▾' }}
      </span>
      <span class="ui-section-title">{{ title }}</span>
      <span v-if="$slots.extra" class="ui-section-extra">
        <slot name="extra" />
      </span>
    </button>
    <div v-show="isOpen" class="ui-section-content">
      <slot />
    </div>
  </section>
</template>

<style scoped>
.ui-section {
  width: 100%;
  border-top: 1px solid var(--border-divider);
  background: transparent;
}

.ui-section-header {
  width: 100%;
  height: 28px;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 0 12px;
  border: none;
  border-radius: var(--radius-none);
  background: transparent;
  color: var(--text-primary);
  font-size: var(--font-size-body);
  font-weight: 600;
  text-align: left;
}

.ui-section-header:disabled {
  opacity: 1;
}

.ui-section-arrow {
  width: 12px;
  flex-shrink: 0;
  color: var(--text-muted);
  font-size: var(--font-size-micro);
  line-height: 1;
}

.ui-section-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ui-section-extra {
  flex-shrink: 0;
  color: var(--text-muted);
  font-size: var(--font-size-micro);
  font-weight: 400;
}

.ui-section-content {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 6px 12px 10px;
}
</style>

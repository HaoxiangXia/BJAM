<script setup lang="ts">
import type { UiSegmentedOption } from './types'

const props = withDefaults(
  defineProps<{
    modelValue: string | number
    options: UiSegmentedOption[]
    disabled?: boolean
  }>(),
  {
    disabled: false,
  },
)

const emit = defineEmits<{
  (e: 'update:modelValue', value: string | number): void
}>()

function select(option: UiSegmentedOption) {
  if (props.disabled || option.disabled) return
  emit('update:modelValue', option.value)
}
</script>

<template>
  <div class="ui-segmented" :class="{ disabled }" role="radiogroup">
    <button
      v-for="option in options"
      :key="String(option.value)"
      type="button"
      class="ui-segment"
      role="radio"
      :class="{ active: option.value === modelValue }"
      :disabled="disabled || option.disabled"
      :aria-checked="option.value === modelValue"
      @click="select(option)"
    >
      {{ option.label }}
    </button>
  </div>
</template>

<style scoped>
.ui-segmented {
  height: var(--control-height);
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  overflow: hidden;
  border: 1px solid var(--border-control);
  border-radius: var(--radius-xs);
  background: var(--bg-input);
}

.ui-segmented.disabled {
  opacity: 0.45;
}

.ui-segment {
  position: relative;
  min-width: 0;
  height: 100%;
  padding: 0 8px;
  overflow: hidden;
  border: 1px solid transparent;
  border-right-color: var(--border-divider);
  border-radius: var(--radius-none);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--font-size-caption);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ui-segment:last-child {
  border-right-color: transparent;
}

.ui-segment:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.ui-segment.active {
  z-index: 1;
  border-color: var(--border-focus);
  background: var(--accent-soft);
  color: var(--text-primary);
}

.ui-segment:disabled {
  opacity: 1;
}
</style>

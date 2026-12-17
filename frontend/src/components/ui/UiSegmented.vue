<script setup lang="ts">
import { computed, ref } from 'vue'
import type { UiSegmentedOption } from './types'

const props = withDefaults(
  defineProps<{
    modelValue: string | number
    options: UiSegmentedOption[]
    disabled?: boolean
    ariaLabel?: string
  }>(),
  {
    disabled: false,
  },
)

const emit = defineEmits<{
  (e: 'update:modelValue', value: string | number): void
}>()

const buttonRefs = ref<Array<{ focus?: () => void } | null>>([])

const focusableIndex = computed(() => {
  if (props.disabled) return -1
  const selectedIdx = props.options.findIndex(
    (option) => !option.disabled && option.value === props.modelValue,
  )
  if (selectedIdx >= 0) return selectedIdx
  return props.options.findIndex((option) => !option.disabled)
})

function setButtonRef(el: unknown, index: number) {
  buttonRefs.value[index] =
    el && typeof (el as { focus?: unknown }).focus === 'function'
      ? (el as { focus?: () => void })
      : null
}

function select(option: UiSegmentedOption) {
  if (props.disabled || option.disabled) return
  emit('update:modelValue', option.value)
}

function onKeyDown(e: KeyboardEvent, index: number) {
  if (props.disabled || !props.options.length) return
  let step = 0
  if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
    step = 1
  } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
    step = -1
  } else {
    return
  }

  e.preventDefault()
  const total = props.options.length
  for (let offset = 1; offset <= total; offset += 1) {
    const nextIdx = (index + step * offset + total * 2) % total
    const candidate = props.options[nextIdx]
    if (!candidate.disabled) {
      emit('update:modelValue', candidate.value)
      buttonRefs.value[nextIdx]?.focus?.()
      return
    }
  }
}
</script>

<template>
  <div class="ui-segmented" :class="{ disabled }" role="radiogroup" :aria-label="ariaLabel">
    <button
      v-for="(option, index) in options"
      :key="String(option.value)"
      :ref="(el) => setButtonRef(el, index)"
      type="button"
      class="ui-segment"
      role="radio"
      :class="{ active: option.value === modelValue }"
      :disabled="disabled || option.disabled"
      :tabindex="index === focusableIndex ? 0 : -1"
      :aria-checked="option.value === modelValue"
      @click="select(option)"
      @keydown="onKeyDown($event, index)"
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

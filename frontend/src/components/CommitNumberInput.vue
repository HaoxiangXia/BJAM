<script setup lang="ts">
import { Minus, Plus } from 'lucide-vue-next'
import { nextTick, ref, watch } from 'vue'
import { formatNumberInput, normalizeCommittedNumber } from '../utils/numberInput'

const props = withDefaults(
  defineProps<{
    modelValue: number
    min?: number
    max?: number
    step?: number
    precision?: number
    controls?: boolean
    disabled?: boolean
    ariaLabel?: string
    unit?: string
    bare?: boolean
  }>(),
  {
    step: 1,
    controls: false,
    disabled: false,
    bare: false,
  },
)

const emit = defineEmits<{
  (e: 'commit', value: number): void
  (e: 'cancel'): void
  (e: 'blur'): void
}>()

const inputRef = ref<HTMLInputElement | null>(null)
const isEditing = ref(false)
let edited = false
let pendingCommit: number | null = null
const draftText = ref(formatNumberInput(props.modelValue, props.precision))

watch(
  () => [props.modelValue, props.precision] as const,
  ([val, prec]) => {
    if (!isEditing.value || pendingCommit !== null) {
      draftText.value = formatNumberInput(val, prec)
      pendingCommit = null
    }
  },
)

function onFocus() {
  if (props.disabled) return
  isEditing.value = true
  edited = false
  pendingCommit = null
  draftText.value = formatNumberInput(props.modelValue, props.precision)
}

function onInput(e: Event) {
  edited = true
  pendingCommit = null
  // Draft only — never mutate store while user is typing or backspacing
  draftText.value = (e.target as HTMLInputElement).value
}

function finishCommit() {
  if (!isEditing.value) return
  isEditing.value = false
  if (!edited || props.disabled) {
    draftText.value = formatNumberInput(props.modelValue, props.precision)
    return
  }
  const normalized = normalizeCommittedNumber(draftText.value, {
    min: props.min,
    max: props.max,
    precision: props.precision,
  })
  if (normalized === null) {
    draftText.value = formatNumberInput(props.modelValue, props.precision)
    return
  }
  edited = false
  if (Math.abs(normalized - props.modelValue) > 1e-12) {
    emit('commit', normalized)
  }
  // Parents may intentionally keep modelValue unchanged (e.g. relative
  // object-coordinate offsets that always display 0); never leave a stale draft.
  draftText.value = formatNumberInput(props.modelValue, props.precision)
}

function onKeyDown(e: KeyboardEvent) {
  if (e.key === 'Enter') {
    e.preventDefault()
    finishCommit()
    inputRef.value?.blur()
    return
  }
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    isEditing.value = false
    draftText.value = formatNumberInput(props.modelValue, props.precision)
    emit('cancel')
    inputRef.value?.blur()
    return
  }
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    if (props.disabled) return
    e.preventDefault()
    stepBy(e.key === 'ArrowUp' ? 1 : -1)
  }
}

function onBlur() {
  finishCommit()
  emit('blur')
}

function onRootMouseDown(e: MouseEvent) {
  if (props.disabled) return
  const target = e.target as HTMLElement | null
  if (!target || target === inputRef.value || target.closest('button')) return
  // Bare joined cells keep the field content-sized, so clicking the cell focuses the field.
  e.preventDefault()
  inputRef.value?.focus()
}

function stepBy(direction: -1 | 1) {
  if (props.disabled) return
  const base =
    normalizeCommittedNumber(draftText.value, {
      min: props.min,
      max: props.max,
      precision: props.precision,
    }) ?? props.modelValue
  const rawNext = base + direction * props.step
  const normalized =
    normalizeCommittedNumber(String(rawNext), {
      min: props.min,
      max: props.max,
      precision: props.precision,
    }) ?? props.modelValue
  draftText.value = formatNumberInput(props.modelValue, props.precision)
  edited = false
  if (Math.abs(normalized - props.modelValue) > 1e-12) {
    pendingCommit = normalized
    emit('commit', normalized)
    // A controlled parent (e.g. relative object-coordinate offsets) may keep
    // modelValue unchanged; snap the draft back once the update has flushed.
    void nextTick(() => {
      if (pendingCommit !== null) {
        draftText.value = formatNumberInput(props.modelValue, props.precision)
        pendingCommit = null
      }
    })
  }
}
</script>

<template>
  <div
    class="commit-number-input"
    :class="{ disabled, 'has-controls': controls, bare }"
    @mousedown="onRootMouseDown"
  >
    <button
      v-if="controls"
      type="button"
      class="step-btn minus"
      :disabled="disabled || (min !== undefined && modelValue <= min)"
      tabindex="-1"
      aria-label="减少"
      @mousedown.prevent
      @click="stepBy(-1)"
    >
      <Minus :size="11" />
    </button>

    <span class="num-shell">
      <span class="num-mirror mono" aria-hidden="true">{{ draftText }}</span>
      <input
        ref="inputRef"
        type="text"
        inputmode="decimal"
        class="num-field mono"
        :value="draftText"
        :disabled="disabled"
        :aria-label="ariaLabel"
        @focus="onFocus"
        @input="onInput"
        @blur="onBlur"
        @keydown="onKeyDown"
      />
    </span>

    <span v-if="unit" class="unit">{{ unit }}</span>

    <button
      v-if="controls"
      type="button"
      class="step-btn plus"
      :disabled="disabled || (max !== undefined && modelValue >= max)"
      tabindex="-1"
      aria-label="增加"
      @mousedown.prevent
      @click="stepBy(1)"
    >
      <Plus :size="11" />
    </button>
  </div>
</template>

<style scoped>
.commit-number-input {
  display: inline-flex;
  align-items: center;
  width: 100%;
  height: 28px;
  border-radius: var(--radius-sm);
  background: var(--bg-input);
  border: 1px solid var(--border-control);
  overflow: hidden;
  transition: border-color 0.15s, box-shadow 0.15s;
}

.commit-number-input:focus-within:not(.disabled) {
  border-color: var(--border-focus);
  box-shadow: 0 0 0 3px var(--accent-ring);
}

.commit-number-input.bare {
  height: 100%;
  border: none;
  border-radius: var(--radius-none);
  background: transparent;
  box-shadow: none;
}

.commit-number-input.bare:focus-within:not(.disabled) {
  border-color: transparent;
  box-shadow: inset 0 0 0 1px var(--border-focus);
}

.commit-number-input.disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.num-shell {
  position: relative;
  flex: 1;
  min-width: 0;
  align-self: stretch;
  display: flex;
  align-items: center;
}

.num-mirror {
  display: none;
}

.num-field {
  position: absolute;
  inset: 0;
  min-width: 0;
  width: 100%;
  height: 100%;
  padding: 0 8px;
  border: none;
  outline: none;
  background: transparent;
  color: var(--text-primary);
  font-size: 12px;
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.commit-number-input.bare .num-shell {
  flex: 0 1 auto;
}

.commit-number-input.bare .num-mirror {
  display: block;
  visibility: hidden;
  min-width: 16px;
  padding: 0 4px 0 2px;
  overflow: hidden;
  white-space: pre;
  font-size: 12px;
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  line-height: 1;
}

.commit-number-input.bare .num-field {
  padding: 0 4px 0 2px;
  text-align: left;
}

.num-field:disabled {
  cursor: not-allowed;
}

.unit {
  flex-shrink: 0;
  padding-right: 8px;
  color: var(--text-muted);
  font-size: 11px;
  line-height: 1;
  pointer-events: none;
}

.commit-number-input.bare .unit {
  padding-right: 5px;
  font-size: var(--font-size-micro);
}

.step-btn {
  width: 24px;
  height: 100%;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: var(--bg-shell);
  color: var(--text-secondary);
}

.step-btn.minus {
  border-right: 1px solid var(--border-subtle);
}

.step-btn.plus {
  border-left: 1px solid var(--border-subtle);
}

.step-btn:hover:not(:disabled) {
  color: var(--accent-primary);
  background: var(--accent-soft);
}

.step-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}
</style>

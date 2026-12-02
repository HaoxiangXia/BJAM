<script setup lang="ts">
import { Minus, Plus } from 'lucide-vue-next'
import { ref, watch } from 'vue'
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
  }>(),
  {
    step: 1,
    controls: false,
    disabled: false,
  },
)

const emit = defineEmits<{
  (e: 'commit', value: number): void
}>()

const inputRef = ref<HTMLInputElement | null>(null)
const isEditing = ref(false)
let edited = false
const draftText = ref(formatNumberInput(props.modelValue, props.precision))

watch(
  () => [props.modelValue, props.precision] as const,
  ([val, prec]) => {
    if (!isEditing.value) {
      draftText.value = formatNumberInput(val, prec)
    }
  },
)

function onFocus() {
  if (props.disabled) return
  isEditing.value = true
  edited = false
  draftText.value = formatNumberInput(props.modelValue, props.precision)
}

function onInput(e: Event) {
  edited = true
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
  draftText.value = formatNumberInput(normalized, props.precision)
  edited = false
  if (Math.abs(normalized - props.modelValue) > 1e-12) {
    emit('commit', normalized)
  }
}

function onEnterKey(e: KeyboardEvent) {
  e.preventDefault()
  finishCommit()
  inputRef.value?.blur()
}

function onEscapeKey(e: KeyboardEvent) {
  e.preventDefault()
  e.stopPropagation()
  isEditing.value = false
  draftText.value = formatNumberInput(props.modelValue, props.precision)
  inputRef.value?.blur()
}

function onBlur() {
  finishCommit()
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
  draftText.value = formatNumberInput(normalized, props.precision)
  edited = false
  if (Math.abs(normalized - props.modelValue) > 1e-12) {
    emit('commit', normalized)
  }
}
</script>

<template>
  <div class="commit-number-input" :class="{ disabled, 'has-controls': controls }">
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
      @keydown.enter="onEnterKey"
      @keydown.escape="onEscapeKey"
    />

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
  height: 24px;
  border-radius: 4px;
  background: var(--bg-well);
  border: 1px solid var(--border-machined);
  overflow: hidden;
  transition: border-color 0.15s;
}

.commit-number-input:focus-within:not(.disabled) {
  border-color: var(--accent-primary);
}

.commit-number-input.disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

.num-field {
  flex: 1;
  min-width: 0;
  width: 100%;
  height: 100%;
  padding: 0 6px;
  border: none;
  outline: none;
  background: transparent;
  color: var(--text-primary);
  font-size: 12px;
  text-align: center;
}

.num-field:disabled {
  cursor: not-allowed;
}

.step-btn {
  width: 22px;
  height: 100%;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: var(--bg-chassis);
  color: var(--text-secondary);
  cursor: pointer;
}

.step-btn.minus {
  border-right: 1px solid var(--border-machined);
}

.step-btn.plus {
  border-left: 1px solid var(--border-machined);
}

.step-btn:hover:not(:disabled) {
  color: var(--accent-primary);
  background: rgba(34, 184, 207, 0.12);
}

.step-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}
</style>

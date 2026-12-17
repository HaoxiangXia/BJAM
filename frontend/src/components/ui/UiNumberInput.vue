<script setup lang="ts">
import { computed } from 'vue'
import CommitNumberInput from '../CommitNumberInput.vue'
import { formatNumberInput } from '../../utils/numberInput'

const props = withDefaults(
  defineProps<{
    label: string
    modelValue: number
    unit?: string
    min?: number
    max?: number
    step?: number
    precision?: number
    readonly?: boolean
    disabled?: boolean
  }>(),
  {
    step: 1,
    readonly: false,
    disabled: false,
  },
)

const emit = defineEmits<{
  (e: 'commit', value: number): void
}>()

const readonlyText = computed(() => formatNumberInput(props.modelValue, props.precision))
</script>

<template>
  <div class="ui-number-input" :class="{ disabled }">
    <span class="ui-number-label">{{ label }}</span>
    <div
      v-if="readonly"
      class="ui-number-readonly"
      role="textbox"
      aria-readonly="true"
      :aria-label="label"
    >
      <span class="tabular-nums">{{ readonlyText }}</span>
      <span v-if="unit" class="ui-number-unit">{{ unit }}</span>
    </div>
    <div v-else class="ui-number-control">
      <CommitNumberInput
        :model-value="modelValue"
        :unit="unit"
        :min="min"
        :max="max"
        :step="step"
        :precision="precision"
        :disabled="disabled"
        :aria-label="label"
        @commit="(value) => emit('commit', value)"
      />
    </div>
  </div>
</template>

<style scoped>
.ui-number-input {
  min-height: var(--control-height);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.ui-number-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-secondary);
  font-size: var(--font-size-body);
}

.ui-number-control,
.ui-number-readonly {
  flex: 0 0 112px;
  width: 112px;
  height: var(--control-height);
}

.ui-number-control :deep(.commit-number-input) {
  height: 100%;
}

.ui-number-readonly {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  padding: 0 8px;
  overflow: hidden;
  border: 1px solid var(--border-control);
  border-radius: var(--radius-xs);
  background: var(--bg-input);
  color: var(--text-primary);
  font-family: var(--font-mono);
  font-size: var(--font-size-body);
}

.ui-number-unit {
  color: var(--text-muted);
  font-size: var(--font-size-caption);
}

.ui-number-input.disabled {
  opacity: 0.45;
}

.ui-number-input.disabled :deep(.commit-number-input.disabled) {
  opacity: 1;
}
</style>

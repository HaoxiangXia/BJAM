<script setup lang="ts">
import CommitNumberInput from '../CommitNumberInput.vue'
import type { UiAxisCommitPayload, UiAxisField } from './types'

const props = withDefaults(
  defineProps<{
    label?: string
    axes: UiAxisField[]
    disabled?: boolean
    activeKey?: string | null
  }>(),
  {
    disabled: false,
    activeKey: null,
  },
)

const emit = defineEmits<{
  (e: 'commit', payload: UiAxisCommitPayload): void
}>()

function commitAxis(key: string, value: number) {
  emit('commit', { key, value })
}

function axisAriaLabel(axis: UiAxisField): string {
  return props.label ? `${props.label} ${axis.prefix}` : axis.prefix
}
</script>

<template>
  <div class="ui-joined-axis">
    <div v-if="label || $slots['label-extra']" class="ui-joined-axis-head">
      <span v-if="label" class="ui-joined-axis-label">{{ label }}</span>
      <div v-if="$slots['label-extra']" class="ui-joined-axis-extra">
        <slot name="label-extra" />
      </div>
    </div>
    <div class="ui-joined-axis-row" :class="{ disabled }">
      <div
        v-for="axis in axes"
        :key="axis.key"
        class="ui-axis-cell"
        :class="{ 'is-active': activeKey === axis.key }"
      >
        <span class="ui-axis-prefix">{{ axis.prefix }}</span>
        <CommitNumberInput
          bare
          :model-value="axis.value"
          :min="axis.min"
          :max="axis.max"
          :step="axis.step ?? 1"
          :precision="axis.precision"
          :unit="axis.suffix"
          :disabled="disabled"
          :aria-label="axisAriaLabel(axis)"
          @commit="(value) => commitAxis(axis.key, value)"
        />
      </div>
    </div>
  </div>
</template>

<style scoped>
.ui-joined-axis {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.ui-joined-axis-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.ui-joined-axis-label {
  color: var(--text-secondary);
  font-size: var(--font-size-caption);
  line-height: 1.2;
}

.ui-joined-axis-extra {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
}

.ui-joined-axis-row {
  height: var(--control-height);
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  overflow: hidden;
  border: 1px solid var(--border-control);
  border-radius: var(--radius-xs);
  background: var(--bg-input);
}

.ui-joined-axis-row.disabled {
  opacity: 0.45;
}

.ui-axis-cell {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 2px;
  padding-left: 7px;
}

.ui-axis-cell + .ui-axis-cell {
  border-left: 1px solid var(--border-divider);
}

.ui-axis-cell.is-active {
  background: var(--accent-soft);
  box-shadow: inset 0 0 0 1px var(--border-focus);
}

.ui-axis-cell.is-active .ui-axis-prefix {
  color: var(--accent-primary);
}

.ui-axis-prefix {
  flex-shrink: 0;
  color: var(--text-muted);
  font-size: var(--font-size-caption);
  line-height: 1;
}

.ui-axis-cell :deep(.commit-number-input) {
  flex: 1;
  width: auto;
  min-width: 0;
  height: 100%;
}

.ui-axis-cell :deep(.num-field) {
  text-align: left;
}

.ui-axis-cell :deep(.unit) {
  padding-right: 4px;
}

.ui-joined-axis-row.disabled :deep(.commit-number-input.disabled) {
  opacity: 1;
}
</style>

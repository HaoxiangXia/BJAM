<script setup lang="ts">
import type { UiTelemetryItem, UiTelemetryStatus } from './types'

withDefaults(
  defineProps<{
    status?: UiTelemetryStatus
    items: UiTelemetryItem[]
    compact?: boolean
  }>(),
  {
    compact: false,
  },
)
</script>

<template>
  <div class="ui-telemetry" :class="{ compact }" role="list">
    <span v-if="status" class="ui-telemetry-status" role="listitem">
      <i class="ui-telemetry-dot" :class="`tone-${status.tone}`" aria-hidden="true" />
      <span class="tabular-nums">{{ status.text }}</span>
    </span>
    <template v-for="(item, index) in items" :key="`${item.label ?? ''}-${item.value}-${index}`">
      <span
        v-if="status || index > 0"
        class="ui-telemetry-divider"
        aria-hidden="true"
      />
      <span class="ui-telemetry-item" role="listitem">
        <span v-if="item.label" class="ui-telemetry-label">{{ item.label }}</span>
        <span class="tabular-nums">{{ item.value }}</span>
      </span>
    </template>
  </div>
</template>

<style scoped>
.ui-telemetry {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 0;
  border: none;
  border-radius: var(--radius-none);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--font-size-body);
  white-space: nowrap;
}

.ui-telemetry.compact {
  gap: 6px;
  font-size: var(--font-size-caption);
}

.ui-telemetry-status,
.ui-telemetry-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.ui-telemetry-status {
  color: var(--text-primary);
}

.ui-telemetry-dot {
  width: 6px;
  height: 6px;
  flex-shrink: 0;
  border-radius: var(--radius-status-dot);
  background: var(--text-muted);
}

.ui-telemetry-dot.tone-ready {
  background: var(--status-ready);
}

.ui-telemetry-dot.tone-busy {
  background: var(--accent-primary);
}

.ui-telemetry-dot.tone-warning {
  background: var(--status-warning);
}

.ui-telemetry-dot.tone-error {
  background: var(--status-danger);
}

.ui-telemetry-divider {
  width: 1px;
  height: 13px;
  flex-shrink: 0;
  background: var(--border-subtle);
}

.ui-telemetry-label {
  color: var(--text-muted);
}
</style>

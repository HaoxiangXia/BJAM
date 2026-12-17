<script setup lang="ts">
import type { UiButtonVariant } from './types'

withDefaults(
  defineProps<{
    variant: UiButtonVariant
    active?: boolean
    disabled?: boolean
    title?: string
  }>(),
  {
    active: undefined,
    disabled: false,
  },
)
</script>

<template>
  <button
    type="button"
    class="ui-button"
    :class="[`variant-${variant}`, { active: Boolean(active) && (variant === 'toggle' || variant === 'icon') }]"
    :disabled="disabled"
    :title="title"
    :aria-pressed="variant === 'toggle' ? Boolean(active) : variant === 'icon' && active !== undefined ? active : undefined"
  >
    <slot />
  </button>
</template>

<style scoped>
.ui-button {
  height: var(--control-height);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--font-size-body);
  font-weight: 500;
  white-space: nowrap;
  transition: background-color 80ms ease, border-color 80ms ease, color 80ms ease;
}

.ui-button:disabled {
  opacity: 0.45;
}

.ui-button.variant-primary {
  border-color: var(--accent-primary);
  background: var(--accent-primary);
  color: var(--text-on-accent);
}

.ui-button.variant-primary:hover:not(:disabled) {
  border-color: var(--accent-hover);
  background: var(--accent-hover);
}

.ui-button.variant-toggle {
  border-color: var(--border-control);
  border-radius: var(--radius-xs);
  background: var(--bg-input);
}

.ui-button.variant-toggle:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.ui-button.variant-icon {
  min-width: var(--control-height);
  padding: 0;
  border-color: transparent;
  background: transparent;
}

.ui-button.variant-icon:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.ui-button.variant-toggle.active,
.ui-button.variant-icon.active {
  border-color: var(--border-focus);
  background: var(--accent-soft);
  color: var(--text-primary);
}

.ui-button.variant-danger {
  border-color: var(--status-danger);
  background: var(--status-danger-soft);
  color: var(--status-danger);
}

.ui-button.variant-danger:hover:not(:disabled) {
  background: var(--status-danger-hover);
}
</style>

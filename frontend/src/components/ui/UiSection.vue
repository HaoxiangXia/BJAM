<script setup lang="ts">
import { ref } from 'vue'

const props = withDefaults(
  defineProps<{
    title: string
    defaultOpen?: boolean
    collapsible?: boolean
  }>(),
  {
    defaultOpen: true,
    collapsible: true,
  },
)

const open = ref(props.defaultOpen)

function toggle() {
  if (props.collapsible) open.value = !open.value
}
</script>

<template>
  <section class="ui-section">
    <button
      type="button"
      class="ui-section-header"
      :disabled="!collapsible"
      :aria-expanded="open"
      @click="toggle"
    >
      <span class="ui-section-arrow" aria-hidden="true">
        {{ collapsible ? (open ? '▾' : '▸') : '▾' }}
      </span>
      <span class="ui-section-title">{{ title }}</span>
      <span v-if="$slots.extra" class="ui-section-extra">
        <slot name="extra" />
      </span>
    </button>
    <div v-show="open" class="ui-section-content">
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

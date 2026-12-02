<script setup lang="ts">
import { ChevronDown, ChevronUp } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useSlicerStore } from '../stores/slicerStore'
import CommitNumberInput from './CommitNumberInput.vue'

const store = useSlicerStore()
const trackRef = ref<HTMLDivElement | null>(null)
let draggingTrack = false

const totalLayers = computed(() => store.sliceJob?.total_layers ?? 0)
const isReady = computed(() => store.hasCompletedSlice)
const currentLayerNumber = computed(() => isReady.value ? store.currentLayerIndex + 1 : 0)

const progressPct = computed(() => {
  if (totalLayers.value <= 1) return 0
  return (store.currentLayerIndex / (totalLayers.value - 1)) * 100
})

function updateIndexFromPointerY(clientY: number) {
  const track = trackRef.value
  if (!track || totalLayers.value <= 1) return
  const rect = track.getBoundingClientRect()
  if (rect.height <= 0) return
  // Bottom = layer 0, Top = layer total - 1
  const ratio = 1 - Math.max(0, Math.min(1, (clientY - rect.top) / rect.height))
  const idx = Math.round(ratio * (totalLayers.value - 1))
  store.setLayerIndex(idx)
}

function onTrackPointerDown(e: PointerEvent) {
  if (!isReady.value) return
  draggingTrack = true
  ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  updateIndexFromPointerY(e.clientY)
}

function onTrackPointerMove(e: PointerEvent) {
  if (!draggingTrack) return
  updateIndexFromPointerY(e.clientY)
}

function onTrackPointerUp(e: PointerEvent) {
  if (!draggingTrack) return
  draggingTrack = false
  try {
    ;(e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId)
  } catch {
    // Ignore
  }
}

function handleKeyDown(e: KeyboardEvent) {
  if (store.workbenchMode !== 'preview' || !isReady.value) return
  const target = e.target as HTMLElement | null
  if (
    target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable)
  ) {
    return
  }

  if (e.key === 'ArrowUp') {
    e.preventDefault()
    store.stepLayer(1)
  } else if (e.key === 'ArrowDown') {
    e.preventDefault()
    store.stepLayer(-1)
  }
}

onMounted(() => {
  window.addEventListener('keydown', handleKeyDown)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleKeyDown)
})
</script>

<template>
  <aside class="layer-slider-rail" aria-label="切层控制与 HUD">
    <!-- HUD Readout -->
    <div class="hud-card mono">
      <div class="hud-title">切片层信息</div>
      <div class="hud-row">
        <span>层号</span>
        <strong>{{ currentLayerNumber }} / {{ totalLayers }}</strong>
      </div>
      <div class="hud-row">
        <span>Z 高度</span>
        <strong>
          {{ store.currentLayerZMm !== null ? `${store.currentLayerZMm.toFixed(3)} mm` : '—' }}
        </strong>
      </div>
      <div class="hud-row">
        <span>像素</span>
        <strong>
          {{ store.sliceJob?.image_width_px ?? 0 }} × {{ store.sliceJob?.image_height_px ?? 0 }}
        </strong>
      </div>
      <div class="hud-row">
        <span>覆盖率</span>
        <strong>
          {{
            store.currentLayerMeta ? `${store.currentLayerMeta.coverage_pct.toFixed(2)}%` : '—'
          }}
        </strong>
      </div>
      <div class="hud-row">
        <span>LRU 缓存</span>
        <strong>{{ store.cacheCount }} / {{ store.cacheCapacity }}</strong>
      </div>
      <span v-if="store.loadingLayer" role="status">正在加载切片层…</span>
      <div v-if="store.layerLoadError" role="alert">{{ store.layerLoadError }}</div>
      <button v-if="store.layerLoadError" type="button" @click="store.requestLayer(store.currentLayerIndex)">
        重试加载
      </button>
    </div>

    <!-- Vertical Orca-style Scrubber -->
    <div class="vertical-scrubber">
      <button
        type="button"
        class="step-btn"
        :disabled="!isReady || store.currentLayerIndex >= totalLayers - 1"
        title="上一层 (+1 / ↑)"
        @click="store.stepLayer(1)"
      >
        <ChevronUp :size="15" />
      </button>

      <div
        ref="trackRef"
        class="v-track"
        role="slider"
        aria-label="切片层高度滑块"
        :aria-valuemin="isReady ? 1 : 0"
        :aria-valuemax="isReady ? totalLayers : 0"
        :aria-valuenow="currentLayerNumber"
        @pointerdown="onTrackPointerDown"
        @pointermove="onTrackPointerMove"
        @pointerup="onTrackPointerUp"
        @pointercancel="onTrackPointerUp"
      >
        <div class="v-track-rail" />
        <div class="v-track-fill" :style="{ height: `${progressPct}%` }" />
        <div class="v-thumb" :style="{ bottom: `calc(${progressPct}% - 8px)` }">
          <span class="v-thumb-label mono">{{ currentLayerNumber }}</span>
        </div>
      </div>

      <button
        type="button"
        class="step-btn"
        :disabled="!isReady || store.currentLayerIndex <= 0"
        title="下一层 (-1 / ↓)"
        @click="store.stepLayer(-1)"
      >
        <ChevronDown :size="15" />
      </button>
    </div>

    <!-- Layer Jump -->
    <div class="jump-card">
      <div class="jump-row">
        <span>跳转层号</span>
        <CommitNumberInput
          :model-value="currentLayerNumber"
          :min="1"
          :max="Math.max(1, totalLayers)"
          :step="1"
          :precision="0"
          :disabled="!isReady"
          aria-label="层号跳转"
          style="width: 84px"
          @commit="(v) => store.setLayerIndex(v - 1)"
        />
      </div>
    </div>
  </aside>
</template>

<style scoped>
.layer-slider-rail {
  width: 196px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px;
  background: var(--bg-panel);
  border-left: 1px solid var(--border-machined);
  user-select: none;
}

.hud-card {
  padding: 8px 10px;
  border-radius: 4px;
  background: var(--bg-well);
  border: 1px solid var(--border-machined);
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 11px;
}

.hud-title {
  font-weight: 700;
  color: var(--accent-primary);
  margin-bottom: 2px;
}

.hud-row {
  display: flex;
  justify-content: space-between;
  color: var(--text-muted);
}

.hud-row strong {
  color: var(--text-primary);
  font-weight: 600;
}

.vertical-scrubber {
  flex: 1;
  min-height: 160px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 6px 0;
}

.step-btn {
  width: 34px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 4px;
  border: 1px solid var(--border-machined);
  background: var(--bg-chassis);
  color: var(--text-primary);
  cursor: pointer;
}

.step-btn:hover:not(:disabled) {
  border-color: var(--accent-primary);
  color: var(--accent-primary);
}

.step-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.v-track {
  position: relative;
  flex: 1;
  width: 44px;
  min-height: 100px;
  cursor: ns-resize;
  touch-action: none;
}

.v-track-rail {
  position: absolute;
  left: 50%;
  top: 0;
  bottom: 0;
  width: 6px;
  transform: translateX(-50%);
  border-radius: 3px;
  background: var(--bg-well);
  border: 1px solid var(--border-machined);
}

.v-track-fill {
  position: absolute;
  left: 50%;
  bottom: 0;
  width: 6px;
  transform: translateX(-50%);
  border-radius: 3px;
  background: var(--accent-primary);
}

.v-thumb {
  position: absolute;
  left: 50%;
  transform: translateX(-50%);
  min-width: 38px;
  height: 16px;
  padding: 0 5px;
  border-radius: 8px;
  background: var(--accent-primary);
  color: #081014;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 10px;
  font-weight: 700;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.5);
}

.jump-card {
  display: flex;
  flex-direction: column;
  padding: 8px 10px;
  border-radius: 4px;
  background: var(--bg-well);
  border: 1px solid var(--border-machined);
}

.jump-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  color: var(--text-secondary);
}

.jump-input {
  width: 84px;
  padding: 3px 6px;
  border-radius: 3px;
  border: 1px solid var(--border-machined);
  background: var(--bg-panel);
  color: var(--text-primary);
  font-size: 12px;
}
</style>

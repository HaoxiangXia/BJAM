<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { useSlicerStore } from '../stores/slicerStore'
import CommitNumberInput from './CommitNumberInput.vue'

const store = useSlicerStore()
const trackRef = ref<HTMLDivElement | null>(null)
const readoutRef = ref<HTMLDivElement | null>(null)
const editingLayer = ref(false)
let draggingTrack = false

const totalLayers = computed(() => store.sliceJob?.total_layers ?? 0)
const isReady = computed(() => store.hasCompletedSlice)
const currentLayerNumber = computed(() => (isReady.value ? store.currentLayerIndex + 1 : 0))

const progressPct = computed(() => {
  if (!isReady.value || totalLayers.value <= 1) return 0
  return (store.currentLayerIndex / (totalLayers.value - 1)) * 100
})

const readoutBottom = computed(
  () => `calc(${progressPct.value}% - ${13 + (12 * progressPct.value) / 100}px)`,
)

const currentZText = computed(() =>
  store.currentLayerZMm === null ? '—' : `${store.currentLayerZMm.toFixed(2)} mm`,
)

const telemetryStatus = computed(() => {
  if (store.layerLoadError) return '加载失败'
  if (store.loadingLayer) return '加载中'
  return '就绪'
})

const telemetryStatusClass = computed(() => {
  if (store.layerLoadError) return 'error'
  if (store.loadingLayer) return 'loading'
  return 'ready'
})

const coverageText = computed(() =>
  store.currentLayerMeta ? `${store.currentLayerMeta.coverage_pct.toFixed(1)}%` : '—',
)

const pixelText = computed(() => {
  const job = store.sliceJob
  if (!job) return '—'
  return `${job.image_width_px} × ${job.image_height_px}`
})

interface ChartPoint {
  x: number
  y: number
}

function buildSmoothPath(points: ChartPoint[]): string {
  if (points.length === 0) return ''
  if (points.length === 1) {
    const only = points[0]
    return `M ${only.x.toFixed(2)} ${only.y.toFixed(2)} L ${(only.x + 1).toFixed(2)} ${only.y.toFixed(2)}`
  }

  let path = `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`
  for (let index = 0; index < points.length - 1; index += 1) {
    const p0 = points[Math.max(0, index - 1)]
    const p1 = points[index]
    const p2 = points[index + 1]
    const p3 = points[Math.min(points.length - 1, index + 2)]
    const cp1x = p1.x + (p2.x - p0.x) / 6
    const cp1y = p1.y + (p2.y - p0.y) / 6
    const cp2x = p2.x - (p3.x - p1.x) / 6
    const cp2y = p2.y - (p3.y - p1.y) / 6
    path += ` C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`
  }
  return path
}

const chartGeometry = computed(() => {
  const layers = store.sliceJob?.layers_meta ?? []
  if (layers.length === 0) return null

  const width = 208
  const height = 48
  const maxCoverage = Math.max(1, ...layers.map((layer) => Math.max(0, layer.coverage_pct)))
  const points = layers.map((layer, index) => ({
    x:
      layers.length === 1
        ? width / 2
        : 1 + (index / (layers.length - 1)) * (width - 2),
    y: height - 4 - (Math.max(0, layer.coverage_pct) / maxCoverage) * (height - 8),
  }))

  const line = buildSmoothPath(points)
  const first = points[0]
  const last = points[points.length - 1]
  return {
    line,
    area: `${line} L ${last.x.toFixed(2)} ${height} L ${first.x.toFixed(2)} ${height} Z`,
  }
})

function updateIndexFromPointerY(clientY: number) {
  const track = trackRef.value
  if (!track || totalLayers.value <= 1) return
  const rect = track.getBoundingClientRect()
  if (rect.height <= 0) return
  const ratio = 1 - Math.max(0, Math.min(1, (clientY - rect.top) / rect.height))
  const index = Math.round(ratio * (totalLayers.value - 1))
  store.setLayerIndex(index)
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
    // Ignore pointer capture release errors after cancellation
  }
}

function handleKeyDown(e: KeyboardEvent) {
  if (!store.clipPreviewEnabled || !isReady.value) return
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

async function startLayerEdit() {
  if (!isReady.value) return
  editingLayer.value = true
  await nextTick()
  const readout = readoutRef.value
  if (readout && typeof readout.querySelector === 'function') {
    readout.querySelector<HTMLInputElement>('input')?.focus()
  }
}

function commitLayerNumber(value: number) {
  store.setLayerIndex(value - 1)
  editingLayer.value = false
}

onMounted(() => {
  window.addEventListener('keydown', handleKeyDown)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleKeyDown)
})
</script>

<template>
  <div class="layer-hud-layer">
    <aside class="layer-slider" aria-label="切层控制">
      <span class="track-limit mono">{{ totalLayers }}</span>

      <div
        class="v-track"
        role="slider"
        aria-label="切片层高度滑块"
        aria-orientation="vertical"
        :aria-valuemin="isReady ? 1 : 0"
        :aria-valuemax="isReady ? totalLayers : 0"
        :aria-valuenow="currentLayerNumber"
        @pointerdown="onTrackPointerDown"
        @pointermove="onTrackPointerMove"
        @pointerup="onTrackPointerUp"
        @pointercancel="onTrackPointerUp"
      >
        <div ref="trackRef" class="v-track-inner">
          <div class="v-track-rail" />
          <div class="v-track-fill" :style="{ height: `${progressPct}%` }" />
          <div class="v-thumb" :style="{ bottom: `calc(${progressPct}% - 5px)` }" />
        </div>

        <div ref="readoutRef" class="layer-readout" :style="{ bottom: readoutBottom }">
          <button
            v-if="!editingLayer"
            type="button"
            class="readout-btn"
            title="点击输入目标层号"
            @click="startLayerEdit"
          >
            <span class="readout-main mono">{{ currentLayerNumber }} / {{ totalLayers }}</span>
            <span class="readout-sub mono">({{ currentZText }})</span>
          </button>
          <CommitNumberInput
            v-else
            class="readout-input"
            :model-value="currentLayerNumber"
            :min="1"
            :max="Math.max(1, totalLayers)"
            :step="1"
            :precision="0"
            :disabled="!isReady"
            aria-label="层号跳转"
            @commit="commitLayerNumber"
            @cancel="editingLayer = false"
            @blur="editingLayer = false"
          />
        </div>
      </div>

      <span class="track-limit mono">0</span>
    </aside>

    <section class="layer-telemetry" aria-label="当前层状态">
      <div class="telemetry-head">
        <span class="telemetry-title">当前层状态</span>
        <span class="telemetry-status" :class="telemetryStatusClass">
          {{ telemetryStatus }}
        </span>
      </div>

      <div class="telemetry-row">
        <span>Z 轴高度:</span>
        <strong class="mono">{{ currentZText }}</strong>
      </div>
      <div class="telemetry-row">
        <span>喷射覆盖率:</span>
        <strong class="mono">{{ coverageText }}</strong>
      </div>
      <div class="telemetry-row">
        <span>画布像素:</span>
        <strong class="mono">{{ pixelText }}</strong>
      </div>
      <div class="telemetry-row">
        <span>图层缓存:</span>
        <strong class="mono">{{ store.cacheCount }} / {{ store.cacheCapacity }}</strong>
      </div>

      <button
        v-if="store.layerLoadError"
        type="button"
        class="telemetry-retry"
        @click="store.requestLayer(store.currentLayerIndex)"
      >
        重试加载
      </button>

      <div v-if="chartGeometry" class="coverage-chart">
        <svg viewBox="0 0 208 48" preserveAspectRatio="none" aria-hidden="true">
          <line x1="0" y1="12" x2="208" y2="12" class="chart-grid-line" />
          <line x1="0" y1="24" x2="208" y2="24" class="chart-grid-line" />
          <line x1="0" y1="36" x2="208" y2="36" class="chart-grid-line" />
          <path :d="chartGeometry.area" class="chart-area" />
          <path :d="chartGeometry.line" class="chart-line" />
        </svg>
        <div class="chart-labels mono">
          <span>0 层</span>
          <span>{{ totalLayers }} 层</span>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.layer-hud-layer {
  position: absolute;
  inset: 0;
  z-index: 16;
  pointer-events: none;
}

.layer-slider,
.layer-telemetry {
  pointer-events: auto;
}

.layer-slider {
  position: absolute;
  top: 130px;
  right: 16px;
  bottom: 240px;
  width: 48px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  user-select: none;
}

.track-limit {
  color: var(--text-muted);
  font-size: 11px;
  line-height: 1;
}

.v-track {
  position: relative;
  flex: 1;
  width: 48px;
  min-height: 120px;
  padding: 6px 0;
  cursor: ns-resize;
  touch-action: none;
}

.v-track-inner {
  position: absolute;
  top: 6px;
  bottom: 6px;
  left: 50%;
  width: 4px;
  transform: translateX(-50%);
}

.v-track-rail,
.v-track-fill {
  position: absolute;
  left: 0;
  width: 4px;
  border-radius: var(--radius-xs);
}

.v-track-rail {
  top: 0;
  bottom: 0;
  background: var(--border-control);
}

.v-track-fill {
  bottom: 0;
  background: var(--accent-primary);
}

.v-thumb {
  position: absolute;
  left: 50%;
  width: 10px;
  height: 10px;
  transform: translateX(-50%);
  border: 2px solid var(--accent-primary);
  border-radius: var(--radius-xs);
  background: var(--bg-card);
  box-shadow: 0 0 0 3px var(--accent-ring);
}

.layer-readout {
  position: absolute;
  left: -114px;
  width: 104px;
  z-index: 2;
}

.readout-btn {
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 6px 8px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-hud);
  box-shadow: var(--shadow-hud);
  backdrop-filter: blur(12px);
}

.readout-btn:hover {
  border-color: var(--border-control);
}

.readout-main {
  color: var(--text-primary);
  font-size: 11px;
  font-weight: 600;
  line-height: 1.25;
}

.readout-sub {
  color: var(--text-muted);
  font-size: var(--font-size-micro);
  line-height: 1.25;
}

.readout-input {
  width: 100%;
}

.layer-telemetry {
  position: absolute;
  right: 16px;
  bottom: 12px;
  width: 232px;
  padding: 10px 12px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-card);
  box-shadow: var(--shadow-hud);
  user-select: none;
}

.telemetry-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 6px;
}

.telemetry-title {
  color: var(--text-primary);
  font-size: 12px;
  font-weight: 600;
}

.telemetry-status {
  padding: 1px 6px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-xs);
  background: var(--bg-input);
  color: var(--text-secondary);
  font-size: var(--font-size-micro);
  line-height: 1.5;
}

.telemetry-status.ready {
  color: var(--status-ready);
}

.telemetry-status.loading {
  color: var(--accent-primary);
}

.telemetry-status.error {
  border-color: var(--border-danger);
  color: var(--status-danger);
}

.telemetry-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  color: var(--text-secondary);
  font-size: 12px;
  line-height: 1.45;
}

.telemetry-row strong {
  color: var(--text-primary);
  font-weight: 500;
  white-space: nowrap;
}

.telemetry-retry {
  margin-top: 6px;
  width: 100%;
  height: 26px;
  border: 1px solid var(--border-danger);
  border-radius: var(--radius-xs);
  background: var(--status-danger-soft);
  color: var(--status-danger);
  font-size: 11px;
}

.telemetry-retry:hover {
  background: var(--status-danger-hover);
}

.coverage-chart {
  margin-top: 8px;
}

.coverage-chart svg {
  display: block;
  width: 100%;
  height: 48px;
  overflow: visible;
}

.chart-grid-line {
  stroke: var(--chart-grid);
  stroke-width: 1;
  vector-effect: non-scaling-stroke;
}

.chart-area {
  fill: var(--chart-fill);
  stroke: none;
}

.chart-line {
  fill: none;
  stroke: var(--accent-primary);
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
  vector-effect: non-scaling-stroke;
}

.chart-labels {
  display: flex;
  justify-content: space-between;
  margin-top: 3px;
  color: var(--text-muted);
  font-size: var(--font-size-micro);
}
</style>

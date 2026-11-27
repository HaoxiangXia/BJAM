<script setup lang="ts">
import {
  ChevronDown,
  ChevronUp,
  Grid,
  Maximize2,
  Pause,
  Play,
  ScanSearch,
  SlidersHorizontal,
} from 'lucide-vue-next'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { fetchSliceLayerBlob } from '../api/client'
import type { LayerMeta, SliceJobStatusResponse, Vec3 } from '../types/slicer'
import { LruBitmapCache } from '../utils/lruBitmapCache'

const props = defineProps<{
  sliceJob: SliceJobStatusResponse | null
  buildVolume: Vec3
  currentLayerIndex: number
  currentLayerMeta: LayerMeta | null
  currentLayerZMm: number | null
}>()

const emit = defineEmits<{
  (e: 'update:currentLayerIndex', index: number): void
}>()

const stageRef = ref<HTMLDivElement | null>(null)
const canvasRef = ref<HTMLCanvasElement | null>(null)

// Canvas pan & zoom transform (screenPx = imagePx * scale + offset)
const zoomScale = ref(1)
const panX = ref(0)
const panY = ref(0)
let isPanning = false
let lastPointerX = 0
let lastPointerY = 0
let hasAutoFittedForJob = false

// Overlays
const showRulerGrid = ref(true)
const showSwathLines = ref(false)
const swathNozzleCount = ref(128)

// Playback
const isPlaying = ref(false)
const playbackFps = ref(12)
let playTimer: number | null = null

// LRU Cache & Fetch orchestration
const CACHE_CAPACITY = 30
const PREFETCH_RADIUS = 3
const bitmapCache = new LruBitmapCache<ImageBitmap>(CACHE_CAPACITY)
const cacheCount = ref(0)
const loadingLayer = ref(false)
const layerLoadError = ref<string | null>(null)
let activeFetchController: AbortController | null = null
let prefetchController: AbortController | null = null
let prefetchDebounceTimer: number | null = null
let activeBitmap: ImageBitmap | null = null
let resizeObserver: ResizeObserver | null = null

const totalLayers = computed(() => props.sliceJob?.total_layers ?? 0)
const isJobReady = computed(() => props.sliceJob?.status === 'completed' && totalLayers.value > 0)
const imgWidth = computed(() => props.sliceJob?.image_width_px ?? 0)
const imgHeight = computed(() => props.sliceJob?.image_height_px ?? 0)
const mmPerPx = computed(() => props.sliceJob?.mm_per_px ?? 25.4 / 600)

function clearAllLayerResources() {
  activeFetchController?.abort()
  activeFetchController = null
  prefetchController?.abort()
  prefetchController = null
  if (prefetchDebounceTimer !== null) {
    window.clearTimeout(prefetchDebounceTimer)
    prefetchDebounceTimer = null
  }
  stopPlayback()
  activeBitmap = null
  bitmapCache.clear()
  cacheCount.value = 0
  hasAutoFittedForJob = false
  layerLoadError.value = null
  drawCanvas()
}

function fitToWindow(): boolean {
  const stage = stageRef.value
  const w = imgWidth.value
  const h = imgHeight.value
  if (!stage || w <= 0 || h <= 0 || stage.clientWidth <= 0 || stage.clientHeight <= 0) {
    return false
  }

  const rect = stage.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) {
    return false
  }

  const pad = 44
  const availW = Math.max(80, rect.width - pad * 2)
  const availH = Math.max(80, rect.height - pad * 2)
  const scale = Math.min(availW / w, availH / h)

  zoomScale.value = scale
  panX.value = (rect.width - w * scale) / 2
  panY.value = (rect.height - h * scale) / 2
  drawCanvas()
  return true
}

function tryAutoFit() {
  if (!isJobReady.value || hasAutoFittedForJob) return
  if (fitToWindow()) {
    hasAutoFittedForJob = true
  }
}

function zoomToPixelInspect(targetScale = 12) {
  const stage = stageRef.value
  const w = imgWidth.value
  const h = imgHeight.value
  if (!stage || w <= 0 || h <= 0) return

  const rect = stage.getBoundingClientRect()
  // Focus on transformed model center if available, otherwise canvas center
  let focusImgX = w / 2
  let focusImgY = h / 2
  const bounds = props.sliceJob?.transformed_bounds_mm
  if (bounds && mmPerPx.value > 0) {
    const cxMm = (bounds.min[0] + bounds.max[0]) / 2
    const cyMm = (bounds.min[1] + bounds.max[1]) / 2
    focusImgX = cxMm / mmPerPx.value
    focusImgY = h - cyMm / mmPerPx.value
  }

  zoomScale.value = targetScale
  panX.value = rect.width / 2 - focusImgX * targetScale
  panY.value = rect.height / 2 - focusImgY * targetScale
  drawCanvas()
}

function drawCanvas() {
  const canvas = canvasRef.value
  const stage = stageRef.value
  if (!canvas || !stage) return

  const dpr = window.devicePixelRatio || 1
  const width = stage.clientWidth
  const height = stage.clientHeight
  if (width <= 0 || height <= 0) return

  const targetW = Math.round(width * dpr)
  const targetH = Math.round(height * dpr)
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW
    canvas.height = targetH
  }

  const ctx = canvas.getContext('2d')
  if (!ctx) return

  ctx.save()
  ctx.scale(dpr, dpr)

  // Clear stage backdrop
  ctx.fillStyle = '#090b0f'
  ctx.fillRect(0, 0, width, height)

  const iw = imgWidth.value
  const ih = imgHeight.value
  if (!isJobReady.value || iw <= 0 || ih <= 0) {
    ctx.restore()
    return
  }

  const s = zoomScale.value
  const ox = panX.value
  const oy = panY.value
  const drawW = iw * s
  const drawH = ih * s

  // Print area framing plate
  ctx.fillStyle = '#10141b'
  ctx.fillRect(ox, oy, drawW, drawH)

  // Mandatory nearest-neighbor interpolation for crisp 1-bit pixel boundary inspection
  ctx.imageSmoothingEnabled = false
  if (activeBitmap) {
    ctx.drawImage(activeBitmap, ox, oy, drawW, drawH)
  }

  // Build area perimeter
  ctx.strokeStyle = 'rgba(34, 184, 207, 0.7)'
  ctx.lineWidth = 1
  ctx.strokeRect(ox + 0.5, oy + 0.5, Math.max(1, drawW - 1), Math.max(1, drawH - 1))

  // Clip overlays to slice canvas region
  ctx.save()
  ctx.beginPath()
  ctx.rect(ox, oy, drawW, drawH)
  ctx.clip()

  // Optional 10 mm physical ruler grid (origin at bottom-left x=0, y=0)
  if (showRulerGrid.value && mmPerPx.value > 0) {
    const pxPerMm = 1 / mmPerPx.value
    const step10Px = 10 * pxPerMm * s
    const step50Px = 50 * pxPerMm * s

    if (step10Px >= 6) {
      ctx.strokeStyle = 'rgba(34, 184, 207, 0.16)'
      ctx.lineWidth = 1
      ctx.beginPath()
      for (let mm = 10; mm < props.buildVolume.x; mm += 10) {
        if (mm % 50 === 0) continue
        const x = ox + mm * pxPerMm * s
        ctx.moveTo(x, oy)
        ctx.lineTo(x, oy + drawH)
      }
      for (let mm = 10; mm < props.buildVolume.y; mm += 10) {
        if (mm % 50 === 0) continue
        const y = oy + drawH - mm * pxPerMm * s
        ctx.moveTo(ox, y)
        ctx.lineTo(ox + drawW, y)
      }
      ctx.stroke()
    }

    if (step50Px >= 10) {
      ctx.strokeStyle = 'rgba(34, 184, 207, 0.34)'
      ctx.lineWidth = 1
      ctx.beginPath()
      for (let mm = 50; mm < props.buildVolume.x; mm += 50) {
        const x = ox + mm * pxPerMm * s
        ctx.moveTo(x, oy)
        ctx.lineTo(x, oy + drawH)
      }
      for (let mm = 50; mm < props.buildVolume.y; mm += 50) {
        const y = oy + drawH - mm * pxPerMm * s
        ctx.moveTo(ox, y)
        ctx.lineTo(ox + drawW, y)
      }
      ctx.stroke()
    }
  }

  // Optional Multi-Nozzle Swath Grid lines along Y (nozzleCount pixels per swath)
  if (showSwathLines.value && swathNozzleCount.value >= 1) {
    const swathH = swathNozzleCount.value * s
    if (swathH >= 3) {
      ctx.strokeStyle = 'rgba(245, 159, 0, 0.58)'
      ctx.lineWidth = 1
      ctx.setLineDash([5, 4])
      ctx.beginPath()
      let swathIdx = 0
      for (let py = ih - swathNozzleCount.value; py > 0; py -= swathNozzleCount.value) {
        const y = oy + py * s
        ctx.moveTo(ox, y)
        ctx.lineTo(ox + drawW, y)
        swathIdx += 1
        if (swathIdx > 2000) break
      }
      ctx.stroke()
      ctx.setLineDash([])
    }
  }

  // Pixel grid overlay when zoomed in >= 8x
  if (s >= 8) {
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)'
    ctx.lineWidth = 1
    const startX = Math.max(0, Math.floor(-ox / s))
    const endX = Math.min(iw, Math.ceil((width - ox) / s))
    const startY = Math.max(0, Math.floor(-oy / s))
    const endY = Math.min(ih, Math.ceil((height - oy) / s))
    if (endX - startX <= 260 && endY - startY <= 260) {
      ctx.beginPath()
      for (let px = startX; px <= endX; px++) {
        const x = ox + px * s
        ctx.moveTo(x, oy + startY * s)
        ctx.lineTo(x, oy + endY * s)
      }
      for (let py = startY; py <= endY; py++) {
        const y = oy + py * s
        ctx.moveTo(ox + startX * s, y)
        ctx.lineTo(ox + endX * s, y)
      }
      ctx.stroke()
    }
  }

  ctx.restore()
  ctx.restore()
}

async function fetchAndDecodeBitmap(
  jobId: string,
  layerIndex: number,
  signal: AbortSignal,
): Promise<ImageBitmap> {
  const blob = await fetchSliceLayerBlob(jobId, layerIndex, signal)
  if (signal.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }
  const bitmap = await createImageBitmap(blob)
  // Guard if job changed or request aborted while decoding
  if (signal.aborted || props.sliceJob?.job_id !== jobId) {
    bitmap.close()
    throw new DOMException('Aborted', 'AbortError')
  }
  return bitmap
}

function schedulePrefetch(jobId: string, centerIndex: number) {
  if (prefetchDebounceTimer !== null) {
    window.clearTimeout(prefetchDebounceTimer)
  }
  prefetchController?.abort()

  prefetchDebounceTimer = window.setTimeout(() => {
    const total = totalLayers.value
    if (!isJobReady.value || props.sliceJob?.job_id !== jobId || total <= 0) return

    const controller = new AbortController()
    prefetchController = controller

    const targets: number[] = []
    for (let d = 1; d <= PREFETCH_RADIUS; d++) {
      if (centerIndex + d < total) targets.push(centerIndex + d)
      if (centerIndex - d >= 0) targets.push(centerIndex - d)
    }

    void (async () => {
      for (const idx of targets) {
        if (controller.signal.aborted) return
        if (bitmapCache.has(idx)) continue
        try {
          const bmp = await fetchAndDecodeBitmap(jobId, idx, controller.signal)
          if (controller.signal.aborted || props.sliceJob?.job_id !== jobId) {
            bmp.close()
            return
          }
          bitmapCache.set(idx, bmp)
          cacheCount.value = bitmapCache.size
        } catch {
          if (controller.signal.aborted) return
        }
      }
    })()
  }, 120)
}

async function loadLayer(index: number) {
  const job = props.sliceJob
  if (!job || job.status !== 'completed' || job.total_layers <= 0) {
    activeBitmap = null
    drawCanvas()
    return
  }

  layerLoadError.value = null
  const cached = bitmapCache.get(index)
  if (cached) {
    activeBitmap = cached
    cacheCount.value = bitmapCache.size
    drawCanvas()
    schedulePrefetch(job.job_id, index)
    return
  }

  // Cancel any stale in-flight request before starting the new layer fetch
  activeFetchController?.abort()
  const controller = new AbortController()
  activeFetchController = controller
  loadingLayer.value = true

  try {
    const bmp = await fetchAndDecodeBitmap(job.job_id, index, controller.signal)
    if (controller.signal.aborted || props.sliceJob?.job_id !== job.job_id) {
      bmp.close()
      return
    }
    bitmapCache.set(index, bmp)
    cacheCount.value = bitmapCache.size
    if (props.currentLayerIndex === index) {
      activeBitmap = bmp
      drawCanvas()
    }
    schedulePrefetch(job.job_id, index)
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return
    }
    layerLoadError.value = err instanceof Error ? err.message : '切片图像加载失败'
  } finally {
    if (activeFetchController === controller) {
      loadingLayer.value = false
    }
  }
}

function stepLayer(delta: number) {
  if (!isJobReady.value) return
  const next = Math.max(0, Math.min(totalLayers.value - 1, props.currentLayerIndex + delta))
  emit('update:currentLayerIndex', next)
}

function onSliderInput(e: Event) {
  const val = Number((e.target as HTMLInputElement).value)
  if (Number.isFinite(val)) {
    emit('update:currentLayerIndex', val)
  }
}

function onLayerJumpChange(e: Event) {
  const input = e.target as HTMLInputElement
  const oneBased = Number(input.value)
  if (!Number.isFinite(oneBased)) {
    input.value = String(props.currentLayerIndex + 1)
    return
  }
  const clamped = Math.max(1, Math.min(totalLayers.value, Math.round(oneBased)))
  emit('update:currentLayerIndex', clamped - 1)
  input.value = String(clamped)
}

function startPlayback() {
  if (!isJobReady.value || totalLayers.value <= 1) return
  isPlaying.value = true
  const intervalMs = Math.max(25, Math.round(1000 / playbackFps.value))
  if (playTimer !== null) window.clearInterval(playTimer)
  playTimer = window.setInterval(() => {
    if (!isJobReady.value) {
      stopPlayback()
      return
    }
    const next = props.currentLayerIndex + 1 >= totalLayers.value ? 0 : props.currentLayerIndex + 1
    emit('update:currentLayerIndex', next)
  }, intervalMs)
}

function stopPlayback() {
  isPlaying.value = false
  if (playTimer !== null) {
    window.clearInterval(playTimer)
    playTimer = null
  }
}

function togglePlayback() {
  if (isPlaying.value) {
    stopPlayback()
  } else {
    startPlayback()
  }
}

function onWheel(e: WheelEvent) {
  if (!isJobReady.value || !stageRef.value) return
  e.preventDefault()
  const rect = stageRef.value.getBoundingClientRect()
  const mouseX = e.clientX - rect.left
  const mouseY = e.clientY - rect.top

  const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18
  const nextScale = Math.max(0.005, Math.min(80, zoomScale.value * factor))
  const ratio = nextScale / zoomScale.value

  panX.value = mouseX - (mouseX - panX.value) * ratio
  panY.value = mouseY - (mouseY - panY.value) * ratio
  zoomScale.value = nextScale
  drawCanvas()
}

function onPointerDown(e: PointerEvent) {
  if (!isJobReady.value) return
  if (e.button !== 0 && e.button !== 1) return
  isPanning = true
  lastPointerX = e.clientX
  lastPointerY = e.clientY
  ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
}

function onPointerMove(e: PointerEvent) {
  if (!isPanning) return
  panX.value += e.clientX - lastPointerX
  panY.value += e.clientY - lastPointerY
  lastPointerX = e.clientX
  lastPointerY = e.clientY
  drawCanvas()
}

function onPointerUp(e: PointerEvent) {
  if (!isPanning) return
  isPanning = false
  try {
    ;(e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId)
  } catch {
    // Ignore if already released
  }
}

function handleKeyDown(e: KeyboardEvent) {
  if (!isJobReady.value) return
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
    stepLayer(1)
  } else if (e.key === 'ArrowDown') {
    e.preventDefault()
    stepLayer(-1)
  } else if (e.key === ' ') {
    e.preventDefault()
    togglePlayback()
  }
}

onMounted(() => {
  if (stageRef.value) {
    resizeObserver = new ResizeObserver(() => {
      if (isJobReady.value && !hasAutoFittedForJob) {
        tryAutoFit()
      } else {
        drawCanvas()
      }
    })
    resizeObserver.observe(stageRef.value)
  }
  window.addEventListener('keydown', handleKeyDown)
  if (isJobReady.value) {
    tryAutoFit()
    void nextTick(() => {
      window.requestAnimationFrame(() => tryAutoFit())
    })
    void loadLayer(props.currentLayerIndex)
  } else {
    drawCanvas()
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleKeyDown)
  resizeObserver?.disconnect()
  clearAllLayerResources()
})

watch(
  () => [props.sliceJob?.job_id ?? null, props.sliceJob?.status ?? null],
  ([jobId, status], [prevJobId]) => {
    if (jobId !== prevJobId) {
      clearAllLayerResources()
    }
    if (jobId && status === 'completed') {
      tryAutoFit()
      void nextTick(() => {
        window.requestAnimationFrame(() => tryAutoFit())
      })
      void loadLayer(props.currentLayerIndex)
    }
  },
)

watch(
  () => props.currentLayerIndex,
  (idx) => {
    if (isJobReady.value) {
      void loadLayer(idx)
    }
  },
)

watch(
  () => [showRulerGrid.value, showSwathLines.value, swathNozzleCount.value],
  () => {
    drawCanvas()
  },
)

watch(playbackFps, () => {
  if (isPlaying.value) {
    startPlayback()
  }
})
</script>

<template>
  <div class="slice-viewer">
    <!-- Stage Canvas -->
    <div ref="stageRef" class="slice-stage">
      <canvas
        ref="canvasRef"
        class="slice-canvas"
        @wheel="onWheel"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
      />

      <!-- Empty / Pending State -->
      <div v-if="!isJobReady" class="stage-empty">
        <SlidersHorizontal :size="28" :stroke-width="1.5" />
        <div class="stage-empty-title">尚无切片图像输出</div>
        <div class="stage-empty-desc">
          请在右侧配置打印工艺参数后点击“开始执行切片”，完成后可在此进行微米级像素检视。
        </div>
      </div>

      <!-- Top-Left HUD -->
      <div v-if="isJobReady" class="hud-left">
        <div class="hud-row primary">
          <span class="hud-layer mono">第 {{ currentLayerIndex + 1 }} / {{ totalLayers }} 层</span>
          <span class="hud-z mono">
            Z = {{ currentLayerZMm !== null ? currentLayerZMm.toFixed(3) : '—' }} mm
          </span>
        </div>
        <div class="hud-row meta mono">
          <span>{{ buildVolume.x }} × {{ buildVolume.y }} mm</span>
          <span>{{ imgWidth }} × {{ imgHeight }} px</span>
          <span>
            喷射覆盖率
            {{ currentLayerMeta ? `${currentLayerMeta.coverage_pct.toFixed(2)}%` : '—' }}
          </span>
        </div>
        <div class="hud-row sub mono">
          <span>缩放 {{ (zoomScale * 100).toFixed(0) }}%</span>
          <span>LRU 缓存 {{ cacheCount }} / {{ CACHE_CAPACITY }}</span>
          <span v-if="loadingLayer" class="loading-dot">加载中…</span>
        </div>
      </div>

      <!-- Top-Right Overlay Controls -->
      <div v-if="isJobReady" class="hud-right">
        <div class="tool-group">
          <button type="button" class="tool-btn" title="适应窗口" @click="fitToWindow">
            <Maximize2 :size="13" />
            适应窗口
          </button>
          <button
            type="button"
            class="tool-btn"
            title="放大至 12x 观察单像素边界"
            @click="zoomToPixelInspect(12)"
          >
            <ScanSearch :size="13" />
            像素检视 (12x)
          </button>
        </div>

        <div class="tool-group">
          <button
            type="button"
            class="tool-btn"
            :class="{ active: showRulerGrid }"
            @click="showRulerGrid = !showRulerGrid"
          >
            <Grid :size="13" />
            标尺网格 (10mm)
          </button>
          <button
            type="button"
            class="tool-btn"
            :class="{ active: showSwathLines }"
            @click="showSwathLines = !showSwathLines"
          >
            Swath 条带
          </button>
          <label v-if="showSwathLines" class="swath-nozzle-input">
            <span>喷嘴</span>
            <input
              v-model.number="swathNozzleCount"
              type="number"
              min="16"
              max="2048"
              step="16"
              class="mono"
            />
          </label>
        </div>
      </div>

      <div v-if="layerLoadError" class="layer-error-banner" role="alert">
        {{ layerLoadError }}
      </div>
    </div>

    <!-- Bottom Layer Scrubber Bar -->
    <div class="scrubber-bar" :class="{ disabled: !isJobReady }">
      <div class="scrub-controls">
        <button
          type="button"
          class="scrub-btn"
          :disabled="!isJobReady"
          title="自动播放 / 暂停 (Space)"
          @click="togglePlayback"
        >
          <Pause v-if="isPlaying" :size="14" />
          <Play v-else :size="14" />
        </button>

        <select
          v-model.number="playbackFps"
          aria-label="播放帧率"
          class="fps-select mono"
          :disabled="!isJobReady"
        >
          <option :value="5">5 fps</option>
          <option :value="12">12 fps</option>
          <option :value="24">24 fps</option>
          <option :value="30">30 fps</option>
        </select>

        <button
          type="button"
          class="scrub-btn"
          :disabled="!isJobReady || currentLayerIndex <= 0"
          title="上一层 (↓)"
          @click="stepLayer(-1)"
        >
          <ChevronDown :size="15" />
        </button>
        <button
          type="button"
          class="scrub-btn"
          :disabled="!isJobReady || currentLayerIndex >= totalLayers - 1"
          title="下一层 (↑)"
          @click="stepLayer(1)"
        >
          <ChevronUp :size="15" />
        </button>
      </div>

      <input
        type="range"
        class="layer-slider"
        :disabled="!isJobReady"
        :min="0"
        :max="Math.max(0, totalLayers - 1)"
        :value="currentLayerIndex"
        aria-label="切片层滑块"
        @input="onSliderInput"
      />

      <div class="jump-box">
        <span class="jump-label">层号</span>
        <input
          type="number"
          class="jump-input mono"
          :disabled="!isJobReady"
          :min="1"
          :max="Math.max(1, totalLayers)"
          :value="isJobReady ? currentLayerIndex + 1 : 0"
          aria-label="直接跳转层号"
          @change="onLayerJumpChange"
        />
        <span class="jump-total mono">/ {{ totalLayers }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.slice-viewer {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  background: #090b0f;
  overflow: hidden;
}

.slice-stage {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  user-select: none;
}

.slice-canvas {
  display: block;
  width: 100%;
  height: 100%;
  cursor: grab;
  touch-action: none;
}

.slice-canvas:active {
  cursor: grabbing;
}

.stage-empty {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: var(--text-muted);
  text-align: center;
  padding: 24px;
  pointer-events: none;
}

.stage-empty-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-secondary);
}

.stage-empty-desc {
  max-width: 340px;
  font-size: 12px;
  line-height: 1.5;
}

.hud-left {
  position: absolute;
  top: 12px;
  left: 12px;
  z-index: 10;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 11px;
  background: rgba(17, 20, 24, 0.88);
  border: 1px solid var(--border-machined);
  border-radius: 4px;
  backdrop-filter: blur(8px);
  pointer-events: none;
}

.hud-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.hud-row.primary {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
}

.hud-z {
  color: var(--accent-primary);
}

.hud-row.meta {
  font-size: 11px;
  color: var(--text-secondary);
}

.hud-row.sub {
  font-size: 11px;
  color: var(--text-muted);
}

.loading-dot {
  color: var(--accent-warning);
}

.hud-right {
  position: absolute;
  top: 12px;
  right: 12px;
  z-index: 20;
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
  pointer-events: none;
}

.tool-group {
  display: inline-flex;
  align-items: center;
  background: rgba(23, 27, 33, 0.9);
  border: 1px solid var(--border-machined);
  border-radius: 4px;
  backdrop-filter: blur(8px);
  overflow: hidden;
  pointer-events: auto;
}

.tool-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 9px;
  font-size: 12px;
  color: var(--text-secondary);
  background: transparent;
  border: none;
  border-right: 1px solid var(--border-machined);
  cursor: pointer;
}

.tool-btn:last-child {
  border-right: none;
}

.tool-btn:hover {
  background: rgba(255, 255, 255, 0.06);
  color: var(--text-primary);
}

.tool-btn.active {
  background: rgba(34, 184, 207, 0.18);
  color: var(--accent-primary);
}

.swath-nozzle-input {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 0 8px;
  font-size: 11px;
  color: var(--text-muted);
}

.swath-nozzle-input input {
  width: 54px;
  padding: 3px 5px;
  font-size: 11px;
  color: var(--accent-warning);
  background: var(--bg-well);
  border: 1px solid var(--border-machined);
  border-radius: 3px;
  outline: none;
}

.layer-error-banner {
  position: absolute;
  bottom: 12px;
  left: 12px;
  padding: 7px 10px;
  font-size: 12px;
  background: rgba(45, 16, 20, 0.92);
  border: 1px solid var(--accent-danger);
  border-radius: 4px;
  color: #ffc9c9;
}

.scrubber-bar {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 14px;
  background: var(--bg-panel);
  border-top: 1px solid var(--border-machined);
}

.scrubber-bar.disabled {
  opacity: 0.55;
}

.scrub-controls {
  display: flex;
  align-items: center;
  gap: 5px;
}

.scrub-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  color: var(--text-primary);
  background: var(--bg-well);
  border: 1px solid var(--border-machined);
  border-radius: 3px;
  cursor: pointer;
}

.scrub-btn:hover:not(:disabled) {
  border-color: var(--accent-primary);
  color: var(--accent-primary);
}

.scrub-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.fps-select {
  height: 28px;
  padding: 0 6px;
  font-size: 11px;
  color: var(--text-secondary);
  background: var(--bg-well);
  border: 1px solid var(--border-machined);
  border-radius: 3px;
  outline: none;
}

.layer-slider {
  flex: 1;
  min-width: 100px;
  accent-color: var(--accent-primary);
  cursor: pointer;
}

.jump-box {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-secondary);
}

.jump-label {
  font-size: 11px;
  color: var(--text-muted);
}

.jump-input {
  width: 62px;
  padding: 4px 6px;
  font-size: 12px;
  color: var(--text-primary);
  background: var(--bg-well);
  border: 1px solid var(--border-machined);
  border-radius: 3px;
  outline: none;
}

.jump-input:focus {
  border-color: var(--accent-primary);
}

.jump-total {
  font-size: 12px;
  color: var(--text-muted);
}
</style>

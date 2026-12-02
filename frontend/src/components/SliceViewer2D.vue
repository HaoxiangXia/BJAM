<script setup lang="ts">
import { Grid, Maximize2, ScanSearch, SlidersHorizontal } from 'lucide-vue-next'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useSlicerStore } from '../stores/slicerStore'
import { clamp2DZoom, compute2DDrawParams } from '../utils/sliceRender'
import CommitNumberInput from './CommitNumberInput.vue'

const store = useSlicerStore()

const stageRef = ref<HTMLDivElement | null>(null)
const canvasRef = ref<HTMLCanvasElement | null>(null)

const zoomScale = ref(1)
const panX = ref(0)
const panY = ref(0)
let isPanning = false
let lastPointerX = 0
let lastPointerY = 0
let hasAutoFittedForJobId: string | null = null

const showRulerGrid = ref(true)
const showSwathLines = ref(false)
const swathNozzleCount = ref(128)
let resizeObserver: ResizeObserver | null = null

const isJobReady = computed(() => store.hasCompletedSlice)
const imgWidth = computed(() => store.sliceJob?.image_width_px ?? 0)
const imgHeight = computed(() => store.sliceJob?.image_height_px ?? 0)
const mmPerPx = computed(() => store.sliceJob?.mm_per_px ?? 25.4 / 600)

function getFitScale(): number {
  const stage = stageRef.value
  const w = imgWidth.value
  const h = imgHeight.value
  if (!stage || w <= 0 || h <= 0) return 0.1
  const rect = stage.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return 0.1
  const pad = 36
  const availW = Math.max(60, rect.width - pad * 2)
  const availH = Math.max(60, rect.height - pad * 2)
  return Math.min(availW / w, availH / h)
}

function fitToWindow(): boolean {
  const stage = stageRef.value
  const w = imgWidth.value
  const h = imgHeight.value
  if (!stage || w <= 0 || h <= 0) return false
  const rect = stage.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return false

  const scale = getFitScale()
  zoomScale.value = scale
  panX.value = (rect.width - w * scale) / 2
  panY.value = (rect.height - h * scale) / 2
  drawCanvas()
  return true
}

function tryAutoFit() {
  const jobId = store.sliceJob?.job_id ?? null
  if (!isJobReady.value || !jobId || hasAutoFittedForJobId === jobId) return
  if (fitToWindow()) {
    hasAutoFittedForJobId = jobId
  }
}

function zoomToPixelInspect(targetScale = 12) {
  const stage = stageRef.value
  const w = imgWidth.value
  const h = imgHeight.value
  if (!stage || w <= 0 || h <= 0) return

  const rect = stage.getBoundingClientRect()
  let focusImgX = w / 2
  let focusImgY = h / 2
  const bounds = store.sliceJob?.transformed_bounds_mm
  if (bounds && mmPerPx.value > 0) {
    const cxMm = (bounds.min[0] + bounds.max[0]) / 2
    const cyMm = (bounds.min[1] + bounds.max[1]) / 2
    focusImgX = cxMm / mmPerPx.value
    focusImgY = h - cyMm / mmPerPx.value
  }

  const clamped = clamp2DZoom(targetScale, getFitScale())
  zoomScale.value = clamped
  panX.value = rect.width / 2 - focusImgX * clamped
  panY.value = rect.height / 2 - focusImgY * clamped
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

  ctx.fillStyle = '#090b0f'
  ctx.fillRect(0, 0, width, height)

  const iw = imgWidth.value
  const ih = imgHeight.value
  if (!isJobReady.value || iw <= 0 || ih <= 0) {
    ctx.restore()
    return
  }

  const drawParams = compute2DDrawParams({
    originX: panX.value,
    originY: panY.value,
    imageWidthPx: iw,
    imageHeightPx: ih,
    zoomScale: zoomScale.value,
    display: store.displayOptions,
  })

  const { drawX: ox, drawY: oy, drawW, drawH } = drawParams
  const s = zoomScale.value

  // Base plate
  ctx.fillStyle = '#000000'
  ctx.fillRect(ox, oy, drawW, drawH)

  const bitmap = store.activeLayerBitmap
  if (bitmap) {
    ctx.save()
    ctx.beginPath()
    ctx.rect(ox, oy, drawW, drawH)
    ctx.clip()

    ctx.imageSmoothingEnabled = drawParams.imageSmoothingEnabled
    ctx.translate(drawParams.translateX, drawParams.translateY)
    ctx.scale(drawParams.scaleX, drawParams.scaleY)
    ctx.drawImage(bitmap, 0, 0, drawW, drawH)

    if (drawParams.invertPolarity) {
      ctx.globalCompositeOperation = 'difference'
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, drawW, drawH)
    }
    ctx.restore()
  }

  // Build area border
  ctx.strokeStyle = 'rgba(34, 184, 207, 0.72)'
  ctx.lineWidth = 1
  ctx.strokeRect(ox + 0.5, oy + 0.5, Math.max(1, drawW - 1), Math.max(1, drawH - 1))

  // Clip overlays to slice area
  ctx.save()
  ctx.beginPath()
  ctx.rect(ox, oy, drawW, drawH)
  ctx.clip()

  // 10 mm / 50 mm physical ruler grid
  if (showRulerGrid.value && mmPerPx.value > 0) {
    const pxPerMm = 1 / mmPerPx.value
    const step10Px = 10 * pxPerMm * s
    const step50Px = 50 * pxPerMm * s

    if (step10Px >= 6) {
      ctx.strokeStyle = 'rgba(34, 184, 207, 0.18)'
      ctx.lineWidth = 1
      ctx.beginPath()
      for (let mm = 10; mm < store.viewBedSize.x; mm += 10) {
        if (mm % 50 === 0) continue
        const x = ox + mm * pxPerMm * s
        ctx.moveTo(x, oy)
        ctx.lineTo(x, oy + drawH)
      }
      for (let mm = 10; mm < store.viewBedSize.y; mm += 10) {
        if (mm % 50 === 0) continue
        const y = oy + drawH - mm * pxPerMm * s
        ctx.moveTo(ox, y)
        ctx.lineTo(ox + drawW, y)
      }
      ctx.stroke()
    }

    if (step50Px >= 10) {
      ctx.strokeStyle = 'rgba(34, 184, 207, 0.36)'
      ctx.lineWidth = 1
      ctx.beginPath()
      for (let mm = 50; mm < store.viewBedSize.x; mm += 50) {
        const x = ox + mm * pxPerMm * s
        ctx.moveTo(x, oy)
        ctx.lineTo(x, oy + drawH)
      }
      for (let mm = 50; mm < store.viewBedSize.y; mm += 50) {
        const y = oy + drawH - mm * pxPerMm * s
        ctx.moveTo(ox, y)
        ctx.lineTo(ox + drawW, y)
      }
      ctx.stroke()
    }
  }

  // Swath lines (every swathNozzleCount pixel rows in cyan per PRD §6.5)
  if (showSwathLines.value && swathNozzleCount.value >= 1) {
    const swathH = swathNozzleCount.value * s
    if (swathH >= 3) {
      ctx.strokeStyle = 'rgba(34, 184, 207, 0.72)'
      ctx.lineWidth = 1
      ctx.setLineDash([5, 4])
      ctx.beginPath()
      let count = 0
      for (let py = ih - swathNozzleCount.value; py > 0; py -= swathNozzleCount.value) {
        const y = oy + py * s
        ctx.moveTo(ox, y)
        ctx.lineTo(ox + drawW, y)
        count += 1
        if (count > 2000) break
      }
      ctx.stroke()
      ctx.setLineDash([])
    }
  }

  // Pixel grid when zoomed >= 8x
  if (s >= 8) {
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)'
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

function onWheel(e: WheelEvent) {
  if (!isJobReady.value || !stageRef.value) return
  e.preventDefault()
  const rect = stageRef.value.getBoundingClientRect()
  const mouseX = e.clientX - rect.left
  const mouseY = e.clientY - rect.top

  const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18
  const nextScale = clamp2DZoom(zoomScale.value * factor, getFitScale())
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
    // Ignore
  }
}

onMounted(() => {
  if (stageRef.value) {
    resizeObserver = new ResizeObserver(() => {
      if (isJobReady.value && hasAutoFittedForJobId !== store.sliceJob?.job_id) {
        tryAutoFit()
      } else {
        drawCanvas()
      }
    })
    resizeObserver.observe(stageRef.value)
  }
  drawCanvas()
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
})

watch(
  () => [store.sliceJob?.job_id ?? null, store.sliceJob?.status ?? null],
  ([jobId, status]) => {
    if (jobId !== hasAutoFittedForJobId) {
      hasAutoFittedForJobId = null
    }
    if (jobId && status === 'completed') {
      void nextTick(() => {
        window.requestAnimationFrame(() => tryAutoFit())
      })
    } else {
      drawCanvas()
    }
  },
)

watch(
  () => [
    store.activeLayerBitmap,
    store.displayOptions.polarity,
    store.displayOptions.mirror_x,
    store.displayOptions.mirror_y,
    showRulerGrid.value,
    showSwathLines.value,
    swathNozzleCount.value,
  ],
  () => {
    drawCanvas()
  },
)
</script>

<template>
  <div class="slice-viewer">
    <div ref="stageRef" class="slice-stage" @dblclick="fitToWindow">
      <canvas
        ref="canvasRef"
        class="slice-canvas"
        @wheel="onWheel"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
      />

      <div v-if="!isJobReady" class="stage-empty">
        <SlidersHorizontal :size="28" :stroke-width="1.5" />
        <div class="stage-empty-title">尚无切片图像输出</div>
        <div class="stage-empty-desc">
          请在左侧配置工艺参数后执行切片，完成后可在此进行微米级像素检视。
        </div>
      </div>

      <div v-if="isJobReady" class="hud-top">
        <div class="hud-left mono">
          <span>缩放 {{ (zoomScale * 100).toFixed(0) }}%</span>
          <span>{{ imgWidth }} × {{ imgHeight }} px</span>
        </div>

        <div class="hud-right">
          <div class="tool-group">
            <button type="button" class="tool-btn" title="适应窗口 (双击画布)" @click="fitToWindow">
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
              12x 像素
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
              10mm 网格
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
              <CommitNumberInput
                :model-value="swathNozzleCount"
                :min="16"
                :max="2048"
                :step="16"
                :precision="0"
                aria-label="Swath 喷嘴数"
                style="width: 58px"
                @commit="(v) => (swathNozzleCount = v)"
              />
            </label>
          </div>
        </div>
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
  pointer-events: none;
}

.stage-empty-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-secondary);
}

.stage-empty-desc {
  max-width: 340px;
  text-align: center;
  font-size: 12px;
  line-height: 1.5;
}

.hud-top {
  position: absolute;
  top: 12px;
  left: 12px;
  right: 12px;
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 6px 12px;
  pointer-events: none;
}

.hud-left {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  padding: 5px 10px;
  border-radius: 4px;
  background: rgba(17, 20, 24, 0.88);
  border: 1px solid var(--border-machined);
  font-size: 11px;
  color: var(--text-secondary);
}

.hud-right {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
  margin-inline-start: auto;
  max-width: 100%;
}

.tool-group {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  max-width: 100%;
  background: rgba(23, 27, 33, 0.9);
  border: 1px solid var(--border-machined);
  border-radius: 4px;
  overflow: hidden;
  pointer-events: auto;
}

.tool-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 8px;
  border: none;
  border-right: 1px solid var(--border-machined);
  background: transparent;
  color: var(--text-secondary);
  font-size: 11px;
  white-space: nowrap;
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
  background: rgba(34, 184, 207, 0.2);
  color: var(--accent-primary);
}

.swath-nozzle-input {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
}

.swath-nozzle-input input {
  width: 54px;
  padding: 2px 4px;
  border: 1px solid var(--border-machined);
  border-radius: 3px;
  background: var(--bg-well);
  color: var(--text-primary);
  font-size: 11px;
}

</style>

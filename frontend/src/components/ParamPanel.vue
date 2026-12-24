<script setup lang="ts">
import { AlertTriangle, ChevronLeft, ChevronRight, Lock, LockOpen } from 'lucide-vue-next'
import { computed, ref, watch } from 'vue'
import { useSlicerStore } from '../stores/slicerStore'
import type { InfillPattern, PolarityMode } from '../types/slicer'
import { DPI_PRESETS } from '../utils/slicing'
import {
  UiButton,
  UiJoinedAxisInput,
  UiNumberInput,
  UiSection,
  UiSegmented,
} from './ui'
import type { UiAxisCommitPayload, UiAxisField, UiSegmentedOption } from './ui'

const store = useSlicerStore()
const locked = computed(() => store.slicingInProgress)

const dpiOptions: UiSegmentedOption[] = DPI_PRESETS.map((dpi) => ({
  label: String(dpi),
  value: dpi,
}))

const polarityOptions: UiSegmentedOption[] = [
  { label: '白=喷射', value: 'white_jet' },
  { label: '黑=喷射', value: 'black_jet' },
]

const infillPatternOptions: Array<{ label: string; value: InfillPattern }> = [
  { label: '网格', value: 'grid' },
  { label: '交错直线', value: 'rectilinear' },
  { label: '平行直线', value: 'aligned_rectilinear' },
  { label: '三角形', value: 'triangles' },
  { label: '三角六边', value: 'tri_hexagon' },
  { label: '蜂窝', value: 'honeycomb' },
  { label: '螺旋体', value: 'gyroid' },
  { label: '立方体', value: 'cubic' },
  { label: '3D 蜂窝', value: '3d_honeycomb' },
  { label: '同心圆', value: 'concentric' },
  { label: '交叉斜线', value: 'cross_hatch' },
  { label: '八角星', value: 'octagram_spiral' },
]

const shellThicknessAxes = computed<UiAxisField[]>(() => [
  {
    key: 'wall_thickness_mm',
    prefix: '壁',
    value: store.sliceParams.wall_thickness_mm,
    min: 0,
    max: 50,
    step: 0.2,
    precision: 2,
  },
  {
    key: 'top_thickness_mm',
    prefix: '顶',
    value: store.sliceParams.top_thickness_mm,
    min: 0,
    max: 50,
    step: 0.2,
    precision: 2,
  },
  {
    key: 'bottom_thickness_mm',
    prefix: '底',
    value: store.sliceParams.bottom_thickness_mm,
    min: 0,
    max: 50,
    step: 0.2,
    precision: 2,
  },
])

const infillControlsDisabled = computed(
  () => store.sliceParams.infill_density_pct <= 0 || store.sliceParams.infill_density_pct >= 100,
)

const arrayCounts = ref({ x: 2, y: 2, z: 1 })
const arrayGapMm = ref(3.0)

const arrayCountAxes = computed<UiAxisField[]>(() => [
  { key: 'x', prefix: 'X', value: arrayCounts.value.x, min: 1, max: 10, step: 1, precision: 0 },
  { key: 'y', prefix: 'Y', value: arrayCounts.value.y, min: 1, max: 10, step: 1, precision: 0 },
  { key: 'z', prefix: 'Z', value: arrayCounts.value.z, min: 1, max: 10, step: 1, precision: 0 },
])

function commitArrayCount(payload: UiAxisCommitPayload) {
  if (payload.key === 'x' || payload.key === 'y' || payload.key === 'z') {
    arrayCounts.value[payload.key] = Math.max(1, Math.min(10, Math.round(payload.value)))
  }
}

function runArrayCopy() {
  if (locked.value) return
  store.generateArrayCopies(
    arrayCounts.value.x,
    arrayCounts.value.y,
    arrayCounts.value.z,
    arrayGapMm.value,
  )
}

const fileFormatLabel = computed(() => {
  const format = store.uploadedModel?.format?.toLowerCase()
  if (format === 'step' || format === 'stp') return 'STEP'
  if (format === 'stl') return 'STL'
  return ''
})

function formatMm(value: number): string {
  const rounded = Math.round(value * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

const dimensionsText = computed(() => {
  const bounds = store.worldBounds
  if (!bounds) return '—'
  return `${formatMm(bounds.size[0])} × ${formatMm(bounds.size[1])} × ${formatMm(bounds.size[2])} mm`
})

const overflowMessages = computed(() => {
  const overflows = store.boundsValidation?.overflows ?? []
  if (overflows.length > 0) {
    return overflows.map(
      (overflow) =>
        `${overflow.axis} 轴溢出 ${overflow.direction === 'min' ? '-' : '+'}${overflow.amountMm.toFixed(2)} mm`,
    )
  }
  return store.serverOutOfBoundsError ? [store.serverOutOfBoundsError] : []
})

const modelWarnings = computed(() => store.uploadedModel?.warnings ?? [])

const totalLayers = computed(() => {
  if (!store.uploadedModel) return 0
  if (store.hasCompletedSlice && !store.sliceDirty) {
    return store.sliceJob?.total_layers ?? store.sliceEstimates.estimatedLayers
  }
  return store.sliceEstimates.estimatedLayers
})

const scaleAxes = computed<UiAxisField[]>(() => {
  const { x, y, z } = store.transform.scale
  const minFactor = store.scaleUniformLock
    ? Math.max(0.01 / x, 0.01 / y, 0.01 / z)
    : null
  const maxFactor = store.scaleUniformLock
    ? Math.min(10 / x, 10 / y, 10 / z)
    : null
  const axisField = (key: 'x' | 'y' | 'z', prefix: string, value: number): UiAxisField => ({
    key,
    prefix,
    value: Math.round(value * 1000) / 10,
    min: minFactor !== null ? Math.ceil(value * minFactor * 1000) / 10 : 1,
    max: maxFactor !== null ? Math.floor(value * maxFactor * 1000) / 10 : 1000,
    step: 1,
    precision: 1,
  })
  return [
    axisField('x', 'X', x),
    axisField('y', 'Y', y),
    axisField('z', 'Z', z),
  ]
})

const positionAxes = computed<UiAxisField[]>(() => [
  { key: 'x', prefix: 'X', value: store.transform.position_mm.x, step: 1, precision: 1 },
  { key: 'y', prefix: 'Y', value: store.transform.position_mm.y, step: 1, precision: 1 },
  { key: 'z', prefix: 'Z', value: store.transform.position_mm.z, step: 1, precision: 1 },
])

const rotationAxes = computed<UiAxisField[]>(() => [
  {
    key: 'x',
    prefix: 'X',
    value: store.transform.rotation_deg.x,
    min: -360,
    max: 360,
    step: 15,
    suffix: '°',
  },
  {
    key: 'y',
    prefix: 'Y',
    value: store.transform.rotation_deg.y,
    min: -360,
    max: 360,
    step: 15,
    suffix: '°',
  },
  {
    key: 'z',
    prefix: 'Z',
    value: store.transform.rotation_deg.z,
    min: -360,
    max: 360,
    step: 15,
    suffix: '°',
  },
])

const buildVolumeAxes = computed<UiAxisField[]>(() => [
  { key: 'x', prefix: 'X', value: store.buildVolume.x, min: 10, max: 2000, step: 10 },
  { key: 'y', prefix: 'Y', value: store.buildVolume.y, min: 10, max: 2000, step: 10 },
  { key: 'z', prefix: 'Z', value: store.buildVolume.z, min: 10, max: 2000, step: 10 },
])

const shrinkageAxes = computed<UiAxisField[]>(() => [
  {
    key: 'x',
    prefix: 'Sx',
    value: store.transform.shrinkage.x,
    min: 0.5,
    max: 2,
    step: 0.01,
    precision: 2,
  },
  {
    key: 'y',
    prefix: 'Sy',
    value: store.transform.shrinkage.y,
    min: 0.5,
    max: 2,
    step: 0.01,
    precision: 2,
  },
  {
    key: 'z',
    prefix: 'Sz',
    value: store.transform.shrinkage.z,
    min: 0.5,
    max: 2,
    step: 0.01,
    precision: 2,
  },
])

const layerHeightDraft = ref(store.sliceParams.layer_height_um)
const layerSliderActive = ref(false)

watch(
  () => store.sliceParams.layer_height_um,
  (value) => {
    if (!layerSliderActive.value) layerHeightDraft.value = value
  },
)

const layerRangeStyle = computed(() => {
  const ratio = (layerHeightDraft.value - 20) / (500 - 20)
  const pct = Math.max(0, Math.min(100, ratio * 100))
  return { '--range-progress': `${pct}%` }
})

function onLayerSliderStart() {
  if (locked.value) return
  layerSliderActive.value = true
}

function onLayerSliderInput(e: Event) {
  layerHeightDraft.value = Number((e.target as HTMLInputElement).value)
}

function onLayerSliderKeyDown(e: KeyboardEvent) {
  if (
    ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(
      e.key,
    )
  ) {
    onLayerSliderStart()
  }
}

function commitLayerSlider() {
  if (!layerSliderActive.value || locked.value) return
  const next = layerHeightDraft.value
  layerSliderActive.value = false
  store.updateSliceParam('layer_height_um', next)
}

function commitAxis(
  payload: UiAxisCommitPayload,
  handler: (axis: 'x' | 'y' | 'z', value: number) => void,
) {
  if (payload.key === 'x' || payload.key === 'y' || payload.key === 'z') {
    handler(payload.key, payload.value)
  }
}

function setDpi(value: string | number) {
  if (locked.value) return
  store.updateSliceParam('dpi', Number(value))
}

function commitShellThickness(payload: UiAxisCommitPayload) {
  if (
    payload.key === 'wall_thickness_mm' ||
    payload.key === 'top_thickness_mm' ||
    payload.key === 'bottom_thickness_mm'
  ) {
    store.updateSliceParam(payload.key, payload.value)
  }
}

function setInfillPattern(pattern: InfillPattern) {
  if (locked.value || infillControlsDisabled.value) return
  store.updateSliceParam('infill_pattern', pattern)
}

function setPolarity(value: string | number) {
  if (locked.value) return
  if (value === 'white_jet' || value === 'black_jet') {
    store.setPolarity(value as PolarityMode)
  }
}

function toggleMirror(axis: 'mirror_x' | 'mirror_y') {
  if (locked.value) return
  store.setMirrorAxis(axis, !store.displayOptions[axis])
}
</script>

<template>
  <aside class="param-panel" :class="{ collapsed: store.sidebarCollapsed }">
    <UiButton
      v-if="store.sidebarCollapsed"
      variant="icon"
      class="expand-btn"
      aria-label="展开参数面板"
      title="展开参数面板"
      @click="store.sidebarCollapsed = false"
    >
      <ChevronRight :size="15" />
    </UiButton>

    <div v-else class="panel-scroll">
      <section class="file-summary">
        <div class="file-head">
          <span class="file-name" :title="store.uploadedModel?.filename ?? '未打开模型'">
            {{ store.uploadedModel?.filename ?? '未打开模型' }}
          </span>
          <div class="file-head-meta">
            <span v-if="fileFormatLabel" class="format-tag">{{ fileFormatLabel }}</span>
            <UiButton
              variant="icon"
              class="collapse-btn"
              aria-label="折叠参数面板"
              title="折叠参数面板"
              @click="store.sidebarCollapsed = true"
            >
              <ChevronLeft :size="14" />
            </UiButton>
          </div>
        </div>
        <div v-if="store.uploadedModel" class="file-dims tabular-nums">
          {{ dimensionsText }}
        </div>

        <div v-if="overflowMessages.length" class="warning-box" role="alert">
          <AlertTriangle :size="14" class="warning-icon" />
          <div class="warning-copy">
            <div class="warning-title">模型超出打印缸范围</div>
            <div v-for="message in overflowMessages" :key="message" class="warning-line mono">
              {{ message }}
            </div>
          </div>
        </div>

        <div v-if="modelWarnings.length" class="model-warning">
          {{ modelWarnings[0] }}
        </div>
      </section>

      <UiSection title="模型变换">
        <UiJoinedAxisInput
          label="位置 (mm)"
          :axes="positionAxes"
          :disabled="locked"
          @commit="(payload) => commitAxis(payload, store.setPositionAxis)"
        />
        <UiJoinedAxisInput
          label="旋转 (°)"
          :axes="rotationAxes"
          :disabled="locked"
          @commit="(payload) => commitAxis(payload, store.setRotationDeg)"
        />
        <UiJoinedAxisInput
          label="缩放 (%)"
          :axes="scaleAxes"
          :disabled="locked"
          @commit="(payload) => commitAxis(payload, store.setScaleAxisPct)"
        >
          <template #label-extra>
            <UiButton
              variant="toggle"
              class="scale-lock-btn"
              :active="store.scaleUniformLock"
              :disabled="locked"
              :title="store.scaleUniformLock ? '等比缩放已锁定（点击解锁三轴独立拉伸）' : '三轴独立缩放（点击锁定等比）'"
              aria-label="等比缩放锁定"
              @click="store.toggleScaleUniformLock()"
            >
              <Lock v-if="store.scaleUniformLock" :size="10" />
              <LockOpen v-else :size="10" />
              <span>等比</span>
            </UiButton>
          </template>
        </UiJoinedAxisInput>
      </UiSection>

      <UiSection title="批量排版" :default-open="false">
        <div class="batch-actions">
          <UiButton
            variant="toggle"
            class="batch-btn"
            :disabled="!store.uploadedModel || locked"
            @click="store.cloneSelectedInstance(arrayGapMm)"
          >
            复制 +1
          </UiButton>
          <UiButton
            variant="toggle"
            class="batch-btn"
            :disabled="!store.uploadedModel || locked || store.instances.length === 0"
            @click="store.autoArrangeInstances(arrayGapMm)"
          >
            自动排盘
          </UiButton>
          <UiButton
            variant="toggle"
            class="batch-btn"
            :disabled="locked || store.instances.length <= 1 || !store.selectedInstanceId"
            @click="store.selectedInstanceId && store.removeInstance(store.selectedInstanceId)"
          >
            删除
          </UiButton>
        </div>
        <UiJoinedAxisInput
          label="阵列数量"
          :axes="arrayCountAxes"
          :disabled="!store.uploadedModel || locked"
          @commit="commitArrayCount"
        />
        <UiNumberInput
          label="件间间距"
          :model-value="arrayGapMm"
          unit="mm"
          :min="0"
          :max="50"
          :step="0.5"
          :precision="1"
          :disabled="!store.uploadedModel || locked"
          @commit="(value) => (arrayGapMm = Math.max(0, Math.min(50, value)))"
        />
        <UiButton
          variant="toggle"
          class="array-apply-btn"
          :disabled="!store.uploadedModel || locked"
          @click="runArrayCopy"
        >
          生成 {{ arrayCounts.x }}×{{ arrayCounts.y }}×{{ arrayCounts.z }} 阵列
        </UiButton>

        <div v-if="store.instances.length > 1" class="instance-list" role="list">
          <UiButton
            v-for="inst in store.instances"
            :key="inst.id"
            variant="toggle"
            class="instance-chip"
            :active="store.selectedInstanceId === inst.id"
            :disabled="locked"
            @click="store.selectInstance(inst.id)"
          >
            {{ inst.label }}
            <span
              v-if="store.instanceDiagnostics.outOfBoundsIds.has(inst.id)"
              class="inst-flag-err"
            >!</span>
            <span
              v-else-if="store.instanceDiagnostics.collidingIds.has(inst.id)"
              class="inst-flag-warn"
            >·</span>
          </UiButton>
        </div>
        <div
          v-if="store.instanceDiagnostics.collisionCount > 0"
          class="jump-warning"
          role="alert"
        >
          检测到 {{ store.instanceDiagnostics.collisionCount }} 处件间间距不足（&lt; {{ store.minClearanceMm }} mm）
        </div>
      </UiSection>

      <UiSection title="打印缸尺寸">
        <UiJoinedAxisInput
          label="成型空间 (mm)"
          :axes="buildVolumeAxes"
          :disabled="locked"
          @commit="(payload) => commitAxis(payload, (axis, value) => store.setBuildVolume({ [axis]: value }))"
        />
      </UiSection>

      <UiSection title="切片工艺">
        <UiNumberInput
          label="层厚"
          :model-value="store.sliceParams.layer_height_um"
          unit="μm"
          :min="20"
          :max="500"
          :step="10"
          :precision="0"
          :disabled="locked"
          @commit="(value) => store.updateSliceParam('layer_height_um', value)"
        />
        <input
          class="layer-range"
          type="range"
          min="20"
          max="500"
          step="10"
          :value="layerHeightDraft"
          :disabled="locked"
          :style="layerRangeStyle"
          aria-label="层厚滑块"
          @pointerdown="onLayerSliderStart"
          @pointerup="commitLayerSlider"
          @keydown="onLayerSliderKeyDown"
          @keyup="commitLayerSlider"
          @input="onLayerSliderInput"
          @change="commitLayerSlider"
        />

        <div class="control-row">
          <span class="field-label">分辨率 (DPI)</span>
          <div class="segmented-wrap">
            <UiSegmented
              :model-value="store.sliceParams.dpi"
              :options="dpiOptions"
              :disabled="locked"
              aria-label="分辨率 (DPI)"
              @update:model-value="setDpi"
            />
          </div>
        </div>

        <UiNumberInput
          label="切片总数"
          :model-value="totalLayers"
          unit="层"
          readonly
          :disabled="locked"
        />
        <div v-if="store.sliceDirty && store.hasCompletedSlice" class="dirty-note">
          参数已变更，待重新切片
        </div>
      </UiSection>

      <UiSection title="壳体与填充">
        <UiJoinedAxisInput
          label="壳体厚度 (mm)"
          :axes="shellThicknessAxes"
          :disabled="locked"
          @commit="commitShellThickness"
        />
        <UiNumberInput
          label="填充密度"
          :model-value="store.sliceParams.infill_density_pct"
          unit="%"
          :min="0"
          :max="100"
          :step="5"
          :precision="0"
          :disabled="locked"
          @commit="(value) => store.updateSliceParam('infill_density_pct', value)"
        />
        <UiNumberInput
          label="填充线宽"
          :model-value="store.sliceParams.infill_line_width_mm"
          unit="mm"
          :min="0.05"
          :max="10"
          :step="0.05"
          :precision="2"
          :disabled="locked || infillControlsDisabled"
          @commit="(value) => store.updateSliceParam('infill_line_width_mm', value)"
        />
        <div class="pattern-row">
          <span class="field-label">填充形状</span>
          <div class="pattern-grid" role="group" aria-label="填充形状">
            <UiButton
              v-for="opt in infillPatternOptions"
              :key="opt.value"
              variant="toggle"
              class="pattern-btn"
              :active="store.sliceParams.infill_pattern === opt.value"
              :disabled="locked || infillControlsDisabled"
              @click="setInfillPattern(opt.value)"
            >
              {{ opt.label }}
            </UiButton>
          </div>
        </div>
      </UiSection>

      <UiSection title="烧结收缩补偿">
        <UiJoinedAxisInput
          label="世界轴向"
          :axes="shrinkageAxes"
          :disabled="locked"
          @commit="(payload) => commitAxis(payload, store.setShrinkageAxis)"
        />
      </UiSection>

      <UiSection title="喷射与镜像">
        <div class="control-row">
          <span class="field-label">喷射极性</span>
          <div class="segmented-wrap">
            <UiSegmented
              :model-value="store.displayOptions.polarity"
              :options="polarityOptions"
              :disabled="locked"
              aria-label="喷射极性"
              @update:model-value="setPolarity"
            />
          </div>
        </div>
        <div class="control-row">
          <span class="field-label">镜像翻转</span>
          <div class="mirror-actions">
            <UiButton
              variant="toggle"
              class="mirror-btn"
              :active="store.displayOptions.mirror_x"
              :disabled="locked"
              @click="toggleMirror('mirror_x')"
            >
              X 轴镜像
            </UiButton>
            <UiButton
              variant="toggle"
              class="mirror-btn"
              :active="store.displayOptions.mirror_y"
              :disabled="locked"
              @click="toggleMirror('mirror_y')"
            >
              Y 轴镜像
            </UiButton>
          </div>
        </div>
      </UiSection>

      <UiSection title="工艺分析" :default-open="false">
        <UiNumberInput
          label="粉体密度"
          :model-value="store.powderDensityGCm3"
          unit="g/cm³"
          :min="0.5"
          :max="25"
          :step="0.1"
          :precision="2"
          :disabled="locked"
          @commit="(value) => store.setPowderDensity(value)"
        />
        <div
          class="stat-row"
          :title="store.processAnalytics.volumeApproximate ? '网格非封闭，体积为近似估算值' : undefined"
        >
          <span class="field-label">生坯体积</span>
          <span class="stat-val tabular-nums">
            {{ store.processAnalytics.volumeApproximate ? '≈ ' : '' }}{{ store.processAnalytics.greenVolumeCm3.toFixed(2) }} cm³
          </span>
        </div>
        <div
          class="stat-row"
          :title="store.processAnalytics.volumeApproximate ? '网格非封闭，重量为近似估算值' : undefined"
        >
          <span class="field-label">烧结重量</span>
          <span class="stat-val tabular-nums">
            {{ store.processAnalytics.volumeApproximate ? '≈ ' : '' }}{{ store.processAnalytics.sinteredMassG.toFixed(1) }} g
          </span>
        </div>
        <div v-if="store.processAnalytics.hasSliceStats" class="stat-row">
          <span class="field-label">估算粘结剂</span>
          <span class="stat-val tabular-nums">{{ store.processAnalytics.estimatedBinderMl.toFixed(2) }} mL</span>
        </div>
        <div v-if="store.processAnalytics.hasSliceStats" class="stat-row">
          <span class="field-label">峰值覆盖率</span>
          <span
            class="stat-val tabular-nums"
            :class="{ 'stat-warn': store.processAnalytics.maxJumpPct > 15 }"
          >
            {{ store.processAnalytics.peakCoveragePct.toFixed(1) }}%
          </span>
        </div>
        <div
          v-if="store.processAnalytics.hasSliceStats && store.processAnalytics.maxJumpPct > 15"
          class="jump-warning"
        >
          检测到相邻层覆盖率突变 Δ{{ store.processAnalytics.maxJumpPct.toFixed(1) }}%，注意铺粉受力风险
        </div>
      </UiSection>
    </div>
  </aside>
</template>

<style scoped>
.param-panel {
  position: relative;
  width: var(--sidebar-width);
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-right: 1px solid var(--border-subtle);
  background: var(--bg-shell);
}

.param-panel.collapsed {
  width: 36px;
}

.panel-scroll {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  padding: 0;
  scrollbar-width: none;
}

.panel-scroll::-webkit-scrollbar {
  display: none;
}

.expand-btn {
  width: 26px;
  min-width: 26px;
  height: 30px;
  margin: 10px auto 0;
  border-color: var(--border-control);
  background: var(--bg-card);
  color: var(--text-secondary);
}

.file-summary {
  padding: 10px 12px;
  border-bottom: 1px solid var(--border-subtle);
}

.file-head {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
}

.file-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-primary);
  font-size: var(--font-size-section);
  font-weight: 600;
}

.file-head-meta {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.format-tag {
  padding: 2px 6px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-xs);
  background: var(--bg-input);
  color: var(--text-secondary);
  font-size: var(--font-size-micro);
  line-height: 1.4;
  letter-spacing: 0.03em;
}

.collapse-btn {
  width: 26px;
  min-width: 26px;
  height: 26px;
  padding: 0;
  color: var(--text-muted);
}

.file-dims {
  margin-top: 4px;
  color: var(--text-secondary);
  font-size: var(--font-size-caption);
}

.warning-box {
  margin-top: 8px;
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 7px 8px;
  border: 1px solid var(--border-danger);
  border-radius: var(--radius-sm);
  background: var(--status-danger-soft);
}

.warning-icon {
  flex-shrink: 0;
  margin-top: 1px;
  color: var(--status-danger);
}

.warning-copy {
  min-width: 0;
}

.warning-title {
  color: var(--text-primary);
  font-size: var(--font-size-caption);
  font-weight: 600;
}

.warning-line {
  margin-top: 2px;
  color: var(--status-danger);
  font-size: var(--font-size-micro);
  line-height: 1.35;
}

.model-warning {
  margin-top: 6px;
  color: var(--status-warning);
  font-size: var(--font-size-micro);
  line-height: 1.4;
}

.control-row {
  min-height: var(--control-height);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.field-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-secondary);
  font-size: var(--font-size-body);
}

.segmented-wrap {
  flex: 0 0 132px;
  width: 132px;
}

.segmented-wrap :deep(.ui-segmented) {
  width: 100%;
}

.mirror-actions {
  flex-shrink: 0;
  display: inline-flex;
  gap: 6px;
}

.mirror-btn {
  padding: 0 7px;
  font-size: var(--font-size-caption);
}

.scale-lock-btn {
  height: 18px;
  padding: 0 5px;
  gap: 3px;
  font-size: var(--font-size-micro);
  line-height: 1;
}

.layer-range {
  width: 100%;
  height: 14px;
  margin: -2px 0 0;
  appearance: none;
  background: transparent;
}

.layer-range::-webkit-slider-runnable-track {
  height: 2px;
  border-radius: var(--radius-xs);
  background: linear-gradient(
    to right,
    var(--accent-primary) 0 var(--range-progress),
    var(--border-control) var(--range-progress) 100%
  );
}

.layer-range::-webkit-slider-thumb {
  width: 10px;
  height: 10px;
  margin-top: -4px;
  appearance: none;
  border: 2px solid var(--accent-primary);
  border-radius: var(--radius-xs);
  background: var(--bg-card);
}

.layer-range::-moz-range-track {
  height: 2px;
  border-radius: var(--radius-xs);
  background: var(--border-control);
}

.layer-range::-moz-range-progress {
  height: 2px;
  border-radius: var(--radius-xs);
  background: var(--accent-primary);
}

.layer-range::-moz-range-thumb {
  width: 7px;
  height: 7px;
  border: 2px solid var(--accent-primary);
  border-radius: var(--radius-xs);
  background: var(--bg-card);
}

.layer-range:disabled {
  opacity: 0.45;
}

.dirty-note {
  color: var(--status-warning);
  font-size: var(--font-size-micro);
}

.pattern-row {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.pattern-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 4px;
}

.pattern-btn {
  width: 100%;
  padding: 0 4px;
  font-size: var(--font-size-caption);
}

.stat-row {
  min-height: 20px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.stat-val {
  color: var(--text-primary);
  font-size: var(--font-size-caption);
}

.stat-warn {
  color: var(--status-warning);
}

.jump-warning {
  color: var(--status-warning);
  font-size: var(--font-size-micro);
  line-height: 1.35;
}

.batch-actions {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 4px;
}

.batch-btn {
  width: 100%;
  padding: 0 4px;
  font-size: var(--font-size-caption);
}

.array-apply-btn {
  width: 100%;
  font-size: var(--font-size-caption);
}

.instance-list {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.instance-chip {
  min-width: 34px;
  height: 22px;
  padding: 0 6px;
  font-size: var(--font-size-micro);
}

.inst-flag-err {
  color: var(--status-danger);
  margin-left: 2px;
}

.inst-flag-warn {
  color: var(--status-warning);
  margin-left: 2px;
}
</style>

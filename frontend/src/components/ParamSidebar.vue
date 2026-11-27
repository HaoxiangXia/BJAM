<script setup lang="ts">
import {
  AlertTriangle,
  Crosshair,
  Layers,
  Play,
  RotateCcw,
  Square,
} from 'lucide-vue-next'
import type {
  BoundsValidationResult,
  ModelTransform,
  PolarityMode,
  SliceJobStatusResponse,
  SliceParams,
  Vec3,
} from '../types/slicer'
import type { SliceEstimates } from '../utils/slicing'
import {
  BUILD_VOLUME_PRESETS,
  DPI_PRESETS,
  SINTERING_IDENTITY,
  SINTERING_TYPICAL_METAL,
} from '../utils/slicing'

defineProps<{
  hasModel: boolean
  buildVolume: Vec3
  selectedPresetId: string
  autoDrop: boolean
  transform: ModelTransform
  bottomZ: number
  boundsValidation: BoundsValidationResult | null
  sliceParams: SliceParams
  sliceEstimates: SliceEstimates
  sliceDirty: boolean
  sliceJob: SliceJobStatusResponse | null
  sliceError: string | null
  slicingInProgress: boolean
  canStartSlice: boolean
}>()

const emit = defineEmits<{
  (e: 'applyPreset', dims: Vec3): void
  (e: 'setBuildVolumeAxis', axis: 'x' | 'y' | 'z', value: number): void
  (e: 'setAutoDrop', enabled: boolean): void
  (e: 'setPositionAxis', axis: 'x' | 'y' | 'z', value: number): void
  (e: 'setBottomZ', value: number): void
  (e: 'setRotationDeg', axis: 'x' | 'y' | 'z', value: number): void
  (e: 'setUniformScalePct', pct: number): void
  (e: 'setShrinkageAxis', axis: 'x' | 'y' | 'z', value: number): void
  (e: 'applyShrinkagePreset', preset: Vec3): void
  (e: 'centerAndDrop'): void
  (e: 'resetTransform'): void
  (e: 'updateSliceParam', key: keyof SliceParams, value: SliceParams[keyof SliceParams]): void
  (e: 'startSlice'): void
  (e: 'cancelSlice'): void
}>()

function onPresetChange(e: Event) {
  const id = (e.target as HTMLSelectElement).value
  const found = BUILD_VOLUME_PRESETS.find((p) => p.id === id)
  if (found) {
    emit('applyPreset', { ...found.dimensions })
  }
}

function parseNum(e: Event): number | null {
  const raw = (e.target as HTMLInputElement).value
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : null
}

function formatProgressPct(progress: number): number {
  return Math.max(0, Math.min(100, Math.round(progress * 100)))
}
</script>

<template>
  <aside class="param-sidebar">
    <!-- Out-of-bounds Hard Block Alert -->
    <div
      v-if="boundsValidation && !boundsValidation.isValid"
      class="bounds-alert"
      role="alert"
    >
      <div class="bounds-alert-head">
        <AlertTriangle :size="15" />
        <span>模型越界 — 已阻断切片</span>
      </div>
      <div class="bounds-alert-body">{{ boundsValidation.summaryMessage }}</div>
      <button type="button" class="bounds-fix-btn" @click="emit('centerAndDrop')">
        <Crosshair :size="13" />
        一键居中并贴底
      </button>
    </div>

    <div class="sidebar-scroll">
      <!-- 1. Build Volume -->
      <section class="panel-section">
        <div class="section-head">
          <h3>打印缸尺寸</h3>
          <span class="unit-tag">mm</span>
        </div>

        <div class="field-row">
          <label class="field-label" for="bed-preset">机器预设</label>
          <select
            id="bed-preset"
            class="ctrl-select"
            :value="selectedPresetId"
            @change="onPresetChange"
          >
            <option v-for="p in BUILD_VOLUME_PRESETS" :key="p.id" :value="p.id">
              {{ p.label }}
            </option>
            <option value="custom">自定义尺寸</option>
          </select>
        </div>

        <div class="grid-3">
          <label class="num-cell">
            <span>X 宽</span>
            <input
              type="number"
              class="ctrl-input mono"
              :value="buildVolume.x"
              min="10"
              max="2000"
              step="5"
              @change="
                (e) => {
                  const v = parseNum(e)
                  if (v !== null) emit('setBuildVolumeAxis', 'x', v)
                }
              "
            />
          </label>
          <label class="num-cell">
            <span>Y 深</span>
            <input
              type="number"
              class="ctrl-input mono"
              :value="buildVolume.y"
              min="10"
              max="2000"
              step="5"
              @change="
                (e) => {
                  const v = parseNum(e)
                  if (v !== null) emit('setBuildVolumeAxis', 'y', v)
                }
              "
            />
          </label>
          <label class="num-cell">
            <span>Z 高</span>
            <input
              type="number"
              class="ctrl-input mono"
              :value="buildVolume.z"
              min="10"
              max="2000"
              step="5"
              @change="
                (e) => {
                  const v = parseNum(e)
                  if (v !== null) emit('setBuildVolumeAxis', 'z', v)
                }
              "
            />
          </label>
        </div>
      </section>

      <!-- 2. Model Transform -->
      <section class="panel-section" :class="{ muted: !hasModel }">
        <div class="section-head">
          <h3>模型变换</h3>
          <div class="head-actions">
            <button
              type="button"
              class="mini-btn"
              :disabled="!hasModel"
              title="居中并贴底"
              @click="emit('centerAndDrop')"
            >
              <Crosshair :size="12" />
              居中贴底
            </button>
            <button
              type="button"
              class="mini-btn"
              :disabled="!hasModel"
              title="重置旋转与缩放"
              @click="emit('resetTransform')"
            >
              <RotateCcw :size="12" />
              重置
            </button>
          </div>
        </div>

        <div class="toggle-row">
          <label class="checkbox-label">
            <input
              type="checkbox"
              :checked="autoDrop"
              :disabled="!hasModel"
              @change="(e) => emit('setAutoDrop', (e.target as HTMLInputElement).checked)"
            />
            <span>自动贴底（Zmin = 0）</span>
          </label>
          <span class="hint-text">无支撑粉床</span>
        </div>

        <div class="sub-label">位置 (mm)</div>
        <div class="grid-3">
          <label class="num-cell">
            <span>中心 X</span>
            <input
              type="number"
              class="ctrl-input mono"
              :disabled="!hasModel"
              :value="Number(transform.position_mm.x.toFixed(2))"
              step="1"
              @change="
                (e) => {
                  const v = parseNum(e)
                  if (v !== null) emit('setPositionAxis', 'x', v)
                }
              "
            />
          </label>
          <label class="num-cell">
            <span>中心 Y</span>
            <input
              type="number"
              class="ctrl-input mono"
              :disabled="!hasModel"
              :value="Number(transform.position_mm.y.toFixed(2))"
              step="1"
              @change="
                (e) => {
                  const v = parseNum(e)
                  if (v !== null) emit('setPositionAxis', 'y', v)
                }
              "
            />
          </label>
          <label class="num-cell">
            <span>底面 Z</span>
            <input
              type="number"
              class="ctrl-input mono"
              :disabled="!hasModel || autoDrop"
              :value="Number(bottomZ.toFixed(2))"
              step="1"
              @change="
                (e) => {
                  const v = parseNum(e)
                  if (v !== null) emit('setBottomZ', v)
                }
              "
            />
          </label>
        </div>

        <div class="sub-label">旋转 (°)</div>
        <div class="grid-3">
          <label class="num-cell">
            <span>Rx</span>
            <input
              type="number"
              class="ctrl-input mono"
              :disabled="!hasModel"
              :value="Number(transform.rotation_deg.x.toFixed(1))"
              step="5"
              @change="
                (e) => {
                  const v = parseNum(e)
                  if (v !== null) emit('setRotationDeg', 'x', v)
                }
              "
            />
          </label>
          <label class="num-cell">
            <span>Ry</span>
            <input
              type="number"
              class="ctrl-input mono"
              :disabled="!hasModel"
              :value="Number(transform.rotation_deg.y.toFixed(1))"
              step="5"
              @change="
                (e) => {
                  const v = parseNum(e)
                  if (v !== null) emit('setRotationDeg', 'y', v)
                }
              "
            />
          </label>
          <label class="num-cell">
            <span>Rz</span>
            <input
              type="number"
              class="ctrl-input mono"
              :disabled="!hasModel"
              :value="Number(transform.rotation_deg.z.toFixed(1))"
              step="5"
              @change="
                (e) => {
                  const v = parseNum(e)
                  if (v !== null) emit('setRotationDeg', 'z', v)
                }
              "
            />
          </label>
        </div>

        <div class="field-row mt-8">
          <label class="field-label" for="uniform-scale">统一缩放 (%)</label>
          <input
            id="uniform-scale"
            type="number"
            class="ctrl-input mono narrow"
            :disabled="!hasModel"
            :value="Number((transform.uniform_scale * 100).toFixed(1))"
            min="1"
            max="10000"
            step="5"
            @change="
              (e) => {
                const v = parseNum(e)
                if (v !== null) emit('setUniformScalePct', v)
              }
            "
          />
        </div>
      </section>

      <!-- 3. Sintering Shrinkage Compensation -->
      <section class="panel-section" :class="{ muted: !hasModel }">
        <div class="section-head">
          <h3>烧结收缩补偿</h3>
          <div class="head-actions">
            <button
              type="button"
              class="mini-btn accent"
              :disabled="!hasModel"
              @click="emit('applyShrinkagePreset', SINTERING_TYPICAL_METAL)"
            >
              金属典型 1.18/1.18/1.22
            </button>
            <button
              type="button"
              class="mini-btn"
              :disabled="!hasModel"
              @click="emit('applyShrinkagePreset', SINTERING_IDENTITY)"
            >
              1.00
            </button>
          </div>
        </div>

        <div class="grid-3">
          <label class="num-cell">
            <span>X 倍率</span>
            <input
              type="number"
              class="ctrl-input mono"
              :disabled="!hasModel"
              :value="transform.shrinkage.x"
              min="0.1"
              max="5"
              step="0.01"
              @change="
                (e) => {
                  const v = parseNum(e)
                  if (v !== null) emit('setShrinkageAxis', 'x', v)
                }
              "
            />
          </label>
          <label class="num-cell">
            <span>Y 倍率</span>
            <input
              type="number"
              class="ctrl-input mono"
              :disabled="!hasModel"
              :value="transform.shrinkage.y"
              min="0.1"
              max="5"
              step="0.01"
              @change="
                (e) => {
                  const v = parseNum(e)
                  if (v !== null) emit('setShrinkageAxis', 'y', v)
                }
              "
            />
          </label>
          <label class="num-cell">
            <span>Z 倍率</span>
            <input
              type="number"
              class="ctrl-input mono"
              :disabled="!hasModel"
              :value="transform.shrinkage.z"
              min="0.1"
              max="5"
              step="0.01"
              @change="
                (e) => {
                  const v = parseNum(e)
                  if (v !== null) emit('setShrinkageAxis', 'z', v)
                }
              "
            />
          </label>
        </div>
      </section>

      <!-- 4. Core Slice & Output Params -->
      <section class="panel-section">
        <div class="section-head">
          <h3>核心切片与图像输出</h3>
        </div>

        <div class="field-row">
          <label class="field-label" for="layer-height">层厚 (μm)</label>
          <div class="input-with-hint">
            <input
              id="layer-height"
              type="number"
              class="ctrl-input mono narrow"
              :value="sliceParams.layer_height_um"
              min="10"
              max="2000"
              step="10"
              @change="
                (e) => {
                  const v = parseNum(e)
                  if (v !== null) emit('updateSliceParam', 'layer_height_um', v)
                }
              "
            />
            <span class="hint-text mono">{{ (sliceParams.layer_height_um / 1000).toFixed(3) }} mm</span>
          </div>
        </div>

        <div class="field-row">
          <span class="field-label">分辨率 (DPI)</span>
          <div class="dpi-ctrl">
            <div class="dpi-pills">
              <button
                v-for="dpiVal in DPI_PRESETS"
                :key="dpiVal"
                type="button"
                class="pill-btn mono"
                :class="{ active: sliceParams.dpi === dpiVal }"
                @click="emit('updateSliceParam', 'dpi', dpiVal)"
              >
                {{ dpiVal }}
              </button>
            </div>
            <input
              type="number"
              aria-label="自定义 DPI"
              class="ctrl-input mono dpi-custom"
              :value="sliceParams.dpi"
              min="50"
              max="2400"
              step="50"
              @change="
                (e) => {
                  const v = parseNum(e)
                  if (v !== null) emit('updateSliceParam', 'dpi', v)
                }
              "
            />
          </div>
        </div>
        <div class="sub-hint mono">像素间距 {{ sliceEstimates.umPerPx.toFixed(2) }} μm/px</div>

        <div class="field-row mt-8">
          <span class="field-label">黑白极性</span>
          <div class="radio-group">
            <label class="radio-pill" :class="{ active: sliceParams.polarity === 'white_jet' }">
              <input
                type="radio"
                name="polarity"
                value="white_jet"
                :checked="sliceParams.polarity === 'white_jet'"
                @change="emit('updateSliceParam', 'polarity', 'white_jet' as PolarityMode)"
              />
              白 = 喷射
            </label>
            <label class="radio-pill" :class="{ active: sliceParams.polarity === 'black_jet' }">
              <input
                type="radio"
                name="polarity"
                value="black_jet"
                :checked="sliceParams.polarity === 'black_jet'"
                @change="emit('updateSliceParam', 'polarity', 'black_jet' as PolarityMode)"
              />
              黑 = 喷射
            </label>
          </div>
        </div>

        <div class="field-row mt-8">
          <span class="field-label">坐标镜像</span>
          <div class="mirror-group">
            <label class="checkbox-label">
              <input
                type="checkbox"
                :checked="sliceParams.mirror_x"
                @change="
                  (e) =>
                    emit('updateSliceParam', 'mirror_x', (e.target as HTMLInputElement).checked)
                "
              />
              水平翻转 (X)
            </label>
            <label class="checkbox-label">
              <input
                type="checkbox"
                :checked="sliceParams.mirror_y"
                @change="
                  (e) =>
                    emit('updateSliceParam', 'mirror_y', (e.target as HTMLInputElement).checked)
                "
              />
              垂直翻转 (Y)
            </label>
          </div>
        </div>
      </section>
    </div>

    <!-- Sticky Slice Action Footer -->
    <div class="sidebar-footer">
      <div class="estimate-grid">
        <div class="est-item">
          <span class="est-label">预计层数</span>
          <span class="est-val mono">
            {{ hasModel ? `${sliceEstimates.estimatedLayers} 层` : '—' }}
          </span>
        </div>
        <div class="est-item">
          <span class="est-label">单层画布</span>
          <span class="est-val mono">
            {{ sliceEstimates.imageWidthPx }} × {{ sliceEstimates.imageHeightPx }} px
          </span>
        </div>
      </div>

      <div v-if="sliceDirty" class="dirty-banner">
        参数或姿态已变更，待重新切片
      </div>

      <div v-if="sliceError" class="slice-error" role="alert">
        {{ sliceError }}
      </div>

      <!-- Slicing Progress -->
      <div v-if="slicingInProgress && sliceJob" class="job-progress-box">
        <div class="job-progress-head">
          <span>
            正在切片：{{ sliceJob.completed_layers }} / {{ sliceJob.total_layers }} 层
          </span>
          <span class="mono">{{ formatProgressPct(sliceJob.progress) }}%</span>
        </div>
        <div class="progress-track">
          <div
            class="progress-fill"
            :style="{ width: `${formatProgressPct(sliceJob.progress)}%` }"
          />
        </div>
        <button type="button" class="cancel-btn" @click="emit('cancelSlice')">
          <Square :size="13" />
          取消切片任务
        </button>
      </div>

      <button
        v-else
        type="button"
        class="slice-cta"
        :disabled="!canStartSlice"
        @click="emit('startSlice')"
      >
        <Play v-if="sliceJob?.status === 'completed' && sliceDirty" :size="15" />
        <Layers v-else :size="15" />
        <span>
          {{
            boundsValidation && !boundsValidation.isValid
              ? '模型越界 — 禁止切片'
              : sliceJob?.status === 'completed' && sliceDirty
                ? '重新执行切片'
                : '开始执行切片'
          }}
        </span>
      </button>
    </div>
  </aside>
</template>

<style scoped>
.param-sidebar {
  width: 364px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--bg-panel);
  border-left: 1px solid var(--border-machined);
  overflow: hidden;
}

.bounds-alert {
  padding: 10px 14px;
  background: rgba(250, 82, 82, 0.14);
  border-bottom: 1px solid rgba(250, 82, 82, 0.55);
  color: #ffc9c9;
  font-size: 12px;
}

.bounds-alert-head {
  display: flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
  color: #ff8787;
  margin-bottom: 4px;
}

.bounds-alert-body {
  line-height: 1.45;
  margin-bottom: 8px;
}

.bounds-fix-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  font-size: 11px;
  font-weight: 600;
  background: var(--accent-danger);
  color: #fff;
  border: none;
  border-radius: 3px;
  cursor: pointer;
}

.sidebar-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 6px 0;
}

.panel-section {
  padding: 12px 14px;
  border-bottom: 1px solid var(--border-machined);
}

.panel-section.muted {
  opacity: 0.6;
}

.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
}

.section-head h3 {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
  letter-spacing: 0.02em;
}

.unit-tag {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-muted);
}

.head-actions {
  display: flex;
  gap: 6px;
}

.mini-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 7px;
  font-size: 11px;
  color: var(--text-secondary);
  background: var(--bg-well);
  border: 1px solid var(--border-machined);
  border-radius: 3px;
  cursor: pointer;
}

.mini-btn:hover:not(:disabled) {
  border-color: var(--text-muted);
  color: var(--text-primary);
}

.mini-btn.accent {
  color: var(--accent-primary);
  border-color: rgba(34, 184, 207, 0.35);
}

.mini-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.field-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 8px;
}

.field-row:last-child {
  margin-bottom: 0;
}

.mt-8 {
  margin-top: 8px;
}

.field-label {
  font-size: 12px;
  color: var(--text-secondary);
  white-space: nowrap;
}

.sub-label {
  font-size: 11px;
  color: var(--text-muted);
  margin: 8px 0 5px;
}

.grid-3 {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
}

.num-cell {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.num-cell span {
  font-size: 11px;
  color: var(--text-muted);
}

.ctrl-input,
.ctrl-select {
  width: 100%;
  min-width: 0;
  padding: 5px 7px;
  font-size: 12px;
  color: var(--text-primary);
  background: var(--bg-well);
  border: 1px solid var(--border-machined);
  border-radius: 3px;
  outline: none;
}

.ctrl-input:focus,
.ctrl-select:focus {
  border-color: var(--accent-primary);
}

.ctrl-input:disabled,
.ctrl-select:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.ctrl-input.narrow {
  width: 90px;
}

.toggle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 6px;
}

.checkbox-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-primary);
  cursor: pointer;
}

.checkbox-label input {
  accent-color: var(--accent-primary);
}

.hint-text {
  font-size: 11px;
  color: var(--text-muted);
}

.sub-hint {
  text-align: right;
  font-size: 11px;
  color: var(--text-muted);
  margin-top: -4px;
}

.input-with-hint {
  display: flex;
  align-items: center;
  gap: 8px;
}

.dpi-ctrl {
  display: flex;
  align-items: center;
  gap: 5px;
}

.dpi-pills {
  display: inline-flex;
  border: 1px solid var(--border-machined);
  border-radius: 3px;
  overflow: hidden;
}

.pill-btn {
  padding: 4px 7px;
  font-size: 11px;
  color: var(--text-secondary);
  background: var(--bg-well);
  border: none;
  border-right: 1px solid var(--border-machined);
  cursor: pointer;
}

.pill-btn:last-child {
  border-right: none;
}

.pill-btn.active {
  background: rgba(34, 184, 207, 0.2);
  color: var(--accent-primary);
}

.dpi-custom {
  width: 64px;
}

.radio-group {
  display: inline-flex;
  gap: 6px;
}

.radio-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px;
  font-size: 11px;
  color: var(--text-secondary);
  background: var(--bg-well);
  border: 1px solid var(--border-machined);
  border-radius: 3px;
  cursor: pointer;
}

.radio-pill input {
  display: none;
}

.radio-pill.active {
  border-color: var(--accent-primary);
  background: rgba(34, 184, 207, 0.16);
  color: var(--accent-primary);
}

.mirror-group {
  display: flex;
  gap: 10px;
}

.sidebar-footer {
  padding: 12px 14px;
  background: #13171d;
  border-top: 1px solid var(--border-machined);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.estimate-grid {
  display: grid;
  grid-template-columns: 1fr 1.4fr;
  gap: 8px;
  padding: 7px 9px;
  background: var(--bg-well);
  border: 1px solid var(--border-machined);
  border-radius: 4px;
}

.est-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.est-label {
  font-size: 10px;
  color: var(--text-muted);
}

.est-val {
  font-size: 12px;
  color: var(--text-primary);
}

.dirty-banner {
  font-size: 11px;
  padding: 5px 8px;
  border-radius: 3px;
  color: #ffe066;
  background: rgba(245, 159, 0, 0.14);
  border: 1px solid rgba(245, 159, 0, 0.45);
}

.slice-error {
  font-size: 11px;
  padding: 6px 8px;
  border-radius: 3px;
  color: #ffc9c9;
  background: rgba(250, 82, 82, 0.15);
  border: 1px solid var(--accent-danger);
}

.job-progress-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.job-progress-head {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: var(--text-primary);
}

.progress-track {
  height: 6px;
  background: var(--bg-well);
  border-radius: 3px;
  overflow: hidden;
}

.progress-fill {
  height: 100%;
  background: var(--accent-primary);
  transition: width 0.2s ease;
}

.cancel-btn {
  margin-top: 2px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  padding: 8px 12px;
  font-size: 12px;
  font-weight: 600;
  color: #ffc9c9;
  background: rgba(250, 82, 82, 0.18);
  border: 1px solid rgba(250, 82, 82, 0.6);
  border-radius: 4px;
  cursor: pointer;
}

.slice-cta {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  width: 100%;
  padding: 10px 14px;
  font-size: 13px;
  font-weight: 600;
  color: #0b0e12;
  background: var(--accent-primary);
  border: none;
  border-radius: 4px;
  cursor: pointer;
  transition: background-color 0.15s, opacity 0.15s;
}

.slice-cta:hover:not(:disabled) {
  background: #3bc9db;
}

.slice-cta:disabled {
  background: #2b3440;
  color: #778395;
  cursor: not-allowed;
}
</style>

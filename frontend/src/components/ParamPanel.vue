<script setup lang="ts">
import {
  AlignCenterHorizontal,
  ArrowDownToLine,
  ChevronLeft,
  ChevronRight,
  RotateCcw,
} from 'lucide-vue-next'
import { computed, ref } from 'vue'
import { useSlicerStore } from '../stores/slicerStore'
import type { PolarityMode } from '../types/slicer'
import {
  BUILD_VOLUME_PRESETS,
  DPI_PRESETS,
  SINTERING_IDENTITY,
  SINTERING_TYPICAL_METAL,
} from '../utils/slicing'
import CommitNumberInput from './CommitNumberInput.vue'

const store = useSlicerStore()
const activeSections = ref(['chamber', 'transform', 'shrinkage', 'slice', 'display'])

const uniformScalePct = computed(() => Math.round(store.transform.uniform_scale * 1000) / 10)

function onPresetChange(presetId: string) {
  const preset = BUILD_VOLUME_PRESETS.find((p) => p.id === presetId)
  if (preset) {
    store.applyBuildVolumeDimensions(preset.dimensions)
  }
}

function onPolarityChange(val: string | number | boolean | undefined) {
  if (val === 'white_jet' || val === 'black_jet') {
    store.setPolarity(val as PolarityMode)
  }
}
</script>

<template>
  <aside class="param-panel" :class="{ collapsed: store.sidebarCollapsed }">
    <div class="panel-header">
      <span v-if="!store.sidebarCollapsed" class="panel-title">工艺与排版参数</span>
      <button
        type="button"
        class="collapse-btn"
        :title="store.sidebarCollapsed ? '展开参数面板' : '折叠参数面板'"
        @click="store.sidebarCollapsed = !store.sidebarCollapsed"
      >
        <ChevronRight v-if="store.sidebarCollapsed" :size="15" />
        <ChevronLeft v-else :size="15" />
      </button>
    </div>

    <div v-show="!store.sidebarCollapsed" class="panel-scroll">
      <el-collapse v-model="activeSections">
        <!-- 1. Build Chamber -->
        <el-collapse-item title="打印缸尺寸 (mm)" name="chamber">
          <div class="field-row">
            <span class="field-label">预设</span>
            <el-select
              :model-value="store.selectedPresetId"
              size="small"
              style="flex: 1"
              @change="onPresetChange"
            >
              <el-option
                v-for="preset in BUILD_VOLUME_PRESETS"
                :key="preset.id"
                :label="preset.label"
                :value="preset.id"
              />
              <el-option label="自定义" value="custom" />
            </el-select>
          </div>
          <div class="grid-3" style="margin-top: 8px">
            <div class="axis-field">
              <span class="axis-tag x">X</span>
              <CommitNumberInput
                :model-value="store.buildVolume.x"
                :min="10"
                :max="2000"
                :step="10"
                aria-label="打印缸 X"
                @commit="(v) => store.setBuildVolume({ x: v })"
              />
            </div>
            <div class="axis-field">
              <span class="axis-tag y">Y</span>
              <CommitNumberInput
                :model-value="store.buildVolume.y"
                :min="10"
                :max="2000"
                :step="10"
                aria-label="打印缸 Y"
                @commit="(v) => store.setBuildVolume({ y: v })"
              />
            </div>
            <div class="axis-field">
              <span class="axis-tag z">Z</span>
              <CommitNumberInput
                :model-value="store.buildVolume.z"
                :min="10"
                :max="2000"
                :step="10"
                aria-label="打印缸 Z"
                @commit="(v) => store.setBuildVolume({ z: v })"
              />
            </div>
          </div>
        </el-collapse-item>

        <!-- 2. Model Transform -->
        <el-collapse-item title="模型排版变换" name="transform">
          <div v-if="store.boundsValidation?.overflows.length" class="model-diagnostics" role="alert">
            超出打印缸范围
            <ul>
              <li v-for="overflow in store.boundsValidation.overflows" :key="overflow.message">
                {{ overflow.message }}
              </li>
            </ul>
          </div>
          <ul v-if="store.uploadedModel?.warnings.length" class="model-diagnostics">
            <li v-for="warning in store.uploadedModel.warnings" :key="warning">{{ warning }}</li>
          </ul>
          <div class="field-label-sub">位置 (mm)</div>
          <div class="grid-3">
            <div class="axis-field">
              <span class="axis-tag x">X</span>
              <CommitNumberInput
                :model-value="store.transform.position_mm.x"
                :step="1"
                :precision="2"
                :disabled="!store.uploadedModel"
                aria-label="位置 X"
                @commit="(v) => store.setPositionAxis('x', v)"
              />
            </div>
            <div class="axis-field">
              <span class="axis-tag y">Y</span>
              <CommitNumberInput
                :model-value="store.transform.position_mm.y"
                :step="1"
                :precision="2"
                :disabled="!store.uploadedModel"
                aria-label="位置 Y"
                @commit="(v) => store.setPositionAxis('y', v)"
              />
            </div>
            <div class="axis-field">
              <span class="axis-tag z">Z</span>
              <CommitNumberInput
                :model-value="store.transform.position_mm.z"
                :step="1"
                :precision="2"
                :disabled="!store.uploadedModel"
                aria-label="位置 Z"
                @commit="(v) => store.setPositionAxis('z', v)"
              />
            </div>
          </div>

          <div class="field-label-sub" style="margin-top: 8px">旋转 XYZ (°)</div>
          <div class="grid-3">
            <div class="axis-field">
              <span class="axis-tag x">Rx</span>
              <CommitNumberInput
                :model-value="store.transform.rotation_deg.x"
                :step="15"
                :precision="2"
                :disabled="!store.uploadedModel"
                aria-label="旋转 Rx"
                @commit="(v) => store.setRotationDeg('x', v)"
              />
            </div>
            <div class="axis-field">
              <span class="axis-tag y">Ry</span>
              <CommitNumberInput
                :model-value="store.transform.rotation_deg.y"
                :step="15"
                :precision="2"
                :disabled="!store.uploadedModel"
                aria-label="旋转 Ry"
                @commit="(v) => store.setRotationDeg('y', v)"
              />
            </div>
            <div class="axis-field">
              <span class="axis-tag z">Rz</span>
              <CommitNumberInput
                :model-value="store.transform.rotation_deg.z"
                :step="15"
                :precision="2"
                :disabled="!store.uploadedModel"
                aria-label="旋转 Rz"
                @commit="(v) => store.setRotationDeg('z', v)"
              />
            </div>
          </div>

          <div class="field-row" style="margin-top: 8px">
            <span class="field-label">统一缩放 (%)</span>
            <CommitNumberInput
              :model-value="uniformScalePct"
              :min="1"
              :max="1000"
              :step="5"
              :precision="1"
              :controls="true"
              :disabled="!store.uploadedModel"
              aria-label="统一缩放"
              style="flex: 1"
              @commit="(v) => store.setUniformScalePct(v)"
            />
          </div>

          <div class="field-row" style="margin-top: 6px">
            <span class="field-label">底面 Z (mm)</span>
            <CommitNumberInput
              :model-value="store.bottomZ"
              :min="-100"
              :max="store.buildVolume.z"
              :step="1"
              :precision="2"
              :controls="true"
              :disabled="!store.uploadedModel"
              aria-label="底面 Z"
              style="flex: 1"
              @commit="(v) => store.setBottomZ(v)"
            />
          </div>

          <div class="btn-row" style="margin-top: 8px">
            <el-button size="small" :disabled="!store.uploadedModel" @click="store.centerXY()">
              <AlignCenterHorizontal :size="13" class="btn-icon" />
              水平居中
            </el-button>
            <el-button size="small" :disabled="!store.uploadedModel" @click="store.dropToBed()">
              <ArrowDownToLine :size="13" class="btn-icon" />
              贴合底面
            </el-button>
          </div>
          <div class="btn-row" style="margin-top: 6px">
            <el-button size="small" :disabled="!store.uploadedModel" @click="store.resetTransform()">
              <RotateCcw :size="13" class="btn-icon" />
              重置姿态
            </el-button>
          </div>
        </el-collapse-item>

        <!-- 3. Sintering Shrinkage Compensation -->
        <el-collapse-item title="烧结收缩补偿 (世界轴向)" name="shrinkage">
          <div class="grid-3">
            <div class="axis-field">
              <span class="axis-tag x">Sx</span>
              <CommitNumberInput
                :model-value="store.transform.shrinkage.x"
                :min="0.5"
                :max="2.0"
                :step="0.01"
                :precision="2"
                aria-label="收缩 Sx"
                @commit="(v) => store.setShrinkageAxis('x', v)"
              />
            </div>
            <div class="axis-field">
              <span class="axis-tag y">Sy</span>
              <CommitNumberInput
                :model-value="store.transform.shrinkage.y"
                :min="0.5"
                :max="2.0"
                :step="0.01"
                :precision="2"
                aria-label="收缩 Sy"
                @commit="(v) => store.setShrinkageAxis('y', v)"
              />
            </div>
            <div class="axis-field">
              <span class="axis-tag z">Sz</span>
              <CommitNumberInput
                :model-value="store.transform.shrinkage.z"
                :min="0.5"
                :max="2.0"
                :step="0.01"
                :precision="2"
                aria-label="收缩 Sz"
                @commit="(v) => store.setShrinkageAxis('z', v)"
              />
            </div>
          </div>
          <div class="btn-row" style="margin-top: 8px">
            <el-button size="small" @click="store.applyShrinkagePreset(SINTERING_IDENTITY)">
              1.00 无补偿
            </el-button>
            <el-button size="small" @click="store.applyShrinkagePreset(SINTERING_TYPICAL_METAL)">
              典型金属 (1.18/1.22)
            </el-button>
          </div>
        </el-collapse-item>

        <!-- 4. Slice Parameters -->
        <el-collapse-item title="切片工艺参数" name="slice">
          <div class="field-row">
            <span class="field-label">层厚 (μm)</span>
            <CommitNumberInput
              :model-value="store.sliceParams.layer_height_um"
              :min="20"
              :max="500"
              :step="10"
              :precision="0"
              :controls="true"
              aria-label="层厚"
              style="flex: 1"
              @commit="(v) => store.updateSliceParam('layer_height_um', v)"
            />
          </div>

          <div class="field-label-sub" style="margin-top: 8px">打印分辨率 (DPI)</div>
          <div class="dpi-row">
            <el-button-group size="small">
              <el-button
                v-for="dpi in DPI_PRESETS"
                :key="dpi"
                :type="store.sliceParams.dpi === dpi ? 'primary' : 'default'"
                @click="store.updateSliceParam('dpi', dpi)"
              >
                {{ dpi }}
              </el-button>
            </el-button-group>
            <CommitNumberInput
              :model-value="store.sliceParams.dpi"
              :min="50"
              :max="2400"
              :step="50"
              :precision="0"
              aria-label="自定义 DPI"
              style="width: 82px"
              @commit="(v) => store.updateSliceParam('dpi', v)"
            />
          </div>

          <div class="estimate-box mono">
            <div class="est-line">
              <span>画布像素</span>
              <strong>
                {{ store.sliceEstimates.imageWidthPx }} × {{ store.sliceEstimates.imageHeightPx }} px
              </strong>
            </div>
            <div class="est-line">
              <span>像素间距</span>
              <strong>{{ store.sliceEstimates.umPerPx.toFixed(2) }} μm/px</strong>
            </div>
            <div class="est-line">
              <span>预计总层数</span>
              <strong>{{ store.sliceEstimates.estimatedLayers }} 层</strong>
            </div>
            <div v-if="store.sliceDirty" class="est-dirty">参数已变更，待重新切片</div>
          </div>
        </el-collapse-item>

        <!-- 5. Display Options (Local 0 ms) -->
        <el-collapse-item title="图像预览选项 (本地 0 ms)" name="display">
          <div class="field-label-sub">喷射极性</div>
          <el-radio-group
            :model-value="store.displayOptions.polarity"
            size="small"
            style="width: 100%; margin-bottom: 8px"
            @update:model-value="onPolarityChange"
          >
            <el-radio-button value="white_jet">白 = 喷射</el-radio-button>
            <el-radio-button value="black_jet">黑 = 喷射</el-radio-button>
          </el-radio-group>

          <div class="field-label-sub">坐标镜像</div>
          <div class="mirror-row">
            <el-checkbox
              :model-value="store.displayOptions.mirror_x"
              label="水平翻转 X"
              size="small"
              @update:model-value="(v: string | number | boolean) => store.setMirrorAxis('mirror_x', Boolean(v))"
            />
            <el-checkbox
              :model-value="store.displayOptions.mirror_y"
              label="垂直翻转 Y"
              size="small"
              @update:model-value="(v: string | number | boolean) => store.setMirrorAxis('mirror_y', Boolean(v))"
            />
          </div>
        </el-collapse-item>
      </el-collapse>
    </div>
  </aside>
</template>

<style scoped>
.model-diagnostics {
  margin: 0 0 8px;
  color: #ffd8a8;
  font-size: 12px;
}

.model-diagnostics ul {
  margin: 0;
  padding-left: 16px;
}

.param-panel {
  width: 320px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-panel);
  border-right: 1px solid var(--border-machined);
  transition: width 0.18s ease;
  overflow: hidden;
}

.param-panel.collapsed {
  width: 36px;
}

.panel-header {
  height: 36px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 8px 0 12px;
  border-bottom: 1px solid var(--border-machined);
  background: var(--bg-chassis);
}

.param-panel.collapsed .panel-header {
  justify-content: center;
  padding: 0;
}

.panel-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
}

.collapse-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: 1px solid var(--border-machined);
  border-radius: 4px;
  background: var(--bg-panel);
  color: var(--text-secondary);
  cursor: pointer;
}

.collapse-btn:hover {
  color: var(--text-primary);
  border-color: var(--accent-primary);
}

.panel-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px 10px 14px;
}

:deep(.el-collapse) {
  border-top: none;
  border-bottom: none;
}

:deep(.el-collapse-item__header) {
  height: 34px;
  line-height: 34px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
  background: transparent;
  border-bottom-color: var(--border-machined);
}

:deep(.el-collapse-item__wrap) {
  background: transparent;
  border-bottom-color: var(--border-machined);
}

:deep(.el-collapse-item__content) {
  padding: 8px 2px 12px;
}

.field-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.field-label {
  font-size: 12px;
  color: var(--text-secondary);
  white-space: nowrap;
}

.field-label-sub {
  font-size: 11px;
  color: var(--text-muted);
  margin-bottom: 4px;
}

.grid-3 {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
}

.axis-field {
  display: flex;
  align-items: center;
  gap: 4px;
}

.axis-tag {
  font-size: 11px;
  font-weight: 700;
  width: 16px;
  text-align: center;
  flex-shrink: 0;
}

.axis-tag.x {
  color: #fa5252;
}

.axis-tag.y {
  color: #40c057;
}

.axis-tag.z {
  color: #339af0;
}

.btn-row {
  display: flex;
  gap: 6px;
}

.btn-row > :deep(.el-button) {
  flex: 1;
  margin-left: 0;
}

.btn-icon {
  margin-right: 4px;
}

.dpi-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.estimate-box {
  margin-top: 10px;
  padding: 8px;
  border-radius: 4px;
  background: var(--bg-well);
  border: 1px solid var(--border-machined);
  font-size: 11px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.est-line {
  display: flex;
  justify-content: space-between;
  color: var(--text-secondary);
}

.est-line strong {
  color: var(--text-primary);
}

.est-dirty {
  margin-top: 2px;
  color: var(--accent-warning);
  font-weight: 600;
}

.mirror-row {
  display: flex;
  align-items: center;
  gap: 12px;
}
</style>

<script setup lang="ts">
import {
  AlignCenterHorizontal,
  ArrowDownToLine,
  Columns2,
  FolderOpen,
  Layers,
  Link,
  Play,
  RefreshCw,
  Square,
  Box,
  Grid2x2,
  FlipVertical2,
} from 'lucide-vue-next'
import { computed, ref } from 'vue'
import { useSlicerStore } from '../stores/slicerStore'
import type { PreviewSubMode, WorkbenchMode } from '../types/slicer'
import { isTauriRuntime } from '../utils/tauriRuntime'

const store = useSlicerStore()
const isTauri = isTauriRuntime()
const fileInputRef = ref<HTMLInputElement | null>(null)
const localPathPopoverOpen = ref(false)
const localPathInput = ref('')

const sliceProgressPct = computed(() => {
  const job = store.sliceJob
  if (!job) return 0
  return Math.min(100, Math.max(0, Math.round(job.progress * 100)))
})

const healthText = computed(() => {
  if (store.healthLoading) return '检测中'
  if (store.healthError || !store.health) return '后端离线'
  return store.health.cascadio_available ? '在线 · STEP 就绪' : '在线 · 仅 STL'
})

const healthClass = computed(() => {
  if (store.healthLoading) return 'pending'
  if (store.healthError || !store.health) return 'offline'
  return 'online'
})

function triggerFileOpen() {
  if (isTauri) {
    void store.pickAndOpenModel()
    return
  }
  fileInputRef.value?.click()
}

function onFileChange(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  if (file) {
    void store.handleModelUpload(file)
  }
  input.value = ''
}

function submitLocalPath() {
  if (!localPathInput.value.trim()) return
  localPathPopoverOpen.value = false
  void store.handleOpenLocalPath(localPathInput.value)
}

function onWorkbenchChange(mode: WorkbenchMode) {
  store.setWorkbenchMode(mode)
}

function onPreviewSubModeChange(mode: PreviewSubMode) {
  store.setPreviewSubMode(mode)
}
</script>

<template>
  <header class="top-bar">
    <input
      ref="fileInputRef"
      type="file"
      accept=".stl,.step,.stp"
      class="sr-only"
      @change="onFileChange"
    />

    <!-- Brand & Workbench Mode -->
    <div class="bar-left">
      <div class="brand">
        <span class="brand-badge">BJAM</span>
        <span class="brand-name">V2.0</span>
      </div>

      <div class="segmented" role="tablist" aria-label="工作台模式">
        <button
          type="button"
          class="seg-btn"
          :class="{ active: store.workbenchMode === 'prepare' }"
          @click="onWorkbenchChange('prepare')"
        >
          <Box :size="14" />
          准备
        </button>
        <button
          type="button"
          class="seg-btn"
          :class="{ active: store.workbenchMode === 'preview' }"
          :disabled="!store.hasCompletedSlice"
          :title="store.hasCompletedSlice ? '切换到切片预览' : '请先完成一次切片'"
          @click="onWorkbenchChange('preview')"
        >
          <Layers :size="14" />
          预览
        </button>
      </div>

      <div v-if="store.uploadedModel" class="model-pill" :title="store.uploadedModel.filename">
        <span class="model-name">{{ store.uploadedModel.filename }}</span>
        <span class="model-meta mono">
          {{ store.uploadedModel.triangle_count.toLocaleString() }} 面
          <template v-if="store.uploadedModel.cached"> · 缓存命中</template>
        </span>
      </div>
    </div>

    <!-- Primary Actions -->
    <div class="bar-center">
      <div class="action-group">
        <el-button size="small" :loading="store.uploadState.uploading" @click="triggerFileOpen">
          <FolderOpen :size="14" class="btn-icon" />
          打开模型
        </el-button>

        <el-popover
          v-if="!isTauri"
          v-model:visible="localPathPopoverOpen"
          placement="bottom"
          :width="340"
          trigger="click"
        >
          <template #reference>
            <el-button size="small" title="通过服务端本地绝对路径打开模型">
              <Link :size="13" class="btn-icon" />
              本地路径
            </el-button>
          </template>
          <div class="local-path-pop">
            <div class="pop-title">本地路径直读 (POST /api/models/open)</div>
            <el-input
              v-model="localPathInput"
              size="small"
              placeholder="输入服务器可访问的 .stl / .step 绝对路径"
              @keyup.enter="submitLocalPath"
            />
            <div class="pop-actions">
              <el-button size="small" @click="localPathPopoverOpen = false">取消</el-button>
              <el-button size="small" type="primary" @click="submitLocalPath">打开</el-button>
            </div>
          </div>
        </el-popover>
      </div>

      <template v-if="store.workbenchMode === 'prepare'">
        <div class="divider" />
        <div class="action-group">
          <el-button
            size="small"
            :type="store.layOnFaceActive ? 'warning' : 'default'"
            :disabled="!store.uploadedModel"
            title="选择底面贴合打印盘 (快捷键 F)"
            @click="store.toggleLayOnFace()"
          >
            <FlipVertical2 :size="14" class="btn-icon" />
            选择底面 (F)
          </el-button>
          <el-button
            size="small"
            :disabled="!store.uploadedModel"
            title="保持当前 Z 高度，在 X/Y 方向居中于打印缸"
            @click="store.centerXY()"
          >
            <AlignCenterHorizontal :size="14" class="btn-icon" />
            水平居中
          </el-button>
          <el-button
            size="small"
            :disabled="!store.uploadedModel"
            title="保持当前 X/Y 位置，贴合打印盘 Z=0"
            @click="store.dropToBed()"
          >
            <ArrowDownToLine :size="14" class="btn-icon" />
            贴合底面
          </el-button>
        </div>
      </template>

      <template v-else>
        <div class="divider" />
        <div class="segmented" role="group" aria-label="预览子视图">
          <button
            type="button"
            class="seg-btn"
            :class="{ active: store.previewSubMode === '3d' }"
            @click="onPreviewSubModeChange('3d')"
          >
            <Box :size="13" />
            3D 切片
          </button>
          <button
            type="button"
            class="seg-btn"
            :class="{ active: store.previewSubMode === '2d' }"
            @click="onPreviewSubModeChange('2d')"
          >
            <Grid2x2 :size="13" />
            2D 像素
          </button>
          <button
            type="button"
            class="seg-btn"
            :class="{ active: store.previewSubMode === 'split' }"
            @click="onPreviewSubModeChange('split')"
          >
            <Columns2 :size="13" />
            双屏联动
          </button>
        </div>
      </template>

      <div class="divider" />

      <!-- Slice Execution / Progress / Cancel -->
      <div class="slice-controls">
        <el-tag
          v-if="store.sliceDirty && !store.slicingInProgress"
          type="warning"
          size="small"
          effect="dark"
        >
          待重新切片
        </el-tag>

        <template v-if="store.slicingInProgress">
          <div class="progress-inline">
            <el-progress
              :percentage="sliceProgressPct"
              :stroke-width="8"
              style="width: 120px"
              :show-text="false"
            />
            <span class="mono progress-label">
              {{ store.sliceJob?.completed_layers ?? 0 }}/{{ store.sliceJob?.total_layers ?? 0 }} ({{
                sliceProgressPct
              }}%)
            </span>
          </div>
          <el-button size="small" type="danger" plain @click="store.cancelSlice()">
            <Square :size="12" class="btn-icon" />
            取消
          </el-button>
        </template>

        <el-button
          v-else
          size="small"
          type="primary"
          :disabled="!store.canStartSlice"
          :title="store.isOutOfBounds ? '模型越界，请先水平居中/贴合底面或调大打印缸' : '提交异步切片任务'"
          @click="store.startSlice()"
        >
          <Play :size="13" class="btn-icon" />
          执行切片
        </el-button>
      </div>
    </div>

    <!-- Backend Health -->
    <div class="bar-right">
      <div class="health-pill" :class="healthClass">
        <span class="health-dot" />
        <span>{{ healthText }}</span>
      </div>
      <el-button
        size="small"
        circle
        title="刷新后端连接状态"
        :loading="store.healthLoading"
        @click="store.checkHealth()"
      >
        <RefreshCw :size="13" />
      </el-button>
    </div>
  </header>
</template>

<style scoped>
.top-bar {
  height: 46px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 12px;
  background: var(--bg-chassis);
  border-bottom: 1px solid var(--border-machined);
  user-select: none;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
}

.bar-left,
.bar-center,
.bar-right {
  display: flex;
  align-items: center;
  gap: 10px;
}

.bar-left {
  min-width: 0;
}

.brand {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-weight: 700;
  letter-spacing: 0.03em;
}

.brand-badge {
  padding: 2px 6px;
  border-radius: 3px;
  background: var(--accent-primary);
  color: #081014;
  font-size: 11px;
  font-weight: 800;
}

.brand-name {
  color: var(--text-primary);
  font-size: 13px;
}

.segmented {
  display: inline-flex;
  background: var(--bg-well);
  border: 1px solid var(--border-machined);
  border-radius: 4px;
  padding: 2px;
  gap: 2px;
}

.seg-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border: none;
  border-radius: 3px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}

.seg-btn:hover:not(:disabled) {
  color: var(--text-primary);
  background: rgba(255, 255, 255, 0.05);
}

.seg-btn.active {
  background: rgba(34, 184, 207, 0.2);
  color: var(--accent-primary);
  font-weight: 600;
}

.seg-btn:disabled {
  opacity: 0.38;
  cursor: not-allowed;
}

.model-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: 240px;
  padding: 3px 8px;
  background: var(--bg-panel);
  border: 1px solid var(--border-machined);
  border-radius: 4px;
  font-size: 12px;
}

.model-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-primary);
  font-weight: 500;
}

.model-meta {
  color: var(--text-muted);
  font-size: 11px;
  white-space: nowrap;
}

.action-group {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.divider {
  width: 1px;
  height: 20px;
  background: var(--border-machined);
}

.slice-controls {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.progress-inline {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.progress-label {
  font-size: 11px;
  color: var(--text-secondary);
}

.btn-icon {
  margin-right: 4px;
}

.health-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 8px;
  border-radius: 999px;
  background: var(--bg-panel);
  border: 1px solid var(--border-machined);
  font-size: 11px;
  color: var(--text-secondary);
  white-space: nowrap;
}

.health-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--text-muted);
}

.health-pill.online .health-dot {
  background: var(--accent-ok);
}

.health-pill.offline .health-dot {
  background: var(--accent-danger);
}

.health-pill.pending .health-dot {
  background: var(--accent-warning);
}

.local-path-pop {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.pop-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
}

.pop-actions {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
}
</style>

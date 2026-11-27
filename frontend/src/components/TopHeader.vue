<script setup lang="ts">
import {
  Activity,
  Box,
  Columns2,
  Eye,
  FileUp,
  RefreshCw,
  ShieldAlert,
} from 'lucide-vue-next'
import { ref } from 'vue'
import type { HealthResponse, UploadedModel, ViewMode } from '../types/slicer'

defineProps<{
  health: HealthResponse | null
  healthLoading: boolean
  healthError: string | null
  uploadedModel: UploadedModel | null
  uploading: boolean
  viewMode: ViewMode
  hasCompletedSlice: boolean
}>()

const emit = defineEmits<{
  (e: 'uploadFile', file: File): void
  (e: 'update:viewMode', mode: ViewMode): void
  (e: 'refreshHealth'): void
}>()

const fileInputRef = ref<HTMLInputElement | null>(null)

function openPicker() {
  fileInputRef.value?.click()
}

function onFileChange(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  if (file) {
    emit('uploadFile', file)
  }
  input.value = ''
}
</script>

<template>
  <header class="top-header">
    <div class="brand-cluster">
      <div class="brand-mark" aria-hidden="true">
        <span class="mark-square" />
        <span class="mark-grid" />
      </div>
      <div class="brand-titles">
        <span class="brand-name">BJAM 切片工作台</span>
        <span class="brand-ver mono">V1.0</span>
      </div>
    </div>

    <div class="model-cluster">
      <input
        ref="fileInputRef"
        type="file"
        accept=".stl,.step,.stp"
        class="sr-only"
        @change="onFileChange"
      />
      <button
        type="button"
        class="upload-btn"
        :disabled="uploading"
        @click="openPicker"
      >
        <FileUp :size="14" />
        <span>{{ uploadedModel ? '更换模型' : '导入模型' }}</span>
      </button>

      <div v-if="uploadedModel" class="model-badge">
        <Box :size="13" class="badge-icon" />
        <span class="model-name" :title="uploadedModel.filename">
          {{ uploadedModel.filename }}
        </span>
        <span class="model-meta mono">
          {{ uploadedModel.format.toUpperCase() }} ·
          {{ uploadedModel.triangle_count.toLocaleString() }} 面
        </span>
        <span
          v-if="!uploadedModel.is_watertight"
          class="watertight-warn"
          title="模型存在非封闭边界，请留意切片封闭性"
        >
          <ShieldAlert :size="12" />
          非封闭
        </span>
      </div>
      <div v-else class="model-placeholder">未加载模型（支持 .stl / .step / .stp）</div>
    </div>

    <div class="right-cluster">
      <div class="view-switcher" role="tablist" aria-label="工作区视图模式">
        <button
          type="button"
          role="tab"
          class="view-tab"
          :class="{ active: viewMode === '3d' }"
          :aria-selected="viewMode === '3d'"
          @click="emit('update:viewMode', '3d')"
        >
          <Box :size="13" />
          3D 排版视图
        </button>
        <button
          type="button"
          role="tab"
          class="view-tab"
          :class="{ active: viewMode === 'split' }"
          :aria-selected="viewMode === 'split'"
          @click="emit('update:viewMode', 'split')"
        >
          <Columns2 :size="13" />
          3D+2D 联动
        </button>
        <button
          type="button"
          role="tab"
          class="view-tab"
          :class="{ active: viewMode === '2d' }"
          :aria-selected="viewMode === '2d'"
          @click="emit('update:viewMode', '2d')"
        >
          <Eye :size="13" />
          2D 切片检视
        </button>
      </div>

      <button
        type="button"
        class="health-pill"
        :class="{
          online: Boolean(health && health.status === 'ok'),
          offline: Boolean(healthError),
        }"
        :title="
          health
            ? `后端在线 v${health.version} | OCP: ${health.ocp_available ? '可用' : '不可用'} | Cascadio: ${health.cascadio_available ? '可用' : '不可用'}`
            : healthError || '点击探测后端健康状态'
        "
        @click="emit('refreshHealth')"
      >
        <RefreshCw v-if="healthLoading" :size="12" class="spin" />
        <Activity v-else :size="12" />
        <span v-if="health">后端在线</span>
        <span v-else-if="healthLoading">探测中</span>
        <span v-else>后端离线</span>
      </button>
    </div>
  </header>
</template>

<style scoped>
.top-header {
  height: 48px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 14px;
  background: var(--bg-chassis);
  border-bottom: 1px solid var(--border-machined);
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
}

.brand-cluster {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}

.brand-mark {
  position: relative;
  width: 24px;
  height: 24px;
  border: 1px solid var(--accent-primary);
  border-radius: 3px;
  background: rgba(34, 184, 207, 0.1);
  display: flex;
  align-items: center;
  justify-content: center;
}

.mark-square {
  width: 10px;
  height: 10px;
  background: var(--accent-primary);
}

.mark-grid {
  position: absolute;
  inset: 3px;
  border: 1px solid rgba(255, 255, 255, 0.25);
}

.brand-titles {
  display: flex;
  align-items: baseline;
  gap: 6px;
}

.brand-name {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
  letter-spacing: 0.02em;
}

.brand-ver {
  font-size: 11px;
  color: var(--accent-primary);
}

.model-cluster {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1;
}

.upload-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 11px;
  font-size: 12px;
  font-weight: 500;
  color: #0b0e12;
  background: var(--accent-primary);
  border: none;
  border-radius: 4px;
  cursor: pointer;
  flex-shrink: 0;
}

.upload-btn:hover:not(:disabled) {
  background: #3bc9db;
}

.upload-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.model-badge {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 4px 10px;
  background: var(--bg-panel);
  border: 1px solid var(--border-machined);
  border-radius: 4px;
  font-size: 12px;
}

.badge-icon {
  color: var(--accent-primary);
  flex-shrink: 0;
}

.model-name {
  color: var(--text-primary);
  font-weight: 500;
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.model-meta {
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
}

.watertight-warn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 6px;
  border-radius: 3px;
  font-size: 11px;
  color: #ffe066;
  background: rgba(245, 159, 0, 0.16);
}

.model-placeholder {
  font-size: 12px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.right-cluster {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}

.view-switcher {
  display: inline-flex;
  background: var(--bg-panel);
  border: 1px solid var(--border-machined);
  border-radius: 4px;
  overflow: hidden;
}

.view-tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 10px;
  font-size: 12px;
  color: var(--text-secondary);
  background: transparent;
  border: none;
  border-right: 1px solid var(--border-machined);
  cursor: pointer;
}

.view-tab:last-child {
  border-right: none;
}

.view-tab:hover {
  color: var(--text-primary);
  background: rgba(255, 255, 255, 0.04);
}

.view-tab.active {
  background: rgba(34, 184, 207, 0.18);
  color: var(--accent-primary);
}

.health-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  font-size: 11px;
  color: var(--text-secondary);
  background: var(--bg-panel);
  border: 1px solid var(--border-machined);
  border-radius: 4px;
  cursor: pointer;
}

.health-pill.online {
  color: var(--accent-ok);
  border-color: rgba(32, 201, 151, 0.35);
}

.health-pill.offline {
  color: #ff8787;
  border-color: rgba(250, 82, 82, 0.45);
}

.spin {
  animation: spin 1s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>

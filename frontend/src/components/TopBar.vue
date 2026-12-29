<script setup lang="ts">
import { ChevronDown, Download, FileInput, FolderOpen, Link, Play, RefreshCw, Save, Square } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useSlicerStore } from '../stores/slicerStore'
import {
  closeCurrentWindow,
  isCurrentWindowMaximized,
  isTauriRuntime,
  minimizeCurrentWindow,
  onCurrentWindowResized,
  toggleMaximizeCurrentWindow,
} from '../utils/tauriRuntime'
import { UiButton, UiTelemetryStrip } from './ui'
import type { UiTelemetryItem, UiTelemetryStatus } from './ui'

const store = useSlicerStore()
const isTauri = isTauriRuntime()
const projectInputRef = ref<HTMLInputElement | null>(null)
let projectRead = 0
const fileInputRef = ref<HTMLInputElement | null>(null)
const filePickerRef = ref<HTMLElement | null>(null)
const localPathPanelRef = ref<HTMLElement | null>(null)
const fileMenuOpen = ref(false)
const localPathOpen = ref(false)
const localPathInput = ref('')
const windowMaximized = ref(false)
let unlistenWindowResize: (() => void) | null = null
let disposed = false

const sliceProgressPct = computed(() => {
  if (store.slicingInProgress) {
    return Math.min(100, Math.max(0, Math.round((store.sliceJob?.progress ?? 0) * 100)))
  }
  return store.hasCompletedSlice && !store.sliceDirty ? 100 : 0
})

const statusInfo = computed<UiTelemetryStatus>(() => {
  if (store.uploadState.uploading) {
    return { tone: 'busy', text: `导入中 ${store.uploadState.progressPct}%` }
  }
  if (store.slicingInProgress) {
    return { tone: 'busy', text: `切片中 ${sliceProgressPct.value}%` }
  }
  if (!store.uploadedModel) {
    return { tone: 'warning', text: '待导入' }
  }
  if (store.boundsBlocked) {
    return { tone: 'error', text: '越界' }
  }
  if (store.shellThicknessBlocked) {
    return { tone: 'error', text: '参数错误' }
  }
  if (store.sliceError) {
    return { tone: 'error', text: '切片失败' }
  }
  if (store.hasCompletedSlice && !store.sliceDirty) {
    return { tone: 'ready', text: '就绪' }
  }
  return { tone: 'warning', text: '待切片' }
})

const totalLayersLabel = computed(() => {
  if (!store.uploadedModel) return '—'
  const total =
    store.hasCompletedSlice && !store.sliceDirty
      ? store.sliceJob?.total_layers ?? store.sliceEstimates.estimatedLayers
      : store.sliceEstimates.estimatedLayers
  return `${total} 层`
})

const telemetryItems = computed<UiTelemetryItem[]>(() => [
  { value: totalLayersLabel.value },
  { value: `${store.sliceParams.layer_height_um} μm` },
  { value: `${store.sliceParams.dpi} DPI` },
])

const healthText = computed(() => {
  if (store.healthLoading) return '检测中'
  if (store.healthError || !store.health) return '后端离线'
  return store.health.cascadio_available ? '在线 · STEP 就绪' : '在线 · 仅 STL'
})

const platePickerLabel = computed(() => {
  if (store.instances.length > 0) return `盘面 · ${store.instances.length} 个模型`
  if (store.uploadedModel) return store.uploadedModel.filename
  return '未打开模型'
})

const ctaTitle = computed(() => {
  if (store.boundsBlocked) return '模型超出打印缸范围'
  if (store.shellThicknessBlocked) return '顶层厚与底层厚必须为层厚的整数倍（或 0）'
  if (!store.uploadedModel) return '请先打开模型'
  if (store.uploadState.uploading || !store.meshVertices?.length) return '模型正在准备中'
  return store.canStartSlice ? '提交异步切片任务' : '当前无法开始切片'
})

let pendingAppendMode: boolean | undefined

function triggerFileOpen(options?: { append?: boolean }) {
  fileMenuOpen.value = false
  localPathOpen.value = false
  if (isTauri) {
    void store.pickAndOpenModel(options)
    return
  }
  pendingAppendMode = options?.append
  fileInputRef.value?.click()
}

function chooseProject() {
  fileMenuOpen.value = false
  localPathOpen.value = false
  projectRead++
  projectInputRef.value?.click()
}

async function onProjectChange(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  const request = ++projectRead
  const revision = store.loadRevision
  const current = () => !disposed && request === projectRead && revision === store.loadRevision
  // Only observe edits while a file is being read. A slow read must not
  // replace a newer edit, even on the same plate.
  let edited = false
  const stop = watch(store.plates, () => { edited = true }, { deep: true, once: true })
  try {
    const raw = await file.text()
    if (!current()) return
    if (edited) {
      store.projectError = '读取期间盘面已修改，请重新打开工程'
      return
    }
    store.importProjectFile(raw)
  } catch {
    if (current()) store.projectError = '读取工程文件失败，请检查文件后重试'
  } finally {
    stop()
  }
}

function saveProject() {
  fileMenuOpen.value = false
  store.exportProjectFile()
}

function onFileChange(e: Event) {
  const input = e.target as HTMLInputElement
  const files = input.files ? Array.from(input.files) : []
  const mode = pendingAppendMode
  pendingAppendMode = undefined
  if (files.length > 0) {
    void (async () => {
      for (let i = 0; i < files.length; i++) {
        await store.handleModelUpload(files[i], i === 0 ? { append: mode } : { append: true })
      }
    })()
  }
  input.value = ''
}

function openLocalPathPanel() {
  fileMenuOpen.value = false
  localPathOpen.value = true
}

function submitLocalPath() {
  const path = localPathInput.value.trim()
  if (!path) return
  localPathOpen.value = false
  void store.handleOpenLocalPath(path)
}

function refreshHealth() {
  fileMenuOpen.value = false
  void store.checkHealth()
}

function onOpenModelShortcut() {
  triggerFileOpen()
}

function onAddModelShortcut() {
  triggerFileOpen({ append: true })
}

async function syncWindowMaximized() {
  try {
    const maximized = await isCurrentWindowMaximized()
    if (!disposed) windowMaximized.value = maximized
  } catch {
    // Window state is best-effort while the native window is closing.
  }
}

async function setupWindowState() {
  if (!isTauri) return
  await syncWindowMaximized()
  try {
    const unlisten = await onCurrentWindowResized(() => {
      void syncWindowMaximized()
    })
    if (disposed) {
      unlisten()
    } else {
      unlistenWindowResize = unlisten
    }
  } catch {
    // Keep the title bar usable even if resize events are unavailable.
  }
}

function minimizeWindow() {
  void minimizeCurrentWindow()
}

async function toggleWindowMaximize() {
  try {
    await toggleMaximizeCurrentWindow()
    await syncWindowMaximized()
  } catch {
    // Ignore window control failures so the rest of the shell stays responsive.
  }
}

function closeWindow() {
  void closeCurrentWindow()
}

function onDocumentPointerDown(e: PointerEvent) {
  const target = e.target as Node | null
  if (!target) return
  if (fileMenuOpen.value && filePickerRef.value && !filePickerRef.value.contains(target)) {
    fileMenuOpen.value = false
  }
  if (
    localPathOpen.value &&
    localPathPanelRef.value &&
    !localPathPanelRef.value.contains(target) &&
    !filePickerRef.value?.contains(target)
  ) {
    localPathOpen.value = false
  }
}

function onWindowKeyDown(e: KeyboardEvent) {
  if (e.key !== 'Escape') return
  if (fileMenuOpen.value || localPathOpen.value) {
    fileMenuOpen.value = false
    localPathOpen.value = false
  }
}

onMounted(() => {
  document.addEventListener('pointerdown', onDocumentPointerDown)
  window.addEventListener('keydown', onWindowKeyDown)
  window.addEventListener('bjam:open-model', onOpenModelShortcut)
  window.addEventListener('bjam:add-model', onAddModelShortcut)
  void setupWindowState()
})

onBeforeUnmount(() => {
  disposed = true
  unlistenWindowResize?.()
  document.removeEventListener('pointerdown', onDocumentPointerDown)
  window.removeEventListener('keydown', onWindowKeyDown)
  window.removeEventListener('bjam:open-model', onOpenModelShortcut)
  window.removeEventListener('bjam:add-model', onAddModelShortcut)
})
</script>

<template>
  <header class="top-bar" data-tauri-drag-region>
    <input
      ref="fileInputRef"
      type="file"
      accept=".stl,.step,.stp"
      multiple
      class="sr-only"
      @change="onFileChange"
    />

    <input
      ref="projectInputRef"
      type="file"
      accept=".bjam"
      class="sr-only"
      aria-label="选择 BJAM 工程"
      @change="onProjectChange"
    />

    <div class="bar-left">
      <div class="brand" aria-label="BJAM // OS" data-tauri-drag-region>
        <svg class="brand-mark" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M4 7.5 12 3l8 4.5-8 4.5-8-4.5Z" />
          <path d="m4 12 8 4.5 8-4.5" />
          <path d="m4 16.5 8 4.5 8-4.5" />
        </svg>
        <span class="brand-name">BJAM // OS</span>
        <span class="brand-version mono">v4.1</span>
      </div>

      <div ref="filePickerRef" class="file-picker">
        <button
          type="button"
          class="file-main"
          :title="store.instances.length > 0 ? `${platePickerLabel}（点击打开或添加模型）` : (store.uploadedModel?.filename ?? '选择 .stl / .step 模型')"
          @click="triggerFileOpen()"
        >
          <FolderOpen :size="14" />
          <span class="file-name">{{ platePickerLabel }}</span>
        </button>
        <button
          type="button"
          class="file-chevron"
          aria-label="文件选项"
          :aria-expanded="fileMenuOpen"
          @click="fileMenuOpen = !fileMenuOpen"
        >
          <ChevronDown :size="14" />
        </button>

        <div v-if="fileMenuOpen" class="file-menu" role="menu">
          <div v-if="store.uploadedModel" class="file-menu-meta mono">
            {{ store.uploadedModel.triangle_count.toLocaleString() }} 面
            <span>·</span>
            {{ store.uploadedModel.cached ? '缓存命中' : '已解析' }}
          </div>
          <button type="button" class="menu-item" role="menuitem" @click="triggerFileOpen({ append: true })">
            <FolderOpen :size="14" />
            <span>{{ store.instances.length > 0 ? '添加模型到当前盘' : '选择模型文件' }}</span>
          </button>
          <button
            v-if="store.instances.length > 0"
            type="button"
            class="menu-item"
            role="menuitem"
            @click="triggerFileOpen({ append: false })"
          >
            <FolderOpen :size="14" />
            <span>替换当前盘面模型</span>
          </button>
          <button
            v-if="!isTauri"
            type="button"
            class="menu-item"
            role="menuitem"
            @click="openLocalPathPanel"
          >
            <Link :size="14" />
            <span>{{ store.instances.length > 0 ? '通过本地路径添加' : '通过本地路径打开' }}</span>
          </button>
          <UiButton
            variant="icon"
            class="menu-item project-menu-item"
            role="menuitem"
            :disabled="store.projectBusy"
            @click="chooseProject"
          >
            <FileInput :size="14" />
            <span>打开工程 (.bjam)</span>
          </UiButton>
          <UiButton variant="icon" class="menu-item project-menu-item" role="menuitem" @click="saveProject">
            <Save :size="14" />
            <span>保存工程 (.bjam)</span>
          </UiButton>
          <button type="button" class="menu-item" role="menuitem" @click="refreshHealth">
            <RefreshCw :size="14" />
            <span>检查后端连接</span>
            <span class="menu-hint">{{ healthText }}</span>
          </button>
        </div>
      </div>

      <form
        v-if="localPathOpen"
        ref="localPathPanelRef"
        class="local-path-panel"
        @submit.prevent="submitLocalPath"
      >
        <label class="path-label" for="local-model-path">本地模型路径</label>
        <div class="path-row">
          <input
            id="local-model-path"
            v-model="localPathInput"
            class="path-input mono"
            type="text"
            placeholder="输入服务器可访问的 .stl / .step 绝对路径"
            autocomplete="off"
          />
          <button type="submit" class="path-btn primary-outline">打开</button>
          <button type="button" class="path-btn" @click="localPathOpen = false">取消</button>
        </div>
      </form>
    </div>

    <div class="bar-center" aria-hidden="true" data-tauri-drag-region />

    <div class="bar-right">
      <UiTelemetryStrip
        :status="statusInfo"
        :items="telemetryItems"
        aria-label="切片状态"
      />

      <UiButton
        v-if="store.hasCompletedSlice && !store.sliceDirty"
        variant="toggle"
        class="export-btn"
        :disabled="store.exportingSlice"
        :title="store.exportingSlice ? '正在导出切片包...' : '导出 1-bit PNG 切片包 (.zip)'"
        aria-label="导出切片包"
        @click="store.exportSlicePackage()"
      >
        <Download :size="12" />
        {{ store.exportingSlice ? '导出中' : '导出' }}
      </UiButton>

      <UiButton
        v-if="store.slicingInProgress"
        variant="danger"
        class="slice-cta"
        title="取消当前切片任务"
        @click="store.cancelSlice()"
      >
        <Square :size="12" />
        取消切片
      </UiButton>
      <UiButton
        v-else
        variant="primary"
        class="slice-cta"
        :disabled="!store.canStartSlice"
        :title="ctaTitle"
        @click="store.startSlice()"
      >
        <Play :size="12" />
        开始切片
      </UiButton>

      <template v-if="isTauri">
        <span class="window-controls-divider" aria-hidden="true" />
        <div class="window-controls" aria-label="窗口控制">
          <UiButton
            variant="icon"
            class="window-control-btn"
            aria-label="最小化"
            title="最小化"
            @click="minimizeWindow"
          >
            <svg viewBox="0 0 11 11" aria-hidden="true">
              <path d="M2 8.5h7" />
            </svg>
          </UiButton>
          <UiButton
            variant="icon"
            class="window-control-btn"
            :aria-label="windowMaximized ? '还原' : '最大化'"
            :title="windowMaximized ? '还原' : '最大化'"
            @click="toggleWindowMaximize"
          >
            <svg v-if="windowMaximized" viewBox="0 0 11 11" aria-hidden="true">
              <path d="M4 2h5v5" />
              <rect x="2" y="4" width="5" height="5" />
            </svg>
            <svg v-else viewBox="0 0 11 11" aria-hidden="true">
              <rect x="2" y="2" width="7" height="7" />
            </svg>
          </UiButton>
          <UiButton
            variant="icon"
            class="window-control-btn close"
            aria-label="关闭"
            title="关闭"
            @click="closeWindow"
          >
            <svg viewBox="0 0 11 11" aria-hidden="true">
              <path d="M2 2l7 7M9 2 2 9" />
            </svg>
          </UiButton>
        </div>
      </template>
    </div>

    <div
      class="progress-line"
      :class="{ visible: sliceProgressPct > 0 }"
      :style="{ width: `${sliceProgressPct}%` }"
    />
  </header>
</template>

<style scoped>
.top-bar {
  position: relative;
  height: var(--topbar-height);
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 0 12px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-shell);
  user-select: none;
  z-index: 30;
}

.bar-left,
.bar-right {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 10px;
}

.bar-left {
  position: relative;
  flex: 0 1 auto;
}

.bar-center {
  flex: 1 1 0;
  min-width: 0;
}

.bar-right {
  flex: 0 0 auto;
  justify-content: flex-end;
}

.brand {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.brand-mark {
  pointer-events: none;
  width: 20px;
  height: 20px;
  fill: none;
  stroke: var(--text-primary);
  stroke-width: 1.4;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.brand-name {
  pointer-events: none;
  color: var(--text-primary);
  font-size: var(--font-size-section);
  font-weight: 600;
  letter-spacing: 0.01em;
  white-space: nowrap;
}

.brand-version {
  pointer-events: none;
  color: var(--text-muted);
  font-size: var(--font-size-micro);
  transform: translateY(1px);
}

.file-picker {
  position: relative;
  height: 28px;
  min-width: 148px;
  max-width: 228px;
  display: inline-flex;
  align-items: stretch;
  border: 1px solid var(--border-control);
  border-radius: var(--radius-sm);
  background: var(--bg-input);
}

.file-main,
.file-chevron {
  border: none;
  background: transparent;
  color: var(--text-secondary);
}

.file-main {
  min-width: 0;
  flex: 1;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 0 9px;
  text-align: left;
}

.file-main:hover,
.file-chevron:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.file-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-primary);
  font-size: var(--font-size-body);
}

.file-chevron {
  width: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-left: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  border-top-left-radius: var(--radius-none);
  border-bottom-left-radius: var(--radius-none);
}

.file-menu {
  position: absolute;
  top: calc(100% + 5px);
  left: 0;
  width: 240px;
  padding: 4px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-card);
  box-shadow: var(--shadow-hud);
  z-index: 50;
}

.file-menu-meta {
  display: flex;
  gap: 5px;
  margin-bottom: 3px;
  padding: 5px 7px 6px;
  border-bottom: 1px solid var(--border-subtle);
  color: var(--text-muted);
  font-size: var(--font-size-micro);
}

.menu-item {
  width: 100%;
  min-height: 28px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 7px;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-primary);
  font-size: var(--font-size-caption);
  text-align: left;
}

.file-menu .project-menu-item {
  justify-content: flex-start;
  padding: 0 7px;
  gap: 8px;
}

.menu-item:hover {
  background: var(--bg-hover);
}

.menu-hint {
  margin-left: auto;
  color: var(--text-muted);
  font-size: var(--font-size-caption);
}

.local-path-panel {
  position: absolute;
  top: calc(100% + 6px);
  left: 160px;
  width: 390px;
  padding: 8px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-card);
  box-shadow: var(--shadow-hud);
  z-index: 55;
}

.path-label {
  display: block;
  margin-bottom: 6px;
  color: var(--text-secondary);
  font-size: var(--font-size-caption);
}

.path-row {
  display: flex;
  gap: 6px;
}

.path-input {
  flex: 1;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--border-control);
  border-radius: var(--radius-sm);
  outline: none;
  background: var(--bg-input);
  color: var(--text-primary);
  font-size: var(--font-size-caption);
}

.path-input:focus {
  border-color: var(--border-focus);
  box-shadow: 0 0 0 3px var(--accent-ring);
}

.path-btn {
  height: 28px;
  padding: 0 9px;
  border: 1px solid var(--border-control);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--font-size-caption);
}

.path-btn:hover {
  color: var(--text-primary);
  background: var(--bg-hover);
}

.path-btn.primary-outline {
  border-color: var(--border-focus);
  background: var(--accent-soft);
  color: var(--accent-primary);
}

.top-bar .slice-cta {
  height: 28px;
  padding: 0 12px;
  font-weight: 600;
}

.progress-line {
  position: absolute;
  left: 0;
  bottom: -1px;
  height: 2px;
  background: var(--accent-primary);
  opacity: 0;
  pointer-events: none;
}

.progress-line.visible {
  opacity: 1;
}

.window-controls-divider {
  width: 1px;
  height: 16px;
  flex-shrink: 0;
  margin-left: 4px;
  background: var(--border-control);
}

.window-controls {
  display: flex;
  align-self: stretch;
  margin-right: -12px;
}

.top-bar .window-controls .window-control-btn {
  width: 36px;
  min-width: 36px;
  height: var(--topbar-height);
  padding: 0;
  border-color: transparent;
  border-radius: var(--radius-none);
  background: transparent;
  color: var(--text-secondary);
}

.top-bar .window-controls .window-control-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.top-bar .window-controls .window-control-btn.close:hover {
  background: var(--status-window-close-hover);
  color: var(--text-on-accent);
}

.window-control-btn svg {
  width: 11px;
  height: 11px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1;
  stroke-linecap: square;
  stroke-linejoin: miter;
}

@media (max-width: 1100px) {
  .brand-version {
    display: none;
  }

  .bar-left,
  .bar-right {
    gap: 8px;
  }
}
</style>

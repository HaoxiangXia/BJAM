<script setup lang="ts">
import { AlertTriangle, X } from 'lucide-vue-next'
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted } from 'vue'
import LayerSlider from './components/LayerSlider.vue'
import ParamPanel from './components/ParamPanel.vue'
import StatusBar from './components/StatusBar.vue'
import TopBar from './components/TopBar.vue'
import Viewport3D from './components/Viewport3D.vue'
import { useSlicerStore } from './stores/slicerStore'
import {
  isTauriRuntime,
  onCurrentWebviewDragDrop,
  showCurrentWindow,
} from './utils/tauriRuntime'

const UiShowcase = defineAsyncComponent(() => import('./components/ui/UiShowcase.vue'))

const showcaseMode =
  import.meta.env.DEV &&
  typeof window !== 'undefined' &&
  Boolean(window.location?.search?.includes('showcase=1'))
const store = useSlicerStore()
let unlistenNativeDrop: (() => void) | null = null
let dragLeaveTimer: ReturnType<typeof setTimeout> | null = null
let disposed = false

const globalAlert = computed(
  () => store.projectError || store.sliceError || store.uploadState.error || store.exportError,
)

function clearGlobalAlert() {
  store.projectError = null
  store.sliceError = null
  store.clearUploadError()
  store.clearExportError()
}

function clearDragLeaveTimer() {
  if (dragLeaveTimer !== null) {
    clearTimeout(dragLeaveTimer)
    dragLeaveTimer = null
  }
}

function showExternalDragOver() {
  clearDragLeaveTimer()
  store.setExternalDragOver(true)
}

function hideExternalDragOver() {
  clearDragLeaveTimer()
  store.setExternalDragOver(false)
}

function scheduleExternalDragLeave() {
  clearDragLeaveTimer()
  dragLeaveTimer = setTimeout(() => {
    dragLeaveTimer = null
    if (!disposed) store.setExternalDragOver(false)
  }, 150)
}

function hasFileDrag(e: DragEvent): boolean {
  return Boolean(e.dataTransfer?.types?.includes('Files'))
}

function onWindowDragOver(e: DragEvent) {
  if (hasFileDrag(e)) {
    e.preventDefault()
  }
}

function onTauriWindowDragOver(e: DragEvent) {
  if (!hasFileDrag(e)) return
  e.preventDefault()
  showExternalDragOver()
}

function onWindowDrop(e: DragEvent) {
  if (isTauriRuntime()) return
  const files = e.dataTransfer?.files
  if (files?.length) {
    e.preventDefault()
    hideExternalDragOver()
    void (async () => {
      for (const file of Array.from(files)) {
        await store.handleModelUpload(file)
      }
    })()
  }
}

function onWindowBlur() {
  hideExternalDragOver()
}

function isEditableTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null
  return Boolean(element?.closest?.('input, textarea, [contenteditable="true"]'))
}

function onContextMenu(e: MouseEvent) {
  if (!isEditableTarget(e.target)) {
    e.preventDefault()
  }
}

function requestOpenModel() {
  if (isTauriRuntime()) {
    void store.pickAndOpenModel()
    return
  }
  window.dispatchEvent(new Event('bjam:open-model'))
}

function onGlobalKeyDown(e: KeyboardEvent) {
  const modifier = e.ctrlKey || e.metaKey
  const key = e.key.toLowerCase()

  if (modifier && key === 'o') {
    e.preventDefault()
    requestOpenModel()
    return
  }

  if (!import.meta.env.PROD) return
  const blockedShortcut =
    e.key === 'F5' ||
    (modifier && ['r', 'p', 'f', '+', '=', '-', '0'].includes(key))
  if (blockedShortcut) {
    e.preventDefault()
  }
}

function setupNativeDragDrop() {
  void onCurrentWebviewDragDrop((payload) => {
    if (payload.type === 'enter' || payload.type === 'over') {
      showExternalDragOver()
      return
    }
    if (payload.type === 'leave') {
      scheduleExternalDragLeave()
      return
    }
    hideExternalDragOver()
    if (payload.type !== 'drop' || !payload.paths?.length) return
    const validPaths: string[] = []
    for (const path of payload.paths) {
      if (!path) continue
      const fileName = path.split(/[/\\]/).pop() ?? path
      const ext = fileName.includes('.') ? (fileName.split('.').pop()?.toLowerCase() ?? '') : ''
      if (['stl', 'step', 'stp'].includes(ext)) {
        validPaths.push(path)
      } else {
        store.uploadState.error = `不支持的文件格式 ".${ext || '未知'}"，请拖入 .stl、.step 或 .stp 文件。`
      }
    }
    if (validPaths.length > 0) {
      void (async () => {
        for (const path of validPaths) {
          await store.handleOpenLocalPath(path)
        }
      })()
    }
  })
    .then((unlisten) => {
      if (disposed) {
        unlisten()
      } else {
        unlistenNativeDrop = unlisten
      }
    })
    .catch((err) => {
      store.uploadState.error =
        err instanceof Error ? err.message : '无法监听桌面拖放，请使用「打开模型」按钮。'
    })
}

if (!showcaseMode) {
  onMounted(() => {
    void store.checkHealth()
    if (typeof document !== 'undefined') {
      document.addEventListener('contextmenu', onContextMenu)
    }
    window.addEventListener('keydown', onGlobalKeyDown)
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (!disposed) {
          showCurrentWindow().catch((err) => {
            console.error('[bjam] failed to show main window:', err)
          })
        }
      })
    } else {
      showCurrentWindow().catch((err) => {
        console.error('[bjam] failed to show main window:', err)
      })
    }
    if (isTauriRuntime()) {
      setupNativeDragDrop()
      window.addEventListener('dragenter', onTauriWindowDragOver)
      window.addEventListener('dragover', onTauriWindowDragOver)
    } else {
      window.addEventListener('dragover', onWindowDragOver)
      window.addEventListener('drop', onWindowDrop)
    }
    window.addEventListener('blur', onWindowBlur)
  })

  onBeforeUnmount(() => {
    disposed = true
    hideExternalDragOver()
    unlistenNativeDrop?.()
    if (typeof document !== 'undefined') {
      document.removeEventListener('contextmenu', onContextMenu)
    }
    window.removeEventListener('keydown', onGlobalKeyDown)
    window.removeEventListener('dragenter', onTauriWindowDragOver)
    window.removeEventListener('dragover', onTauriWindowDragOver)
    window.removeEventListener('dragover', onWindowDragOver)
    window.removeEventListener('drop', onWindowDrop)
    window.removeEventListener('blur', onWindowBlur)
    store.disposeResources()
  })
}
</script>

<template>
  <UiShowcase v-if="showcaseMode" />
  <div v-else class="app-shell">
    <TopBar />

    <div v-if="globalAlert" class="global-alert" role="alert">
      <div class="global-alert-copy">
        <AlertTriangle :size="14" />
        <span>{{ globalAlert }}</span>
      </div>
      <button
        type="button"
        class="alert-close"
        aria-label="关闭错误提示"
        @click="clearGlobalAlert"
      >
        <X :size="14" />
      </button>
    </div>

    <main class="workspace-main">
      <ParamPanel />
      <section class="stage-area">
        <Viewport3D />
        <LayerSlider v-if="store.clipPreviewEnabled && store.hasCompletedSlice" />
      </section>
    </main>
    <StatusBar />
  </div>
</template>

<style scoped>
.app-shell {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: var(--bg-canvas);
}

.global-alert {
  flex-shrink: 0;
  min-height: 32px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 5px 12px;
  border-bottom: 1px solid var(--border-danger);
  background: var(--status-danger-soft);
  color: var(--text-primary);
  font-size: 12px;
  z-index: 25;
}

.global-alert-copy {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.global-alert-copy :deep(svg) {
  flex-shrink: 0;
  color: var(--status-danger);
}

.alert-close {
  width: 24px;
  height: 24px;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-secondary);
}

.alert-close:hover {
  color: var(--text-primary);
  background: var(--status-danger-hover);
}

.workspace-main {
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
}

.stage-area {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--bg-canvas);
}
</style>

<script setup lang="ts">
import { AlertTriangle, X } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted } from 'vue'
import LayerSlider from './components/LayerSlider.vue'
import ParamPanel from './components/ParamPanel.vue'
import SliceViewer2D from './components/SliceViewer2D.vue'
import TopBar from './components/TopBar.vue'
import Viewport3D from './components/Viewport3D.vue'
import { useSlicerStore } from './stores/slicerStore'
import { isTauriRuntime } from './utils/tauriRuntime'

const store = useSlicerStore()
let unlistenNativeDrop: (() => void) | null = null
let disposed = false

const show3DViewport = computed(
  () =>
    store.workbenchMode === 'prepare' ||
    store.previewSubMode === '3d' ||
    store.previewSubMode === 'split',
)

const show2DViewer = computed(
  () =>
    store.workbenchMode === 'preview' &&
    (store.previewSubMode === '2d' || store.previewSubMode === 'split'),
)

function onWindowDragOver(e: DragEvent) {
  if (e.dataTransfer?.types?.includes('Files')) {
    e.preventDefault()
  }
}

function onWindowDrop(e: DragEvent) {
  const file = e.dataTransfer?.files?.[0]
  if (file) {
    e.preventDefault()
    void store.handleModelUpload(file)
  }
}

function setupNativeDragDrop() {
  void import('@tauri-apps/api/webview')
    .then(({ getCurrentWebview }) =>
      getCurrentWebview().onDragDropEvent((event) => {
        const payload = event.payload
        if (payload.type === 'enter' || payload.type === 'over') {
          store.setExternalDragOver(true)
          return
        }
        if (payload.type === 'leave') {
          store.setExternalDragOver(false)
          return
        }
        store.setExternalDragOver(false)
        if (payload.type !== 'drop' || payload.paths.length === 0) return
        const path = payload.paths[0]
        if (!path) return
        const fileName = path.split(/[/\\]/).pop() ?? path
        const ext = fileName.includes('.') ? (fileName.split('.').pop()?.toLowerCase() ?? '') : ''
        if (['stl', 'step', 'stp'].includes(ext)) {
          void store.handleOpenLocalPath(path)
        } else {
          store.uploadState.error = `不支持的文件格式 ".${ext || '未知'}"，请拖入 .stl、.step 或 .stp 文件。`
        }
      }),
    )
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

onMounted(() => {
  void store.checkHealth()
  if (isTauriRuntime()) {
    setupNativeDragDrop()
  } else {
    window.addEventListener('dragover', onWindowDragOver)
    window.addEventListener('drop', onWindowDrop)
  }
})

onBeforeUnmount(() => {
  disposed = true
  store.setExternalDragOver(false)
  unlistenNativeDrop?.()
  window.removeEventListener('dragover', onWindowDragOver)
  window.removeEventListener('drop', onWindowDrop)
  store.disposeResources()
})
</script>

<template>
  <div class="app-shell">
    <TopBar />

    <!-- Slice Error Alert Strip -->
    <div v-if="store.sliceError" class="alert-strip danger">
      <div class="alert-left">
        <AlertTriangle :size="15" />
        <span>{{ store.sliceError }}</span>
      </div>
      <button
        type="button"
        class="strip-close"
        aria-label="关闭切片错误"
        @click="store.sliceError = null"
      >
        <X :size="14" />
      </button>
    </div>

    <main class="workspace-main">
      <ParamPanel />

      <div
        class="stage-area"
        :class="{
          'is-split': store.workbenchMode === 'preview' && store.previewSubMode === 'split',
        }"
      >
        <!-- Both views stay mounted via v-show (never rebuilt on view switch) -->
        <section v-show="show2DViewer" class="pane pane-2d">
          <SliceViewer2D />
        </section>

        <section v-show="show3DViewport" class="pane pane-3d">
          <Viewport3D />
        </section>
      </div>

      <LayerSlider v-if="store.workbenchMode === 'preview'" />
    </main>
  </div>
</template>

<style scoped>
.app-shell {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  overflow: hidden;
}

.alert-strip {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 14px;
  font-size: 12px;
}

.alert-strip.danger {
  background: rgba(250, 82, 82, 0.16);
  border-bottom: 1px solid rgba(250, 82, 82, 0.55);
  color: #ffc9c9;
}

.alert-left {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.strip-close {
  border: none;
  background: transparent;
  color: inherit;
  cursor: pointer;
  display: inline-flex;
  padding: 2px;
}

.workspace-main {
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
}

.stage-area {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  overflow: hidden;
}

.pane {
  flex: 1;
  min-width: 0;
  min-height: 0;
  height: 100%;
}

.stage-area.is-split .pane-2d {
  flex: 1.15;
  border-right: 1px solid var(--border-machined);
}

.stage-area.is-split .pane-3d {
  flex: 1;
}
</style>

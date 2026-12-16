<script setup lang="ts">
import {
  AlertCircle,
  Box,
  Compass,
  FlipVertical2,
  Move,
  RotateCw,
  Upload,
  X,
} from 'lucide-vue-next'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { fetchModelGlbBuffer } from '../api/client'
import { useSlicerStore } from '../stores/slicerStore'
import { LayOnFaceOverlay } from '../three/LayOnFaceOverlay'
import { ModelRig } from '../three/ModelRig'
import { disposeObjectHierarchy, SceneManager } from '../three/SceneManager'
import { SliceClipPreview } from '../three/SliceClipPreview'
import type { CameraViewPreset, GizmoMode } from '../types/slicer'
import { isTauriRuntime } from '../utils/tauriRuntime'

const store = useSlicerStore()

const containerRef = ref<HTMLDivElement | null>(null)
const fileInputRef = ref<HTMLInputElement | null>(null)
const isDragOver = ref(false)
const meshLoading = ref(false)
const meshLoadError = ref<string | null>(null)
const hoveredFaceArea = ref<number | null>(null)
const hoveredFaceId = ref<number | null>(null)

let sceneMgr: SceneManager | null = null
let modelRig: ModelRig | null = null
let layOnFaceOverlay: LayOnFaceOverlay | null = null
let sliceClipPreview: SliceClipPreview | null = null
let isGizmoDragging = false
let isCancellingGizmo = false
let activeGizmoDragMode: GizmoMode | null = null
let glbAbortController: AbortController | null = null
let pointerDownPos: { x: number; y: number } | null = null

const isPreviewSliceActive = computed(
  () => store.workbenchMode === 'preview' && store.hasCompletedSlice,
)

const sliceRasterSize = computed(() => {
  const job = store.sliceJob
  return {
    rasterWidthMm: job ? job.image_width_px * job.mm_per_px : 0,
    rasterHeightMm: job ? job.image_height_px * job.mm_per_px : 0,
  }
})

const is3DVisible = computed(
  () => store.workbenchMode === 'prepare' || store.previewSubMode !== '2d',
)

function cancelGizmoDrag() {
  if (!sceneMgr) return
  const tc = sceneMgr.transformControls
  if (!isGizmoDragging && !tc.dragging) return

  isCancellingGizmo = true
  try {
    const tcInternal = tc as unknown as {
      _onPointerMove?: EventListener
      pointerUp?: (pointer: null) => void
    }
    if (tcInternal._onPointerMove) {
      sceneMgr.renderer.domElement.removeEventListener('pointermove', tcInternal._onPointerMove)
    }
    if (tc.dragging) {
      tcInternal.pointerUp?.(null)
    }
    isGizmoDragging = false
    activeGizmoDragMode = null
    sceneMgr.orbitControls.enabled = true
    sceneMgr.resetOrbitPointerState()
    store.cancelGizmoTransform()
    syncRigFromStore()
  } finally {
    isCancellingGizmo = false
  }
}

function updateGizmoState() {
  if (!sceneMgr || !modelRig) return
  const tc = sceneMgr.transformControls

  if (
    !modelRig.hasModel() ||
    store.workbenchMode !== 'prepare' ||
    store.layOnFaceActive ||
    store.gizmoMode === 'view'
  ) {
    cancelGizmoDrag()
    tc.detach()
    tc.enabled = false
    tc.getHelper().visible = false
    sceneMgr.requestRender()
    return
  }

  if (tc.mode !== store.gizmoMode) {
    cancelGizmoDrag()
  }
  tc.attach(modelRig.gizmoProxy)
  tc.enabled = true
  tc.getHelper().visible = true
  tc.setMode(store.gizmoMode)
  tc.showX = true
  tc.showY = true
  tc.showZ = true
  sceneMgr.requestRender()
}

function updateSliceClipState() {
  if (!sliceClipPreview) return
  sliceClipPreview.update({
    enabled: isPreviewSliceActive.value,
    zMm: store.currentLayerZMm,
    bedSize: store.viewBedSize,
    ...sliceRasterSize.value,
    texture: store.activeLayerTexture,
    display: store.displayOptions,
  })
  sceneMgr?.requestRender()
}

function syncRigFromStore() {
  if (!modelRig) return
  if (!isGizmoDragging) modelRig.applyTransform(store.viewTransform)
  modelRig.setOutOfBounds(!isPreviewSliceActive.value && store.isOutOfBounds)
  sceneMgr?.requestRender()
}

async function loadGlbModel(revision: number) {
  glbAbortController?.abort()
  glbAbortController = null
  meshLoadError.value = null
  meshLoading.value = false

  if (!modelRig || !layOnFaceOverlay) return
  cancelGizmoDrag()
  modelRig.setModelObject(null)
  layOnFaceOverlay.setCandidateFaces([])
  hoveredFaceId.value = null
  hoveredFaceArea.value = null
  updateGizmoState()
  updateSliceClipState()
  const model = store.uploadedModel
  if (!model) return

  const controller = new AbortController()
  glbAbortController = controller
  meshLoading.value = true

  try {
    const buffer = await fetchModelGlbBuffer(model.preview_mesh_url, controller.signal)
    if (controller.signal.aborted || revision !== store.loadRevision) return

    const loader = new GLTFLoader()
    const gltf = await new Promise<{ scene: THREE.Group }>((resolve, reject) => {
      loader.parse(buffer, '', resolve, reject)
    })
    if (controller.signal.aborted || revision !== store.loadRevision) {
      disposeObjectHierarchy(gltf.scene)
      return
    }

    const vertices = modelRig.setModelObject(gltf.scene)
    if (!vertices?.length) {
      modelRig.setModelObject(null)
      throw new Error('模型网格没有顶点')
    }
    store.onPreviewMeshLoaded(vertices, revision)
    layOnFaceOverlay.setCandidateFaces(model.candidate_faces)
    layOnFaceOverlay.setActive(store.layOnFaceActive)
    syncRigFromStore()
    updateGizmoState()
    updateSliceClipState()
    sceneMgr?.requestRender()
  } catch (err) {
    if (controller.signal.aborted || revision !== store.loadRevision) return
    meshLoadError.value = `GLB 预览加载失败。${err instanceof Error ? err.message : ''}`
  } finally {
    if (glbAbortController === controller) {
      meshLoading.value = false
    }
  }
}

function setCameraView(preset: CameraViewPreset) {
  sceneMgr?.setCameraView(preset, store.viewBedSize)
}

function getPointerNdc(e: PointerEvent): THREE.Vector2 | null {
  if (!sceneMgr) return null
  const rect = sceneMgr.renderer.domElement.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return null
  return new THREE.Vector2(
    ((e.clientX - rect.left) / rect.width) * 2 - 1,
    -((e.clientY - rect.top) / rect.height) * 2 + 1,
  )
}

function onViewportPointerMove(e: PointerEvent) {
  const model = modelRig?.getModelObject()
  if (!sceneMgr || !layOnFaceOverlay || !store.layOnFaceActive || !model) {
    if (hoveredFaceId.value !== null) {
      hoveredFaceId.value = null
      hoveredFaceArea.value = null
      sceneMgr?.requestRender()
    }
    return
  }
  const ndc = getPointerNdc(e)
  if (!ndc) return
  const prevId = hoveredFaceId.value
  const hit = layOnFaceOverlay.handlePointerMove(ndc, sceneMgr.camera, model)
  const nextId = hit ? hit.id : null
  hoveredFaceId.value = nextId
  hoveredFaceArea.value = hit ? hit.area : null
  if (prevId !== nextId) {
    sceneMgr.requestRender()
  }
}

function onViewportPointerDown(e: PointerEvent) {
  if (e.button === 0) {
    pointerDownPos = { x: e.clientX, y: e.clientY }
  }
}

function onViewportPointerUp(e: PointerEvent) {
  if (e.button !== 0 || !pointerDownPos) return
  const dx = e.clientX - pointerDownPos.x
  const dy = e.clientY - pointerDownPos.y
  pointerDownPos = null
  if (Math.hypot(dx, dy) > 5) return
  const model = modelRig?.getModelObject()
  if (!sceneMgr || !layOnFaceOverlay || !store.layOnFaceActive || !model) return

  const ndc = getPointerNdc(e)
  if (!ndc) return
  const face = layOnFaceOverlay.pickFace(ndc, sceneMgr.camera, model)
  if (face) {
    store.applyLayOnFace(face)
    hoveredFaceId.value = null
    hoveredFaceArea.value = null
    sceneMgr.requestRender()
  }
}

function onViewportPointerCancel() {
  pointerDownPos = null
  cancelGizmoDrag()
}

function handleKeyDown(e: KeyboardEvent) {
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
  if (!store.uploadedModel || store.workbenchMode !== 'prepare') return

  if (e.key === 'Escape') {
    if (isGizmoDragging || sceneMgr?.transformControls.dragging) {
      e.preventDefault()
      cancelGizmoDrag()
      return
    }
    if (store.layOnFaceActive) {
      store.toggleLayOnFace(false)
    } else {
      store.setGizmoMode('view')
    }
  } else if (e.key === 'f' || e.key === 'F') {
    e.preventDefault()
    store.toggleLayOnFace()
  } else if (e.key === 'g' || e.key === 'G') {
    store.setGizmoMode('translate')
  } else if (e.key === 'r' || e.key === 'R') {
    store.setGizmoMode('rotate')
  }
}

function onDragOver(e: DragEvent) {
  if (isTauriRuntime()) return
  e.preventDefault()
  isDragOver.value = true
}

function onDragLeave(e: DragEvent) {
  if (isTauriRuntime()) return
  if (e.currentTarget === e.target) {
    isDragOver.value = false
  }
}

function onDrop(e: DragEvent) {
  if (isTauriRuntime()) return
  e.preventDefault()
  e.stopPropagation()
  isDragOver.value = false
  const file = e.dataTransfer?.files?.[0]
  if (file) {
    void store.handleModelUpload(file)
  }
}

function triggerFilePicker() {
  if (isTauriRuntime()) {
    void store.pickAndOpenModel()
    return
  }
  fileInputRef.value?.click()
}

function onFilePicked(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  if (file) {
    void store.handleModelUpload(file)
  }
  input.value = ''
}

onMounted(() => {
  const el = containerRef.value
  if (!el) return

  sceneMgr = new SceneManager(el)
  store.setMaxTextureSize(sceneMgr.renderer.capabilities.maxTextureSize)
  modelRig = new ModelRig(sceneMgr.scene)
  layOnFaceOverlay = new LayOnFaceOverlay(modelRig.modelNode)
  sliceClipPreview = new SliceClipPreview(sceneMgr.scene, modelRig)

  sceneMgr.rebuildBuildChamber(store.viewBedSize)
  sceneMgr.setCameraView('iso', store.viewBedSize)

  const tc = sceneMgr.transformControls
  tc.addEventListener('dragging-changed', (event) => {
    const dragging = Boolean(event.value)
    if (dragging) {
      isGizmoDragging = true
      activeGizmoDragMode = tc.mode as GizmoMode
      store.beginGizmoTransform()
      if (sceneMgr) {
        sceneMgr.orbitControls.enabled = false
        sceneMgr.resetOrbitPointerState()
      }
      return
    }

    // Re-entrant dragging=false fired during cancelGizmoDrag() must never commit or drop
    if (isCancellingGizmo || !isGizmoDragging) {
      isGizmoDragging = false
      activeGizmoDragMode = null
      if (sceneMgr) {
        sceneMgr.orbitControls.enabled = true
      }
      return
    }

    const completedMode = activeGizmoDragMode ?? (tc.mode as GizmoMode)
    isGizmoDragging = false
    activeGizmoDragMode = null
    if (sceneMgr) {
      sceneMgr.orbitControls.enabled = true
    }
    store.finishGizmoTransform(completedMode)
    syncRigFromStore()
  })

  tc.addEventListener('objectChange', () => {
    if (!modelRig) return
    const { position, rotationDeg } = modelRig.syncFromGizmoProxy()
    store.syncTransformFromGizmo(
      { x: position.x, y: position.y, z: position.z },
      { x: rotationDeg.x, y: rotationDeg.y, z: rotationDeg.z },
    )
  })

  const dom = sceneMgr.renderer.domElement
  dom.addEventListener('pointermove', onViewportPointerMove)
  dom.addEventListener('pointerdown', onViewportPointerDown)
  dom.addEventListener('pointerup', onViewportPointerUp)
  dom.addEventListener('pointercancel', onViewportPointerCancel)
  window.addEventListener('blur', onViewportPointerCancel)
  window.addEventListener('keydown', handleKeyDown)

  if (store.uploadedModel?.preview_mesh_url) {
    void loadGlbModel(store.loadRevision)
  }
  sceneMgr.setActive(is3DVisible.value)
})

onBeforeUnmount(() => {
  glbAbortController?.abort()
  cancelGizmoDrag()
  window.removeEventListener('keydown', handleKeyDown)
  window.removeEventListener('blur', onViewportPointerCancel)
  if (sceneMgr) {
    const dom = sceneMgr.renderer.domElement
    dom.removeEventListener('pointermove', onViewportPointerMove)
    dom.removeEventListener('pointerdown', onViewportPointerDown)
    dom.removeEventListener('pointerup', onViewportPointerUp)
    dom.removeEventListener('pointercancel', onViewportPointerCancel)
  }
  layOnFaceOverlay?.dispose()
  sliceClipPreview?.dispose()
  modelRig?.dispose()
  sceneMgr?.dispose()
})

watch(
  () => [store.viewBedSize.x, store.viewBedSize.y, store.viewBedSize.z],
  () => {
    sceneMgr?.rebuildBuildChamber(store.viewBedSize)
    updateSliceClipState()
  },
)

watch(
  () => store.loadRevision,
  (revision) => {
    void loadGlbModel(revision)
  },
)

watch(
  () => [
    store.viewTransform.position_mm.x,
    store.viewTransform.position_mm.y,
    store.viewTransform.position_mm.z,
    store.viewTransform.rotation_deg.x,
    store.viewTransform.rotation_deg.y,
    store.viewTransform.rotation_deg.z,
    store.viewTransform.uniform_scale,
    store.viewTransform.shrinkage.x,
    store.viewTransform.shrinkage.y,
    store.viewTransform.shrinkage.z,
    store.isOutOfBounds,
    isPreviewSliceActive.value,
  ],
  () => {
    syncRigFromStore()
  },
)

watch(
  () => [store.workbenchMode, store.gizmoMode, store.layOnFaceActive],
  () => {
    layOnFaceOverlay?.setActive(store.layOnFaceActive && store.workbenchMode === 'prepare')
    if (!store.layOnFaceActive) {
      hoveredFaceId.value = null
      hoveredFaceArea.value = null
    }
    updateGizmoState()
    updateSliceClipState()
    sceneMgr?.requestRender()
  },
)

watch(is3DVisible, async (visible) => {
  if (!sceneMgr) return
  if (!visible) {
    sceneMgr.setActive(false)
  } else {
    await nextTick()
    sceneMgr?.setActive(true)
  }
})

watch(
  () => [
    isPreviewSliceActive.value,
    sliceRasterSize.value,
    store.currentLayerZMm,
    store.activeLayerTexture,
    store.displayOptions.polarity,
    store.displayOptions.mirror_x,
    store.displayOptions.mirror_y,
    store.displayOptions.ghost_enabled,
  ],
  () => {
    updateSliceClipState()
  },
)
</script>

<template>
  <div
    ref="containerRef"
    class="viewport-3d"
    :class="{ 'pick-cursor': store.layOnFaceActive && hoveredFaceArea !== null }"
    @dragover="onDragOver"
    @dragleave="onDragLeave"
    @drop="onDrop"
  >
    <input
      ref="fileInputRef"
      type="file"
      accept=".stl,.step,.stp"
      class="sr-only"
      @change="onFilePicked"
    />

    <!-- Top-left Toolbar -->
    <div class="vp-toolbar">
      <div
        v-if="store.workbenchMode === 'prepare'"
        class="vp-btn-group"
        role="group"
        aria-label="交互手柄模式"
      >
        <button
          type="button"
          class="vp-btn"
          :class="{ active: store.gizmoMode === 'view' && !store.layOnFaceActive }"
          :disabled="!store.uploadedModel"
          @click="store.setGizmoMode('view')"
        >
          <Compass :size="14" />
          <span>观察</span>
          <kbd>Esc</kbd>
        </button>
        <button
          type="button"
          class="vp-btn"
          :class="{ active: store.gizmoMode === 'translate' && !store.layOnFaceActive }"
          :disabled="!store.uploadedModel"
          @click="store.setGizmoMode('translate')"
        >
          <Move :size="14" />
          <span>平移</span>
          <kbd>G</kbd>
        </button>
        <button
          type="button"
          class="vp-btn"
          :class="{ active: store.gizmoMode === 'rotate' && !store.layOnFaceActive }"
          :disabled="!store.uploadedModel"
          @click="store.setGizmoMode('rotate')"
        >
          <RotateCw :size="14" />
          <span>旋转</span>
          <kbd>R</kbd>
        </button>
        <button
          type="button"
          class="vp-btn"
          :class="{ active: store.layOnFaceActive }"
          :disabled="!store.uploadedModel"
          @click="store.toggleLayOnFace()"
        >
          <FlipVertical2 :size="14" />
          <span>底面</span>
          <kbd>F</kbd>
        </button>
      </div>

      <div class="vp-btn-group" role="group" aria-label="快捷视角">
        <button type="button" class="vp-btn" @click="setCameraView('iso')">等轴测</button>
        <button type="button" class="vp-btn" @click="setCameraView('top')">顶视</button>
        <button type="button" class="vp-btn" @click="setCameraView('front')">前视</button>
        <button type="button" class="vp-btn" @click="setCameraView('right')">右视</button>
      </div>

      <div v-if="isPreviewSliceActive" class="vp-btn-group ghost-toggle">
        <label class="ghost-label">
          <input
            type="checkbox"
            :checked="store.displayOptions.ghost_enabled"
            @change="(e) => store.setGhostEnabled((e.target as HTMLInputElement).checked)"
          />
          <span>顶部幽灵轮廓</span>
        </label>
        <span v-if="store.currentLayerZMm !== null" class="slice-z-badge mono">
          Z = {{ store.currentLayerZMm.toFixed(3) }} mm
        </span>
        <span v-if="store.layerDownsampled" role="status">3D 已降采样，2D 保留原图</span>
      </div>
    </div>

    <!-- Lay-on-Face Prompt Banner -->
    <div v-if="store.layOnFaceActive && store.workbenchMode === 'prepare'" class="lay-face-banner">
      <span>选择底面模式：点击模型表面高亮候选平面即可垂直贴底（Esc 退出）</span>
      <span v-if="hoveredFaceArea !== null" class="mono area-tag">
        候选面面积 {{ hoveredFaceArea.toFixed(1) }} mm²
      </span>
    </div>

    <!-- Bottom-left Axis Legend & Transformed Bounds Readout -->
    <div class="vp-hud-bottom">
      <div class="axis-legend">
        <span class="axis-tag"><i class="dot dot-x"></i>X 宽</span>
        <span class="axis-tag"><i class="dot dot-y"></i>Y 深</span>
        <span class="axis-tag"><i class="dot dot-z"></i>Z 高</span>
        <span class="grid-tag">网格 10 mm</span>
      </div>
      <div v-if="store.viewBounds" class="bounds-readout mono">
        包络 {{ store.viewBounds.size[0].toFixed(2) }} ×
        {{ store.viewBounds.size[1].toFixed(2) }} × {{ store.viewBounds.size[2].toFixed(2) }} mm
      </div>
    </div>

    <!-- Empty State Dropzone -->
    <div
      v-if="!store.uploadedModel && !store.uploadState.uploading"
      class="empty-dropzone"
      @click="triggerFilePicker"
    >
      <div class="empty-card">
        <div class="empty-icon">
          <Box :size="28" :stroke-width="1.5" />
        </div>
        <div class="empty-title">拖入或点击导入 3D CAD 模型</div>
        <div class="empty-desc">
          支持 <code>.stl</code>（ASCII / Binary）与 <code>.step</code> / <code>.stp</code> 实体，单文件上限 200 MB
        </div>
        <button type="button" class="empty-cta">
          <Upload :size="15" />
          选择模型文件
        </button>
      </div>
    </div>

    <!-- Drag Over Overlay -->
    <div v-if="isDragOver || store.externalDragOver" class="drag-overlay">
      <div class="drag-overlay-box">
        <Upload :size="28" />
        <span>松开鼠标立即打开模型</span>
      </div>
    </div>

    <!-- Upload / Mesh Loading Progress -->
    <div v-if="store.uploadState.uploading || meshLoading" class="loading-overlay">
      <div class="loading-card">
        <div class="loading-header">
          <span>
            {{ store.uploadState.uploading ? store.uploadState.stageText : '正在加载 GLB 预览网格...' }}
          </span>
          <span v-if="store.uploadState.uploading" class="mono">
            {{ store.uploadState.progressPct }}%
          </span>
        </div>
        <div class="progress-track">
          <div
            class="progress-fill"
            :style="{
              width: store.uploadState.uploading ? `${store.uploadState.progressPct}%` : '100%',
            }"
            :class="{ indeterminate: meshLoading || store.uploadState.progressPct >= 100 }"
          />
        </div>
      </div>
    </div>

    <!-- Non-blocking Error Toast -->
    <div v-if="store.uploadState.error || meshLoadError" class="vp-error-toast" role="alert">
      <AlertCircle :size="16" class="err-icon" />
      <span class="err-text">{{ store.uploadState.error || meshLoadError }}</span>
      <button
        type="button"
        class="err-close"
        aria-label="关闭错误提示"
        @click="
          () => {
            meshLoadError = null
            store.clearUploadError()
          }
        "
      >
        <X :size="14" />
      </button>
    </div>
  </div>
</template>

<style scoped>
.viewport-3d {
  position: relative;
  width: 100%;
  height: 100%;
  background: var(--bg-well);
  overflow: hidden;
  user-select: none;
}

.viewport-3d.pick-cursor :deep(canvas) {
  cursor: pointer;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
}

.vp-toolbar {
  position: absolute;
  top: 12px;
  left: 12px;
  z-index: 10;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.vp-btn-group {
  display: inline-flex;
  align-items: center;
  background: rgba(23, 27, 33, 0.9);
  border: 1px solid var(--border-machined);
  border-radius: 4px;
  backdrop-filter: blur(8px);
  overflow: hidden;
}

.vp-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 9px;
  border: none;
  border-right: 1px solid var(--border-machined);
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}

.vp-btn:last-child {
  border-right: none;
}

.vp-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.06);
  color: var(--text-primary);
}

.vp-btn.active {
  background: rgba(34, 184, 207, 0.22);
  color: var(--accent-primary);
}

.vp-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.vp-btn kbd {
  padding: 1px 4px;
  border-radius: 3px;
  background: rgba(0, 0, 0, 0.35);
  border: 1px solid rgba(255, 255, 255, 0.12);
  font-size: 10px;
  font-family: var(--font-mono);
  color: var(--text-muted);
}

.ghost-toggle {
  padding: 4px 10px;
  gap: 10px;
  font-size: 12px;
  color: var(--text-secondary);
}

.ghost-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}

.slice-z-badge {
  color: var(--accent-primary);
  font-size: 11px;
}

.lay-face-banner {
  position: absolute;
  top: 52px;
  left: 12px;
  z-index: 10;
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 6px 12px;
  border-radius: 4px;
  background: rgba(245, 159, 0, 0.18);
  border: 1px solid rgba(245, 159, 0, 0.55);
  color: #ffd8a8;
  font-size: 12px;
}

.area-tag {
  padding: 1px 6px;
  border-radius: 3px;
  background: rgba(0, 0, 0, 0.35);
  color: #fff;
}

.vp-hud-bottom {
  position: absolute;
  bottom: 12px;
  left: 12px;
  z-index: 10;
  display: flex;
  align-items: center;
  gap: 10px;
  pointer-events: none;
}

.axis-legend,
.bounds-readout {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 5px 10px;
  background: rgba(17, 20, 24, 0.85);
  border: 1px solid var(--border-machined);
  border-radius: 4px;
  font-size: 11px;
  color: var(--text-secondary);
}

.axis-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  display: inline-block;
}

.dot-x {
  background: #fa5252;
}

.dot-y {
  background: #40c057;
}

.dot-z {
  background: #339af0;
}

.grid-tag {
  color: var(--text-muted);
}

.empty-dropzone {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 5;
  cursor: pointer;
}

.empty-card {
  width: 340px;
  padding: 24px 20px;
  border-radius: 6px;
  background: rgba(23, 27, 33, 0.88);
  border: 1px dashed #3d4859;
  text-align: center;
  backdrop-filter: blur(8px);
  transition: border-color 0.2s, transform 0.15s;
}

.empty-dropzone:hover .empty-card {
  border-color: var(--accent-primary);
}

.empty-icon {
  display: inline-flex;
  padding: 10px;
  border-radius: 8px;
  background: rgba(34, 184, 207, 0.12);
  color: var(--accent-primary);
  margin-bottom: 10px;
}

.empty-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
  margin-bottom: 6px;
}

.empty-desc {
  font-size: 12px;
  color: var(--text-muted);
  line-height: 1.5;
  margin-bottom: 14px;
}

.empty-cta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 14px;
  border: none;
  border-radius: 4px;
  background: var(--accent-primary);
  color: #081014;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.drag-overlay {
  position: absolute;
  inset: 0;
  z-index: 30;
  background: rgba(12, 14, 18, 0.78);
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
}

.drag-overlay-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 28px 40px;
  border-radius: 8px;
  border: 2px dashed var(--accent-primary);
  background: rgba(23, 27, 33, 0.94);
  color: var(--accent-primary);
  font-size: 14px;
  font-weight: 600;
}

.loading-overlay {
  position: absolute;
  inset: 0;
  z-index: 25;
  background: rgba(12, 14, 18, 0.65);
  display: flex;
  align-items: center;
  justify-content: center;
}

.loading-card {
  width: 300px;
  padding: 14px 16px;
  border-radius: 6px;
  background: var(--bg-panel);
  border: 1px solid var(--border-machined);
}

.loading-header {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: var(--text-primary);
  margin-bottom: 8px;
}

.progress-track {
  height: 6px;
  border-radius: 3px;
  background: var(--bg-well);
  overflow: hidden;
}

.progress-fill {
  height: 100%;
  background: var(--accent-primary);
  transition: width 0.15s ease;
}

.progress-fill.indeterminate {
  animation: pulse 1.2s ease-in-out infinite;
}

@keyframes pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.45;
  }
}

.vp-error-toast {
  position: absolute;
  bottom: 14px;
  right: 14px;
  z-index: 28;
  max-width: 420px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-radius: 4px;
  background: rgba(54, 16, 18, 0.95);
  border: 1px solid var(--accent-danger);
  color: #ffe3e3;
  font-size: 12px;
}

.err-icon {
  color: var(--accent-danger);
  flex-shrink: 0;
}

.err-text {
  flex: 1;
}

.err-close {
  border: none;
  background: transparent;
  color: inherit;
  cursor: pointer;
  display: inline-flex;
  padding: 2px;
}
</style>

<script setup lang="ts">
import {
  AlignCenterHorizontal,
  AlertCircle,
  ArrowDownToLine,
  Box,
  Eye,
  EyeOff,
  FlipVertical2,
  Focus,
  Layers3,
  MousePointer2,
  Move3d,
  Redo2,
  Rotate3d,
  Ruler,
  Undo2,
  Upload,
  X,
} from 'lucide-vue-next'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { fetchModelGlbBuffer } from '../api/client'
import { useSlicerStore } from '../stores/slicerStore'
import { LayOnFaceOverlay } from '../three/LayOnFaceOverlay'
import { MeasureTool } from '../three/MeasureTool'
import { ModelRig } from '../three/ModelRig'
import { disposeObjectHierarchy, SceneManager } from '../three/SceneManager'
import { SliceClipPreview } from '../three/SliceClipPreview'
import type { CameraViewPreset, GizmoMode, Vec3 } from '../types/slicer'
import { isTauriRuntime } from '../utils/tauriRuntime'
import { UiButton } from './ui'

const store = useSlicerStore()

const containerRef = ref<HTMLDivElement | null>(null)
const fileInputRef = ref<HTMLInputElement | null>(null)
const isDragOver = ref(false)
const meshLoading = ref(false)
const meshLoadError = ref<string | null>(null)
const hoveredFaceArea = ref<number | null>(null)
const hoveredFaceId = ref<number | null>(null)
const projectionMode = ref<'perspective' | 'orthographic'>('perspective')
const wireframeEnabled = ref(false)
const measureActive = ref(false)
const measurePoints = ref<[Vec3 | null, Vec3 | null]>([null, null])
const measureRaycaster = new THREE.Raycaster()

const measureResult = computed(() => {
  const [a, b] = measurePoints.value
  if (!a || !b) return null
  const dx = Math.abs(b.x - a.x)
  const dy = Math.abs(b.y - a.y)
  const dz = Math.abs(b.z - a.z)
  return {
    distance: Math.hypot(dx, dy, dz),
    dx,
    dy,
    dz,
  }
})

let sceneMgr: SceneManager | null = null
let modelRig: ModelRig | null = null
let layOnFaceOverlay: LayOnFaceOverlay | null = null
let sliceClipPreview: SliceClipPreview | null = null
let measureTool: MeasureTool | null = null

function clearMeasurePoints() {
  measurePoints.value = [null, null]
  measureTool?.clear()
  sceneMgr?.requestRender()
}

function toggleMeasureMode(force?: boolean) {
  if (!store.uploadedModel) {
    measureActive.value = false
    clearMeasurePoints()
    return
  }
  const next = force !== undefined ? force : !measureActive.value
  measureActive.value = next
  if (next) {
    store.toggleLayOnFace(false)
    store.setClipPreviewEnabled(false)
    store.setGizmoMode('view')
  } else {
    clearMeasurePoints()
  }
}
let isGizmoDragging = false
let isCancellingGizmo = false
let activeGizmoDragMode: GizmoMode | null = null
let glbAbortController: AbortController | null = null
let pointerDownPos: { x: number; y: number } | null = null

const isPreviewSliceActive = computed(
  () => store.clipPreviewEnabled && store.hasCompletedSlice,
)

const sliceRasterSize = computed(() => {
  const job = store.sliceJob
  return {
    rasterWidthMm: job ? job.image_width_px * job.mm_per_px : 0,
    rasterHeightMm: job ? job.image_height_px * job.mm_per_px : 0,
  }
})

const auxiliaryActive = computed(() =>
  isPreviewSliceActive.value ? store.displayOptions.ghost_enabled : wireframeEnabled.value,
)

const auxiliaryTitle = computed(() => {
  if (isPreviewSliceActive.value) {
    return store.displayOptions.ghost_enabled ? '关闭幽灵轮廓' : '开启幽灵轮廓'
  }
  return wireframeEnabled.value ? '关闭线框显示' : '开启线框显示'
})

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
    store.clipPreviewEnabled ||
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
  const diag = store.instanceDiagnostics
  const selectedId = store.selectedInstanceId
  const selectedOut = selectedId ? diag.outOfBoundsIds.has(selectedId) : store.boundsBlocked
  const selectedColliding = selectedId ? diag.collidingIds.has(selectedId) : false
  modelRig.setOutOfBounds(!isPreviewSliceActive.value && selectedOut, !isPreviewSliceActive.value && selectedColliding)
  const extras = store.viewExtraInstances.map((inst) => ({
    id: inst.id,
    transform: inst.transform,
    outOfBounds: !isPreviewSliceActive.value && diag.outOfBoundsIds.has(inst.id),
    colliding: !isPreviewSliceActive.value && diag.collidingIds.has(inst.id),
  }))
  modelRig.syncExtraInstances(extras)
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
    modelRig.setWireframe(wireframeEnabled.value)
    store.onPreviewMeshLoaded(vertices, revision)
    layOnFaceOverlay.setCandidateFaces(model.candidate_faces)
    layOnFaceOverlay.setActive(store.layOnFaceActive)
    syncRigFromStore()
    updateGizmoState()
    updateSliceClipState()
    sceneMgr?.requestRender()
  } catch (err) {
    if (controller.signal.aborted || revision !== store.loadRevision) return
    meshLoadError.value = `模型预览加载失败。${err instanceof Error ? err.message : ''}`
  } finally {
    if (glbAbortController === controller) {
      meshLoading.value = false
    }
  }
}

function setCameraView(preset: CameraViewPreset) {
  sceneMgr?.setCameraView(preset, store.viewBedSize)
}

function toggleProjection() {
  if (!sceneMgr) return
  projectionMode.value = sceneMgr.toggleProjectionMode()
}

function toggleAuxiliaryDisplay() {
  if (isPreviewSliceActive.value) {
    store.setGhostEnabled(!store.displayOptions.ghost_enabled)
    return
  }
  wireframeEnabled.value = !wireframeEnabled.value
  modelRig?.setWireframe(wireframeEnabled.value)
  sceneMgr?.requestRender()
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
  if (!sceneMgr || !model) return

  const ndc = getPointerNdc(e)
  if (!ndc) return

  if (measureActive.value) {
    measureRaycaster.setFromCamera(ndc, sceneMgr.camera)
    const targets: THREE.Object3D[] = [model]
    if (modelRig) {
      const extrasRoot = modelRig.getExtraInstancesRoot()
      if (extrasRoot.children.length > 0) targets.push(extrasRoot)
    }
    const hits = measureRaycaster.intersectObjects(targets, true)
    if (hits.length === 0) return
    const pt = hits[0].point
    const vec: Vec3 = { x: pt.x, y: pt.y, z: pt.z }
    const [p1, p2] = measurePoints.value
    if (!p1 || p2) {
      measurePoints.value = [vec, null]
      measureTool?.setPoints(pt.clone(), null)
    } else {
      measurePoints.value = [p1, vec]
      measureTool?.setPoints(new THREE.Vector3(p1.x, p1.y, p1.z), pt.clone())
    }
    sceneMgr.requestRender()
    return
  }

  if (!layOnFaceOverlay || !store.layOnFaceActive) {
    if (!isPreviewSliceActive.value && !store.slicingInProgress && !isGizmoDragging && modelRig) {
      const extrasRoot = modelRig.getExtraInstancesRoot()
      if (extrasRoot.children.length > 0) {
        measureRaycaster.setFromCamera(ndc, sceneMgr.camera)
        const hits = measureRaycaster.intersectObject(extrasRoot, true)
        const hitId = hits[0]?.object?.userData?.instanceId
        if (typeof hitId === 'string' && hitId) {
          store.selectInstance(hitId)
        }
      }
    }
    return
  }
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
  if (e.ctrlKey || e.metaKey) {
    if (e.altKey || !store.uploadedModel || store.slicingInProgress) return
    const lower = e.key.toLowerCase()
    if (lower === 'z' && !e.shiftKey) {
      e.preventDefault()
      store.undoTransform()
    } else if (lower === 'y' || (lower === 'z' && e.shiftKey)) {
      e.preventDefault()
      store.redoTransform()
    }
    return
  }
  if (e.altKey) return
  if (!store.uploadedModel) return

  if (e.key === 'Escape') {
    if (isGizmoDragging || sceneMgr?.transformControls.dragging) {
      e.preventDefault()
      cancelGizmoDrag()
      return
    }
    if (measureActive.value) {
      toggleMeasureMode(false)
    } else if (store.layOnFaceActive) {
      store.toggleLayOnFace(false)
    } else if (store.clipPreviewEnabled) {
      store.setClipPreviewEnabled(false)
    } else if (store.gizmoMode !== 'view') {
      store.setGizmoMode('view')
    }
  } else if (e.key === 'm' || e.key === 'M') {
    if (store.slicingInProgress) return
    e.preventDefault()
    toggleMeasureMode()
  } else if (e.key === 'f' || e.key === 'F') {
    if (store.slicingInProgress) return
    e.preventDefault()
    measureActive.value = false
    clearMeasurePoints()
    store.toggleLayOnFace()
  } else if (e.key === 'g' || e.key === 'G') {
    if (store.slicingInProgress) return
    store.setGizmoMode('translate')
  } else if (e.key === 'r' || e.key === 'R') {
    if (store.slicingInProgress) return
    store.setGizmoMode('rotate')
  } else if (e.key === 'p' || e.key === 'P') {
    if (store.slicingInProgress) return
    if (store.hasCompletedSlice) {
      e.preventDefault()
      store.toggleClipPreview()
    }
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
  measureTool = new MeasureTool(sceneMgr.scene)

  sceneMgr.rebuildBuildChamber(store.viewBedSize)
  measureTool.setMarkerRadius(Math.max(store.viewBedSize.x, store.viewBedSize.y, store.viewBedSize.z) * 0.0055)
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
  sceneMgr.setActive(true)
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
  measureTool?.dispose()
  modelRig?.dispose()
  sceneMgr?.dispose()
})

watch(
  () => [store.viewBedSize.x, store.viewBedSize.y, store.viewBedSize.z],
  () => {
    sceneMgr?.rebuildBuildChamber(store.viewBedSize)
    measureTool?.setMarkerRadius(Math.max(store.viewBedSize.x, store.viewBedSize.y, store.viewBedSize.z) * 0.0055)
    updateSliceClipState()
  },
)

watch(
  () => store.loadRevision,
  (revision) => {
    measureActive.value = false
    clearMeasurePoints()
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
    store.viewTransform.scale.x,
    store.viewTransform.scale.y,
    store.viewTransform.scale.z,
    store.viewTransform.shrinkage.x,
    store.viewTransform.shrinkage.y,
    store.viewTransform.shrinkage.z,
    store.boundsBlocked,
    store.selectedInstanceId,
    store.instances,
    store.viewExtraInstances,
    isPreviewSliceActive.value,
  ],
  () => {
    syncRigFromStore()
  },
  { deep: true },
)

watch(
  () => [
    store.transform.position_mm.x,
    store.transform.position_mm.y,
    store.transform.position_mm.z,
    store.transform.rotation_deg.x,
    store.transform.rotation_deg.y,
    store.transform.rotation_deg.z,
    store.transform.scale.x,
    store.transform.scale.y,
    store.transform.scale.z,
    store.transform.shrinkage.x,
    store.transform.shrinkage.y,
    store.transform.shrinkage.z,
    store.instances,
  ],
  () => {
    if (measurePoints.value[0] || measurePoints.value[1]) {
      clearMeasurePoints()
    }
  },
  { deep: true },
)

watch(
  () => [store.gizmoMode, store.layOnFaceActive, store.clipPreviewEnabled],
  () => {
    if (store.clipPreviewEnabled && measureActive.value) {
      measureActive.value = false
      clearMeasurePoints()
    }
    layOnFaceOverlay?.setActive(store.layOnFaceActive)
    if (!store.layOnFaceActive) {
      hoveredFaceId.value = null
      hoveredFaceArea.value = null
    }
    updateGizmoState()
    updateSliceClipState()
    sceneMgr?.requestRender()
  },
)

watch(wireframeEnabled, (enabled) => {
  modelRig?.setWireframe(enabled)
  sceneMgr?.requestRender()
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

    <div class="hud-toolbar" role="toolbar" aria-label="视口工具栏">
      <UiButton
        variant="icon"
        class="hud-icon-btn"
        :active="
          store.gizmoMode === 'view' &&
          !store.layOnFaceActive &&
          !store.clipPreviewEnabled
        "
        :disabled="!store.uploadedModel || store.slicingInProgress"
        title="选择 (Esc)"
        aria-label="选择"
        @click="store.setGizmoMode('view')"
      >
        <MousePointer2 :size="16" />
      </UiButton>
      <UiButton
        variant="icon"
        class="hud-icon-btn"
        :active="
          store.gizmoMode === 'translate' &&
          !store.layOnFaceActive &&
          !store.clipPreviewEnabled
        "
        :disabled="!store.uploadedModel || store.slicingInProgress"
        title="移动 (G)"
        aria-label="移动"
        @click="store.setGizmoMode('translate')"
      >
        <Move3d :size="16" />
      </UiButton>
      <UiButton
        variant="icon"
        class="hud-icon-btn"
        :active="
          store.gizmoMode === 'rotate' &&
          !store.layOnFaceActive &&
          !store.clipPreviewEnabled
        "
        :disabled="!store.uploadedModel || store.slicingInProgress"
        title="旋转 (R)"
        aria-label="旋转"
        @click="store.setGizmoMode('rotate')"
      >
        <Rotate3d :size="16" />
      </UiButton>
      <UiButton
        variant="icon"
        class="hud-icon-btn"
        :active="store.layOnFaceActive"
        :disabled="!store.uploadedModel || store.slicingInProgress"
        title="选择底面 (F)"
        aria-label="选择底面"
        @click="store.toggleLayOnFace()"
      >
        <FlipVertical2 :size="16" />
      </UiButton>
      <UiButton
        variant="icon"
        class="hud-icon-btn"
        :disabled="!store.uploadedModel || store.slicingInProgress"
        title="水平居中"
        aria-label="水平居中"
        @click="store.centerXY()"
      >
        <AlignCenterHorizontal :size="16" />
      </UiButton>
      <UiButton
        variant="icon"
        class="hud-icon-btn"
        :disabled="!store.uploadedModel || store.slicingInProgress"
        title="贴合底面"
        aria-label="贴合底面"
        @click="store.dropToBed()"
      >
        <ArrowDownToLine :size="16" />
      </UiButton>
      <UiButton
        variant="icon"
        class="hud-icon-btn"
        :active="store.clipPreviewEnabled"
        :disabled="!store.hasCompletedSlice"
        :title="store.hasCompletedSlice ? '剖切预览 (P)' : '完成切片后可预览'"
        aria-label="剖切预览"
        @click="store.toggleClipPreview()"
      >
        <Layers3 :size="16" />
      </UiButton>

      <span class="toolbar-divider" />

      <UiButton
        variant="icon"
        class="hud-icon-btn"
        :disabled="!store.canUndo"
        title="撤销 (Ctrl+Z)"
        aria-label="撤销"
        @click="store.undoTransform()"
      >
        <Undo2 :size="15" />
      </UiButton>
      <UiButton
        variant="icon"
        class="hud-icon-btn"
        :disabled="!store.canRedo"
        title="重做 (Ctrl+Y)"
        aria-label="重做"
        @click="store.redoTransform()"
      >
        <Redo2 :size="15" />
      </UiButton>
      <UiButton
        variant="icon"
        class="hud-icon-btn"
        :active="measureActive"
        :disabled="!store.uploadedModel || store.slicingInProgress"
        title="点到点测量 (M)"
        aria-label="点到点测量"
        @click="toggleMeasureMode()"
      >
        <Ruler :size="15" />
      </UiButton>

      <span class="toolbar-divider" />

      <UiButton
        variant="icon"
        class="hud-icon-btn"
        title="重置视角 / 适配视图"
        aria-label="重置视角"
        @click="setCameraView('iso')"
      >
        <Focus :size="16" />
      </UiButton>
    </div>

    <div v-if="measureActive" class="measure-hud" role="status">
      <Ruler :size="13" />
      <template v-if="measureResult">
        <span class="measure-dist tabular-nums">{{ measureResult.distance.toFixed(2) }} mm</span>
        <span class="measure-delta mono">
          ΔX {{ measureResult.dx.toFixed(2) }} · ΔY {{ measureResult.dy.toFixed(2) }} · ΔZ {{ measureResult.dz.toFixed(2) }}
        </span>
      </template>
      <span v-else>
        {{ measurePoints[0] ? '点击模型表面选择终点' : '点击模型表面选择起点（Esc 退出）' }}
      </span>
    </div>

    <div v-if="store.layOnFaceActive" class="lay-face-banner">
      <FlipVertical2 :size="14" />
      <span>选择底面：点击高亮候选平面，Esc 退出</span>
      <span v-if="hoveredFaceArea !== null" class="area-tag mono">
        {{ hoveredFaceArea.toFixed(1) }} mm²
      </span>
    </div>

    <div class="view-cube-wrap">
      <svg class="view-cube" viewBox="0 0 96 80" aria-label="视角切换">
        <g
          class="cube-face"
          role="button"
          tabindex="0"
          aria-label="顶视图"
          @click="setCameraView('top')"
          @keydown.enter="setCameraView('top')"
        >
          <polygon points="48,6 78,22 48,38 18,22" />
          <text x="48" y="25">顶</text>
        </g>
        <g
          class="cube-face"
          role="button"
          tabindex="0"
          aria-label="前视图"
          @click="setCameraView('front')"
          @keydown.enter="setCameraView('front')"
        >
          <polygon points="18,22 48,38 48,72 18,56" />
          <text x="33" y="52">前</text>
        </g>
        <g
          class="cube-face"
          role="button"
          tabindex="0"
          aria-label="右视图"
          @click="setCameraView('right')"
          @keydown.enter="setCameraView('right')"
        >
          <polygon points="48,38 78,22 78,56 48,72" />
          <text x="63" y="52">右</text>
        </g>
      </svg>

      <div class="view-actions">
        <button
          type="button"
          class="view-action-btn"
          :title="projectionMode === 'perspective' ? '切换为正交视图' : '切换为透视视图'"
          :aria-label="projectionMode === 'perspective' ? '切换为正交视图' : '切换为透视视图'"
          @click="toggleProjection"
        >
          <Box :size="13" />
        </button>
        <button
          type="button"
          class="view-action-btn"
          title="居中适配"
          aria-label="居中适配"
          @click="setCameraView('iso')"
        >
          <Focus :size="13" />
        </button>
        <button
          type="button"
          class="view-action-btn"
          :title="auxiliaryTitle"
          :aria-label="auxiliaryTitle"
          @click="toggleAuxiliaryDisplay"
        >
          <Eye v-if="auxiliaryActive" :size="13" />
          <EyeOff v-else :size="13" />
        </button>
      </div>
    </div>

    <div
      v-if="!store.uploadedModel && !store.uploadState.uploading"
      class="empty-dropzone"
      role="button"
      tabindex="0"
      @click="triggerFilePicker"
      @keydown.enter="triggerFilePicker"
    >
      <div class="empty-guide">
        <Upload :size="18" />
        <span>拖入 .STL / .STEP 文件或点击左上角打开</span>
      </div>
    </div>

    <div v-if="isDragOver || store.externalDragOver" class="drag-overlay">
      <div class="drag-overlay-box">
        <Upload :size="24" />
        <span>松开鼠标立即打开模型</span>
      </div>
    </div>

    <div v-if="store.uploadState.uploading || meshLoading" class="loading-overlay">
      <div class="loading-card">
        <div class="loading-header">
          <span>
            {{ store.uploadState.uploading ? store.uploadState.stageText : '正在加载模型预览...' }}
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

    <div v-if="meshLoadError" class="vp-error-toast" role="alert">
      <AlertCircle :size="15" class="err-icon" />
      <span class="err-text">{{ meshLoadError }}</span>
      <button
        type="button"
        class="err-close"
        aria-label="关闭错误提示"
        @click="meshLoadError = null"
      >
        <X :size="13" />
      </button>
    </div>
  </div>
</template>

<style scoped>
.viewport-3d {
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: var(--bg-canvas);
  user-select: none;
}

.viewport-3d :deep(canvas) {
  display: block;
  width: 100%;
  height: 100%;
}

.viewport-3d.pick-cursor :deep(canvas) {
  cursor: crosshair;
}

.hud-toolbar {
  position: absolute;
  top: 16px;
  left: 50%;
  z-index: 14;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 4px;
  transform: translateX(-50%);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-hud);
  box-shadow: var(--shadow-hud);
  backdrop-filter: blur(12px);
}

.viewport-3d .hud-icon-btn {
  width: 30px;
  min-width: 30px;
  height: 30px;
  padding: 0;
}

.toolbar-divider {
  width: 1px;
  height: 18px;
  margin: 0 4px;
  background: var(--border-subtle);
}

.lay-face-banner {
  position: absolute;
  top: 16px;
  left: 16px;
  z-index: 13;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-hud);
  box-shadow: var(--shadow-hud);
  backdrop-filter: blur(12px);
  color: var(--text-primary);
  font-size: 11px;
}

.lay-face-banner :deep(svg) {
  color: var(--accent-primary);
}

.area-tag {
  padding: 1px 5px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-xs);
  background: var(--bg-input);
  color: var(--accent-primary);
  font-size: var(--font-size-micro);
}

.view-cube-wrap {
  position: absolute;
  top: 16px;
  right: 16px;
  z-index: 13;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
}

.view-cube {
  width: 78px;
  height: 66px;
  filter: drop-shadow(var(--shadow-cube));
}

.cube-face {
  outline: none;
}

.cube-face polygon {
  fill: var(--bg-hud);
  stroke: var(--border-control);
  stroke-width: 1;
  transition: fill 80ms ease, stroke 80ms ease;
}

.cube-face:hover polygon,
.cube-face:focus polygon {
  fill: var(--bg-hover);
  stroke: var(--border-focus);
}

.cube-face text {
  fill: var(--text-secondary);
  font-family: var(--font-sans);
  font-size: 11px;
  text-anchor: middle;
  pointer-events: none;
}

.view-actions {
  display: flex;
  gap: 4px;
}

.view-action-btn {
  width: 22px;
  height: 22px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-xs);
  background: var(--bg-hud);
  color: var(--text-secondary);
  backdrop-filter: blur(12px);
}

.view-action-btn:hover {
  color: var(--text-primary);
  background: var(--bg-hover);
}

.empty-dropzone {
  position: absolute;
  inset: 0;
  z-index: 4;
  display: flex;
  align-items: center;
  justify-content: center;
}

.empty-guide {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 16px 22px;
  border: 1px dashed var(--border-control);
  border-radius: var(--radius-md);
  background: var(--bg-hud);
  backdrop-filter: blur(12px);
  color: var(--text-secondary);
  font-size: 13px;
  transition: border-color 80ms ease, color 80ms ease;
}

.measure-hud {
  position: absolute;
  top: 58px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 12;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 5px 10px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-hud);
  backdrop-filter: blur(12px);
  color: var(--text-primary);
  font-size: var(--font-size-caption);
  white-space: nowrap;
}

.measure-dist {
  font-weight: 600;
  color: var(--accent-primary);
}

.measure-delta {
  color: var(--text-secondary);
  font-size: var(--font-size-micro);
}

.empty-guide :deep(svg) {
  color: var(--accent-primary);
}

.empty-dropzone:hover .empty-guide,
.empty-dropzone:focus-visible .empty-guide {
  border-color: var(--border-focus);
  color: var(--text-primary);
}

.drag-overlay {
  position: absolute;
  inset: 0;
  z-index: 40;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--overlay-backdrop);
  pointer-events: none;
}

.drag-overlay-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 9px;
  padding: 22px 32px;
  border: 1px dashed var(--accent-primary);
  border-radius: var(--radius-md);
  background: var(--bg-hud);
  color: var(--text-primary);
  font-size: 13px;
  backdrop-filter: blur(12px);
}

.drag-overlay-box :deep(svg) {
  color: var(--accent-primary);
}

.loading-overlay {
  position: absolute;
  inset: 0;
  z-index: 35;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--overlay-backdrop);
}

.loading-card {
  width: 300px;
  padding: 14px 16px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-card);
  box-shadow: var(--shadow-hud);
}

.loading-header {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 9px;
  color: var(--text-primary);
  font-size: 12px;
}

.progress-track {
  height: 3px;
  overflow: hidden;
  border-radius: var(--radius-xs);
  background: var(--bg-input);
}

.progress-fill {
  height: 100%;
  background: var(--accent-primary);
}

.progress-fill.indeterminate {
  animation: progressPulse 1.2s ease-in-out infinite;
}

.vp-error-toast {
  position: absolute;
  left: 16px;
  bottom: 56px;
  z-index: 30;
  max-width: 360px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid var(--border-danger);
  border-radius: var(--radius-sm);
  background: var(--bg-card);
  box-shadow: var(--shadow-hud);
  color: var(--text-primary);
  font-size: 11px;
}

.err-icon {
  flex-shrink: 0;
  color: var(--status-danger);
}

.err-text {
  flex: 1;
}

.err-close {
  display: inline-flex;
  padding: 2px;
  border: none;
  background: transparent;
  color: var(--text-secondary);
}

.err-close:hover {
  color: var(--text-primary);
}

@keyframes progressPulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.45;
  }
}
</style>

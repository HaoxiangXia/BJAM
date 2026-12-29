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
  Group,
  Layers3,
  MousePointer2,
  Move3d,
  Redo2,
  Rotate3d,
  Ruler,
  Undo2,
  Ungroup,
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
import {
  computeDialRadii,
  computeInvariantDialRadii,
  computeSnappedOrFreeAngleDeg,
  type DialRadii,
  formatRotateReadout,
  getRotatePlaneBasis,
  isPointerInDialSnapZone,
  type RotateAxisName,
  RotationDialOverlay,
} from '../three/RotationDialOverlay'
import { disposeObjectHierarchy, SceneManager } from '../three/SceneManager'
import { SelectionOverlay, type SelectionOverlayItem } from '../three/SelectionOverlay'
import { SliceClipPreview } from '../three/SliceClipPreview'
import type { CameraViewPreset, GizmoMode, Vec3 } from '../types/slicer'
import { isTauriRuntime } from '../utils/tauriRuntime'
import ModelContextMenu, { type ModelContextMenuAction } from './ModelContextMenu.vue'
import { UiButton, UiSegmented } from './ui'
import type { UiSegmentedOption } from './ui'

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
const contextMenuRaycaster = new THREE.Raycaster()
const modelContextMenu = ref<{ visible: boolean; x: number; y: number }>({
  visible: false,
  x: 0,
  y: 0,
})
const viewportSize = ref({ width: 0, height: 0 })
const CONTEXT_MENU_DRAG_TOLERANCE_PX = 4
let contextMenuDown: { x: number; y: number; pointerId: number } | null = null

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
let selectionOverlay: SelectionOverlay | null = null
let rotationDial: RotationDialOverlay | null = null
let sliceClipPreview: SliceClipPreview | null = null
let measureTool: MeasureTool | null = null
let outlineResizeObserver: ResizeObserver | null = null

const activeDialAxis = ref<RotateAxisName>('Z')
const dialHovered = ref(false)
const rotateAxisOptions: UiSegmentedOption[] = [
  { label: 'X 轴', value: 'X' },
  { label: 'Y 轴', value: 'Y' },
  { label: 'Z 轴', value: 'Z' },
]

function setActiveDialAxis(axis: string | number) {
  if (axis !== 'X' && axis !== 'Y' && axis !== 'Z') return
  if (isDirectDialDragging || store.slicingInProgress) return
  if (activeDialAxis.value === axis) return
  activeDialAxis.value = axis
  dialHovered.value = false
  syncRotationDial(false, 0, false)
  sceneMgr?.requestRender()
}

const rotateHud = ref<{ visible: boolean; x: number; y: number; text: string }>({
  visible: false,
  x: 0,
  y: 0,
  text: '',
})
const lastPointerNdc = new THREE.Vector2(0, 0)

interface RotateDragState {
  axis: RotateAxisName
  startQuat: THREE.Quaternion
  planeCenter: THREE.Vector3
  innerRadius: number
  outerRadius: number
  startAngleRad: number
  prevRawRad: number
  accumDeltaDeg: number
}
let rotateDragState: RotateDragState | null = null
let isDirectDialDragging = false
interface PlaneTranslateDragState {
  dragPlane: THREE.Plane
  startHit: THREE.Vector3
  startPrimaryPos: THREE.Vector3
  startPointer: { x: number; y: number }
  moved: boolean
}
let planeTranslateDragState: PlaneTranslateDragState | null = null
const translateBoxTemp = new THREE.Box3()
const translateHitTemp = new THREE.Vector3()
const dialRaycaster = new THREE.Raycaster()
const dialPlane = new THREE.Plane()
const dialHitPoint = new THREE.Vector3()

function updateLastPointerNdc(e: PointerEvent) {
  if (!sceneMgr) return
  const rect = sceneMgr.renderer.domElement.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return
  lastPointerNdc.set(
    ((e.clientX - rect.left) / rect.width) * 2 - 1,
    -((e.clientY - rect.top) / rect.height) * 2 + 1,
  )
}

function intersectDialPlane(
  ndc: THREE.Vector2,
  planeCenter: THREE.Vector3,
  axis: RotateAxisName,
): { point: THREE.Vector3; radius: number; angleRad: number } | null {
  if (!sceneMgr) return null
  const { normal, u, v } = getRotatePlaneBasis(axis)
  dialPlane.setFromNormalAndCoplanarPoint(normal, planeCenter)
  dialRaycaster.setFromCamera(ndc, sceneMgr.camera)
  const hit = dialRaycaster.ray.intersectPlane(dialPlane, dialHitPoint)
  if (!hit) return null
  const dx = hit.x - planeCenter.x
  const dy = hit.y - planeCenter.y
  const dz = hit.z - planeCenter.z
  const cu = dx * u.x + dy * u.y + dz * u.z
  const cv = dx * v.x + dy * v.y + dz * v.z
  return {
    point: hit.clone(),
    radius: Math.hypot(cu, cv),
    angleRad: Math.atan2(cv, cu),
  }
}

function updateRotateHudPosition(axis: RotateAxisName, deltaDeg: number, snapped: boolean) {
  if (!sceneMgr || !rotationDial || !containerRef.value) {
    rotateHud.value.visible = false
    return
  }
  const worldPos = rotationDial.getHandleWorldPosition()
  if (!worldPos) {
    rotateHud.value.visible = false
    return
  }
  const projected = worldPos.project(sceneMgr.camera)
  const width = containerRef.value.clientWidth || 1
  const height = containerRef.value.clientHeight || 1
  const px = Math.max(12, Math.min(width - 170, ((projected.x + 1) / 2) * width + 12))
  const py = Math.max(12, Math.min(height - 40, ((-projected.y + 1) / 2) * height + 10))
  rotateHud.value = {
    visible: true,
    x: Math.round(px),
    y: Math.round(py),
    text: formatRotateReadout(axis, deltaDeg, snapped),
  }
}

function hitSelectedInstanceBox(ndc: THREE.Vector2): THREE.Vector3 | null {
  if (!sceneMgr) return null
  dialRaycaster.setFromCamera(ndc, sceneMgr.camera)
  const diag = store.instanceDiagnostics
  let bestHit: THREE.Vector3 | null = null
  let bestDistSq = Infinity

  const testBounds = (b: { min: [number, number, number]; max: [number, number, number] }) => {
    translateBoxTemp.min.set(b.min[0], b.min[1], Math.min(0, b.min[2]))
    translateBoxTemp.max.set(b.max[0], b.max[1], Math.max(0.2, b.max[2]))
    const hit = dialRaycaster.ray.intersectBox(translateBoxTemp, translateHitTemp)
    if (!hit) return
    const distSq = hit.distanceToSquared(sceneMgr!.camera.position)
    if (distSq < bestDistSq) {
      bestDistSq = distSq
      bestHit = hit.clone()
    }
  }

  for (const inst of store.instances) {
    if (!store.isInstanceSelected(inst.id) || !store.isInstanceVisible(inst.id)) continue
    const b = diag.boundsMap.get(inst.id) ?? store.worldBounds
    if (b) testBounds(b)
  }
  return bestHit
}

function canOpenModelContextMenu(): boolean {
  if (!store.uploadedModel || store.instances.length === 0) return false
  if (store.slicingInProgress) return false
  if (isPreviewSliceActive.value) return false
  if (measureActive.value) return false
  return true
}

function closeModelContextMenu() {
  if (!modelContextMenu.value.visible) return
  modelContextMenu.value = { ...modelContextMenu.value, visible: false }
}

function openModelContextMenuAt(clientX: number, clientY: number) {
  const el = containerRef.value
  if (!el) return
  const rect =
    typeof el.getBoundingClientRect === 'function'
      ? el.getBoundingClientRect()
      : { left: 0, top: 0, width: el.clientWidth, height: el.clientHeight }
  viewportSize.value = { width: rect.width, height: rect.height }
  modelContextMenu.value = {
    visible: true,
    x: clientX - rect.left,
    y: clientY - rect.top,
  }
}

function pickVisibleInstanceAt(ndc: THREE.Vector2): string | null {
  if (!sceneMgr || !modelRig) return null
  const targets: THREE.Object3D[] = []
  const model = modelRig.getModelObject()
  if (model) targets.push(model)
  const extrasRoot = modelRig.getExtraInstancesRoot()
  if (extrasRoot.children.length > 0) targets.push(extrasRoot)
  if (targets.length === 0) return null

  const isPickable = (obj: THREE.Object3D): boolean => {
    let cur: THREE.Object3D | null = obj
    while (cur) {
      if (!cur.visible || cur.userData?.isOutline === true) return false
      cur = cur.parent
    }
    return true
  }

  contextMenuRaycaster.setFromCamera(ndc, sceneMgr.camera)
  const hits = contextMenuRaycaster
    .intersectObjects(targets, true)
    .filter((hit) => isPickable(hit.object))
  if (hits.length === 0) return null

  let hitId: string | null = null
  let cur: THREE.Object3D | null = hits[0].object
  while (cur) {
    if (typeof cur.userData?.instanceId === 'string' && cur.userData.instanceId) {
      hitId = cur.userData.instanceId
      break
    }
    cur = cur.parent
  }
  const resolvedId = hitId ?? primaryRigInstanceId.value
  if (!resolvedId) return null
  if (!store.instances.some((inst) => inst.id === resolvedId)) return null
  if (!store.isInstanceVisible(resolvedId)) return null
  return resolvedId
}

function handleContextMenuPointerUp(e: PointerEvent) {
  const down = contextMenuDown
  contextMenuDown = null
  if (!down || down.pointerId !== e.pointerId) return
  if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > CONTEXT_MENU_DRAG_TOLERANCE_PX) {
    return
  }
  if (!canOpenModelContextMenu()) return
  const ndc = getPointerNdc(e)
  if (!ndc) return
  const hitId = pickVisibleInstanceAt(ndc)
  if (!hitId) return
  if (!store.selectedInstanceIds.includes(hitId)) {
    store.selectInstance(hitId)
  }
  openModelContextMenuAt(e.clientX, e.clientY)
}

function onWindowPointerDown(e: PointerEvent) {
  if (!modelContextMenu.value.visible) return
  const target = e.target as HTMLElement | null
  if (target && typeof target.closest === 'function' && target.closest('.model-context-menu')) {
    return
  }
  closeModelContextMenu()
}

function onWindowWheel() {
  closeModelContextMenu()
}

function onCanvasContextMenu(e: Event) {
  e.preventDefault()
}

function onModelContextMenuAction(action: ModelContextMenuAction) {
  closeModelContextMenu()
  switch (action) {
    case 'center':
      store.centerXY()
      break
    case 'drop_to_bed':
      store.dropToBed()
      break
    case 'lay_on_face':
      if (store.canLayOnFace) {
        store.toggleLayOnFace()
      }
      break
    case 'reset_transform':
      store.resetTransform()
      break
    case 'mode_translate':
      measureActive.value = false
      clearMeasurePoints()
      store.setGizmoMode('translate')
      break
    case 'mode_rotate':
      measureActive.value = false
      clearMeasurePoints()
      store.setGizmoMode('rotate')
      break
    case 'group':
      store.groupSelectedInstances()
      break
    case 'ungroup':
      store.ungroupSelectedInstances()
      break
    case 'clone':
      store.cloneSelectedInstance()
      break
    case 'hide':
      store.hideSelectedInstances()
      break
    case 'delete':
      store.removeSelectedInstances()
      break
  }
}

function onWindowPointerMove(e: PointerEvent) {
  updateLastPointerNdc(e)
  if (planeTranslateDragState && modelRig && sceneMgr) {
    if (!planeTranslateDragState.moved) {
      const dist = Math.hypot(
        e.clientX - planeTranslateDragState.startPointer.x,
        e.clientY - planeTranslateDragState.startPointer.y,
      )
      if (dist <= 3) return
      planeTranslateDragState.moved = true
      isGizmoDragging = true
      activeGizmoDragMode = 'translate'
      pointerDownPos = null
      store.beginGizmoTransform()
    }
    const hit = dialRaycaster.ray
    dialRaycaster.setFromCamera(lastPointerNdc, sceneMgr.camera)
    if (hit.intersectPlane(planeTranslateDragState.dragPlane, translateHitTemp)) {
      const dx = translateHitTemp.x - planeTranslateDragState.startHit.x
      const dy = translateHitTemp.y - planeTranslateDragState.startHit.y
      const nextPos = {
        x: planeTranslateDragState.startPrimaryPos.x + dx,
        y: planeTranslateDragState.startPrimaryPos.y + dy,
        z: planeTranslateDragState.startPrimaryPos.z,
      }
      modelRig.gizmoProxy.position.set(nextPos.x, nextPos.y, nextPos.z)
      const { position, rotationDeg } = modelRig.syncFromGizmoProxy()
      store.syncTransformFromGizmo(
        { x: position.x, y: position.y, z: position.z },
        { x: rotationDeg.x, y: rotationDeg.y, z: rotationDeg.z },
      )
      sceneMgr.requestRender()
    }
    return
  }
  if (!isDirectDialDragging || !rotateDragState || !modelRig || !sceneMgr) return
  const { axis, startQuat, planeCenter, innerRadius, outerRadius } = rotateDragState
  const hit = intersectDialPlane(lastPointerNdc, planeCenter, axis)
  if (!hit) return

  const stepRad = Math.atan2(
    Math.sin(hit.angleRad - rotateDragState.prevRawRad),
    Math.cos(hit.angleRad - rotateDragState.prevRawRad),
  )
  rotateDragState.prevRawRad = hit.angleRad
  rotateDragState.accumDeltaDeg += THREE.MathUtils.radToDeg(stepRad)

  const inSnapZone = isPointerInDialSnapZone(hit.radius, innerRadius, outerRadius)
  const effectiveDeltaDeg = computeSnappedOrFreeAngleDeg(
    rotateDragState.accumDeltaDeg,
    inSnapZone,
  )
  if (store.selectedInstanceIds.length > 1) {
    store.syncGroupRotationFromGizmo(
      axis.toLowerCase() as 'x' | 'y' | 'z',
      effectiveDeltaDeg,
    )
    const primaryTr = store.transform
    modelRig.gizmoProxy.position.set(
      primaryTr.position_mm.x,
      primaryTr.position_mm.y,
      primaryTr.position_mm.z,
    )
    modelRig.gizmoProxy.rotation.set(
      THREE.MathUtils.degToRad(primaryTr.rotation_deg.x),
      THREE.MathUtils.degToRad(primaryTr.rotation_deg.y),
      THREE.MathUtils.degToRad(primaryTr.rotation_deg.z),
      'XYZ',
    )
    modelRig.syncFromGizmoProxy()
  } else {
    const { normal } = getRotatePlaneBasis(axis)
    const qTarget = new THREE.Quaternion()
      .setFromAxisAngle(normal, THREE.MathUtils.degToRad(effectiveDeltaDeg))
      .multiply(startQuat)
      .normalize()
    modelRig.gizmoProxy.quaternion.copy(qTarget)
    modelRig.gizmoProxy.rotation.setFromQuaternion(qTarget, 'XYZ')

    const { position, rotationDeg } = modelRig.syncFromGizmoProxy()
    store.syncTransformFromGizmo(
      { x: position.x, y: position.y, z: position.z },
      { x: rotationDeg.x, y: rotationDeg.y, z: rotationDeg.z },
    )
  }
  syncRotationDial(true, effectiveDeltaDeg, inSnapZone)
  updateRotateHudPosition(axis, effectiveDeltaDeg, inSnapZone)
  sceneMgr.requestRender()
}

function onWindowPointerUp(e: PointerEvent) {
  if (e.button === 2) {
    handleContextMenuPointerUp(e)
    return
  }
  if (e.button !== 0) return
  if (planeTranslateDragState) {
    const wasMoved = planeTranslateDragState.moved
    planeTranslateDragState = null
    if (sceneMgr) {
      sceneMgr.orbitControls.enabled = true
    }
    if (wasMoved) {
      isGizmoDragging = false
      activeGizmoDragMode = null
      store.finishGizmoTransform('translate')
      syncRigFromStore()
    }
    return
  }
  if (!isDirectDialDragging) return
  isDirectDialDragging = false
  isGizmoDragging = false
  activeGizmoDragMode = null
  clearRotateDragUi()
  if (sceneMgr) {
    sceneMgr.orbitControls.enabled = true
  }
  store.finishGizmoTransform('rotate')
  syncRigFromStore()
}

function clearRotateDragUi() {
  isDirectDialDragging = false
  rotateDragState = null
  rotateHud.value.visible = false
  store.setActiveRotateAxis(null)
}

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
const loadingModelControllers = new Map<string, AbortController>()
let pointerDownPos: { x: number; y: number } | null = null

const isPreviewSliceActive = computed(
  () => store.clipPreviewEnabled && store.hasCompletedSlice,
)

const contextMenuActiveTool = computed<
  'translate' | 'rotate' | 'lay_on_face' | 'measure' | null
>(() => {
  if (measureActive.value) return 'measure'
  if (store.layOnFaceActive) return 'lay_on_face'
  if (store.gizmoMode === 'translate' || store.gizmoMode === 'rotate') {
    return store.gizmoMode
  }
  return null
})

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
  if (!isGizmoDragging && !isDirectDialDragging && !planeTranslateDragState && !tc.dragging) {
    clearRotateDragUi()
    return
  }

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
    const hadStartedTranslate = Boolean(planeTranslateDragState?.moved)
    const hadActiveDrag = isGizmoDragging || isDirectDialDragging || hadStartedTranslate || tc.dragging
    isGizmoDragging = false
    isDirectDialDragging = false
    planeTranslateDragState = null
    activeGizmoDragMode = null
    clearRotateDragUi()
    sceneMgr.orbitControls.enabled = true
    sceneMgr.resetOrbitPointerState()
    if (hadActiveDrag) {
      store.cancelGizmoTransform()
      syncRigFromStore()
    }
  } finally {
    isCancellingGizmo = false
  }
}

const isRotateDialActive = computed(
  () =>
    !isPreviewSliceActive.value &&
    !store.layOnFaceActive &&
    store.gizmoMode === 'rotate' &&
    Boolean(store.selectedInstanceId) &&
    store.isInstanceVisible(store.selectedInstanceId!),
)

function getActiveDialBoundsAndCenter() {
  if (store.selectedInstanceIds.length > 1) {
    const bounds = store.selectedGroupBounds
    if (!bounds) return null
    const center = store.selectedGroupCenter
    return { bounds, center: new THREE.Vector3(center.x, center.y, center.z) }
  }
  const id = store.selectedInstanceId
  const diag = store.instanceDiagnostics
  const bounds = (id ? diag.boundsMap.get(id) : undefined) ?? store.worldBounds
  if (!bounds) return null
  const center = new THREE.Vector3(
    (bounds.min[0] + bounds.max[0]) / 2,
    (bounds.min[1] + bounds.max[1]) / 2,
    (bounds.min[2] + bounds.max[2]) / 2,
  )
  return { bounds, center }
}

function getActiveDialRadii(axis: RotateAxisName, bounds: { min: [number, number, number]; max: [number, number, number]; size: [number, number, number] }): DialRadii {
  if (store.selectedInstanceIds.length > 1) {
    return computeInvariantDialRadii(
      bounds.size,
      { x: 1, y: 1, z: 1 },
      { x: 1, y: 1, z: 1 },
    )
  }
  const id = store.selectedInstanceId
  const inst = id ? store.instances.find((item) => item.id === id) : undefined
  const model = inst ? store.getModelById(inst.modelId) : store.uploadedModel
  if (model?.raw_extents_mm) {
    const tr = inst ? (id === store.selectedInstanceId ? store.transform : inst.transform) : store.transform
    return computeInvariantDialRadii(model.raw_extents_mm, tr.scale, tr.shrinkage)
  }
  return computeDialRadii(bounds, axis)
}

function syncRotationDial(dragging = false, deltaDeg = 0, snapped = false) {
  if (!rotationDial) return
  if (!isRotateDialActive.value) {
    rotationDial.update({
      enabled: false,
      axis: activeDialAxis.value,
      center: new THREE.Vector3(),
      bounds: { min: [0, 0, 0], max: [0, 0, 0], size: [0, 0, 0] },
      dragging: false,
      startAngleRad: 0,
      deltaDeg: 0,
      snapped: false,
    })
    return
  }
  const info = getActiveDialBoundsAndCenter()
  if (!info) {
    rotationDial.update({
      enabled: false,
      axis: activeDialAxis.value,
      center: new THREE.Vector3(),
      bounds: { min: [0, 0, 0], max: [0, 0, 0], size: [0, 0, 0] },
      dragging: false,
      startAngleRad: 0,
      deltaDeg: 0,
      snapped: false,
    })
    return
  }
  const axis = rotateDragState ? rotateDragState.axis : activeDialAxis.value
  const fixedRadii = rotateDragState
    ? { outerRadius: rotateDragState.outerRadius, innerRadius: rotateDragState.innerRadius }
    : getActiveDialRadii(axis, info.bounds)
  rotationDial.update({
    enabled: true,
    axis,
    center: rotateDragState ? rotateDragState.planeCenter : info.center,
    bounds: info.bounds,
    fixedRadii,
    dragging,
    startAngleRad: rotateDragState ? rotateDragState.startAngleRad : 0,
    deltaDeg,
    snapped,
    hovered: dialHovered.value,
  })
}

const primaryRigInstanceId = computed(() =>
  isPreviewSliceActive.value
    ? null
    : (store.selectedInstanceId ?? store.instances[0]?.id ?? null),
)

function updateGizmoState() {
  if (!sceneMgr || !modelRig) return
  const tc = sceneMgr.transformControls

  if (
    !modelRig.hasModel() ||
    !store.selectedInstanceId ||
    !store.isInstanceVisible(store.selectedInstanceId) ||
    store.clipPreviewEnabled ||
    store.layOnFaceActive ||
    store.gizmoMode !== 'translate'
  ) {
    if (!(isDirectDialDragging && isRotateDialActive.value)) {
      cancelGizmoDrag()
    }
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
  const activeId = store.viewPrimaryModelId
  if (activeId && modelRig.hasModelTemplate(activeId) && modelRig.getActiveModelId() !== activeId) {
    modelRig.setActiveModel(activeId)
    modelRig.setWireframe(wireframeEnabled.value)
    const activeModel = store.getModelById(activeId)
    layOnFaceOverlay?.setCandidateFaces(activeModel?.candidate_faces ?? [])
  }
  if (!isGizmoDragging) modelRig.applyTransform(store.viewTransform)
  modelRig.setSelectionOutlineEnabled(!isPreviewSliceActive.value)
  const diag = store.instanceDiagnostics
  const primaryId = primaryRigInstanceId.value
  const primaryVisible = isPreviewSliceActive.value
    ? true
    : primaryId
      ? store.isInstanceVisible(primaryId)
      : true
  modelRig.setPrimaryVisible(primaryVisible)
  const primarySelected = isPreviewSliceActive.value
    ? true
    : primaryId
      ? store.isInstanceSelected(primaryId)
      : store.selectedInstanceId !== null
  const selectedOut = primaryId ? diag.outOfBoundsIds.has(primaryId) : store.boundsBlocked
  const selectedColliding = primaryId ? diag.collidingIds.has(primaryId) : false
  modelRig.setOutOfBounds(
    !isPreviewSliceActive.value && selectedOut,
    !isPreviewSliceActive.value && selectedColliding,
    primarySelected,
  )
  const extras = store.viewExtraInstances.map((inst) => ({
    id: inst.id,
    modelId: inst.modelId,
    transform: inst.transform,
    outOfBounds: !isPreviewSliceActive.value && diag.outOfBoundsIds.has(inst.id),
    colliding: !isPreviewSliceActive.value && diag.collidingIds.has(inst.id),
    selected: isPreviewSliceActive.value ? true : store.isInstanceSelected(inst.id),
    visible: isPreviewSliceActive.value ? true : store.isInstanceVisible(inst.id),
  }))
  modelRig.syncExtraInstances(extras)

  const overlayItems: SelectionOverlayItem[] = []
  const showSelectionBox = !isPreviewSliceActive.value && !isRotateDialActive.value
  if (showSelectionBox) {
    for (const inst of store.instances) {
      if (!store.isInstanceSelected(inst.id) || !store.isInstanceVisible(inst.id)) continue
      const bounds = diag.boundsMap.get(inst.id) ?? store.worldBounds
      if (!bounds) continue
      overlayItems.push({
        bounds,
        outOfBounds: diag.outOfBoundsIds.has(inst.id),
      })
    }
  }
  selectionOverlay?.update(overlayItems, showSelectionBox)
  if (!rotateDragState) {
    syncRotationDial(false, 0, false)
  }
  sceneMgr?.requestRender()
}

function updateMeshLoadingFlag() {
  meshLoading.value = loadingModelControllers.size > 0
}

async function ensureModelTemplateLoaded(modelId: string, url: string) {
  if (!modelRig || modelRig.hasModelTemplate(modelId) || loadingModelControllers.has(modelId)) {
    return
  }
  const controller = new AbortController()
  loadingModelControllers.set(modelId, controller)
  updateMeshLoadingFlag()

  try {
    const buffer = await fetchModelGlbBuffer(url, controller.signal)
    if (controller.signal.aborted || !store.getModelById(modelId)) return

    const loader = new GLTFLoader()
    const gltf = await new Promise<{ scene: THREE.Group }>((resolve, reject) => {
      loader.parse(buffer, '', resolve, reject)
    })
    if (controller.signal.aborted || !store.getModelById(modelId)) {
      disposeObjectHierarchy(gltf.scene)
      return
    }

    const vertices = modelRig.registerModelTemplate(modelId, gltf.scene)
    if (!vertices.length) {
      throw new Error('模型网格没有顶点')
    }
    store.onPreviewMeshLoaded(vertices, store.loadRevision, modelId)
    if (store.viewPrimaryModelId === modelId) {
      modelRig.setActiveModel(modelId)
      modelRig.setWireframe(wireframeEnabled.value)
      const activeModel = store.getModelById(modelId)
      layOnFaceOverlay?.setCandidateFaces(activeModel?.candidate_faces ?? [])
      layOnFaceOverlay?.setActive(store.layOnFaceActive)
    }
    syncRigFromStore()
    updateGizmoState()
    updateSliceClipState()
    sceneMgr?.requestRender()
  } catch (err) {
    if (controller.signal.aborted || !store.getModelById(modelId)) return
    meshLoadError.value = `模型预览加载失败。${err instanceof Error ? err.message : ''}`
  } finally {
    if (loadingModelControllers.get(modelId) === controller) {
      loadingModelControllers.delete(modelId)
      updateMeshLoadingFlag()
    }
  }
}

const plateModelIds = computed(() => {
  const ids = new Set(store.instances.map((item) => item.modelId))
  if (store.viewPrimaryModelId) ids.add(store.viewPrimaryModelId)
  return [...ids]
})

function syncModelTemplates() {
  if (!modelRig || !layOnFaceOverlay) return
  meshLoadError.value = null
  const registry = store.modelsById
  const ids = plateModelIds.value.filter((id) => registry[id])
  const keepIds = new Set(ids)
  if (store.uploadedModel && ids.length === 0) {
    keepIds.add(store.uploadedModel.model_id)
  }

  for (const [id, ctrl] of Array.from(loadingModelControllers.entries())) {
    if (!keepIds.has(id)) {
      ctrl.abort()
      loadingModelControllers.delete(id)
    }
  }
  updateMeshLoadingFlag()

  modelRig.pruneUnusedTemplates(keepIds)

  if (keepIds.size === 0) {
    cancelGizmoDrag()
    modelRig.setModelObject(null)
    layOnFaceOverlay.setCandidateFaces([])
    hoveredFaceId.value = null
    hoveredFaceArea.value = null
    updateGizmoState()
    updateSliceClipState()
    return
  }

  const allModels: Array<{ id: string; url: string }> = ids.map((id) => ({
    id,
    url: registry[id].preview_mesh_url,
  }))
  if (allModels.length === 0 && store.uploadedModel?.preview_mesh_url) {
    allModels.push({
      id: store.uploadedModel.model_id,
      url: store.uploadedModel.preview_mesh_url,
    })
  }

  for (const entry of allModels) {
    void ensureModelTemplateLoaded(entry.id, entry.url)
  }

  const primaryId = store.viewPrimaryModelId
  if (primaryId && modelRig.hasModelTemplate(primaryId)) {
    modelRig.setActiveModel(primaryId)
    modelRig.setWireframe(wireframeEnabled.value)
    const activeModel = store.getModelById(primaryId)
    layOnFaceOverlay.setCandidateFaces(activeModel?.candidate_faces ?? [])
    layOnFaceOverlay.setActive(store.layOnFaceActive)
  } else {
    modelRig.setActiveModel(null)
    layOnFaceOverlay.setCandidateFaces([])
    hoveredFaceId.value = null
    hoveredFaceArea.value = null
  }
  syncRigFromStore()
  updateGizmoState()
  updateSliceClipState()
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
  updateLastPointerNdc(e)
  if (isRotateDialActive.value && !isDirectDialDragging && !store.slicingInProgress) {
    const info = getActiveDialBoundsAndCenter()
    let nextHovered = false
    if (info) {
      const axis = activeDialAxis.value
      const { outerRadius, innerRadius } = getActiveDialRadii(axis, info.bounds)
      const planeCenter = info.center.clone()
      if (axis === 'Z') {
        planeCenter.z = Math.max(0.06, info.bounds.min[2] + 0.06)
      }
      const hit = intersectDialPlane(lastPointerNdc, planeCenter, axis)
      nextHovered = Boolean(
        hit && hit.radius >= innerRadius * 0.55 && hit.radius <= outerRadius * 1.2,
      )
    }
    if (nextHovered !== dialHovered.value) {
      dialHovered.value = nextHovered
      syncRotationDial(false, 0, false)
      sceneMgr?.requestRender()
    }
  } else if (dialHovered.value && !isDirectDialDragging) {
    dialHovered.value = false
    syncRotationDial(false, 0, false)
    sceneMgr?.requestRender()
  }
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
  if (e.button === 2) {
    contextMenuDown = { x: e.clientX, y: e.clientY, pointerId: e.pointerId }
    return
  }
  if (e.button !== 0) return
  updateLastPointerNdc(e)
  if (
    isRotateDialActive.value &&
    !store.slicingInProgress &&
    sceneMgr &&
    modelRig
  ) {
    const info = getActiveDialBoundsAndCenter()
    if (info) {
      const axis = activeDialAxis.value
      const { outerRadius, innerRadius } = getActiveDialRadii(axis, info.bounds)
      const planeCenter = info.center.clone()
      if (axis === 'Z') {
        planeCenter.z = Math.max(0.06, info.bounds.min[2] + 0.06)
      }
      const hit = intersectDialPlane(lastPointerNdc, planeCenter, axis)
      if (hit && hit.radius >= innerRadius * 0.55 && hit.radius <= outerRadius * 1.2) {
        e.stopPropagation()
        isDirectDialDragging = true
        isGizmoDragging = true
        activeGizmoDragMode = 'rotate'
        pointerDownPos = null
        sceneMgr.orbitControls.enabled = false
        sceneMgr.resetOrbitPointerState()
        store.beginGizmoTransform()
        store.setActiveRotateAxis(axis.toLowerCase() as 'x' | 'y' | 'z')
        rotateDragState = {
          axis,
          startQuat: modelRig.gizmoProxy.quaternion.clone(),
          planeCenter,
          innerRadius,
          outerRadius,
          startAngleRad: hit.angleRad,
          prevRawRad: hit.angleRad,
          accumDeltaDeg: 0,
        }
        syncRotationDial(true, 0, true)
        updateRotateHudPosition(axis, 0, true)
        sceneMgr.requestRender()
        return
      }
    }
  }
  if (
    !isPreviewSliceActive.value &&
    !store.layOnFaceActive &&
    !measureActive.value &&
    !store.slicingInProgress &&
    store.gizmoMode === 'translate' &&
    !(e.ctrlKey || e.metaKey) &&
    sceneMgr &&
    modelRig &&
    !sceneMgr.transformControls.dragging &&
    !sceneMgr.transformControls.axis &&
    store.selectedInstanceId
  ) {
    const hitPt = hitSelectedInstanceBox(lastPointerNdc)
    if (hitPt) {
      e.stopPropagation()
      sceneMgr.orbitControls.enabled = false
      sceneMgr.resetOrbitPointerState()
      planeTranslateDragState = {
        dragPlane: new THREE.Plane(new THREE.Vector3(0, 0, 1), -hitPt.z),
        startHit: hitPt.clone(),
        startPrimaryPos: new THREE.Vector3(
          store.transform.position_mm.x,
          store.transform.position_mm.y,
          store.transform.position_mm.z,
        ),
        startPointer: { x: e.clientX, y: e.clientY },
        moved: false,
      }
      pointerDownPos = { x: e.clientX, y: e.clientY }
      return
    }
  }
  pointerDownPos = { x: e.clientX, y: e.clientY }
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
      const targets: THREE.Object3D[] = [model]
      const extrasRoot = modelRig.getExtraInstancesRoot()
      if (extrasRoot.children.length > 0) {
        targets.push(extrasRoot)
      }
      measureRaycaster.setFromCamera(ndc, sceneMgr.camera)
      const isPickable = (obj: THREE.Object3D): boolean => {
        let cur: THREE.Object3D | null = obj
        while (cur) {
          if (!cur.visible || cur.userData?.isOutline === true) return false
          cur = cur.parent
        }
        return true
      }
      const hits = measureRaycaster
        .intersectObjects(targets, true)
        .filter((hit) => isPickable(hit.object))
      if (hits.length > 0) {
        let hitId: string | null = null
        let cur: THREE.Object3D | null = hits[0].object
        while (cur) {
          if (typeof cur.userData?.instanceId === 'string' && cur.userData.instanceId) {
            hitId = cur.userData.instanceId
            break
          }
          cur = cur.parent
        }
        const resolvedId = hitId ?? primaryRigInstanceId.value
        if (resolvedId) {
          if (e.ctrlKey || e.metaKey) {
            store.toggleSelectInstance(resolvedId)
          } else {
            store.selectInstance(resolvedId)
          }
        }
      } else if (!(e.ctrlKey || e.metaKey) && store.selectedInstanceIds.length > 0) {
        store.clearSelection()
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
  contextMenuDown = null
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
    const lower = e.key.toLowerCase()
    if (lower === 'g') {
      e.preventDefault()
      if (!store.slicingInProgress) {
        if (e.shiftKey) {
          if (store.canUngroupSelected) store.ungroupSelectedInstances()
        } else if (store.canGroupSelected) {
          store.groupSelectedInstances()
        }
      }
      return
    }
    if (e.altKey || !store.uploadedModel || store.slicingInProgress) return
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
    } else if (store.selectedInstanceIds.length > 0) {
      store.clearSelection()
    }
  } else if (e.key === 'm' || e.key === 'M') {
    if (store.slicingInProgress) return
    e.preventDefault()
    toggleMeasureMode()
  } else if (e.key === 'f' || e.key === 'F') {
    if (store.slicingInProgress || !store.canLayOnFace) return
    e.preventDefault()
    measureActive.value = false
    clearMeasurePoints()
    store.toggleLayOnFace()
  } else if (e.key === 'g' || e.key === 'G') {
    if (store.slicingInProgress) return
    store.setGizmoMode('translate')
  } else if (store.gizmoMode === 'rotate' && isRotateDialActive.value && !isGizmoDragging && (e.key === 'x' || e.key === 'X')) {
    if (store.slicingInProgress) return
    setActiveDialAxis('X')
  } else if (store.gizmoMode === 'rotate' && isRotateDialActive.value && !isGizmoDragging && (e.key === 'y' || e.key === 'Y')) {
    if (store.slicingInProgress) return
    setActiveDialAxis('Y')
  } else if (store.gizmoMode === 'rotate' && isRotateDialActive.value && !isGizmoDragging && (e.key === 'z' || e.key === 'Z')) {
    if (store.slicingInProgress) return
    setActiveDialAxis('Z')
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

async function uploadFilesSequentially(files: FileList | File[]) {
  const list = Array.from(files)
  for (const file of list) {
    await store.handleModelUpload(file)
  }
}

function onDrop(e: DragEvent) {
  if (isTauriRuntime()) return
  e.preventDefault()
  e.stopPropagation()
  isDragOver.value = false
  if (e.dataTransfer?.files?.length) {
    void uploadFilesSequentially(e.dataTransfer.files)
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
  if (input.files?.length) {
    void uploadFilesSequentially(input.files)
  }
  input.value = ''
}

onMounted(() => {
  const el = containerRef.value
  if (!el) return

  sceneMgr = new SceneManager(el)
  store.setMaxTextureSize(sceneMgr.renderer.capabilities.maxTextureSize)
  modelRig = new ModelRig(sceneMgr.scene)
  viewportSize.value = { width: el.clientWidth, height: el.clientHeight }
  modelRig.setOutlineViewportSize(el.clientWidth || 1280, el.clientHeight || 720)
  if (typeof ResizeObserver !== 'undefined') {
    outlineResizeObserver = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect
      if (rect && modelRig) {
        viewportSize.value = { width: rect.width, height: rect.height }
        modelRig.setOutlineViewportSize(rect.width, rect.height)
        sceneMgr?.requestRender()
      }
    })
    outlineResizeObserver.observe(el)
  }
  layOnFaceOverlay = new LayOnFaceOverlay(modelRig.modelNode)
  selectionOverlay = new SelectionOverlay(sceneMgr.scene)
  rotationDial = new RotationDialOverlay(sceneMgr.scene)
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
  window.addEventListener('pointermove', onWindowPointerMove, true)
  window.addEventListener('pointerup', onWindowPointerUp, true)
  window.addEventListener('pointerdown', onWindowPointerDown, true)
  window.addEventListener('wheel', onWindowWheel, { passive: true })
  dom.addEventListener('pointerdown', onViewportPointerDown, true)
  dom.addEventListener('pointerup', onViewportPointerUp)
  dom.addEventListener('pointercancel', onViewportPointerCancel)
  dom.addEventListener('contextmenu', onCanvasContextMenu)
  window.addEventListener('blur', onViewportPointerCancel)
  window.addEventListener('keydown', handleKeyDown)

  if (store.uploadedModel?.preview_mesh_url || Object.keys(store.modelsById).length > 0) {
    syncModelTemplates()
  }
  sceneMgr.setActive(true)
})

onBeforeUnmount(() => {
  for (const ctrl of loadingModelControllers.values()) {
    ctrl.abort()
  }
  loadingModelControllers.clear()
  cancelGizmoDrag()
  window.removeEventListener('keydown', handleKeyDown)
  window.removeEventListener('blur', onViewportPointerCancel)
  window.removeEventListener('pointermove', onWindowPointerMove, true)
  window.removeEventListener('pointerup', onWindowPointerUp, true)
  window.removeEventListener('pointerdown', onWindowPointerDown, true)
  window.removeEventListener('wheel', onWindowWheel)
  if (sceneMgr) {
    const dom = sceneMgr.renderer.domElement
    dom.removeEventListener('pointermove', onViewportPointerMove)
    dom.removeEventListener('pointerdown', onViewportPointerDown, true)
    dom.removeEventListener('pointerup', onViewportPointerUp)
    dom.removeEventListener('pointercancel', onViewportPointerCancel)
    dom.removeEventListener('contextmenu', onCanvasContextMenu)
  }
  outlineResizeObserver?.disconnect()
  outlineResizeObserver = null
  layOnFaceOverlay?.dispose()
  selectionOverlay?.dispose()
  selectionOverlay = null
  rotationDial?.dispose()
  rotationDial = null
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
  () => [store.projectDocument, store.activePlateId, store.loadRevision, store.viewPrimaryModelId,
    plateModelIds.value.join(',')],
  ([doc, plate], [oldDoc, oldPlate]) => {
    if (doc !== oldDoc || plate !== oldPlate) {
      cancelGizmoDrag()
      closeModelContextMenu()
    }
    if (doc !== oldDoc) {
      // A reopened file can reuse all model IDs. Rebind both the CPU vertex
      // arrays and the GLB templates to the new document in that case too.
      for (const controller of loadingModelControllers.values()) controller.abort()
      loadingModelControllers.clear()
      modelRig?.setModelObject(null)
    }
    measureActive.value = false
    clearMeasurePoints()
    syncModelTemplates()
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
    store.selectedInstanceIds,
    store.instances,
    store.viewExtraInstances,
    isPreviewSliceActive.value,
  ],
  () => {
    syncRigFromStore()
    updateGizmoState()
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
    syncRigFromStore()
    sceneMgr?.requestRender()
  },
)

watch(wireframeEnabled, (enabled) => {
  modelRig?.setWireframe(enabled)
  sceneMgr?.requestRender()
})

watch(
  () => [store.slicingInProgress, isPreviewSliceActive.value, measureActive.value],
  ([slicing, preview, measuring]) => {
    if (slicing || preview || measuring) closeModelContextMenu()
  },
)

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
      multiple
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
      <div class="rotate-tool-anchor">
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
        <div v-if="isRotateDialActive" class="rotate-axis-bar" role="group" aria-label="旋转轴向">
          <UiSegmented
            :model-value="activeDialAxis"
            :options="rotateAxisOptions"
            :disabled="store.slicingInProgress"
            aria-label="旋转轴向"
            @update:model-value="setActiveDialAxis"
          />
        </div>
      </div>
      <UiButton
        variant="icon"
        class="hud-icon-btn"
        :active="store.layOnFaceActive"
        :disabled="!store.canLayOnFace"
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
        :disabled="!store.canGroupSelected || store.slicingInProgress"
        title="组合 (Ctrl+G)"
        aria-label="组合"
        @click="store.groupSelectedInstances()"
      >
        <Group :size="16" />
      </UiButton>
      <UiButton
        variant="icon"
        class="hud-icon-btn"
        :disabled="!store.canUngroupSelected || store.slicingInProgress"
        title="拆分 (Ctrl+Shift+G)"
        aria-label="拆分"
        @click="store.ungroupSelectedInstances()"
      >
        <Ungroup :size="16" />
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

    <div
      v-if="rotateHud.visible"
      class="rotate-readout-hud mono tabular-nums"
      :style="{ left: `${rotateHud.x}px`, top: `${rotateHud.y}px` }"
      role="status"
    >
      {{ rotateHud.text }}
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
        <span>{{ store.instances.length > 0 ? '松开鼠标添加到当前打印盘' : '松开鼠标立即打开模型' }}</span>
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

    <ModelContextMenu
      :visible="modelContextMenu.visible"
      :x="modelContextMenu.x"
      :y="modelContextMenu.y"
      :container-width="viewportSize.width"
      :container-height="viewportSize.height"
      :selected-count="store.selectedInstanceIds.length"
      :can-lay-on-face="store.canLayOnFace"
      :can-group="store.canGroupSelected"
      :can-ungroup="store.canUngroupSelected"
      :can-delete="
        store.selectedInstanceIds.length > 0 &&
        store.selectedInstanceIds.length < store.instances.length
      "
      :active-tool="contextMenuActiveTool"
      @action="onModelContextMenuAction"
      @close="closeModelContextMenu"
    />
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

.rotate-tool-anchor {
  position: relative;
  display: inline-flex;
  align-items: center;
}

.rotate-axis-bar {
  position: absolute;
  top: calc(100% + 10px);
  left: 50%;
  transform: translateX(-50%);
  width: 150px;
  z-index: 15;
  padding: 3px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-hud);
  backdrop-filter: blur(8px);
  box-shadow: var(--shadow-hud);
  white-space: nowrap;
}

.rotate-axis-bar :deep(.ui-segmented) {
  width: 100%;
  border: none;
  background: transparent;
}

.rotate-readout-hud {
  position: absolute;
  z-index: 20;
  pointer-events: none;
  padding: 3px 7px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-xs);
  background: var(--bg-hud);
  backdrop-filter: blur(8px);
  box-shadow: var(--shadow-hud);
  color: var(--text-primary);
  font-size: var(--font-size-caption);
  white-space: nowrap;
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

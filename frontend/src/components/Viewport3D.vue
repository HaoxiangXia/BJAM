<script setup lang="ts">
import {
  Box,
  Compass,
  Move,
  RotateCw,
  Upload,
  AlertCircle,
  X,
} from 'lucide-vue-next'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js'
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js'
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type {
  BoundsMM,
  CameraViewPreset,
  GizmoMode,
  ModelTransform,
  UploadedModel,
  Vec3,
} from '../types/slicer'

// Enforce Z-Up engineering coordinate system globally before instantiating cameras/scenes
THREE.Object3D.DEFAULT_UP.set(0, 0, 1)

const props = defineProps<{
  buildVolume: Vec3
  uploadedModel: UploadedModel | null
  transform: ModelTransform
  worldBounds: BoundsMM | null
  autoDrop: boolean
  isOutOfBounds: boolean
  gizmoMode: GizmoMode
  slicePlaneZMm: number | null
  showSlicePlane: boolean
  uploadState: {
    uploading: boolean
    progressPct: number
    stageText: string
    error: string | null
  }
}>()

const emit = defineEmits<{
  (e: 'update:gizmoMode', mode: GizmoMode): void
  (e: 'gizmoTransform', pos: Vec3, rotDeg: Vec3): void
  (e: 'meshLoaded', vertices: Float32Array): void
  (e: 'uploadFile', file: File): void
  (e: 'clearUploadError'): void
}>()

const containerRef = ref<HTMLDivElement | null>(null)
const fileInputRef = ref<HTMLInputElement | null>(null)
const isDragOver = ref(false)
const meshLoading = ref(false)
const meshLoadError = ref<string | null>(null)

let scene: THREE.Scene
let camera: THREE.PerspectiveCamera
let renderer: THREE.WebGLRenderer
let orbitControls: OrbitControls
let transformControls: TransformControls
let resizeObserver: ResizeObserver | null = null
let animFrameId = 0

let bedGroup: THREE.Group
let slicePlaneGroup: THREE.Group
let modelMesh: THREE.Mesh | null = null
let isGizmoDragging = false
let stlLoadToken = 0

const validMaterial = new THREE.MeshStandardMaterial({
  color: 0xa4b3c4,
  metalness: 0.34,
  roughness: 0.44,
  side: THREE.DoubleSide,
})

const invalidMaterial = new THREE.MeshStandardMaterial({
  color: 0xfa5252,
  emissive: 0x5c1010,
  emissiveIntensity: 0.45,
  transparent: true,
  opacity: 0.72,
  metalness: 0.15,
  roughness: 0.4,
  side: THREE.DoubleSide,
})

function disposeGroupChildren(group: THREE.Group) {
  while (group.children.length > 0) {
    const child = group.children[0]
    group.remove(child)
    child.traverse((obj) => {
      if ((obj as THREE.Mesh).geometry) {
        ;(obj as THREE.Mesh).geometry.dispose()
      }
      const mat = (obj as THREE.Mesh).material
      if (Array.isArray(mat)) {
        mat.forEach((m) => m.dispose())
      } else if (mat) {
        mat.dispose()
      }
    })
  }
}

function rebuildBuildChamber() {
  if (!bedGroup) return
  disposeGroupChildren(bedGroup)

  const { x: bx, y: by, z: bz } = props.buildVolume

  // 1. Dark powder bed plate at z = -0.05
  const plateGeo = new THREE.PlaneGeometry(bx, by)
  const plateMat = new THREE.MeshStandardMaterial({
    color: 0x141820,
    roughness: 0.9,
    metalness: 0.1,
    side: THREE.DoubleSide,
  })
  const plate = new THREE.Mesh(plateGeo, plateMat)
  plate.position.set(bx / 2, by / 2, -0.05)
  bedGroup.add(plate)

  // 2. 10 mm grid lines & 50 mm major lines on z = 0
  const minorPoints: number[] = []
  const majorPoints: number[] = []

  for (let x = 0; x <= bx + 1e-4; x += 10) {
    const clampedX = Math.min(x, bx)
    const target = Math.round(x) % 50 === 0 ? majorPoints : minorPoints
    target.push(clampedX, 0, 0.02, clampedX, by, 0.02)
  }
  for (let y = 0; y <= by + 1e-4; y += 10) {
    const clampedY = Math.min(y, by)
    const target = Math.round(y) % 50 === 0 ? majorPoints : minorPoints
    target.push(0, clampedY, 0.02, bx, clampedY, 0.02)
  }

  if (minorPoints.length > 0) {
    const minorGeo = new THREE.BufferGeometry()
    minorGeo.setAttribute('position', new THREE.Float32BufferAttribute(minorPoints, 3))
    const minorMat = new THREE.LineBasicMaterial({
      color: 0x222934,
      transparent: true,
      opacity: 0.85,
    })
    bedGroup.add(new THREE.LineSegments(minorGeo, minorMat))
  }

  if (majorPoints.length > 0) {
    const majorGeo = new THREE.BufferGeometry()
    majorGeo.setAttribute('position', new THREE.Float32BufferAttribute(majorPoints, 3))
    const majorMat = new THREE.LineBasicMaterial({
      color: 0x344050,
      transparent: true,
      opacity: 0.95,
    })
    bedGroup.add(new THREE.LineSegments(majorGeo, majorMat))
  }

  // 3. Build volume wireframe box [0, bx] x [0, by] x [0, bz]
  const boxGeo = new THREE.BoxGeometry(bx, by, bz)
  const edgesGeo = new THREE.EdgesGeometry(boxGeo)
  boxGeo.dispose()
  const edgesMat = new THREE.LineBasicMaterial({
    color: 0x45566c,
    transparent: true,
    opacity: 0.85,
  })
  const chamberWireframe = new THREE.LineSegments(edgesGeo, edgesMat)
  chamberWireframe.position.set(bx / 2, by / 2, bz / 2)
  bedGroup.add(chamberWireframe)

  // 4. Crisp base perimeter highlight at z = 0.05
  const baseRectPts = [
    new THREE.Vector3(0, 0, 0.05),
    new THREE.Vector3(bx, 0, 0.05),
    new THREE.Vector3(bx, by, 0.05),
    new THREE.Vector3(0, by, 0.05),
  ]
  const baseRectGeo = new THREE.BufferGeometry().setFromPoints(baseRectPts)
  const baseRectMat = new THREE.LineBasicMaterial({ color: 0x5c728f })
  bedGroup.add(new THREE.LineLoop(baseRectGeo, baseRectMat))

  // 5. Origin triad at (0, 0, 0)
  const triadLen = Math.max(18, Math.min(45, Math.min(bx, by, bz) * 0.2))
  const addAxisLine = (end: [number, number, number], color: number) => {
    const g = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0, 0.08),
      new THREE.Vector3(end[0], end[1], end[2]),
    ])
    const m = new THREE.LineBasicMaterial({ color })
    bedGroup.add(new THREE.Line(g, m))
  }
  addAxisLine([triadLen, 0, 0.08], 0xfa5252) // X Red
  addAxisLine([0, triadLen, 0.08], 0x40c057) // Y Green
  addAxisLine([0, 0, triadLen], 0x339af0) // Z Blue
}

function rebuildSlicePlane() {
  if (!slicePlaneGroup) return
  disposeGroupChildren(slicePlaneGroup)

  if (!props.showSlicePlane || props.slicePlaneZMm === null) {
    slicePlaneGroup.visible = false
    return
  }

  const { x: bx, y: by } = props.buildVolume
  const z = props.slicePlaneZMm

  const planeGeo = new THREE.PlaneGeometry(bx, by)
  const planeMat = new THREE.MeshBasicMaterial({
    color: 0x22b8cf,
    transparent: true,
    opacity: 0.14,
    side: THREE.DoubleSide,
    depthWrite: false,
  })
  const planeMesh = new THREE.Mesh(planeGeo, planeMat)
  planeMesh.position.set(bx / 2, by / 2, z)
  slicePlaneGroup.add(planeMesh)

  const borderPts = [
    new THREE.Vector3(0, 0, z),
    new THREE.Vector3(bx, 0, z),
    new THREE.Vector3(bx, by, z),
    new THREE.Vector3(0, by, z),
  ]
  const borderGeo = new THREE.BufferGeometry().setFromPoints(borderPts)
  const borderMat = new THREE.LineBasicMaterial({
    color: 0x3bc9db,
    transparent: true,
    opacity: 0.95,
  })
  slicePlaneGroup.add(new THREE.LineLoop(borderGeo, borderMat))
  slicePlaneGroup.visible = true
}

function applyTransformPropsToMesh() {
  if (!modelMesh || isGizmoDragging) return
  const t = props.transform
  modelMesh.scale.set(
    t.uniform_scale * t.shrinkage.x,
    t.uniform_scale * t.shrinkage.y,
    t.uniform_scale * t.shrinkage.z,
  )
  modelMesh.rotation.order = 'XYZ'
  modelMesh.rotation.set(
    THREE.MathUtils.degToRad(t.rotation_deg.x),
    THREE.MathUtils.degToRad(t.rotation_deg.y),
    THREE.MathUtils.degToRad(t.rotation_deg.z),
  )
  modelMesh.position.set(t.position_mm.x, t.position_mm.y, t.position_mm.z)
  modelMesh.updateMatrixWorld(true)
}

function updateMeshMaterial() {
  if (!modelMesh) return
  modelMesh.material = props.isOutOfBounds ? invalidMaterial : validMaterial
}

function updateGizmoState() {
  if (!transformControls) return
  if (!modelMesh || props.gizmoMode === 'view') {
    transformControls.detach()
    transformControls.enabled = false
    transformControls.getHelper().visible = false
    return
  }

  transformControls.attach(modelMesh)
  transformControls.enabled = true
  transformControls.getHelper().visible = true
  transformControls.setMode(props.gizmoMode)
  transformControls.showX = true
  transformControls.showY = true
  // Lock Z-drag handle when autoDrop is active in translate mode; allow all 3 axes in rotate mode
  transformControls.showZ = props.gizmoMode === 'rotate' || !props.autoDrop
}

function setCameraView(preset: CameraViewPreset) {
  if (!camera || !orbitControls) return
  const { x: bx, y: by, z: bz } = props.buildVolume
  const cx = bx / 2
  const cy = by / 2
  const cz = bz * 0.35
  const maxDim = Math.max(bx, by, bz)
  const dist = maxDim * 1.45

  camera.up.set(0, 0, 1)

  if (preset === 'iso') {
    orbitControls.target.set(cx, cy, cz)
    camera.position.set(cx + maxDim * 0.95, cy - maxDim * 1.05, cz + maxDim * 0.85)
  } else if (preset === 'top') {
    orbitControls.target.set(cx, cy, 0)
    // Slight -Y offset avoids gimbal lock with Z-Up and keeps +X right, +Y up (matching 2D slice)
    camera.position.set(cx, cy - 0.01, Math.max(bx, by) * 1.45)
  } else if (preset === 'front') {
    orbitControls.target.set(cx, cy, bz / 2)
    camera.position.set(cx, cy - dist, bz / 2)
  } else if (preset === 'right') {
    orbitControls.target.set(cx, cy, bz / 2)
    camera.position.set(cx + dist, cy, bz / 2)
  }

  camera.lookAt(orbitControls.target)
  orbitControls.update()
}

async function loadPreviewMesh(url: string | null) {
  const token = ++stlLoadToken
  meshLoadError.value = null

  if (modelMesh) {
    transformControls.detach()
    scene.remove(modelMesh)
    modelMesh.geometry.dispose()
    modelMesh = null
  }

  if (!url) {
    updateGizmoState()
    return
  }

  meshLoading.value = true
  try {
    const loader = new STLLoader()
    const response = await fetch(url)
    if (!response.ok) {
      throw new Error(`加载预览网格失败 (HTTP ${response.status})`)
    }
    const buffer = await response.arrayBuffer()
    if (token !== stlLoadToken) return

    const geometry = loader.parse(buffer)
    geometry.computeBoundingBox()
    geometry.computeBoundingSphere()

    const posAttr = geometry.getAttribute('position')
    const vertices = posAttr ? new Float32Array(posAttr.array as ArrayLike<number>) : new Float32Array()

    const mesh = new THREE.Mesh(geometry, props.isOutOfBounds ? invalidMaterial : validMaterial)
    mesh.rotation.order = 'XYZ'
    modelMesh = mesh
    scene.add(mesh)

    emit('meshLoaded', vertices)
    applyTransformPropsToMesh()
    updateMeshMaterial()
    updateGizmoState()
  } catch (err) {
    if (token !== stlLoadToken) return
    meshLoadError.value =
      err instanceof Error ? err.message : '无法解析预览网格文件'
  } finally {
    if (token === stlLoadToken) {
      meshLoading.value = false
    }
  }
}

function handleResize() {
  if (!containerRef.value || !renderer || !camera) return
  const width = containerRef.value.clientWidth
  const height = containerRef.value.clientHeight
  if (width <= 0 || height <= 0) return
  camera.aspect = width / height
  camera.updateProjectionMatrix()
  renderer.setSize(width, height)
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
  if (!props.uploadedModel) return

  if (e.key === 'Escape') {
    emit('update:gizmoMode', 'view')
  } else if (e.key === 'g' || e.key === 'G') {
    emit('update:gizmoMode', 'translate')
  } else if (e.key === 'r' || e.key === 'R') {
    emit('update:gizmoMode', 'rotate')
  }
}

function onDragOver(e: DragEvent) {
  e.preventDefault()
  isDragOver.value = true
}

function onDragLeave(e: DragEvent) {
  if (e.currentTarget === e.target) {
    isDragOver.value = false
  }
}

function onDrop(e: DragEvent) {
  e.preventDefault()
  isDragOver.value = false
  const file = e.dataTransfer?.files?.[0]
  if (file) {
    emit('uploadFile', file)
  }
}

function triggerFilePicker() {
  fileInputRef.value?.click()
}

function onFilePicked(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  if (file) {
    emit('uploadFile', file)
  }
  input.value = ''
}

onMounted(() => {
  const el = containerRef.value
  if (!el) return

  scene = new THREE.Scene()
  scene.background = new THREE.Color(0x0c0e12)

  camera = new THREE.PerspectiveCamera(
    40,
    Math.max(1, el.clientWidth) / Math.max(1, el.clientHeight),
    0.5,
    10000,
  )
  camera.up.set(0, 0, 1)

  renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
  renderer.setSize(el.clientWidth, el.clientHeight)
  el.appendChild(renderer.domElement)

  // Industrial 3-point + hemisphere CAD lighting
  const hemiLight = new THREE.HemisphereLight(0xdce7f5, 0x1b2029, 0.95)
  scene.add(hemiLight)

  const keyLight = new THREE.DirectionalLight(0xffffff, 1.35)
  keyLight.position.set(240, -180, 360)
  scene.add(keyLight)

  const rimLight = new THREE.DirectionalLight(0x8ecae6, 0.65)
  rimLight.position.set(-220, 260, 140)
  scene.add(rimLight)

  bedGroup = new THREE.Group()
  scene.add(bedGroup)
  rebuildBuildChamber()

  slicePlaneGroup = new THREE.Group()
  slicePlaneGroup.visible = false
  scene.add(slicePlaneGroup)

  orbitControls = new OrbitControls(camera, renderer.domElement)
  orbitControls.enableDamping = true
  orbitControls.dampingFactor = 0.08
  orbitControls.mouseButtons = {
    LEFT: THREE.MOUSE.ROTATE,
    MIDDLE: THREE.MOUSE.DOLLY,
    RIGHT: THREE.MOUSE.PAN,
  }

  transformControls = new TransformControls(camera, renderer.domElement)
  transformControls.setSpace('world')
  transformControls.setSize(0.85)
  scene.add(transformControls.getHelper())

  transformControls.addEventListener('dragging-changed', (event) => {
    const dragging = Boolean(event.value)
    isGizmoDragging = dragging
    orbitControls.enabled = !dragging
    if (!dragging) {
      applyTransformPropsToMesh()
    }
  })

  transformControls.addEventListener('objectChange', () => {
    if (!modelMesh) return
    modelMesh.rotation.order = 'XYZ'
    const pos: Vec3 = {
      x: modelMesh.position.x,
      y: modelMesh.position.y,
      z: modelMesh.position.z,
    }
    const rotDeg: Vec3 = {
      x: THREE.MathUtils.radToDeg(modelMesh.rotation.x),
      y: THREE.MathUtils.radToDeg(modelMesh.rotation.y),
      z: THREE.MathUtils.radToDeg(modelMesh.rotation.z),
    }
    emit('gizmoTransform', pos, rotDeg)

    // Keep mesh Z locked visually during drag if autoDrop is active
    if (props.autoDrop) {
      modelMesh.updateMatrixWorld(true)
      const box = new THREE.Box3().setFromObject(modelMesh, true)
      if (Number.isFinite(box.min.z) && Math.abs(box.min.z) > 1e-4) {
        modelMesh.position.z -= box.min.z
        modelMesh.updateMatrixWorld(true)
      }
    }
  })

  setCameraView('iso')

  if (props.uploadedModel?.preview_mesh_url) {
    void loadPreviewMesh(props.uploadedModel.preview_mesh_url)
  }

  resizeObserver = new ResizeObserver(() => handleResize())
  resizeObserver.observe(el)
  window.addEventListener('keydown', handleKeyDown)

  const animate = () => {
    animFrameId = window.requestAnimationFrame(animate)
    orbitControls.update()
    renderer.render(scene, camera)
  }
  animate()
})

onBeforeUnmount(() => {
  window.cancelAnimationFrame(animFrameId)
  window.removeEventListener('keydown', handleKeyDown)
  resizeObserver?.disconnect()
  transformControls?.dispose()
  orbitControls?.dispose()
  if (modelMesh) {
    modelMesh.geometry.dispose()
    modelMesh = null
  }
  if (bedGroup) disposeGroupChildren(bedGroup)
  if (slicePlaneGroup) disposeGroupChildren(slicePlaneGroup)
  validMaterial.dispose()
  invalidMaterial.dispose()
  renderer?.dispose()
})

watch(
  () => [props.buildVolume.x, props.buildVolume.y, props.buildVolume.z],
  () => {
    rebuildBuildChamber()
    rebuildSlicePlane()
  },
)

watch(
  () => props.uploadedModel?.preview_mesh_url ?? null,
  (url) => {
    void loadPreviewMesh(url)
  },
)

watch(
  () => [
    props.transform.position_mm.x,
    props.transform.position_mm.y,
    props.transform.position_mm.z,
    props.transform.rotation_deg.x,
    props.transform.rotation_deg.y,
    props.transform.rotation_deg.z,
    props.transform.uniform_scale,
    props.transform.shrinkage.x,
    props.transform.shrinkage.y,
    props.transform.shrinkage.z,
  ],
  () => {
    applyTransformPropsToMesh()
  },
)

watch(
  () => props.isOutOfBounds,
  () => {
    updateMeshMaterial()
  },
)

watch(
  () => [props.gizmoMode, props.autoDrop],
  () => {
    updateGizmoState()
  },
)

watch(
  () => [props.showSlicePlane, props.slicePlaneZMm],
  () => {
    rebuildSlicePlane()
  },
)
</script>

<template>
  <div
    ref="containerRef"
    class="viewport-3d"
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

    <!-- Top-left Gizmo & Camera Control Bar -->
    <div class="vp-toolbar">
      <div class="vp-btn-group" role="group" aria-label="交互手柄模式">
        <button
          type="button"
          class="vp-btn"
          :class="{ active: gizmoMode === 'view' }"
          :disabled="!uploadedModel"
          title="观察视角 (Esc)"
          @click="emit('update:gizmoMode', 'view')"
        >
          <Compass :size="14" />
          <span>观察</span>
          <kbd>Esc</kbd>
        </button>
        <button
          type="button"
          class="vp-btn"
          :class="{ active: gizmoMode === 'translate' }"
          :disabled="!uploadedModel"
          title="平移模型 (G)"
          @click="emit('update:gizmoMode', 'translate')"
        >
          <Move :size="14" />
          <span>平移</span>
          <kbd>G</kbd>
        </button>
        <button
          type="button"
          class="vp-btn"
          :class="{ active: gizmoMode === 'rotate' }"
          :disabled="!uploadedModel"
          title="旋转模型 (R)"
          @click="emit('update:gizmoMode', 'rotate')"
        >
          <RotateCw :size="14" />
          <span>旋转</span>
          <kbd>R</kbd>
        </button>
      </div>

      <div class="vp-btn-group" role="group" aria-label="快捷视角">
        <button type="button" class="vp-btn" @click="setCameraView('iso')">等轴测</button>
        <button type="button" class="vp-btn" @click="setCameraView('top')">顶视</button>
        <button type="button" class="vp-btn" @click="setCameraView('front')">前视</button>
        <button type="button" class="vp-btn" @click="setCameraView('right')">右视</button>
      </div>
    </div>

    <!-- Bottom-left Axis Legend & Transformed Bounds Readout -->
    <div class="vp-hud-bottom">
      <div class="axis-legend">
        <span class="axis-tag"><i class="dot dot-x"></i>X 宽</span>
        <span class="axis-tag"><i class="dot dot-y"></i>Y 深</span>
        <span class="axis-tag"><i class="dot dot-z"></i>Z 高</span>
        <span class="grid-tag">网格 10 mm</span>
      </div>
      <div v-if="worldBounds" class="bounds-readout mono">
        包络 {{ worldBounds.size[0].toFixed(2) }} × {{ worldBounds.size[1].toFixed(2) }} ×
        {{ worldBounds.size[2].toFixed(2) }} mm
      </div>
    </div>

    <!-- Empty State Dropzone -->
    <div
      v-if="!uploadedModel && !uploadState.uploading"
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
    <div v-if="isDragOver" class="drag-overlay">
      <div class="drag-overlay-box">
        <Upload :size="28" />
        <span>松开鼠标立即上传解析模型</span>
      </div>
    </div>

    <!-- Upload / Mesh Parsing Progress Overlay -->
    <div v-if="uploadState.uploading || meshLoading" class="loading-overlay">
      <div class="loading-card">
        <div class="loading-header">
          <span>{{ uploadState.uploading ? uploadState.stageText : '正在加载 3D 预览网格...' }}</span>
          <span v-if="uploadState.uploading" class="mono">{{ uploadState.progressPct }}%</span>
        </div>
        <div class="progress-track">
          <div
            class="progress-fill"
            :style="{
              width: uploadState.uploading ? `${uploadState.progressPct}%` : '100%',
            }"
            :class="{ indeterminate: meshLoading || uploadState.progressPct >= 100 }"
          />
        </div>
      </div>
    </div>

    <!-- Error Toast inside 3D Viewport (non-blocking) -->
    <div v-if="uploadState.error || meshLoadError" class="vp-error-toast" role="alert">
      <AlertCircle :size="16" class="err-icon" />
      <span class="err-text">{{ uploadState.error || meshLoadError }}</span>
      <button
        type="button"
        class="err-close"
        aria-label="关闭错误提示"
        @click="
          () => {
            meshLoadError = null
            emit('clearUploadError')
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
  background: rgba(23, 27, 33, 0.88);
  border: 1px solid var(--border-machined);
  border-radius: 4px;
  backdrop-filter: blur(8px);
  overflow: hidden;
}

.vp-btn {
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
  transition: background-color 0.12s, color 0.12s;
}

.vp-btn:last-child {
  border-right: none;
}

.vp-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.06);
  color: var(--text-primary);
}

.vp-btn.active {
  background: rgba(34, 184, 207, 0.18);
  color: var(--accent-primary);
}

.vp-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.vp-btn kbd {
  font-family: var(--font-mono);
  font-size: 10px;
  padding: 1px 4px;
  border-radius: 2px;
  background: rgba(255, 255, 255, 0.08);
  color: var(--text-muted);
}

.vp-hud-bottom {
  position: absolute;
  left: 12px;
  bottom: 12px;
  z-index: 10;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 6px 10px;
  background: rgba(17, 20, 24, 0.84);
  border: 1px solid var(--border-machined);
  border-radius: 4px;
  font-size: 11px;
  color: var(--text-muted);
  pointer-events: none;
}

.axis-legend {
  display: flex;
  align-items: center;
  gap: 10px;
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
  padding-left: 8px;
  border-left: 1px solid var(--border-machined);
}

.bounds-readout {
  padding-left: 10px;
  border-left: 1px solid var(--border-machined);
  color: var(--text-secondary);
}

.empty-dropzone {
  position: absolute;
  inset: 0;
  z-index: 5;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
}

.empty-card {
  pointer-events: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 10px;
  padding: 28px 34px;
  max-width: 400px;
  background: rgba(23, 27, 33, 0.86);
  border: 1px dashed #3d4858;
  border-radius: 6px;
  backdrop-filter: blur(8px);
  cursor: pointer;
  transition: border-color 0.15s, background-color 0.15s;
}

.empty-card:hover {
  border-color: var(--accent-primary);
  background: rgba(23, 27, 33, 0.95);
}

.empty-icon {
  width: 48px;
  height: 48px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 6px;
  background: rgba(34, 184, 207, 0.12);
  color: var(--accent-primary);
}

.empty-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
}

.empty-desc {
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-muted);
}

.empty-desc code {
  font-family: var(--font-mono);
  color: var(--text-secondary);
}

.empty-cta {
  margin-top: 4px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 14px;
  font-size: 12px;
  font-weight: 500;
  color: #0c0e12;
  background: var(--accent-primary);
  border: none;
  border-radius: 4px;
  cursor: pointer;
}

.drag-overlay {
  position: absolute;
  inset: 0;
  z-index: 30;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(12, 14, 18, 0.78);
  border: 2px dashed var(--accent-primary);
  pointer-events: none;
}

.drag-overlay-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  color: var(--accent-primary);
  font-size: 15px;
  font-weight: 600;
}

.loading-overlay {
  position: absolute;
  inset: 0;
  z-index: 25;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(12, 14, 18, 0.65);
  backdrop-filter: blur(4px);
}

.loading-card {
  width: 300px;
  padding: 16px 18px;
  background: var(--bg-panel);
  border: 1px solid var(--border-machined);
  border-radius: 6px;
}

.loading-header {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: var(--text-primary);
  margin-bottom: 10px;
}

.progress-track {
  height: 5px;
  background: var(--bg-well);
  border-radius: 3px;
  overflow: hidden;
}

.progress-fill {
  height: 100%;
  background: var(--accent-primary);
  transition: width 0.15s ease;
}

.progress-fill.indeterminate {
  width: 45% !important;
  animation: slide-indeterminate 1.1s infinite ease-in-out;
}

@keyframes slide-indeterminate {
  0% {
    transform: translateX(-100%);
  }
  100% {
    transform: translateX(250%);
  }
}

.vp-error-toast {
  position: absolute;
  top: 58px;
  left: 12px;
  right: 12px;
  max-width: 520px;
  z-index: 28;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 12px;
  background: rgba(45, 16, 20, 0.94);
  border: 1px solid var(--accent-danger);
  border-radius: 4px;
  color: #ffc9c9;
  font-size: 12px;
}

.err-icon {
  flex-shrink: 0;
  color: var(--accent-danger);
}

.err-text {
  flex: 1;
  line-height: 1.4;
}

.err-close {
  background: transparent;
  border: none;
  color: #ffc9c9;
  cursor: pointer;
  padding: 2px;
  display: inline-flex;
}
</style>

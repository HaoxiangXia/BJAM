import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js'
import type { CameraViewPreset, Vec3 } from '../types/slicer'
import { readSelectionColors } from './SelectionOverlay'

// Enforce global Z-Up coordinate system before instantiating cameras or scenes (brief-v2.md §1)
THREE.Object3D.DEFAULT_UP.set(0, 0, 1)

const DAMPING_CONVERGENCE_EPS = 1e-4

/** Default isometric offset (target -> camera). */
const ISO_CAMERA_OFFSET = new THREE.Vector3(0.95, -1.05, 0.85)

export interface RenderLoopHost {
  isDocumentHidden?: () => boolean
  scheduleFrame?: (cb: () => void) => number
  cancelFrame?: (id: number) => void
  onRenderFrame: () => boolean
  onActivated?: () => void
}

/**
 * On-demand rAF scheduler with active/visibility gating and damping continuation.
 * Prevents idle 60 fps loops when scene is static or hidden.
 */
export class OnDemandRenderLoop {
  private active = true
  private rafId = 0
  private readonly isDocumentHidden: () => boolean
  private readonly scheduleFrame: (cb: () => void) => number
  private readonly cancelFrame: (id: number) => void
  private readonly onRenderFrame: () => boolean
  private readonly onActivated?: () => void

  constructor(host: RenderLoopHost) {
    this.isDocumentHidden =
      host.isDocumentHidden ?? (() => typeof document !== 'undefined' && document.hidden)
    this.scheduleFrame =
      host.scheduleFrame ?? ((cb: () => void) => window.requestAnimationFrame(cb))
    this.cancelFrame = host.cancelFrame ?? ((id: number) => window.cancelAnimationFrame(id))
    this.onRenderFrame = host.onRenderFrame
    this.onActivated = host.onActivated
  }

  isActive(): boolean {
    return this.active
  }

  hasPendingFrame(): boolean {
    return this.rafId !== 0
  }

  requestRender(): void {
    if (!this.active || this.isDocumentHidden()) return
    if (this.rafId !== 0) return
    this.rafId = this.scheduleFrame(this.tick)
  }

  setActive(active: boolean): void {
    if (this.active === active) return
    this.active = active
    if (!active) {
      this.cancelPending()
      return
    }
    this.onActivated?.()
    this.requestRender()
  }

  handleVisibilityChange(): void {
    if (this.isDocumentHidden()) {
      this.cancelPending()
    } else if (this.active) {
      this.onActivated?.()
      this.requestRender()
    }
  }

  cancelPending(): void {
    if (this.rafId !== 0) {
      this.cancelFrame(this.rafId)
      this.rafId = 0
    }
  }

  private readonly tick = (): void => {
    this.rafId = 0
    if (!this.active || this.isDocumentHidden()) return
    const needsNextFrame = this.onRenderFrame()
    if (needsNextFrame && this.active && !this.isDocumentHidden()) {
      this.requestRender()
    }
  }
}

export function disposeObjectHierarchy(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh
    if (mesh.geometry && !(obj as THREE.Sprite).isSprite) {
      mesh.geometry.dispose()
    }
    const mat = mesh.material
    if (Array.isArray(mat)) {
      for (const m of mat) disposeMaterial(m)
    } else if (mat) {
      disposeMaterial(mat)
    }
  })
}

function disposeMaterial(material: THREE.Material): void {
  const textured = material as THREE.Material & { map?: THREE.Texture | null }
  textured.map?.dispose()
  material.dispose()
}

function formatDimensionValue(value: number): string {
  const rounded = Math.round(value * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

export function chooseScaleLabelStep(lengthMm: number): number {
  const preferredSteps = [50, 100, 200, 250, 500, 1000]
  for (const step of preferredSteps) {
    if (lengthMm / step <= 6) return step
  }
  return 1000
}

interface FlatLabelOptions {
  opacity?: number
  rotationX?: number
  rotationZ?: number
}

function createLabelTexture(
  text: string,
  color: string,
): { texture: THREE.CanvasTexture; aspect: number } {
  const fontSize = 48
  const paddingX = 10
  const paddingY = 8
  const canvas = document.createElement('canvas')
  const measureContext = canvas.getContext('2d')
  const font = `600 ${fontSize}px "Inter", "PingFang SC", sans-serif`
  const textWidth = measureContext
    ? Math.ceil((measureContext.font = font, measureContext.measureText(text).width))
    : text.length * fontSize * 0.62
  const logicalWidth = Math.max(36, textWidth + paddingX * 2)
  const logicalHeight = fontSize + paddingY * 2
  const pixelRatio = 2
  canvas.width = Math.ceil(logicalWidth * pixelRatio)
  canvas.height = Math.ceil(logicalHeight * pixelRatio)

  const scaledContext = canvas.getContext('2d')
  if (scaledContext) {
    scaledContext.scale(pixelRatio, pixelRatio)
    scaledContext.clearRect(0, 0, logicalWidth, logicalHeight)
    scaledContext.font = font
    scaledContext.textAlign = 'center'
    scaledContext.textBaseline = 'middle'
    scaledContext.fillStyle = color
    scaledContext.fillText(text, logicalWidth / 2, logicalHeight / 2)
  }

  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  texture.minFilter = THREE.LinearFilter
  texture.magFilter = THREE.LinearFilter
  texture.generateMipmaps = false

  return { texture, aspect: logicalWidth / logicalHeight }
}

function createFlatLabelMesh(
  text: string,
  color: string,
  worldHeight: number,
  options: FlatLabelOptions = {},
): THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial> {
  const { texture, aspect } = createLabelTexture(text, color)
  const material = new THREE.MeshBasicMaterial({
    map: texture,
    transparent: true,
    opacity: options.opacity ?? 1,
    depthWrite: false,
    depthTest: true,
    toneMapped: false,
    side: THREE.DoubleSide,
  })
  const geometry = new THREE.PlaneGeometry(worldHeight * aspect, worldHeight)
  const mesh = new THREE.Mesh(geometry, material)
  if (options.rotationX) mesh.rotation.x = options.rotationX
  if (options.rotationZ) mesh.rotation.z = options.rotationZ
  mesh.renderOrder = 3
  return mesh
}

function createAxisLabelSprite(
  text: string,
  color: string,
  worldHeight: number,
): THREE.Sprite {
  const { texture, aspect } = createLabelTexture(text, color)
  const material = new THREE.SpriteMaterial({
    map: texture,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    toneMapped: false,
  })
  const sprite = new THREE.Sprite(material)
  sprite.name = `axis-label-${text}`
  sprite.scale.set(worldHeight * aspect, worldHeight, 1)
  sprite.renderOrder = 3
  return sprite
}

/**
 * Strips free-rotation handles ('XYZE' center trackball & 'E' screen-space ring)
 * from TransformControls rotate gizmo & picker so only single-axis X / Y / Z rings remain.
 */
export function restrictRotateGizmoToSingleAxes(transformControls: TransformControls): void {
  const helperRoot = transformControls.getHelper() as unknown as THREE.Object3D
  const stripGroup = (group: THREE.Object3D | undefined) => {
    if (!group) return
    const toRemove = group.children.filter((child) => child.name === 'XYZE' || child.name === 'E')
    for (const child of toRemove) {
      group.remove(child)
      disposeObjectHierarchy(child)
    }
  }

  helperRoot.traverse((obj) => {
    const maybeGizmo = obj as unknown as {
      gizmo?: { rotate?: THREE.Object3D }
      picker?: { rotate?: THREE.Object3D }
    }
    if (maybeGizmo.gizmo?.rotate) stripGroup(maybeGizmo.gizmo.rotate)
    if (maybeGizmo.picker?.rotate) stripGroup(maybeGizmo.picker.rotate)
  })
}

const INDUSTRIAL_GIZMO_COLORS = {
  X: 0xb86b6b,
  Y: 0x6b9e78,
  Z: 0x5b8bd9,
  NEUTRAL: 0x8b949e,
} as const

function recolorGizmoHandle(
  handle: THREE.Object3D,
  hex: number,
  opacity: number,
): void {
  const mat = (handle as THREE.Mesh).material as
    | (THREE.Material & {
        color?: THREE.Color
        _color?: THREE.Color
        _opacity?: number
      })
    | undefined
  if (!mat || !mat.color) return
  mat.color.setHex(hex)
  mat._color = mat.color.clone()
  mat.opacity = opacity
  mat._opacity = opacity
  mat.transparent = opacity < 1
  mat.needsUpdate = true
}

/**
 * Reskins TransformControls translate/scale gizmo handles into muted industrial
 * tones matching the charcoal metal workbench and swaps Three.js's hardcoded
 * neon yellow hover highlight (`0xffff00`) to `--accent-primary`.
 */
export function styleIndustrialGizmo(transformControls: TransformControls): void {
  const { accent } = readSelectionColors()
  const helperRoot = transformControls.getHelper() as unknown as THREE.Object3D

  const styleModeGroup = (modeGroup: THREE.Object3D | undefined) => {
    if (!modeGroup) return
    for (const child of modeGroup.children) {
      const name = child.name
      if (name === 'X') recolorGizmoHandle(child, INDUSTRIAL_GIZMO_COLORS.X, 0.78)
      else if (name === 'Y') recolorGizmoHandle(child, INDUSTRIAL_GIZMO_COLORS.Y, 0.78)
      else if (name === 'Z') recolorGizmoHandle(child, INDUSTRIAL_GIZMO_COLORS.Z, 0.82)
      else if (name === 'YZ') recolorGizmoHandle(child, INDUSTRIAL_GIZMO_COLORS.X, 0.24)
      else if (name === 'XZ') recolorGizmoHandle(child, INDUSTRIAL_GIZMO_COLORS.Y, 0.24)
      else if (name === 'XY') recolorGizmoHandle(child, INDUSTRIAL_GIZMO_COLORS.Z, 0.24)
      else if (name === 'XYZ') recolorGizmoHandle(child, INDUSTRIAL_GIZMO_COLORS.NEUTRAL, 0.42)
    }
  }

  helperRoot.traverse((obj) => {
    const maybeGizmo = obj as unknown as {
      gizmo?: { translate?: THREE.Object3D; scale?: THREE.Object3D }
      updateMatrixWorld?: (force?: boolean) => void
    }
    if (!maybeGizmo.gizmo) return
    styleModeGroup(maybeGizmo.gizmo.translate)
    styleModeGroup(maybeGizmo.gizmo.scale)

    if (typeof maybeGizmo.updateMatrixWorld === 'function') {
      const origUpdate = maybeGizmo.updateMatrixWorld.bind(obj)
      maybeGizmo.updateMatrixWorld = (force?: boolean) => {
        origUpdate(force)
        const targets = [maybeGizmo.gizmo?.translate, maybeGizmo.gizmo?.scale]
        for (const group of targets) {
          if (!group) continue
          for (const child of group.children) {
            const mat = (child as THREE.Mesh).material as
              | (THREE.Material & { color?: THREE.Color })
              | undefined
            if (mat?.color && mat.color.getHex() === 0xffff00) {
              mat.color.setHex(accent)
              mat.opacity = 1.0
            }
          }
        }
      }
    }
  })
}

export class SceneManager {
  readonly scene: THREE.Scene
  readonly perspectiveCamera: THREE.PerspectiveCamera
  readonly orthographicCamera: THREE.OrthographicCamera
  camera: THREE.PerspectiveCamera | THREE.OrthographicCamera
  readonly renderer: THREE.WebGLRenderer
  readonly orbitControls: OrbitControls
  readonly transformControls: TransformControls
  readonly bedGroup: THREE.Group

  private readonly container: HTMLElement
  private readonly keyLight: THREE.DirectionalLight
  private readonly keyLightTarget: THREE.Object3D
  private readonly rimLight: THREE.DirectionalLight
  private readonly fillLight: THREE.DirectionalLight
  private readonly resizeObserver: ResizeObserver
  private readonly renderLoop: OnDemandRenderLoop
  private readonly prevCamPos = new THREE.Vector3()
  private readonly prevCamQuat = new THREE.Quaternion()
  private readonly prevTarget = new THREE.Vector3()
  private prevZoom = 1

  private isDraggingOrbit = false
  private isUpdatingControls = false
  private projectionMode: 'perspective' | 'orthographic' = 'perspective'

  private readonly onContextMenu = (e: MouseEvent) => e.preventDefault()
  private readonly onMiddleMouseDown = (e: MouseEvent) => {
    if (e.button === 1) {
      e.preventDefault()
    }
  }
  private readonly onVisibilityChange = () => {
    this.renderLoop.handleVisibilityChange()
  }
  private readonly onPointerCancelCapture = () => {
    this.resetOrbitPointerState()
  }
  private readonly onOrbitStart = () => {
    this.isDraggingOrbit = true
    this.requestRender()
  }
  private readonly onOrbitChange = () => {
    // Guard against re-entrant 'change' dispatched inside orbitControls.update()
    if (!this.isUpdatingControls) {
      this.requestRender()
    }
  }
  private readonly onOrbitEnd = () => {
    this.isDraggingOrbit = false
    this.requestRender()
  }
  private readonly onTransformChange = () => {
    this.requestRender()
  }
  private readonly onTransformAxisChanged = () => {
    if (
      this.transformControls.mode === 'rotate' &&
      (this.transformControls.axis === 'XYZE' || this.transformControls.axis === 'E')
    ) {
      this.transformControls.axis = null
    }
    this.requestRender()
  }

  constructor(container: HTMLElement) {
    this.container = container

    this.scene = new THREE.Scene()
    this.scene.background = new THREE.Color(0x0d0f12)

    const width = Math.max(1, container.clientWidth)
    const height = Math.max(1, container.clientHeight)
    this.perspectiveCamera = new THREE.PerspectiveCamera(40, width / height, 0.5, 10000)
    this.orthographicCamera = new THREE.OrthographicCamera(
      -width / 2,
      width / 2,
      height / 2,
      -height / 2,
      0.1,
      10000,
    )
    this.camera = this.perspectiveCamera
    this.camera.up.set(0, 0, 1)
    this.orthographicCamera.up.set(0, 0, 1)

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
    })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    this.renderer.setSize(width, height)
    this.renderer.localClippingEnabled = true
    this.renderer.shadowMap.enabled = true
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping
    this.renderer.toneMappingExposure = 1.05
    container.appendChild(this.renderer.domElement)

    // Restrained three-point metal lighting with a soft contact shadow.
    const ambientLight = new THREE.AmbientLight(0x8e99a8, 0.2)
    this.scene.add(ambientLight)

    const hemiLight = new THREE.HemisphereLight(0xdce5ef, 0x101318, 0.48)
    this.scene.add(hemiLight)

    this.keyLight = new THREE.DirectionalLight(0xf4f7fb, 2.0)
    this.keyLight.castShadow = true
    this.keyLight.shadow.mapSize.set(1024, 1024)
    this.keyLight.shadow.bias = -0.00035
    this.keyLight.shadow.normalBias = 0.28
    this.keyLightTarget = new THREE.Object3D()
    this.keyLight.target = this.keyLightTarget
    this.scene.add(this.keyLight)
    this.scene.add(this.keyLightTarget)

    this.rimLight = new THREE.DirectionalLight(0x7890ac, 0.7)
    this.rimLight.position.set(-220, 260, 180)
    this.scene.add(this.rimLight)

    this.fillLight = new THREE.DirectionalLight(0xa6b5c7, 0.3)
    this.fillLight.position.set(-180, -220, 120)
    this.scene.add(this.fillLight)

    this.bedGroup = new THREE.Group()
    this.scene.add(this.bedGroup)

    this.orbitControls = new OrbitControls(this.camera, this.renderer.domElement)
    this.orbitControls.enableDamping = true
    this.orbitControls.dampingFactor = 0.08
    this.orbitControls.enableZoom = true
    this.orbitControls.screenSpacePanning = true
    this.orbitControls.mouseButtons = {
      LEFT: THREE.MOUSE.ROTATE,
      MIDDLE: THREE.MOUSE.PAN,
      RIGHT: THREE.MOUSE.PAN,
    }
    this.orbitControls.addEventListener('start', this.onOrbitStart)
    this.orbitControls.addEventListener('change', this.onOrbitChange)
    this.orbitControls.addEventListener('end', this.onOrbitEnd)

    // Prevent browser context menu and middle-click autoscroll without blocking OrbitControls;
    // also guard releasePointerCapture against NotFoundError on pointercancel
    const dom = this.renderer.domElement
    const origReleasePointerCapture = dom.releasePointerCapture.bind(dom)
    dom.releasePointerCapture = (pointerId: number) => {
      if (dom.hasPointerCapture?.(pointerId)) {
        origReleasePointerCapture(pointerId)
      }
    }
    dom.addEventListener('contextmenu', this.onContextMenu)
    dom.addEventListener('mousedown', this.onMiddleMouseDown)
    dom.addEventListener('pointerdown', this.onMiddleMouseDown)
    dom.addEventListener('pointercancel', this.onPointerCancelCapture, true)

    this.transformControls = new TransformControls(this.camera, this.renderer.domElement)
    this.transformControls.setSpace('world')
    this.transformControls.setSize(0.85)
    restrictRotateGizmoToSingleAxes(this.transformControls)
    styleIndustrialGizmo(this.transformControls)
    this.transformControls.addEventListener('axis-changed', this.onTransformAxisChanged)
    this.transformControls.addEventListener('change', this.onTransformChange)
    this.transformControls.addEventListener('dragging-changed', this.onTransformChange)
    this.transformControls.addEventListener('objectChange', this.onTransformChange)
    this.scene.add(this.transformControls.getHelper())

    this.renderLoop = new OnDemandRenderLoop({
      onRenderFrame: () => this.renderFrame(),
      onActivated: () => this.handleResize(),
    })

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange)
    }

    this.resizeObserver = new ResizeObserver(() => this.handleResize())
    this.resizeObserver.observe(container)

    this.requestRender()
  }

  requestRender(): void {
    this.renderLoop.requestRender()
  }

  setActive(active: boolean): void {
    this.renderLoop.setActive(active)
  }

  /**
   * Clears active OrbitControls pointer tracking to prevent Three.js OrbitControls
   * from throwing or getting stuck when pointercancel or gizmo capture interrupts a drag.
   */
  resetOrbitPointerState(): void {
    const oc = this.orbitControls as unknown as {
      _pointers?: number[]
      _pointerPositions?: Record<number, THREE.Vector2>
      _onPointerMove?: EventListener
      _onPointerUp?: EventListener
      state?: number
    }
    const dom = this.renderer.domElement
    if (oc._onPointerMove) dom.removeEventListener('pointermove', oc._onPointerMove)
    if (oc._onPointerUp) dom.removeEventListener('pointerup', oc._onPointerUp)
    if (oc._pointers) oc._pointers.length = 0
    if (oc._pointerPositions) {
      for (const k of Object.keys(oc._pointerPositions)) {
        delete oc._pointerPositions[Number(k)]
      }
    }
    if (typeof oc.state === 'number') oc.state = -1
    this.isDraggingOrbit = false
  }

  private renderFrame(): boolean {
    this.prevCamPos.copy(this.camera.position)
    this.prevCamQuat.copy(this.camera.quaternion)
    this.prevTarget.copy(this.orbitControls.target)
    this.prevZoom = this.camera.zoom

    this.isUpdatingControls = true
    try {
      this.orbitControls.update()
    } finally {
      this.isUpdatingControls = false
    }

    this.renderer.render(this.scene, this.camera)

    const moved =
      this.prevCamPos.distanceToSquared(this.camera.position) > DAMPING_CONVERGENCE_EPS ||
      8 * (1 - Math.abs(this.prevCamQuat.dot(this.camera.quaternion))) > DAMPING_CONVERGENCE_EPS ||
      this.prevTarget.distanceToSquared(this.orbitControls.target) > DAMPING_CONVERGENCE_EPS ||
      Math.abs(this.prevZoom - this.camera.zoom) > 1e-4

    return this.isDraggingOrbit || moved
  }

  handleResize(): void {
    const width = this.container.clientWidth
    const height = this.container.clientHeight
    if (width <= 0 || height <= 0) return
    const aspect = width / height
    this.perspectiveCamera.aspect = aspect
    this.perspectiveCamera.updateProjectionMatrix()
    this.updateOrthoFrustum(aspect)
    this.renderer.setSize(width, height)
    this.requestRender()
  }

  private updateOrthoFrustum(aspect: number): void {
    const distance = Math.max(
      1,
      this.camera.position.distanceTo(this.orbitControls.target),
    )
    const halfHeight = Math.max(
      1,
      distance * Math.tan(THREE.MathUtils.degToRad(this.perspectiveCamera.fov / 2)),
    )
    this.orthographicCamera.left = -halfHeight * aspect
    this.orthographicCamera.right = halfHeight * aspect
    this.orthographicCamera.top = halfHeight
    this.orthographicCamera.bottom = -halfHeight
    this.orthographicCamera.updateProjectionMatrix()
  }

  setProjectionMode(mode: 'perspective' | 'orthographic'): 'perspective' | 'orthographic' {
    if (this.projectionMode === mode) return mode

    const previous = this.camera
    const next = mode === 'orthographic' ? this.orthographicCamera : this.perspectiveCamera
    next.position.copy(previous.position)
    next.quaternion.copy(previous.quaternion)
    next.up.copy(previous.up)
    next.zoom = 1
    next.lookAt(this.orbitControls.target)
    next.updateMatrixWorld(true)

    this.camera = next
    this.projectionMode = mode
    this.orbitControls.object = next
    this.transformControls.camera = next

    const width = Math.max(1, this.container.clientWidth)
    const height = Math.max(1, this.container.clientHeight)
    const aspect = width / height
    if (next instanceof THREE.PerspectiveCamera) {
      next.aspect = aspect
      next.updateProjectionMatrix()
    } else {
      this.updateOrthoFrustum(aspect)
    }

    this.isUpdatingControls = true
    try {
      this.orbitControls.update()
    } finally {
      this.isUpdatingControls = false
    }
    this.requestRender()
    return mode
  }

  toggleProjectionMode(): 'perspective' | 'orthographic' {
    return this.setProjectionMode(
      this.projectionMode === 'perspective' ? 'orthographic' : 'perspective',
    )
  }

  rebuildBuildChamber(bedSize: Vec3): void {
    while (this.bedGroup.children.length > 0) {
      const child = this.bedGroup.children[0]
      this.bedGroup.remove(child)
      disposeObjectHierarchy(child)
    }

    const { x: bx, y: by, z: bz } = bedSize
    const maxDim = Math.max(bx, by, bz)
    const triadOffset = THREE.MathUtils.clamp(maxDim * 0.06, 10, 14)

    this.keyLightTarget.position.set(bx / 2, by / 2, 0)
    this.keyLightTarget.updateMatrixWorld(true)
    this.keyLight.position.set(
      bx / 2 + maxDim * 0.7,
      by / 2 - maxDim * 0.65,
      maxDim * 1.15,
    )
    this.keyLight.shadow.camera.left = -maxDim * 0.78
    this.keyLight.shadow.camera.right = maxDim * 0.78
    this.keyLight.shadow.camera.top = maxDim * 0.78
    this.keyLight.shadow.camera.bottom = -maxDim * 0.78
    this.keyLight.shadow.camera.near = 1
    this.keyLight.shadow.camera.far = maxDim * 4
    this.keyLight.shadow.camera.updateProjectionMatrix()
    this.rimLight.position.set(
      bx / 2 - maxDim * 1.05,
      by / 2 + maxDim * 1.15,
      maxDim * 0.85,
    )
    this.fillLight.position.set(
      bx / 2 - maxDim * 0.85,
      by / 2 - maxDim * 1.0,
      maxDim * 0.58,
    )

    // Powder bed plate at z = -0.05 (FrontSide culls the plate when inspecting from -Z)
    const plateGeo = new THREE.PlaneGeometry(bx, by)
    const plateMat = new THREE.MeshStandardMaterial({
      color: 0x111419,
      roughness: 0.96,
      metalness: 0.04,
      side: THREE.FrontSide,
    })
    const plate = new THREE.Mesh(plateGeo, plateMat)
    plate.name = 'bed-plate'
    plate.position.set(bx / 2, by / 2, -0.05)
    plate.receiveShadow = true
    this.bedGroup.add(plate)

    // Precision grid: 10 mm minor, 50 mm major, and a crisp bed-center crosshair.
    // From +Z keeps solid dark base + grid; from -Z discards base fill to keep transparent grid lines.
    const gridGeo = new THREE.PlaneGeometry(bx, by)
    const gridMat = new THREE.ShaderMaterial({
      uniforms: {
        uBed: { value: new THREE.Vector2(bx, by) },
        uBase: { value: new THREE.Color(0x181c22) },
        uMinorLine: { value: new THREE.Color(0x657181) },
        uMajorLine: { value: new THREE.Color(0x929eac) },
        uCenterLine: { value: new THREE.Color(0xb4bfcc) },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec2 uBed;
        uniform vec3 uBase;
        uniform vec3 uMinorLine;
        uniform vec3 uMajorLine;
        uniform vec3 uCenterLine;
        varying vec2 vUv;

        float gridLine(float coordinate, float spacing, float halfWidth) {
          float distanceMm = abs(fract(coordinate / spacing + 0.5) - 0.5) * spacing;
          float aa = max(fwidth(coordinate) * 0.9, 0.015);
          return 1.0 - smoothstep(halfWidth, halfWidth + aa, distanceMm);
        }

        float axisLine(float coordinate, float center, float halfWidth) {
          float distanceMm = abs(coordinate - center);
          float aa = max(fwidth(coordinate) * 0.9, 0.015);
          return 1.0 - smoothstep(halfWidth, halfWidth + aa, distanceMm);
        }

        void main() {
          vec2 p = vUv * uBed;
          float minor = max(gridLine(p.x, 10.0, 0.08), gridLine(p.y, 10.0, 0.08));
          float major = max(gridLine(p.x, 50.0, 0.14), gridLine(p.y, 50.0, 0.14));
          float center = max(
            axisLine(p.x, uBed.x * 0.5, 0.24),
            axisLine(p.y, uBed.y * 0.5, 0.24)
          );
          if (!gl_FrontFacing) {
            float lineAlpha = max(max(minor * 0.52, major * 0.78), center * 0.88);
            if (lineAlpha < 0.01) discard;
            vec3 lineColor = mix(uMinorLine, uMajorLine, major);
            lineColor = mix(lineColor, uCenterLine, center);
            gl_FragColor = vec4(lineColor, lineAlpha);
            return;
          }
          vec3 color = mix(uBase, uMinorLine, minor * 0.44);
          color = mix(color, uMajorLine, major * 0.74);
          color = mix(color, uCenterLine, center * 0.88);
          float alpha = max(0.76, max(minor * 0.62, major * 0.84));
          alpha = max(alpha, center * 0.9);
          gl_FragColor = vec4(color, alpha);
        }
      `,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    })
    const grid = new THREE.Mesh(gridGeo, gridMat)
    grid.name = 'bed-grid'
    grid.position.set(bx / 2, by / 2, 0.02)
    grid.renderOrder = 0
    this.bedGroup.add(grid)

    // Build chamber wireframe [0, bx] x [0, by] x [0, bz]
    const boxGeo = new THREE.BoxGeometry(bx, by, bz)
    const edgesGeo = new THREE.EdgesGeometry(boxGeo)
    boxGeo.dispose()
    const chamberWire = new THREE.LineSegments(
      edgesGeo,
      new THREE.LineBasicMaterial({
        color: 0x343d49,
        transparent: true,
        opacity: 0.12,
        depthWrite: false,
      }),
    )
    chamberWire.position.set(bx / 2, by / 2, bz / 2)
    this.bedGroup.add(chamberWire)

    // Base perimeter highlight
    const basePts = [
      new THREE.Vector3(0, 0, 0.045),
      new THREE.Vector3(bx, 0, 0.045),
      new THREE.Vector3(bx, by, 0.045),
      new THREE.Vector3(0, by, 0.045),
    ]
    this.bedGroup.add(
      new THREE.LineLoop(
        new THREE.BufferGeometry().setFromPoints(basePts),
        new THREE.LineBasicMaterial({ color: 0x4c5868, transparent: true, opacity: 0.46 }),
      ),
    )

    // Fine edge ticks every 10 mm, accented every 50 mm, along the front and left edges.
    const minorTickPoints: number[] = []
    const majorTickPoints: number[] = []
    for (let x = 0; x <= bx + 1e-4; x += 10) {
      const cx = Math.min(x, bx)
      const isMajor = Math.round(cx) % 50 === 0
      const length = isMajor ? 5.2 : 2.4
      const points = isMajor ? majorTickPoints : minorTickPoints
      points.push(cx, 0, 0.052, cx, -length, 0.052)
    }
    for (let y = 0; y <= by + 1e-4; y += 10) {
      const cy = Math.min(y, by)
      const isMajor = Math.round(cy) % 50 === 0
      const length = isMajor ? 5.2 : 2.4
      const points = isMajor ? majorTickPoints : minorTickPoints
      points.push(0, cy, 0.052, -length, cy, 0.052)
    }

    const minorTickGeo = new THREE.BufferGeometry()
    minorTickGeo.setAttribute('position', new THREE.Float32BufferAttribute(minorTickPoints, 3))
    this.bedGroup.add(
      new THREE.LineSegments(
        minorTickGeo,
        new THREE.LineBasicMaterial({ color: 0x657181, transparent: true, opacity: 0.38 }),
      ),
    )

    const majorTickGeo = new THREE.BufferGeometry()
    majorTickGeo.setAttribute('position', new THREE.Float32BufferAttribute(majorTickPoints, 3))
    this.bedGroup.add(
      new THREE.LineSegments(
        majorTickGeo,
        new THREE.LineBasicMaterial({ color: 0x98a4b3, transparent: true, opacity: 0.72 }),
      ),
    )

    // Perspective scale numbers lie flat on the bed plane instead of billboarding.
    const scaleLabelHeight = THREE.MathUtils.clamp(maxDim * 0.028, 4.2, 7)
    const scaleLabelOffset = 5.2 + scaleLabelHeight * 0.72 + 1.2
    const addScaleLabels = (
      lengthMm: number,
      axis: 'x' | 'y',
    ) => {
      const step = chooseScaleLabelStep(lengthMm)
      for (let value = step; value < lengthMm - 1e-4; value += step) {
        const label = createFlatLabelMesh(
          String(Math.round(value)),
          '#8793a2',
          scaleLabelHeight,
          { opacity: 0.9 },
        )
        if (axis === 'x') {
          label.position.set(value, -scaleLabelOffset, 0.03)
        } else {
          label.position.set(-scaleLabelOffset, value, 0.03)
          label.rotation.z = Math.PI / 2
        }
        this.bedGroup.add(label)
      }
    }
    addScaleLabels(bx, 'x')
    addScaleLabels(by, 'y')

    // Offset origin triad outside the front-left corner, with sharp arrowheads.
    const triadOrigin = new THREE.Vector3(-triadOffset, -triadOffset, 0.06)
    const triadLen = THREE.MathUtils.clamp(Math.min(bx, by, bz) * 0.22, 20, 40)
    const arrowHeadLength = THREE.MathUtils.clamp(triadLen * 0.26, 4.6, 7.6)
    const arrowHeadRadius = arrowHeadLength * 0.34
    const addAxis = (
      direction: THREE.Vector3,
      color: number,
      coneRotation: THREE.Euler,
    ) => {
      const end = triadOrigin.clone().addScaledVector(direction, triadLen)
      const lineEnd = end.clone().addScaledVector(direction, -arrowHeadLength * 0.82)
      const lineGeo = new THREE.BufferGeometry().setFromPoints([triadOrigin, lineEnd])
      this.bedGroup.add(
        new THREE.Line(
          lineGeo,
          new THREE.LineBasicMaterial({
            color,
            transparent: true,
            opacity: 0.92,
            depthWrite: false,
          }),
        ),
      )
      const cone = new THREE.Mesh(
        new THREE.ConeGeometry(arrowHeadRadius, arrowHeadLength, 14),
        new THREE.MeshStandardMaterial({
          color,
          metalness: 0.18,
          roughness: 0.6,
        }),
      )
      cone.position.copy(end).addScaledVector(direction, -arrowHeadLength * 0.5)
      cone.rotation.copy(coneRotation)
      cone.renderOrder = 2
      this.bedGroup.add(cone)
    }
    addAxis(
      new THREE.Vector3(1, 0, 0),
      0xb6c0cc,
      new THREE.Euler(0, 0, -Math.PI / 2),
    )
    addAxis(
      new THREE.Vector3(0, 1, 0),
      0xa3afbd,
      new THREE.Euler(0, 0, 0),
    )
    addAxis(
      new THREE.Vector3(0, 0, 1),
      0xd5dce5,
      new THREE.Euler(Math.PI / 2, 0, 0),
    )

    // Axis tags use billboarded THREE.Sprite so X/Y/Z always face perspective & ortho cameras upright.
    const axisLabelHeight = THREE.MathUtils.clamp(triadLen * 0.3, 6.5, 11)
    const axisLabelGap = axisLabelHeight * 0.75
    const addAxisLabel = (text: string, color: string, position: THREE.Vector3) => {
      const sprite = createAxisLabelSprite(text, color, axisLabelHeight)
      sprite.position.copy(position)
      this.bedGroup.add(sprite)
    }
    addAxisLabel(
      'X',
      '#b6c0cc',
      new THREE.Vector3(
        triadOrigin.x + triadLen + axisLabelGap,
        triadOrigin.y,
        triadOrigin.z,
      ),
    )
    addAxisLabel(
      'Y',
      '#a3afbd',
      new THREE.Vector3(
        triadOrigin.x,
        triadOrigin.y + triadLen + axisLabelGap,
        triadOrigin.z,
      ),
    )
    addAxisLabel(
      'Z',
      '#d5dce5',
      new THREE.Vector3(
        triadOrigin.x,
        triadOrigin.y,
        triadOrigin.z + triadLen + axisLabelGap,
      ),
    )
    const dimensions = `${formatDimensionValue(bx)} × ${formatDimensionValue(by)} × ${formatDimensionValue(bz)} mm`
    const dimensionHeight = THREE.MathUtils.clamp(maxDim * 0.03, 4.8, 7.2)
    const dimensionLabel = createFlatLabelMesh(
      dimensions,
      '#7f8b99',
      dimensionHeight,
      { opacity: 0.9 },
    )
    dimensionLabel.position.set(
      Math.max(46, bx * 0.3),
      -(triadOffset + dimensionHeight * 1.45 + 4.5),
      0.03,
    )
    this.bedGroup.add(dimensionLabel)

    this.requestRender()
  }

  /**
   * Fits the whole bed plate (plus the offset triad / dimension caption margin and most of
   * the chamber height) into the perspective frustum, recentering the orbit target so the
   * default isometric view shows the complete build plate instead of cropping its near corner.
   */
  private computeIsoFit(
    target: THREE.Vector3,
    direction: THREE.Vector3,
    aspect: number,
    bedSize: Vec3,
  ): { distance: number; target: THREE.Vector3 } {
    const { x: bx, y: by, z: bz } = bedSize
    const maxDim = Math.max(bx, by, bz)
    const margin = THREE.MathUtils.clamp(maxDim * 0.07, 10, 22)
    const zTop = bz * 0.85
    const tanV = Math.tan(THREE.MathUtils.degToRad(this.perspectiveCamera.fov / 2))
    const tanH = tanV * aspect
    const viewDir = direction.clone().negate()
    const right = new THREE.Vector3().crossVectors(viewDir, new THREE.Vector3(0, 0, 1)).normalize()
    const up = new THREE.Vector3().crossVectors(right, viewDir).normalize()
    const fill = 0.96

    const corners: THREE.Vector3[] = []
    for (const x of [-margin, bx + margin]) {
      for (const y of [-margin, by + margin]) {
        for (const z of [0, zTop]) {
          corners.push(new THREE.Vector3(x, y, z))
        }
      }
    }

    const fitted = target.clone()
    const offset = new THREE.Vector3()
    const requiredDistance = () => {
      let required = maxDim * 0.6
      for (const corner of corners) {
        offset.copy(corner).sub(fitted)
        const toward = offset.dot(direction)
        const lateralX = Math.abs(offset.dot(right))
        const lateralY = Math.abs(offset.dot(up))
        required = Math.max(
          required,
          toward + lateralX / (tanH * fill),
          toward + lateralY / (tanV * fill),
        )
      }
      return required
    }

    let distance = requiredDistance()
    for (let iteration = 0; iteration < 6; iteration += 1) {
      let minX = Infinity
      let maxX = -Infinity
      let minY = Infinity
      let maxY = -Infinity
      for (const corner of corners) {
        offset.copy(corner).sub(fitted)
        const depth = Math.max(1e-3, distance - offset.dot(direction))
        const ndcX = offset.dot(right) / (depth * tanH)
        const ndcY = offset.dot(up) / (depth * tanV)
        minX = Math.min(minX, ndcX)
        maxX = Math.max(maxX, ndcX)
        minY = Math.min(minY, ndcY)
        maxY = Math.max(maxY, ndcY)
      }
      fitted.addScaledVector(right, ((minX + maxX) / 2) * distance * tanH)
      fitted.addScaledVector(up, ((minY + maxY) / 2) * distance * tanV)
      distance = requiredDistance()
    }

    return { distance, target: fitted }
  }

  setCameraView(preset: CameraViewPreset, bedSize: Vec3): void {
    const { x: bx, y: by, z: bz } = bedSize
    const cx = bx / 2
    const cy = by / 2
    const cz = bz * 0.35
    const maxDim = Math.max(bx, by, bz)
    const dist = maxDim * 1.45

    const width = Math.max(1, this.container.clientWidth)
    const height = Math.max(1, this.container.clientHeight)
    const aspect = width / height

    this.camera.up.set(0, 0, 1)

    if (preset === 'iso') {
      const direction = ISO_CAMERA_OFFSET.clone().normalize()
      const fitted = this.computeIsoFit(new THREE.Vector3(cx, cy, cz), direction, aspect, bedSize)
      this.orbitControls.target.copy(fitted.target)
      this.camera.position.copy(fitted.target).addScaledVector(direction, fitted.distance)
    } else if (preset === 'top') {
      this.orbitControls.target.set(cx, cy, 0)
      this.camera.position.set(cx, cy - 0.01, Math.max(bx, by) * 1.45)
    } else if (preset === 'front') {
      this.orbitControls.target.set(cx, cy, bz / 2)
      this.camera.position.set(cx, cy - dist, bz / 2)
    } else if (preset === 'right') {
      this.orbitControls.target.set(cx, cy, bz / 2)
      this.camera.position.set(cx + dist, cy, bz / 2)
    }

    this.perspectiveCamera.aspect = aspect
    this.perspectiveCamera.updateProjectionMatrix()
    this.camera.zoom = 1
    if (this.camera instanceof THREE.PerspectiveCamera) {
      this.camera.aspect = aspect
      this.camera.updateProjectionMatrix()
    } else {
      this.updateOrthoFrustum(aspect)
    }

    this.camera.lookAt(this.orbitControls.target)
    this.isUpdatingControls = true
    try {
      this.orbitControls.update()
    } finally {
      this.isUpdatingControls = false
    }
    this.requestRender()
  }

  dispose(): void {
    this.renderLoop.cancelPending()
    this.resizeObserver.disconnect()
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange)
    }
    this.orbitControls.removeEventListener('start', this.onOrbitStart)
    this.orbitControls.removeEventListener('change', this.onOrbitChange)
    this.orbitControls.removeEventListener('end', this.onOrbitEnd)
    this.transformControls.removeEventListener('axis-changed', this.onTransformAxisChanged)
    this.transformControls.removeEventListener('change', this.onTransformChange)
    this.transformControls.removeEventListener('dragging-changed', this.onTransformChange)
    this.transformControls.removeEventListener('objectChange', this.onTransformChange)

    const dom = this.renderer.domElement
    dom.removeEventListener('contextmenu', this.onContextMenu)
    dom.removeEventListener('mousedown', this.onMiddleMouseDown)
    dom.removeEventListener('pointerdown', this.onMiddleMouseDown)
    dom.removeEventListener('pointercancel', this.onPointerCancelCapture, true)
    this.transformControls.dispose()
    this.orbitControls.dispose()
    while (this.bedGroup.children.length > 0) {
      const child = this.bedGroup.children[0]
      this.bedGroup.remove(child)
      disposeObjectHierarchy(child)
    }
    this.renderer.dispose()
    if (dom.parentElement === this.container) {
      this.container.removeChild(dom)
    }
  }
}

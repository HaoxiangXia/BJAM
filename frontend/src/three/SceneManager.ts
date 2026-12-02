import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js'
import type { CameraViewPreset, Vec3 } from '../types/slicer'

// Enforce global Z-Up coordinate system before instantiating cameras or scenes (brief-v2.md §1)
THREE.Object3D.DEFAULT_UP.set(0, 0, 1)

const DAMPING_CONVERGENCE_EPS = 1e-4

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
    if (mesh.geometry) {
      mesh.geometry.dispose()
    }
    const mat = mesh.material
    if (Array.isArray(mat)) {
      for (const m of mat) m.dispose()
    } else if (mat) {
      mat.dispose()
    }
  })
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

export class SceneManager {
  readonly scene: THREE.Scene
  readonly camera: THREE.PerspectiveCamera
  readonly renderer: THREE.WebGLRenderer
  readonly orbitControls: OrbitControls
  readonly transformControls: TransformControls
  readonly bedGroup: THREE.Group

  private readonly container: HTMLElement
  private readonly resizeObserver: ResizeObserver
  private readonly renderLoop: OnDemandRenderLoop
  private readonly prevCamPos = new THREE.Vector3()
  private readonly prevCamQuat = new THREE.Quaternion()
  private readonly prevTarget = new THREE.Vector3()

  private isDraggingOrbit = false
  private isUpdatingControls = false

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
    this.scene.background = new THREE.Color(0x0c0e12)

    const width = Math.max(1, container.clientWidth)
    const height = Math.max(1, container.clientHeight)
    this.camera = new THREE.PerspectiveCamera(40, width / height, 0.5, 10000)
    this.camera.up.set(0, 0, 1)

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
    })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    this.renderer.setSize(width, height)
    this.renderer.localClippingEnabled = true
    container.appendChild(this.renderer.domElement)

    // Industrial multi-angle CAD lighting so surfaces & edges read clearly from every preset view
    const ambientLight = new THREE.AmbientLight(0xffffff, 0.35)
    this.scene.add(ambientLight)

    const hemiLight = new THREE.HemisphereLight(0xe6effa, 0x3a4352, 1.1)
    this.scene.add(hemiLight)

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.55)
    keyLight.position.set(240, -180, 360)
    this.scene.add(keyLight)

    const rimLight = new THREE.DirectionalLight(0x8ecae6, 0.85)
    rimLight.position.set(-220, 260, 180)
    this.scene.add(rimLight)

    const fillLight = new THREE.DirectionalLight(0xd0ddec, 0.55)
    fillLight.position.set(-180, -220, 120)
    this.scene.add(fillLight)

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
      this.prevTarget.distanceToSquared(this.orbitControls.target) > DAMPING_CONVERGENCE_EPS

    return this.isDraggingOrbit || moved
  }

  handleResize(): void {
    const width = this.container.clientWidth
    const height = this.container.clientHeight
    if (width <= 0 || height <= 0) return
    this.camera.aspect = width / height
    this.camera.updateProjectionMatrix()
    this.renderer.setSize(width, height)
    this.requestRender()
  }

  rebuildBuildChamber(bedSize: Vec3): void {
    while (this.bedGroup.children.length > 0) {
      const child = this.bedGroup.children[0]
      this.bedGroup.remove(child)
      disposeObjectHierarchy(child)
    }

    const { x: bx, y: by, z: bz } = bedSize

    // Powder bed plate at z = -0.05
    const plateGeo = new THREE.PlaneGeometry(bx, by)
    const plateMat = new THREE.MeshStandardMaterial({
      color: 0x141820,
      roughness: 0.9,
      metalness: 0.1,
      side: THREE.DoubleSide,
    })
    const plate = new THREE.Mesh(plateGeo, plateMat)
    plate.position.set(bx / 2, by / 2, -0.05)
    this.bedGroup.add(plate)

    // 10 mm minor & 50 mm major grid lines on z = 0.02
    const minorPoints: number[] = []
    const majorPoints: number[] = []
    for (let x = 0; x <= bx + 1e-4; x += 10) {
      const cx = Math.min(x, bx)
      const target = Math.round(x) % 50 === 0 ? majorPoints : minorPoints
      target.push(cx, 0, 0.02, cx, by, 0.02)
    }
    for (let y = 0; y <= by + 1e-4; y += 10) {
      const cy = Math.min(y, by)
      const target = Math.round(y) % 50 === 0 ? majorPoints : minorPoints
      target.push(0, cy, 0.02, bx, cy, 0.02)
    }

    if (minorPoints.length > 0) {
      const minorGeo = new THREE.BufferGeometry()
      minorGeo.setAttribute('position', new THREE.Float32BufferAttribute(minorPoints, 3))
      this.bedGroup.add(
        new THREE.LineSegments(
          minorGeo,
          new THREE.LineBasicMaterial({ color: 0x222934, transparent: true, opacity: 0.85 }),
        ),
      )
    }

    if (majorPoints.length > 0) {
      const majorGeo = new THREE.BufferGeometry()
      majorGeo.setAttribute('position', new THREE.Float32BufferAttribute(majorPoints, 3))
      this.bedGroup.add(
        new THREE.LineSegments(
          majorGeo,
          new THREE.LineBasicMaterial({ color: 0x344050, transparent: true, opacity: 0.95 }),
        ),
      )
    }

    // Build chamber wireframe [0, bx] x [0, by] x [0, bz]
    const boxGeo = new THREE.BoxGeometry(bx, by, bz)
    const edgesGeo = new THREE.EdgesGeometry(boxGeo)
    boxGeo.dispose()
    const chamberWire = new THREE.LineSegments(
      edgesGeo,
      new THREE.LineBasicMaterial({ color: 0x45566c, transparent: true, opacity: 0.85 }),
    )
    chamberWire.position.set(bx / 2, by / 2, bz / 2)
    this.bedGroup.add(chamberWire)

    // Base perimeter highlight
    const basePts = [
      new THREE.Vector3(0, 0, 0.05),
      new THREE.Vector3(bx, 0, 0.05),
      new THREE.Vector3(bx, by, 0.05),
      new THREE.Vector3(0, by, 0.05),
    ]
    this.bedGroup.add(
      new THREE.LineLoop(
        new THREE.BufferGeometry().setFromPoints(basePts),
        new THREE.LineBasicMaterial({ color: 0x5c728f }),
      ),
    )

    // Origin triad at (0, 0, 0)
    const triadLen = Math.max(18, Math.min(45, Math.min(bx, by, bz) * 0.2))
    const addAxisLine = (end: [number, number, number], color: number) => {
      const g = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(0, 0, 0.08),
        new THREE.Vector3(end[0], end[1], end[2]),
      ])
      this.bedGroup.add(new THREE.Line(g, new THREE.LineBasicMaterial({ color })))
    }
    addAxisLine([triadLen, 0, 0.08], 0xfa5252)
    addAxisLine([0, triadLen, 0.08], 0x40c057)
    addAxisLine([0, 0, triadLen], 0x339af0)

    this.requestRender()
  }

  setCameraView(preset: CameraViewPreset, bedSize: Vec3): void {
    const { x: bx, y: by, z: bz } = bedSize
    const cx = bx / 2
    const cy = by / 2
    const cz = bz * 0.35
    const maxDim = Math.max(bx, by, bz)
    const dist = maxDim * 1.45

    this.camera.up.set(0, 0, 1)

    if (preset === 'iso') {
      this.orbitControls.target.set(cx, cy, cz)
      this.camera.position.set(cx + maxDim * 0.95, cy - maxDim * 1.05, cz + maxDim * 0.85)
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

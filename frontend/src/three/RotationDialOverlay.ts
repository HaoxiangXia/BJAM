import * as THREE from 'three'
import type { BoundsMM } from '../types/slicer'
import { readSelectionColors } from './SelectionOverlay'

export type RotateAxisName = 'X' | 'Y' | 'Z'

export interface RotatePlaneBasis {
  normal: THREE.Vector3
  u: THREE.Vector3
  v: THREE.Vector3
}

export interface DialRadii {
  outerRadius: number
  innerRadius: number
}

export interface RotationDialState {
  enabled: boolean
  axis: RotateAxisName
  center: THREE.Vector3
  bounds: BoundsMM
  fixedRadii?: DialRadii
  dragging: boolean
  startAngleRad: number
  deltaDeg: number
  snapped: boolean
  hovered?: boolean
}

const DEFAULT_TICK_HEX = 0x8b96a5
const DIAL_SEGMENTS = 72
const LABEL_ANGLES_DEG = [0, 45, 90, 180, -90] as const

/**
 * Right-handed orthonormal basis (u, v, normal) for each rotation plane.
 * For Z-up: 0° faces front (-Y), +90° faces right (+X), 180° faces back (+Y), -90° faces left (-X).
 */
export function getRotatePlaneBasis(axis: RotateAxisName): RotatePlaneBasis {
  if (axis === 'X') {
    return {
      normal: new THREE.Vector3(1, 0, 0),
      u: new THREE.Vector3(0, 0, 1),
      v: new THREE.Vector3(0, -1, 0),
    }
  }
  if (axis === 'Y') {
    return {
      normal: new THREE.Vector3(0, 1, 0),
      u: new THREE.Vector3(1, 0, 0),
      v: new THREE.Vector3(0, 0, -1),
    }
  }
  return {
    normal: new THREE.Vector3(0, 0, 1),
    u: new THREE.Vector3(0, -1, 0),
    v: new THREE.Vector3(1, 0, 0),
  }
}

export function computeDialRadii(
  bounds: BoundsMM,
  axis: RotateAxisName,
): DialRadii {
  const [sx, sy, sz] = bounds.size
  let spanU = sx
  let spanV = sy
  if (axis === 'X') {
    spanU = sz
    spanV = sy
  } else if (axis === 'Y') {
    spanU = sx
    spanV = sz
  } else {
    spanU = sy
    spanV = sx
  }
  const halfExtent = 0.5 * Math.hypot(Math.max(0, spanU), Math.max(0, spanV))
  const outerRadius = Math.max(26, halfExtent * 1.18 + 10)
  return {
    outerRadius,
    innerRadius: outerRadius * 0.78,
  }
}

/**
 * Computes a rotation-invariant dial radius from local raw extents, scale, and shrinkage
 * so rotating a part never makes the dial breathe in and out with its world AABB.
 */
export function computeInvariantDialRadii(
  rawExtentsMm: [number, number, number],
  scale: { x: number; y: number; z: number },
  shrinkage: { x: number; y: number; z: number },
): DialRadii {
  const ex = Math.max(0, rawExtentsMm[0] * scale.x * shrinkage.x)
  const ey = Math.max(0, rawExtentsMm[1] * scale.y * shrinkage.y)
  const ez = Math.max(0, rawExtentsMm[2] * scale.z * shrinkage.z)
  const halfDiag = 0.5 * Math.hypot(ex, ey, ez)
  const outerRadius = Math.max(26, halfDiag * 1.12 + 8)
  return {
    outerRadius,
    innerRadius: outerRadius * 0.78,
  }
}

export function isPointerInDialSnapZone(
  radiusMm: number,
  _innerRadius: number,
  outerRadius: number,
): boolean {
  return radiusMm <= outerRadius * 1.12
}

export function computeSnappedOrFreeAngleDeg(rawDeltaDeg: number, inSnapZone: boolean): number {
  if (!Number.isFinite(rawDeltaDeg)) return 0
  if (inSnapZone) {
    const snapped = Math.round(rawDeltaDeg / 5) * 5
    return Object.is(snapped, -0) ? 0 : snapped
  }
  const rounded = Math.round(rawDeltaDeg * 10) / 10
  return Object.is(rounded, -0) ? 0 : rounded
}

export function formatRotateReadout(
  axis: RotateAxisName,
  deltaDeg: number,
  snapped: boolean,
): string {
  const normalized = Object.is(deltaDeg, -0) ? 0 : deltaDeg
  const sign = normalized > 0 ? '+' : ''
  if (snapped) {
    return `${axis}: ${sign}${Math.round(normalized)}° | 5° 吸附`
  }
  return `${axis}: ${sign}${normalized.toFixed(1)}° | 自由旋转`
}

function createDialLabelSprite(text: string, colorHex: number, worldHeight: number): THREE.Sprite | null {
  if (typeof document === 'undefined') return null
  const canvas = document.createElement('canvas')
  if (!canvas || typeof canvas.getContext !== 'function') return null
  const ctx = canvas.getContext('2d')
  if (!ctx) return null

  const fontSize = 28
  const font = `600 ${fontSize}px "JetBrains Mono", "Inter", sans-serif`
  ctx.font = font
  const measured = ctx.measureText(text)
  const padX = 10
  const padY = 8
  const width = Math.max(24, Math.ceil(measured.width + padX * 2))
  const height = fontSize + padY * 2

  canvas.width = width
  canvas.height = height
  ctx.font = font
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = `#${colorHex.toString(16).padStart(6, '0')}`
  ctx.fillText(text, width / 2, height / 2)

  const texture = new THREE.CanvasTexture(canvas)
  texture.minFilter = THREE.LinearFilter
  texture.magFilter = THREE.LinearFilter
  texture.generateMipmaps = false

  const mat = new THREE.SpriteMaterial({
    map: texture,
    transparent: true,
    opacity: 0.85,
    depthWrite: false,
    depthTest: true,
    toneMapped: false,
  })
  const sprite = new THREE.Sprite(mat)
  sprite.scale.set(worldHeight * (width / height), worldHeight, 1)
  sprite.renderOrder = 5
  sprite.raycast = () => {}
  return sprite
}

function disposeGroupContents(group: THREE.Group): void {
  while (group.children.length > 0) {
    const child = group.children[0]
    if ((child as THREE.Sprite).isSprite) {
      const mat = (child as THREE.Sprite).material
      mat.map?.dispose()
      mat.dispose()
    } else {
      const withGeo = child as { geometry?: THREE.BufferGeometry }
      withGeo.geometry?.dispose()
    }
    group.remove(child)
  }
}

/**
 * Single-plane 5° stepped rotation dial with dual-zone snap/free visual feedback.
 * Renders only on the active rotation axis plane to prevent three-axis overlap,
 * and disposes all auxiliary geometry/textures immediately on exit from rotate mode.
 */
export class RotationDialOverlay {
  readonly group = new THREE.Group()
  readonly staticGroup = new THREE.Group()
  readonly sweepGroup = new THREE.Group()

  private readonly outerRingMat: THREE.LineBasicMaterial
  private readonly innerRingMat: THREE.LineBasicMaterial
  private readonly ringBandFillMat: THREE.MeshBasicMaterial
  private readonly tickMinorMat: THREE.LineBasicMaterial
  private readonly tickMediumMat: THREE.LineBasicMaterial
  private readonly tickMajorMat: THREE.LineBasicMaterial
  private readonly sweepArcMat: THREE.LineBasicMaterial
  private readonly sweepFillMat: THREE.MeshBasicMaterial
  private readonly dotMat: THREE.MeshBasicMaterial

  private readonly accentHex: number
  private builtAxis: RotateAxisName | null = null
  private builtOuterRadius = 0
  private handleWorldPos: THREE.Vector3 | null = null

  constructor(scene: THREE.Scene) {
    this.group.name = 'rotation-dial-overlay'
    this.group.visible = false
    this.group.add(this.staticGroup)
    this.group.add(this.sweepGroup)

    const { accent } = readSelectionColors()
    this.accentHex = accent

    this.outerRingMat = new THREE.LineBasicMaterial({
      color: DEFAULT_TICK_HEX,
      transparent: true,
      opacity: 0.36,
      depthWrite: false,
    })
    this.innerRingMat = new THREE.LineBasicMaterial({
      color: DEFAULT_TICK_HEX,
      transparent: true,
      opacity: 0.24,
      depthWrite: false,
    })
    this.ringBandFillMat = new THREE.MeshBasicMaterial({
      color: DEFAULT_TICK_HEX,
      transparent: true,
      opacity: 0.045,
      depthWrite: false,
      side: THREE.DoubleSide,
    })
    this.tickMinorMat = new THREE.LineBasicMaterial({
      color: DEFAULT_TICK_HEX,
      transparent: true,
      opacity: 0.35,
      depthWrite: false,
    })
    this.tickMediumMat = new THREE.LineBasicMaterial({
      color: DEFAULT_TICK_HEX,
      transparent: true,
      opacity: 0.55,
      depthWrite: false,
    })
    this.tickMajorMat = new THREE.LineBasicMaterial({
      color: DEFAULT_TICK_HEX,
      transparent: true,
      opacity: 0.85,
      depthWrite: false,
    })
    this.sweepArcMat = new THREE.LineBasicMaterial({
      color: accent,
      transparent: true,
      opacity: 0.95,
      depthWrite: false,
    })
    this.sweepFillMat = new THREE.MeshBasicMaterial({
      color: accent,
      transparent: true,
      opacity: 0.14,
      depthWrite: false,
      side: THREE.DoubleSide,
    })
    this.dotMat = new THREE.MeshBasicMaterial({
      color: accent,
      depthWrite: false,
      side: THREE.DoubleSide,
    })

    scene.add(this.group)
  }

  getHandleWorldPosition(): THREE.Vector3 | null {
    return this.handleWorldPos ? this.handleWorldPos.clone() : null
  }

  private buildRingLoop(radius: number, u: THREE.Vector3, v: THREE.Vector3, mat: THREE.LineBasicMaterial): THREE.LineLoop {
    const pts: number[] = []
    for (let i = 0; i < DIAL_SEGMENTS; i++) {
      const a = (i / DIAL_SEGMENTS) * Math.PI * 2
      const ca = Math.cos(a) * radius
      const sa = Math.sin(a) * radius
      pts.push(u.x * ca + v.x * sa, u.y * ca + v.y * sa, u.z * ca + v.z * sa)
    }
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3))
    const loop = new THREE.LineLoop(geo, mat)
    loop.renderOrder = 3
    loop.raycast = () => {}
    return loop
  }

  private rebuildStaticDial(axis: RotateAxisName, outerRadius: number, innerRadius: number): void {
    disposeGroupContents(this.staticGroup)
    const { normal, u, v } = getRotatePlaneBasis(axis)

    // Subtle interactive ring band fill so the draggable 5° dial zone reads clearly
    const bandGeo = new THREE.RingGeometry(innerRadius, outerRadius, DIAL_SEGMENTS)
    const bandMesh = new THREE.Mesh(bandGeo, this.ringBandFillMat)
    bandMesh.name = 'dial-ring-band'
    bandMesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), normal)
    bandMesh.renderOrder = 1
    bandMesh.raycast = () => {}
    this.staticGroup.add(bandMesh)

    // Outer & inner dial rings
    this.staticGroup.add(this.buildRingLoop(outerRadius, u, v, this.outerRingMat))
    this.staticGroup.add(this.buildRingLoop(innerRadius, u, v, this.innerRingMat))

    // Graduated radial ticks: 5° short, 15° medium, 45°/90° long
    const minorPos: number[] = []
    const mediumPos: number[] = []
    const majorPos: number[] = []

    for (let deg = 0; deg < 360; deg += 5) {
      const rad = THREE.MathUtils.degToRad(deg)
      const dx = u.x * Math.cos(rad) + v.x * Math.sin(rad)
      const dy = u.y * Math.cos(rad) + v.y * Math.sin(rad)
      const dz = u.z * Math.cos(rad) + v.z * Math.sin(rad)

      let r0 = outerRadius * 0.93
      let target = minorPos
      if (deg % 45 === 0) {
        r0 = outerRadius * 0.80
        target = majorPos
      } else if (deg % 15 === 0) {
        r0 = outerRadius * 0.87
        target = mediumPos
      }

      target.push(dx * r0, dy * r0, dz * r0, dx * outerRadius, dy * outerRadius, dz * outerRadius)
    }

    const addTickGroup = (positions: number[], mat: THREE.LineBasicMaterial, name: string) => {
      if (positions.length === 0) return
      const geo = new THREE.BufferGeometry()
      geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
      const lines = new THREE.LineSegments(geo, mat)
      lines.name = name
      lines.renderOrder = 3
      lines.raycast = () => {}
      this.staticGroup.add(lines)
    }
    addTickGroup(minorPos, this.tickMinorMat, 'dial-ticks-5')
    addTickGroup(mediumPos, this.tickMediumMat, 'dial-ticks-15')
    addTickGroup(majorPos, this.tickMajorMat, 'dial-ticks-45')

    // Cardinal & 45° angle labels
    const labelRadius = outerRadius * 1.13
    const labelHeight = Math.max(3.6, outerRadius * 0.1)
    for (const deg of LABEL_ANGLES_DEG) {
      const sprite = createDialLabelSprite(`${deg}°`, DEFAULT_TICK_HEX, labelHeight)
      if (!sprite) continue
      const rad = THREE.MathUtils.degToRad(deg)
      sprite.position.set(
        (u.x * Math.cos(rad) + v.x * Math.sin(rad)) * labelRadius,
        (u.y * Math.cos(rad) + v.y * Math.sin(rad)) * labelRadius,
        (u.z * Math.cos(rad) + v.z * Math.sin(rad)) * labelRadius,
      )
      this.staticGroup.add(sprite)
    }

    this.builtAxis = axis
    this.builtOuterRadius = outerRadius
  }

  private rebuildSweep(
    axis: RotateAxisName,
    outerRadius: number,
    startAngleRad: number,
    deltaDeg: number,
    planeCenter: THREE.Vector3,
  ): void {
    disposeGroupContents(this.sweepGroup)
    const { u, v, normal } = getRotatePlaneBasis(axis)
    const deltaRad = THREE.MathUtils.degToRad(deltaDeg)
    const endAngleRad = startAngleRad + deltaRad

    const pointAt = (angle: number, r: number): [number, number, number] => [
      (u.x * Math.cos(angle) + v.x * Math.sin(angle)) * r,
      (u.y * Math.cos(angle) + v.y * Math.sin(angle)) * r,
      (u.z * Math.cos(angle) + v.z * Math.sin(angle)) * r,
    ]

    // Arc segments clamped to a full circle visually while keeping end dot at actual angle
    const clampedRad = Math.max(-Math.PI * 2, Math.min(Math.PI * 2, deltaRad))
    const steps = Math.max(2, Math.ceil(Math.abs(clampedRad) / THREE.MathUtils.degToRad(4)))

    if (Math.abs(clampedRad) > 1e-4) {
      // Sector fill
      const fillVerts: number[] = []
      const fillIndices: number[] = []
      fillVerts.push(0, 0, 0)
      for (let i = 0; i <= steps; i++) {
        const a = startAngleRad + (i / steps) * clampedRad
        const [x, y, z] = pointAt(a, outerRadius)
        fillVerts.push(x, y, z)
      }
      for (let i = 1; i <= steps; i++) {
        fillIndices.push(0, i, i + 1)
      }
      const fillGeo = new THREE.BufferGeometry()
      fillGeo.setAttribute('position', new THREE.Float32BufferAttribute(fillVerts, 3))
      fillGeo.setIndex(fillIndices)
      const fillMesh = new THREE.Mesh(fillGeo, this.sweepFillMat)
      fillMesh.name = 'dial-sweep-fill'
      fillMesh.renderOrder = 2
      fillMesh.raycast = () => {}
      this.sweepGroup.add(fillMesh)

      // Outer arc + start/end radial lines
      const arcPts: number[] = []
      for (let i = 0; i <= steps; i++) {
        const a = startAngleRad + (i / steps) * clampedRad
        arcPts.push(...pointAt(a, outerRadius))
      }
      const arcGeo = new THREE.BufferGeometry()
      arcGeo.setAttribute('position', new THREE.Float32BufferAttribute(arcPts, 3))
      const arcLine = new THREE.Line(arcGeo, this.sweepArcMat)
      arcLine.name = 'dial-sweep-arc'
      arcLine.renderOrder = 4
      arcLine.raycast = () => {}
      this.sweepGroup.add(arcLine)
    }

    const [sx, sy, sz] = pointAt(startAngleRad, outerRadius)
    const [ex, ey, ez] = pointAt(endAngleRad, outerRadius)
    const rayGeo = new THREE.BufferGeometry()
    rayGeo.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([0, 0, 0, sx, sy, sz, 0, 0, 0, ex, ey, ez], 3),
    )
    const rayLines = new THREE.LineSegments(rayGeo, this.sweepArcMat)
    rayLines.name = 'dial-sweep-rays'
    rayLines.renderOrder = 4
    rayLines.raycast = () => {}
    this.sweepGroup.add(rayLines)

    // Snap / handle indicator dot on outer ring
    const dotRadius = Math.max(1.2, outerRadius * 0.032)
    const dotGeo = new THREE.CircleGeometry(dotRadius, 16)
    const dotMesh = new THREE.Mesh(dotGeo, this.dotMat)
    dotMesh.name = 'dial-handle-dot'
    dotMesh.position.set(ex, ey, ez)
    dotMesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), normal)
    dotMesh.renderOrder = 5
    dotMesh.raycast = () => {}
    this.sweepGroup.add(dotMesh)

    this.handleWorldPos = new THREE.Vector3(
      planeCenter.x + ex,
      planeCenter.y + ey,
      planeCenter.z + ez,
    )
  }

  update(state: RotationDialState): void {
    if (!state.enabled) {
      this.group.visible = false
      this.handleWorldPos = null
      this.builtAxis = null
      this.builtOuterRadius = 0
      disposeGroupContents(this.sweepGroup)
      disposeGroupContents(this.staticGroup)
      return
    }

    const { outerRadius, innerRadius } =
      state.fixedRadii ?? computeDialRadii(state.bounds, state.axis)
    const planeCenter = state.center.clone()
    if (state.axis === 'Z') {
      planeCenter.z = Math.max(0.06, state.bounds.min[2] + 0.06)
    }

    this.group.visible = true
    this.group.position.copy(planeCenter)

    const hoveredOrDragging = Boolean(state.hovered || state.dragging)
    this.outerRingMat.color.setHex(hoveredOrDragging ? this.accentHex : DEFAULT_TICK_HEX)
    this.outerRingMat.opacity = hoveredOrDragging ? 0.78 : 0.36
    this.ringBandFillMat.color.setHex(hoveredOrDragging ? this.accentHex : DEFAULT_TICK_HEX)
    this.ringBandFillMat.opacity = hoveredOrDragging ? 0.08 : 0.045

    if (
      this.builtAxis !== state.axis ||
      Math.abs(this.builtOuterRadius - outerRadius) > 0.5
    ) {
      this.rebuildStaticDial(state.axis, outerRadius, innerRadius)
    }

    if (state.dragging) {
      this.rebuildSweep(state.axis, outerRadius, state.startAngleRad, state.deltaDeg, planeCenter)
    } else {
      disposeGroupContents(this.sweepGroup)
      this.handleWorldPos = null
    }
  }

  dispose(): void {
    disposeGroupContents(this.sweepGroup)
    disposeGroupContents(this.staticGroup)
    this.outerRingMat.dispose()
    this.innerRingMat.dispose()
    this.ringBandFillMat.dispose()
    this.tickMinorMat.dispose()
    this.tickMediumMat.dispose()
    this.tickMajorMat.dispose()
    this.sweepArcMat.dispose()
    this.sweepFillMat.dispose()
    this.dotMat.dispose()
    this.group.parent?.remove(this.group)
  }
}

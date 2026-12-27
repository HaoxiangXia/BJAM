import * as THREE from 'three'
import type { BoundsMM } from '../types/slicer'

export interface SelectionOverlayItem {
  bounds: BoundsMM
  outOfBounds: boolean
}

export interface SelectionColors {
  accent: number
  danger: number
}

const DEFAULT_ACCENT_HEX = 0x3b82f6
const DEFAULT_DANGER_HEX = 0xef4444

function parseCssColorToHex(raw: string | null | undefined, fallback: number): number {
  if (!raw) return fallback
  const trimmed = raw.trim()
  if (!trimmed) return fallback
  const color = new THREE.Color()
  try {
    color.set(trimmed)
    return color.getHex()
  } catch {
    return fallback
  }
}

/**
 * Reads `--accent-primary` and `--status-danger` from `tokens.css` at runtime
 * so 3D selection visuals stay locked to the single CSS design-token source.
 */
export function readSelectionColors(): SelectionColors {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    return { accent: DEFAULT_ACCENT_HEX, danger: DEFAULT_DANGER_HEX }
  }
  const style = getComputedStyle(document.documentElement)
  return {
    accent: parseCssColorToHex(style.getPropertyValue('--accent-primary'), DEFAULT_ACCENT_HEX),
    danger: parseCssColorToHex(style.getPropertyValue('--status-danger'), DEFAULT_DANGER_HEX),
  }
}

/**
 * Screen-space inverted-hull contour shader that stays a crisp fixed pixel width
 * across both perspective and orthographic cameras as well as non-uniform scales.
 */
export function createOutlineShaderMaterial(
  colorHex: number,
  outlinePx = 1.5,
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: true,
    transparent: false,
    uniforms: {
      uColor: { value: new THREE.Color(colorHex) },
      uOutlinePx: { value: outlinePx },
      uResolution: { value: new THREE.Vector2(1280, 720) },
    },
    vertexShader: `
      attribute vec3 aOutlineNormal;
      uniform float uOutlinePx;
      uniform vec2 uResolution;
      void main() {
        vec4 clipPos = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        vec3 viewNormal = normalize(normalMatrix * aOutlineNormal);
        vec2 clipNormal = (projectionMatrix * vec4(viewNormal, 0.0)).xy;
        float len = length(clipNormal);
        vec2 dir = len > 1e-5 ? (clipNormal / len) : vec2(0.0);
        vec2 offsetNdc = dir * (uOutlinePx * 2.0 / max(uResolution, vec2(1.0)));
        clipPos.xy += offsetNdc * clipPos.w;
        gl_Position = clipPos;
      }
    `,
    fragmentShader: `
      uniform vec3 uColor;
      void main() {
        gl_FragColor = vec4(uColor, 1.0);
      }
    `,
  })
}

/**
 * Renders Z=0 projected footprints (subtle tinted fill + 1px border) and
 * minimalist 8-vertex L-shaped corner brackets for selected visible instances.
 * Never renders a full wireframe cage.
 */
export class SelectionOverlay {
  readonly group = new THREE.Group()

  readonly accentFillMaterial: THREE.MeshBasicMaterial
  readonly dangerFillMaterial: THREE.MeshBasicMaterial
  readonly accentLineMaterial: THREE.LineBasicMaterial
  readonly dangerLineMaterial: THREE.LineBasicMaterial

  constructor(scene: THREE.Scene) {
    this.group.name = 'selection-overlay'
    this.group.visible = false

    const colors = readSelectionColors()

    this.accentFillMaterial = new THREE.MeshBasicMaterial({
      color: colors.accent,
      transparent: true,
      opacity: 0.07,
      depthWrite: false,
      side: THREE.DoubleSide,
    })

    this.dangerFillMaterial = new THREE.MeshBasicMaterial({
      color: colors.danger,
      transparent: true,
      opacity: 0.09,
      depthWrite: false,
      side: THREE.DoubleSide,
    })

    this.accentLineMaterial = new THREE.LineBasicMaterial({
      color: colors.accent,
      transparent: true,
      opacity: 0.88,
      depthWrite: false,
    })

    this.dangerLineMaterial = new THREE.LineBasicMaterial({
      color: colors.danger,
      transparent: true,
      opacity: 0.92,
      depthWrite: false,
    })

    scene.add(this.group)
  }

  private clearGeometries(): void {
    while (this.group.children.length > 0) {
      const child = this.group.children[0]
      const withGeo = child as { geometry?: THREE.BufferGeometry }
      if (withGeo.geometry) {
        withGeo.geometry.dispose()
      }
      this.group.remove(child)
    }
  }

  update(items: SelectionOverlayItem[], enabled: boolean): void {
    this.clearGeometries()
    if (!enabled || items.length === 0) {
      this.group.visible = false
      return
    }
    this.group.visible = true

    for (const item of items) {
      const [x0, y0, z0] = item.bounds.min
      const [x1, y1, z1] = item.bounds.max
      const sx = Math.max(0.01, x1 - x0)
      const sy = Math.max(0.01, y1 - y0)
      const sz = Math.max(0.01, z1 - z0)

      const fillMat = item.outOfBounds ? this.dangerFillMaterial : this.accentFillMaterial
      const lineMat = item.outOfBounds ? this.dangerLineMaterial : this.accentLineMaterial

      // 1. Subtle tinted footprint on Z = 0
      const fillGeo = new THREE.PlaneGeometry(sx, sy)
      const fillMesh = new THREE.Mesh(fillGeo, fillMat)
      fillMesh.name = 'selection-footprint-fill'
      fillMesh.position.set((x0 + x1) / 2, (y0 + y1) / 2, 0.04)
      fillMesh.renderOrder = 2
      fillMesh.raycast = () => {}
      this.group.add(fillMesh)

      // 2. 1px footprint border on Z = 0
      const borderGeo = new THREE.BufferGeometry()
      borderGeo.setAttribute(
        'position',
        new THREE.Float32BufferAttribute(
          [
            x0, y0, 0.05,
            x1, y0, 0.05,
            x1, y1, 0.05,
            x0, y1, 0.05,
          ],
          3,
        ),
      )
      const borderLoop = new THREE.LineLoop(borderGeo, lineMat)
      borderLoop.name = 'selection-footprint-border'
      borderLoop.renderOrder = 3
      borderLoop.raycast = () => {}
      this.group.add(borderLoop)

      // 3. Minimalist L-shaped corner brackets at the 8 world-AABB vertices
      const baseArm = Math.max(6, Math.min(22, Math.max(sx, sy, sz) * 0.22))
      const ax = Math.min(baseArm, sx * 0.38)
      const ay = Math.min(baseArm, sy * 0.38)
      const az = Math.min(baseArm, sz * 0.38)

      const positions: number[] = []
      const xs: [number, number] = [x0, x1]
      const ys: [number, number] = [y0, y1]
      const zs: [number, number] = [z0, z1]
      for (const cx of xs) {
        const dx = cx === x0 ? ax : -ax
        for (const cy of ys) {
          const dy = cy === y0 ? ay : -ay
          for (const cz of zs) {
            const dz = cz === z0 ? az : -az
            positions.push(
              cx, cy, cz, cx + dx, cy, cz,
              cx, cy, cz, cx, cy + dy, cz,
              cx, cy, cz, cx, cy, cz + dz,
            )
          }
        }
      }

      const bracketGeo = new THREE.BufferGeometry()
      bracketGeo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
      const brackets = new THREE.LineSegments(bracketGeo, lineMat)
      brackets.name = 'selection-corner-brackets'
      brackets.renderOrder = 4
      brackets.raycast = () => {}
      this.group.add(brackets)
    }
  }

  dispose(): void {
    this.clearGeometries()
    this.accentFillMaterial.dispose()
    this.dangerFillMaterial.dispose()
    this.accentLineMaterial.dispose()
    this.dangerLineMaterial.dispose()
    this.group.parent?.remove(this.group)
  }
}

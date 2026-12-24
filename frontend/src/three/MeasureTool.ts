import * as THREE from 'three'

const MARKER_COLOR = 0x3b82f6

/**
 * Lightweight 3D point-to-point ruler overlay rendered above scene geometry.
 */
export class MeasureTool {
  readonly group = new THREE.Group()
  private readonly markerGeometry = new THREE.SphereGeometry(1, 14, 14)
  private readonly markerMaterial = new THREE.MeshBasicMaterial({
    color: MARKER_COLOR,
    depthTest: false,
    transparent: true,
    opacity: 0.95,
  })
  private readonly markerA: THREE.Mesh
  private readonly markerB: THREE.Mesh
  private readonly lineGeometry = new THREE.BufferGeometry()
  private readonly lineMaterial = new THREE.LineBasicMaterial({
    color: MARKER_COLOR,
    depthTest: false,
    transparent: true,
    opacity: 0.95,
  })
  private readonly line: THREE.Line

  constructor(scene: THREE.Scene) {
    this.markerA = new THREE.Mesh(this.markerGeometry, this.markerMaterial)
    this.markerB = new THREE.Mesh(this.markerGeometry, this.markerMaterial)
    this.markerA.visible = false
    this.markerB.visible = false
    this.markerA.renderOrder = 10
    this.markerB.renderOrder = 10

    const positions = new Float32Array(6)
    this.lineGeometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    this.line = new THREE.Line(this.lineGeometry, this.lineMaterial)
    this.line.visible = false
    this.line.frustumCulled = false
    this.line.renderOrder = 10

    this.group.add(this.markerA, this.markerB, this.line)
    scene.add(this.group)
  }

  setPoints(p1: THREE.Vector3 | null, p2: THREE.Vector3 | null): void {
    if (p1) {
      this.markerA.position.copy(p1)
      this.markerA.visible = true
    } else {
      this.markerA.visible = false
    }

    if (p2) {
      this.markerB.position.copy(p2)
      this.markerB.visible = true
    } else {
      this.markerB.visible = false
    }

    if (p1 && p2) {
      const attr = this.lineGeometry.getAttribute('position') as THREE.BufferAttribute
      attr.setXYZ(0, p1.x, p1.y, p1.z)
      attr.setXYZ(1, p2.x, p2.y, p2.z)
      attr.needsUpdate = true
      this.line.visible = true
    } else {
      this.line.visible = false
    }
  }

  setMarkerRadius(radiusMm: number): void {
    const r = Math.max(0.2, Math.min(8, radiusMm))
    this.markerA.scale.setScalar(r)
    this.markerB.scale.setScalar(r)
  }

  clear(): void {
    this.setPoints(null, null)
  }

  dispose(): void {
    this.group.removeFromParent()
    this.markerGeometry.dispose()
    this.markerMaterial.dispose()
    this.lineGeometry.dispose()
    this.lineMaterial.dispose()
  }
}

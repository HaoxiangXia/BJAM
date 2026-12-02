import * as THREE from 'three'
import type { CandidateFace } from '../types/slicer'
import { disposeObjectHierarchy } from './SceneManager'

/**
 * Renders candidate faces inside ModelRig.modelNode (so they follow uniform scale and rotation),
 * supports raycast hover highlighting and click selection for Lay on Face.
 */
export class LayOnFaceOverlay {
  readonly group = new THREE.Group()

  private readonly raycaster = new THREE.Raycaster()
  private readonly defaultMaterial: THREE.MeshBasicMaterial
  private readonly hoverMaterial: THREE.MeshBasicMaterial
  private faceMap = new Map<THREE.Mesh, CandidateFace>()
  private hoveredMesh: THREE.Mesh | null = null
  private active = false

  constructor(parentModelNode: THREE.Group) {
    this.defaultMaterial = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.24,
      side: THREE.DoubleSide,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    })

    this.hoverMaterial = new THREE.MeshBasicMaterial({
      color: 0xff922b,
      transparent: true,
      opacity: 0.68,
      side: THREE.DoubleSide,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3,
    })

    this.group.visible = false
    this.group.renderOrder = 2
    parentModelNode.add(this.group)
  }

  setCandidateFaces(faces: CandidateFace[]): void {
    this.clearFaces()

    for (const face of faces) {
      if (!face.triangles || face.triangles.length === 0) continue
      const positions = new Float32Array(face.triangles.length * 9)
      for (let i = 0; i < face.triangles.length; i++) {
        const tri = face.triangles[i]
        for (let j = 0; j < 9; j++) {
          positions[i * 9 + j] = tri[j] ?? 0
        }
      }
      const geo = new THREE.BufferGeometry()
      geo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
      geo.computeVertexNormals()
      geo.computeBoundingSphere()

      const mesh = new THREE.Mesh(geo, this.defaultMaterial)
      mesh.renderOrder = 2
      this.faceMap.set(mesh, face)
      this.group.add(mesh)
    }
  }

  setActive(active: boolean): void {
    this.active = active
    this.group.visible = active
    if (!active) {
      this.clearHover()
    }
  }

  isActive(): boolean {
    return this.active
  }

  clearHover(): void {
    if (this.hoveredMesh) {
      this.hoveredMesh.material = this.defaultMaterial
      this.hoveredMesh = null
    }
  }

  handlePointerMove(ndc: THREE.Vector2, camera: THREE.Camera, model: THREE.Object3D): CandidateFace | null {
    const hitMesh = this.visibleFaceMesh(ndc, camera, model)

    if (hitMesh !== this.hoveredMesh) {
      if (this.hoveredMesh) {
        this.hoveredMesh.material = this.defaultMaterial
      }
      this.hoveredMesh = hitMesh
      if (this.hoveredMesh) {
        this.hoveredMesh.material = this.hoverMaterial
      }
    }

    return hitMesh ? (this.faceMap.get(hitMesh) ?? null) : null
  }

  pickFace(ndc: THREE.Vector2, camera: THREE.Camera, model: THREE.Object3D): CandidateFace | null {
    const hitMesh = this.visibleFaceMesh(ndc, camera, model)
    return hitMesh ? this.faceMap.get(hitMesh) ?? null : null
  }

  private visibleFaceMesh(ndc: THREE.Vector2, camera: THREE.Camera, model: THREE.Object3D): THREE.Mesh | null {
    if (!this.active || this.group.children.length === 0) return null
    camera.updateWorldMatrix(true, false)
    this.group.updateWorldMatrix(true, true)
    model.updateWorldMatrix(true, true)
    this.raycaster.setFromCamera(ndc, camera)
    const [candidate] = this.raycaster.intersectObjects(this.group.children, false)
    if (!candidate) return null
    const [surface] = this.raycaster.intersectObject(model, true)
    if (surface && surface.distance + 1e-4 < candidate.distance) return null
    return candidate.object as THREE.Mesh
  }

  private clearFaces(): void {
    this.clearHover()
    this.faceMap.clear()
    while (this.group.children.length > 0) {
      const child = this.group.children[0]
      this.group.remove(child)
      disposeObjectHierarchy(child)
    }
  }

  dispose(): void {
    this.clearFaces()
    this.defaultMaterial.dispose()
    this.hoverMaterial.dispose()
  }
}

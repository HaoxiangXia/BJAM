import * as THREE from 'three'
import { toCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import type { ModelTransform } from '../types/slicer'

const CAD_CREASE_ANGLE_RAD = Math.PI / 6 // 30 deg: crisp mechanical edges, smooth fillets

/**
 * Ensures geometry has valid non-zero vertex normals.
 * Uses creased normals for mechanical CAD clarity (handles index-only GLB from trimesh).
 */
export function ensureGeometryNormals(mesh: THREE.Mesh): void {
  const geo = mesh.geometry
  if (!geo) return
  if (geo.getAttribute('normal')) return

  const posAttr = geo.getAttribute('position')
  if (!posAttr || posAttr.count < 3) return

  const creased = toCreasedNormals(geo, CAD_CREASE_ANGLE_RAD)
  if (!creased.getAttribute('normal')) {
    creased.computeVertexNormals()
  }
  if (creased !== geo) {
    geo.dispose()
    mesh.geometry = creased
  }
}

/**
 * Dual-layer Transform Rig (PRD_v3 §4):
 *   Outer worldGroup: scale = (sx, sy, sz), position = (tx, ty, tz)
 *   Inner modelNode:  scale = (kx, ky, kz), rotation = Euler(rx, ry, rz, 'XYZ')
 *   Unscaled gizmoProxy at scene root keeps TransformControls distortion-free.
 */
export class ModelRig {
  readonly worldGroup = new THREE.Group()
  readonly modelNode = new THREE.Group()
  readonly ghostNode = new THREE.Group()
  readonly gizmoProxy = new THREE.Object3D()

  readonly validMaterial: THREE.MeshStandardMaterial
  readonly invalidMaterial: THREE.MeshStandardMaterial
  readonly ghostMaterial: THREE.MeshStandardMaterial

  private readonly previewGroup = new THREE.Group()
  private loadedObject: THREE.Object3D | null = null
  private ghostObject: THREE.Object3D | null = null
  private outOfBounds = false

  constructor(scene: THREE.Scene) {
    this.modelNode.rotation.order = 'XYZ'
    this.ghostNode.rotation.order = 'XYZ'
    this.gizmoProxy.rotation.order = 'XYZ'

    this.worldGroup.add(this.modelNode)
    this.worldGroup.add(this.ghostNode)
    this.previewGroup.add(this.worldGroup)
    scene.add(this.previewGroup)
    scene.add(this.gizmoProxy)

    this.validMaterial = new THREE.MeshStandardMaterial({
      color: 0x565f6c,
      metalness: 0.44,
      roughness: 0.44,
      side: THREE.DoubleSide,
    })

    this.invalidMaterial = new THREE.MeshStandardMaterial({
      color: 0xef4444,
      emissive: 0x3f0c0c,
      emissiveIntensity: 0.42,
      transparent: true,
      opacity: 0.72,
      metalness: 0.15,
      roughness: 0.4,
      side: THREE.DoubleSide,
    })

    this.ghostMaterial = new THREE.MeshStandardMaterial({
      color: 0x9aa7b5,
      transparent: true,
      opacity: 0.1,
      depthWrite: false,
      roughness: 0.65,
      metalness: 0.1,
      side: THREE.DoubleSide,
    })
    this.ghostNode.visible = false
  }

  hasModel(): boolean {
    return this.loadedObject !== null
  }

  getModelObject(): THREE.Object3D | null {
    return this.loadedObject
  }

  private disposeLoadedObject(root: THREE.Object3D | null): void {
    if (!root) return
    root.traverse((child) => {
      const mesh = child as THREE.Mesh
      if (mesh.geometry) mesh.geometry.dispose()
      const material = mesh.material
      const disposeOne = (entry: THREE.Material) => {
        if (
          entry === this.validMaterial ||
          entry === this.invalidMaterial ||
          entry === this.ghostMaterial
        ) {
          return
        }
        entry.dispose()
      }
      if (Array.isArray(material)) {
        material.forEach(disposeOne)
      } else if (material) {
        disposeOne(material)
      }
    })
  }

  /**
   * Sets loaded GLB scene object, extracts flattened local vertex positions
   * for exact world AABB computation, and generates normals when missing.
   */
  setModelObject(object: THREE.Object3D | null): Float32Array | null {
    if (this.loadedObject) {
      this.modelNode.remove(this.loadedObject)
      this.disposeLoadedObject(this.loadedObject)
      this.loadedObject = null
    }
    if (this.ghostObject) {
      this.ghostNode.remove(this.ghostObject)
      this.disposeLoadedObject(this.ghostObject)
      this.ghostObject = null
    }

    if (!object) {
      return null
    }

    object.updateMatrixWorld(true)

    const chunks: Float32Array[] = []
    let totalFloats = 0
    const tempVec = new THREE.Vector3()

    object.traverse((child) => {
      const mesh = child as THREE.Mesh
      if (!mesh.isMesh || !mesh.geometry) return

      const geo = mesh.geometry
      const posAttr = geo.getAttribute('position')
      if (!posAttr) return

      // Extract vertex positions before normal splitting so AABB uses compact vertex list
      const mat = mesh.matrixWorld
      const arr = new Float32Array(posAttr.count * 3)
      for (let i = 0; i < posAttr.count; i++) {
        tempVec.fromBufferAttribute(posAttr, i).applyMatrix4(mat)
        arr[i * 3] = tempVec.x
        arr[i * 3 + 1] = tempVec.y
        arr[i * 3 + 2] = tempVec.z
      }
      chunks.push(arr)
      totalFloats += arr.length

      // Ensure GLB meshes without NORMAL attribute get crisp mechanical CAD normals
      ensureGeometryNormals(mesh)

      const origMat = mesh.material
      if (Array.isArray(origMat)) {
        for (const m of origMat) m.dispose()
      } else if (origMat) {
        origMat.dispose()
      }
      mesh.material = this.outOfBounds ? this.invalidMaterial : this.validMaterial
      mesh.castShadow = true
      mesh.receiveShadow = true
    })

    const mergedVertices = new Float32Array(totalFloats)
    let offset = 0
    for (const chunk of chunks) {
      mergedVertices.set(chunk, offset)
      offset += chunk.length
    }

    this.loadedObject = object
    this.modelNode.add(object)

    const ghostClone = object.clone(true)
    ghostClone.traverse((child) => {
      const mesh = child as THREE.Mesh
      if (mesh.isMesh) {
        mesh.material = this.ghostMaterial
        mesh.renderOrder = 1
        mesh.castShadow = false
        mesh.receiveShadow = false
      }
    })
    this.ghostObject = ghostClone
    this.ghostNode.add(ghostClone)

    return mergedVertices
  }

  applyTransform(transform: ModelTransform): void {
    this.worldGroup.scale.set(
      transform.shrinkage.x,
      transform.shrinkage.y,
      transform.shrinkage.z,
    )
    this.worldGroup.position.set(
      transform.position_mm.x,
      transform.position_mm.y,
      transform.position_mm.z,
    )

    this.modelNode.scale.set(
      transform.scale.x,
      transform.scale.y,
      transform.scale.z,
    )
    this.modelNode.rotation.set(
      THREE.MathUtils.degToRad(transform.rotation_deg.x),
      THREE.MathUtils.degToRad(transform.rotation_deg.y),
      THREE.MathUtils.degToRad(transform.rotation_deg.z),
    )

    this.ghostNode.scale.set(
      transform.scale.x,
      transform.scale.y,
      transform.scale.z,
    )
    this.ghostNode.rotation.copy(this.modelNode.rotation)

    this.gizmoProxy.position.copy(this.worldGroup.position)
    this.gizmoProxy.rotation.copy(this.modelNode.rotation)
    this.gizmoProxy.scale.set(1, 1, 1)

    this.worldGroup.updateMatrixWorld(true)
  }

  setPreviewMirror(widthMm: number, heightMm: number, mirrorX: boolean, mirrorY: boolean): void {
    const x = mirrorX ? widthMm : 0
    const y = mirrorY ? heightMm : 0
    const scaleX = mirrorX ? -1 : 1
    const scaleY = mirrorY ? -1 : 1
    const { position, scale } = this.previewGroup
    if (position.x === x && position.y === y && scale.x === scaleX && scale.y === scaleY) return

    // Reflect the placed model and ghost together. Three.js handles the reversed
    // winding from a negative world determinant, and both materials are double-sided.
    position.set(x, y, 0)
    scale.set(scaleX, scaleY, 1)
    this.previewGroup.updateMatrixWorld(true)
  }

  syncFromGizmoProxy(): { position: THREE.Vector3; rotationDeg: THREE.Vector3 } {
    this.worldGroup.position.copy(this.gizmoProxy.position)
    this.modelNode.rotation.copy(this.gizmoProxy.rotation)
    this.ghostNode.rotation.copy(this.gizmoProxy.rotation)
    this.worldGroup.updateMatrixWorld(true)

    return {
      position: this.worldGroup.position.clone(),
      rotationDeg: new THREE.Vector3(
        THREE.MathUtils.radToDeg(this.modelNode.rotation.x),
        THREE.MathUtils.radToDeg(this.modelNode.rotation.y),
        THREE.MathUtils.radToDeg(this.modelNode.rotation.z),
      ),
    }
  }

  setOutOfBounds(outOfBounds: boolean): void {
    if (outOfBounds === this.outOfBounds) return
    this.outOfBounds = outOfBounds
    if (!this.loadedObject) return
    const targetMat = outOfBounds ? this.invalidMaterial : this.validMaterial
    this.loadedObject.traverse((child) => {
      const mesh = child as THREE.Mesh
      if (mesh.isMesh) {
        mesh.material = targetMat
      }
    })
  }

  setWireframe(enabled: boolean): void {
    if (
      this.validMaterial.wireframe === enabled &&
      this.invalidMaterial.wireframe === enabled
    ) {
      return
    }
    this.validMaterial.wireframe = enabled
    this.invalidMaterial.wireframe = enabled
    this.validMaterial.needsUpdate = true
    this.invalidMaterial.needsUpdate = true
  }

  setClipPlanes(planes: THREE.Plane[] | null): void {
    const nextCount = planes?.length ?? 0
    const prevValidCount = this.validMaterial.clippingPlanes?.length ?? 0
    const prevInvalidCount = this.invalidMaterial.clippingPlanes?.length ?? 0

    this.validMaterial.clippingPlanes = planes
    this.invalidMaterial.clippingPlanes = planes

    // Three.js only needs shader recompile when clipping plane count changes (e.g. 0 <-> 1)
    if (prevValidCount !== nextCount) {
      this.validMaterial.needsUpdate = true
    }
    if (prevInvalidCount !== nextCount) {
      this.invalidMaterial.needsUpdate = true
    }
  }

  setGhostVisible(visible: boolean, upperClipPlane: THREE.Plane | null): void {
    this.ghostNode.visible = visible && this.ghostObject !== null
    const nextPlanes = upperClipPlane ? [upperClipPlane] : null
    const prevCount = this.ghostMaterial.clippingPlanes?.length ?? 0
    const nextCount = nextPlanes?.length ?? 0

    this.ghostMaterial.clippingPlanes = nextPlanes
    if (prevCount !== nextCount) {
      this.ghostMaterial.needsUpdate = true
    }
  }

  dispose(): void {
    this.setModelObject(null)
    this.validMaterial.dispose()
    this.invalidMaterial.dispose()
    this.ghostMaterial.dispose()
  }
}

import * as THREE from 'three'
import { toCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import type { ModelTransform } from '../types/slicer'
import { createOutlineShaderMaterial, readSelectionColors } from './SelectionOverlay'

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
 * Computes position-averaged smooth normals (`aOutlineNormal`) on the shared
 * template geometry so inverted-hull outlines stay watertight at sharp CAD corners.
 */
export function ensureOutlineNormals(mesh: THREE.Mesh): void {
  const geo = mesh.geometry
  if (!geo) return
  if (geo.getAttribute('aOutlineNormal')) return
  const posAttr = geo.getAttribute('position')
  const normAttr = geo.getAttribute('normal')
  if (!posAttr || !normAttr || posAttr.count === 0) return

  const accum = new Map<string, [number, number, number]>()
  for (let i = 0; i < posAttr.count; i++) {
    const key = `${Math.round(posAttr.getX(i) * 1000)},${Math.round(posAttr.getY(i) * 1000)},${Math.round(posAttr.getZ(i) * 1000)}`
    const nx = normAttr.getX(i)
    const ny = normAttr.getY(i)
    const nz = normAttr.getZ(i)
    const entry = accum.get(key)
    if (entry) {
      entry[0] += nx
      entry[1] += ny
      entry[2] += nz
    } else {
      accum.set(key, [nx, ny, nz])
    }
  }

  const outArr = new Float32Array(posAttr.count * 3)
  for (let i = 0; i < posAttr.count; i++) {
    const key = `${Math.round(posAttr.getX(i) * 1000)},${Math.round(posAttr.getY(i) * 1000)},${Math.round(posAttr.getZ(i) * 1000)}`
    const entry = accum.get(key)!
    const len = Math.hypot(entry[0], entry[1], entry[2])
    if (len > 1e-6) {
      outArr[i * 3] = entry[0] / len
      outArr[i * 3 + 1] = entry[1] / len
      outArr[i * 3 + 2] = entry[2] / len
    } else {
      outArr[i * 3] = normAttr.getX(i)
      outArr[i * 3 + 1] = normAttr.getY(i)
      outArr[i * 3 + 2] = normAttr.getZ(i)
    }
  }
  geo.setAttribute('aOutlineNormal', new THREE.BufferAttribute(outArr, 3))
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
  readonly outlineNode = new THREE.Group()
  readonly ghostNode = new THREE.Group()
  readonly gizmoProxy = new THREE.Object3D()

  readonly validMaterial: THREE.MeshStandardMaterial
  readonly unselectedMaterial: THREE.MeshStandardMaterial
  readonly warningMaterial: THREE.MeshStandardMaterial
  readonly invalidMaterial: THREE.MeshStandardMaterial
  readonly ghostMaterial: THREE.MeshStandardMaterial
  readonly outlineAccentMaterial: THREE.ShaderMaterial
  readonly outlineDangerMaterial: THREE.ShaderMaterial

  private readonly previewGroup = new THREE.Group()
  private readonly extraInstancesGroup = new THREE.Group()
  private readonly extraGhostGroup = new THREE.Group()
  private readonly modelTemplates = new Map<string, THREE.Object3D>()
  private activeModelId: string | null = null
  private loadedObject: THREE.Object3D | null = null
  private outlineObject: THREE.Object3D | null = null
  private ghostObject: THREE.Object3D | null = null
  private outOfBounds = false
  private colliding = false
  private selected = true
  private primaryVisible = true
  private outlineEnabled = true

  constructor(scene: THREE.Scene) {
    this.modelNode.rotation.order = 'XYZ'
    this.outlineNode.rotation.order = 'XYZ'
    this.ghostNode.rotation.order = 'XYZ'
    this.gizmoProxy.rotation.order = 'XYZ'

    this.worldGroup.add(this.modelNode)
    this.worldGroup.add(this.outlineNode)
    this.worldGroup.add(this.ghostNode)
    this.previewGroup.add(this.worldGroup)
    this.previewGroup.add(this.extraInstancesGroup)
    this.previewGroup.add(this.extraGhostGroup)
    scene.add(this.previewGroup)
    scene.add(this.gizmoProxy)

    this.validMaterial = new THREE.MeshStandardMaterial({
      color: 0x565f6c,
      metalness: 0.44,
      roughness: 0.44,
      side: THREE.DoubleSide,
    })

    this.unselectedMaterial = new THREE.MeshStandardMaterial({
      color: 0x454d58,
      metalness: 0.36,
      roughness: 0.52,
      side: THREE.DoubleSide,
    })

    this.warningMaterial = new THREE.MeshStandardMaterial({
      color: 0xf59e0b,
      emissive: 0x452200,
      emissiveIntensity: 0.35,
      transparent: true,
      opacity: 0.85,
      metalness: 0.2,
      roughness: 0.42,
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

    const selectionColors = readSelectionColors()
    this.outlineAccentMaterial = createOutlineShaderMaterial(selectionColors.accent, 1.5)
    this.outlineDangerMaterial = createOutlineShaderMaterial(selectionColors.danger, 1.5)
    this.outlineNode.visible = false
  }

  setOutlineViewportSize(widthPx: number, heightPx: number): void {
    const w = Math.max(1, widthPx)
    const h = Math.max(1, heightPx)
    this.outlineAccentMaterial.uniforms.uResolution.value.set(w, h)
    this.outlineDangerMaterial.uniforms.uResolution.value.set(w, h)
  }

  private syncOutlineVisibility(): void {
    this.outlineNode.visible =
      this.outlineEnabled && this.selected && this.primaryVisible && this.outlineObject !== null
  }

  setPrimaryVisible(visible: boolean): void {
    this.primaryVisible = visible
    this.modelNode.visible = visible
    this.syncOutlineVisibility()
  }

  setSelectionOutlineEnabled(enabled: boolean): void {
    this.outlineEnabled = enabled
    this.syncOutlineVisibility()
  }

  hasModel(): boolean {
    return this.loadedObject !== null
  }

  hasModelTemplate(modelId: string): boolean {
    return this.modelTemplates.has(modelId)
  }

  getActiveModelId(): string | null {
    return this.activeModelId
  }

  getModelObject(): THREE.Object3D | null {
    return this.loadedObject
  }

  getExtraInstancesRoot(): THREE.Object3D {
    return this.extraInstancesGroup
  }

  syncExtraInstances(
    extras: Array<{
      id: string
      modelId?: string
      transform: ModelTransform
      outOfBounds: boolean
      colliding: boolean
      selected?: boolean
      visible?: boolean
    }>,
  ): void {
    this.extraInstancesGroup.clear()
    this.extraGhostGroup.clear()
    if (extras.length === 0) return

    for (const extra of extras) {
      // While a plate's GLBs are loading, never stand in for a missing part
      // with the active part's geometry.
      const template = extra.modelId ? this.modelTemplates.get(extra.modelId) : this.loadedObject
      if (!template) continue

      const isVisible = extra.visible !== false
      const world = new THREE.Group()
      world.visible = isVisible
      world.scale.set(
        extra.transform.shrinkage.x,
        extra.transform.shrinkage.y,
        extra.transform.shrinkage.z,
      )
      world.position.set(
        extra.transform.position_mm.x,
        extra.transform.position_mm.y,
        extra.transform.position_mm.z,
      )

      const local = new THREE.Group()
      local.rotation.order = 'XYZ'
      local.scale.set(
        extra.transform.scale.x,
        extra.transform.scale.y,
        extra.transform.scale.z,
      )
      local.rotation.set(
        THREE.MathUtils.degToRad(extra.transform.rotation_deg.x),
        THREE.MathUtils.degToRad(extra.transform.rotation_deg.y),
        THREE.MathUtils.degToRad(extra.transform.rotation_deg.z),
      )

      // Share BufferGeometry from modelTemplates so VRAM never multiplies.
      const clone = template.clone(true)
      const mat = extra.outOfBounds
        ? this.invalidMaterial
        : extra.colliding
          ? this.warningMaterial
          : extra.selected
            ? this.validMaterial
            : this.unselectedMaterial
      clone.traverse((child) => {
        child.userData.instanceId = extra.id
        const mesh = child as THREE.Mesh
        if (mesh.isMesh) {
          mesh.material = mat
          mesh.castShadow = true
          mesh.receiveShadow = true
        }
      })
      local.add(clone)

      if (this.outlineEnabled && extra.selected && isVisible) {
        const outlineClone = template.clone(true)
        const outlineMat = extra.outOfBounds
          ? this.outlineDangerMaterial
          : this.outlineAccentMaterial
        outlineClone.traverse((child) => {
          child.userData.isOutline = true
          const mesh = child as THREE.Mesh
          if (mesh.isMesh) {
            mesh.material = outlineMat
            mesh.castShadow = false
            mesh.receiveShadow = false
            mesh.renderOrder = 1
            mesh.raycast = () => {}
          }
        })
        local.add(outlineClone)
      }

      world.add(local)
      this.extraInstancesGroup.add(world)

      const gWorld = world.clone(true)
      gWorld.traverse((child) => {
        const mesh = child as THREE.Mesh
        if (child.userData?.isOutline) {
          child.visible = false
          return
        }
        if (mesh.isMesh) {
          mesh.material = this.ghostMaterial
          mesh.renderOrder = 1
          mesh.castShadow = false
          mesh.receiveShadow = false
        }
      })
      this.extraGhostGroup.add(gWorld)
    }
    this.extraGhostGroup.visible = this.ghostNode.visible
    this.extraInstancesGroup.updateMatrixWorld(true)
  }

  private clearActiveNodes(): void {
    if (this.loadedObject) {
      this.modelNode.remove(this.loadedObject)
      this.loadedObject = null
    }
    if (this.outlineObject) {
      this.outlineNode.remove(this.outlineObject)
      this.outlineObject = null
    }
    if (this.ghostObject) {
      this.ghostNode.remove(this.ghostObject)
      this.ghostObject = null
    }
    this.outlineNode.visible = false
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
          entry === this.unselectedMaterial ||
          entry === this.warningMaterial ||
          entry === this.invalidMaterial ||
          entry === this.ghostMaterial ||
          entry === this.outlineAccentMaterial ||
          entry === this.outlineDangerMaterial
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
   * Registers a loaded GLB scene as a reusable geometry template keyed by modelId
   * and returns flattened local vertex positions for exact world AABB computation.
   */
  registerModelTemplate(modelId: string, object: THREE.Object3D): Float32Array {
    const existing = this.modelTemplates.get(modelId)
    if (existing) {
      if (this.activeModelId === modelId) {
        this.clearActiveNodes()
        this.activeModelId = null
      }
      this.disposeLoadedObject(existing)
      this.modelTemplates.delete(modelId)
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
      ensureOutlineNormals(mesh)

      const origMat = mesh.material
      if (Array.isArray(origMat)) {
        for (const m of origMat) m.dispose()
      } else if (origMat) {
        origMat.dispose()
      }
      mesh.material = this.validMaterial
      mesh.castShadow = true
      mesh.receiveShadow = true
    })

    const mergedVertices = new Float32Array(totalFloats)
    let offset = 0
    for (const chunk of chunks) {
      mergedVertices.set(chunk, offset)
      offset += chunk.length
    }

    this.modelTemplates.set(modelId, object)
    return mergedVertices
  }

  /**
   * Switches the active primary model displayed in `modelNode` / `ghostNode`
   * without disposing shared template geometries.
   */
  setActiveModel(modelId: string | null): boolean {
    if (!modelId) {
      this.clearActiveNodes()
      this.activeModelId = null
      return false
    }
    const template = this.modelTemplates.get(modelId)
    if (!template) {
      this.clearActiveNodes()
      this.activeModelId = null
      return false
    }
    if (this.activeModelId === modelId && this.loadedObject) {
      return true
    }

    this.clearActiveNodes()
    this.activeModelId = modelId

    const primaryClone = template.clone(true)
    const targetMat = this.outOfBounds
      ? this.invalidMaterial
      : this.colliding
        ? this.warningMaterial
        : this.selected
          ? this.validMaterial
          : this.unselectedMaterial
    primaryClone.traverse((child) => {
      const mesh = child as THREE.Mesh
      if (mesh.isMesh) {
        mesh.material = targetMat
        mesh.castShadow = true
        mesh.receiveShadow = true
      }
    })
    this.loadedObject = primaryClone
    this.modelNode.add(primaryClone)

    const outlineClone = template.clone(true)
    const outlineMat = this.outOfBounds
      ? this.outlineDangerMaterial
      : this.outlineAccentMaterial
    outlineClone.traverse((child) => {
      child.userData.isOutline = true
      const mesh = child as THREE.Mesh
      if (mesh.isMesh) {
        mesh.material = outlineMat
        mesh.castShadow = false
        mesh.receiveShadow = false
        mesh.renderOrder = 1
        mesh.raycast = () => {}
      }
    })
    this.outlineObject = outlineClone
    this.outlineNode.add(outlineClone)
    this.syncOutlineVisibility()

    const ghostClone = template.clone(true)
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
    return true
  }

  pruneUnusedTemplates(keepModelIds: Set<string>): void {
    for (const [id, template] of Array.from(this.modelTemplates.entries())) {
      if (keepModelIds.has(id)) continue
      if (this.activeModelId === id) {
        this.clearActiveNodes()
        this.activeModelId = null
      }
      this.disposeLoadedObject(template)
      this.modelTemplates.delete(id)
    }
  }

  /**
   * Backwards-compatible single-model setter delegating to the template registry.
   */
  setModelObject(object: THREE.Object3D | null): Float32Array | null {
    if (!object) {
      this.clearActiveNodes()
      this.activeModelId = null
      for (const template of this.modelTemplates.values()) {
        this.disposeLoadedObject(template)
      }
      this.modelTemplates.clear()
      this.extraInstancesGroup.clear()
      this.extraGhostGroup.clear()
      return null
    }
    const vertices = this.registerModelTemplate('__default__', object)
    this.setActiveModel('__default__')
    return vertices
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

    this.outlineNode.scale.set(
      transform.scale.x,
      transform.scale.y,
      transform.scale.z,
    )
    this.outlineNode.rotation.copy(this.modelNode.rotation)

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
    this.outlineNode.rotation.copy(this.gizmoProxy.rotation)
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

  setOutOfBounds(outOfBounds: boolean, colliding = false, selected = true): void {
    const changed =
      outOfBounds !== this.outOfBounds ||
      colliding !== this.colliding ||
      selected !== this.selected
    this.outOfBounds = outOfBounds
    this.colliding = colliding
    this.selected = selected
    this.syncOutlineVisibility()
    if (!changed) return
    if (this.loadedObject) {
      const targetMat = outOfBounds
        ? this.invalidMaterial
        : colliding
          ? this.warningMaterial
          : selected
            ? this.validMaterial
            : this.unselectedMaterial
      this.loadedObject.traverse((child) => {
        const mesh = child as THREE.Mesh
        if (mesh.isMesh) {
          mesh.material = targetMat
        }
      })
    }
    if (this.outlineObject) {
      const outlineMat = outOfBounds
        ? this.outlineDangerMaterial
        : this.outlineAccentMaterial
      this.outlineObject.traverse((child) => {
        const mesh = child as THREE.Mesh
        if (mesh.isMesh) {
          mesh.material = outlineMat
        }
      })
    }
  }

  setWireframe(enabled: boolean): void {
    if (
      this.validMaterial.wireframe === enabled &&
      this.invalidMaterial.wireframe === enabled &&
      this.unselectedMaterial.wireframe === enabled &&
      this.warningMaterial.wireframe === enabled
    ) {
      return
    }
    this.validMaterial.wireframe = enabled
    this.invalidMaterial.wireframe = enabled
    this.unselectedMaterial.wireframe = enabled
    this.warningMaterial.wireframe = enabled
    this.validMaterial.needsUpdate = true
    this.invalidMaterial.needsUpdate = true
    this.unselectedMaterial.needsUpdate = true
    this.warningMaterial.needsUpdate = true
  }

  setClipPlanes(planes: THREE.Plane[] | null): void {
    const nextCount = planes?.length ?? 0
    for (const mat of [
      this.validMaterial,
      this.invalidMaterial,
      this.unselectedMaterial,
      this.warningMaterial,
    ]) {
      const prevCount = mat.clippingPlanes?.length ?? 0
      mat.clippingPlanes = planes
      if (prevCount !== nextCount) {
        mat.needsUpdate = true
      }
    }
  }

  setGhostVisible(visible: boolean, upperClipPlane: THREE.Plane | null): void {
    const show = visible && this.ghostObject !== null
    this.ghostNode.visible = show
    this.extraGhostGroup.visible = show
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
    this.unselectedMaterial.dispose()
    this.warningMaterial.dispose()
    this.invalidMaterial.dispose()
    this.ghostMaterial.dispose()
    this.outlineAccentMaterial.dispose()
    this.outlineDangerMaterial.dispose()
  }
}

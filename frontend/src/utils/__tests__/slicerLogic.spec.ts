import * as THREE from 'three'
import { createPinia, setActivePinia } from 'pinia'
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js'
import { describe, expect, it, vi } from 'vitest'
import { useSlicerStore } from '../../stores/slicerStore'
import { ModelRig, ensureGeometryNormals } from '../../three/ModelRig'
import {
  OnDemandRenderLoop,
  SceneManager,
  disposeObjectHierarchy,
  restrictRotateGizmoToSingleAxes,
  styleIndustrialGizmo,
} from '../../three/SceneManager'
import { LayOnFaceOverlay } from '../../three/LayOnFaceOverlay'
import {
  computeInvariantDialRadii,
  computeSnappedOrFreeAngleDeg,
  formatRotateReadout,
  getRotatePlaneBasis,
  isPointerInDialSnapZone,
  RotationDialOverlay,
} from '../../three/RotationDialOverlay'
import { SelectionOverlay } from '../../three/SelectionOverlay'
import { SliceClipPreview } from '../../three/SliceClipPreview'
import type { ModelTransform } from '../../types/slicer'
import {
  computeCenteredDroppedPosition,
  computeCenteredXYPosition,
  computeLayOnFaceRotationDeg,
  computePositionZForBottomZ,
  computeRotatedScaledBounds,
  computeTransformedBoundsFromVertices,
  rawExtentsToBounds,
  transformPointFourStep,
  validateBoundsAgainstBuildVolume,
} from '../geometry'
import {
  SharedLayerLruCache,
  createNearestSliceTexture,
  createPacked1BitSliceTexture,
  decode1BitPngPacked,
  imageBytes,
  textureBytes,
} from '../layerCache'
import {
  computeLayerZMm,
  computeSliceEstimates,
  isLayerHeightMultiple,
  matchBuildVolumePresetId,
  validateShellLayerMultiples,
} from '../slicing'

describe('V2 4-step transform & dual-layer Three.js AABB parity', () => {
  it('matches dual-layer worldGroup(shrinkage, pos) -> modelNode(u, Euler XYZ) Box3', () => {
    const rawVertices = new Float32Array([
      -10, -20, -5,
      10, -20, -5,
      10, 20, -5,
      -10, 20, -5,
      -10, -20, 5,
      10, -20, 5,
      10, 20, 5,
      -10, 20, 5,
    ])

    const transform: ModelTransform = {
      position_mm: { x: 112.5, y: 88.25, z: 24.1 },
      rotation_deg: { x: 35, y: -22.5, z: 48 },
      scale: { x: 1.5, y: 0.85, z: 1.9 },
      shrinkage: { x: 1.15, y: 1.18, z: 1.35 },
    }

    const pureBounds = computeTransformedBoundsFromVertices(rawVertices, transform)

    const worldGroup = new THREE.Group()
    const modelNode = new THREE.Group()
    worldGroup.add(modelNode)

    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(rawVertices, 3))
    const mesh = new THREE.Mesh(geo)
    modelNode.add(mesh)

    modelNode.scale.set(transform.scale.x, transform.scale.y, transform.scale.z)
    modelNode.rotation.order = 'XYZ'
    modelNode.rotation.set(
      THREE.MathUtils.degToRad(transform.rotation_deg.x),
      THREE.MathUtils.degToRad(transform.rotation_deg.y),
      THREE.MathUtils.degToRad(transform.rotation_deg.z),
    )

    worldGroup.scale.set(transform.shrinkage.x, transform.shrinkage.y, transform.shrinkage.z)
    worldGroup.position.set(
      transform.position_mm.x,
      transform.position_mm.y,
      transform.position_mm.z,
    )
    worldGroup.updateMatrixWorld(true)

    const threeBox = new THREE.Box3().setFromObject(worldGroup, true)
    geo.dispose()

    expect(pureBounds.min[0]).toBeCloseTo(threeBox.min.x, 5)
    expect(pureBounds.min[1]).toBeCloseTo(threeBox.min.y, 5)
    expect(pureBounds.min[2]).toBeCloseTo(threeBox.min.z, 5)
    expect(pureBounds.max[0]).toBeCloseTo(threeBox.max.x, 5)
    expect(pureBounds.max[1]).toBeCloseTo(threeBox.max.y, 5)
    expect(pureBounds.max[2]).toBeCloseTo(threeBox.max.z, 5)
  })

  it('computes auto-drop and centered position with post-rotation world shrinkage', () => {
    const rawVertices = new Float32Array([
      -20, -15, -10,
      20, 15, 10,
    ])
    const rawBounds = rawExtentsToBounds([40, 30, 20])

    const rotScaled = computeRotatedScaledBounds(
      {
        rotation_deg: { x: 90, y: 0, z: 0 },
        scale: { x: 1.0, y: 1.0, z: 1.0 },
        shrinkage: { x: 1.18, y: 1.18, z: 1.22 },
      },
      rawVertices,
      rawBounds,
    )

    const bed = { x: 200, y: 200, z: 150 }
    const xy = computeCenteredXYPosition(rotScaled, bed)
    expect(xy.x).toBeCloseTo(100, 3)
    expect(xy.y).toBeCloseTo(100, 3)

    const centered = computeCenteredDroppedPosition(rotScaled, bed)
    expect(centered.x).toBeCloseTo(100, 3)
    expect(centered.y).toBeCloseTo(100, 3)
    expect(centered.z).toBeCloseTo(18.3, 3)

    const zForHover = computePositionZForBottomZ(rotScaled, 12.5)
    expect(zForHover).toBeCloseTo(30.8, 3)
  })

  it('splits centerXY() and dropToBed() independently in slicerStore', () => {
    setActivePinia(createPinia())
    const store = useSlicerStore()
    store.setBuildVolume({ x: 200, y: 200, z: 150 })
    store.uploadedModel = {
      model_id: 'mdl_test',
      filename: 'box.step',
      format: 'step',
      preview_mesh_url: '/api/models/mdl_test/mesh.glb',
      raw_extents_mm: [20, 30, 40],
      triangle_count: 12,
      is_watertight: true,
      cached: false,
      candidate_faces: [],
      warnings: [],
    }
    store.setPositionAxis('x', 15)
    store.setPositionAxis('y', 25)
    store.setPositionAxis('z', 42.5)

    // centerXY() must ONLY change X/Y and preserve Z = 42.5
    store.centerXY()
    expect(store.transform.position_mm.x).toBeCloseTo(100, 3)
    expect(store.transform.position_mm.y).toBeCloseTo(100, 3)
    expect(store.transform.position_mm.z).toBeCloseTo(42.5, 3)

    // Move X/Y off-center, then dropToBed() must ONLY change Z to min.z === 0 and preserve X/Y
    store.setPositionAxis('x', 33.25)
    store.setPositionAxis('y', 66.75)
    store.dropToBed()
    expect(store.transform.position_mm.x).toBeCloseTo(33.25, 3)
    expect(store.transform.position_mm.y).toBeCloseTo(66.75, 3)
    expect(store.transform.position_mm.z).toBeCloseTo(20, 3)
    expect(store.bottomZ).toBeCloseTo(0, 3)
  })

  it('validates out-of-bounds axes with 1e-3 mm tolerance', () => {
    const bed = { x: 200, y: 200, z: 150 }

    const validResult = validateBoundsAgainstBuildVolume(
      {
        min: [-0.0005, 0, 0],
        max: [200.0004, 150, 100],
        size: [200.0009, 150, 100],
      },
      bed,
    )
    expect(validResult.isValid).toBe(true)
    expect(validResult.overflows).toHaveLength(0)

    const invalidResult = validateBoundsAgainstBuildVolume(
      {
        min: [10, 20, -2.5],
        max: [205.25, 190, 140],
        size: [195.25, 170, 142.5],
      },
      bed,
    )
    expect(invalidResult.isValid).toBe(false)
    expect(invalidResult.isOversized).toBe(false)
    expect(invalidResult.overflows.map((o) => o.axis)).toEqual(['X', 'Z'])
    expect(invalidResult.summaryMessage).toContain('X +5.25 mm')
    expect(invalidResult.summaryMessage).toContain('Z -2.50 mm')
  })
})

describe('GLB missing normals repair & single-axis rotate gizmo', () => {
  it('generates valid non-zero normals when GLB BufferGeometry lacks normal attribute', () => {
    const scene = new THREE.Scene()
    const rig = new ModelRig(scene)

    // Indexed BoxGeometry stripped of normals (simulating trimesh GLB output)
    const boxGeo = new THREE.BoxGeometry(10, 20, 30)
    boxGeo.deleteAttribute('normal')
    expect(boxGeo.getAttribute('normal')).toBeUndefined()

    const mesh = new THREE.Mesh(boxGeo)
    const group = new THREE.Group()
    group.add(mesh)

    const vertices = rig.setModelObject(group)
    expect(vertices).not.toBeNull()
    expect(vertices!.length).toBeGreaterThan(0)

    // Inspect resulting mesh geometry inside modelNode
    let normAttr: THREE.BufferAttribute | undefined
    rig.modelNode.traverse((obj) => {
      const m = obj as THREE.Mesh
      if (m.isMesh && m.geometry) {
        normAttr = m.geometry.getAttribute('normal') as THREE.BufferAttribute | undefined
      }
    })
    expect(normAttr).toBeDefined()
    expect(normAttr!.count).toBeGreaterThan(0)

    let hasNonZeroNormal = false
    for (let i = 0; i < normAttr!.count; i++) {
      const nx = normAttr!.getX(i)
      const ny = normAttr!.getY(i)
      const nz = normAttr!.getZ(i)
      const len = Math.hypot(nx, ny, nz)
      expect(len).toBeCloseTo(1, 4)
      if (len > 0.5) hasNonZeroNormal = true
    }
    expect(hasNonZeroNormal).toBe(true)

    rig.dispose()
  })

  it('ensureGeometryNormals also handles non-indexed geometry without normals', () => {
    const geo = new THREE.BufferGeometry()
    geo.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([0, 0, 0, 10, 0, 0, 0, 10, 0], 3),
    )
    const mesh = new THREE.Mesh(geo)
    ensureGeometryNormals(mesh)
    const normal = mesh.geometry.getAttribute('normal')
    expect(normal).toBeDefined()
    expect(normal.getZ(0)).toBeCloseTo(1, 5)
    mesh.geometry.dispose()
  })

  it('strips XYZE and E handles from TransformControls rotate gizmo and picker', () => {
    const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 1000)
    const fakeDom = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      style: {},
    } as unknown as HTMLElement
    const tc = new TransformControls(camera, fakeDom)
    restrictRotateGizmoToSingleAxes(tc)

    const helperRoot = tc.getHelper() as unknown as THREE.Object3D
    let gizmoRotateNames: string[] = []
    let pickerRotateNames: string[] = []
    helperRoot.traverse((obj) => {
      const g = obj as unknown as {
        gizmo?: { rotate?: THREE.Object3D }
        picker?: { rotate?: THREE.Object3D }
      }
      if (g.gizmo?.rotate) {
        gizmoRotateNames = g.gizmo.rotate.children.map((c) => c.name)
      }
      if (g.picker?.rotate) {
        pickerRotateNames = g.picker.rotate.children.map((c) => c.name)
      }
    })

    expect(gizmoRotateNames).not.toContain('XYZE')
    expect(gizmoRotateNames).not.toContain('E')
    expect(new Set(gizmoRotateNames)).toEqual(new Set(['X', 'Y', 'Z']))

    expect(pickerRotateNames).not.toContain('XYZE')
    expect(pickerRotateNames).not.toContain('E')
    expect(new Set(pickerRotateNames)).toEqual(new Set(['X', 'Y', 'Z']))

    tc.dispose()
  })
})

describe('Lay on Face quaternion alignment', () => {
  it('rotates an arbitrary face normal cleanly to (0, 0, -1) in rotation space', () => {
    const localNormal: [number, number, number] = [0.6, 0.0, 0.8]
    const currentRot = { x: 15, y: 20, z: -30 }
    const nextRot = computeLayOnFaceRotationDeg(localNormal, currentRot)

    const q = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(
        THREE.MathUtils.degToRad(nextRot.x),
        THREE.MathUtils.degToRad(nextRot.y),
        THREE.MathUtils.degToRad(nextRot.z),
        'XYZ',
      ),
    )
    const aligned = new THREE.Vector3(...localNormal).normalize().applyQuaternion(q)
    expect(aligned.x).toBeCloseTo(0, 4)
    expect(aligned.y).toBeCloseTo(0, 4)
    expect(aligned.z).toBeCloseTo(-1, 4)
  })

  it('handles n_rot ≈ (0, 0, +1) 180-degree singular branch by rotating 180 deg around X axis', () => {
    const nextRot = computeLayOnFaceRotationDeg([0, 0, 1], { x: 0, y: 0, z: 0 })
    expect(nextRot.x).toBeCloseTo(180, 3)
    expect(nextRot.y).toBeCloseTo(0, 3)
    expect(nextRot.z).toBeCloseTo(0, 3)

    const nextRotWithZ = computeLayOnFaceRotationDeg([0, 0, 1], { x: 0, y: 0, z: 45 })
    const q = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(
        THREE.MathUtils.degToRad(nextRotWithZ.x),
        THREE.MathUtils.degToRad(nextRotWithZ.y),
        THREE.MathUtils.degToRad(nextRotWithZ.z),
        'XYZ',
      ),
    )
    const aligned = new THREE.Vector3(0, 0, 1).applyQuaternion(q)
    expect(aligned.x).toBeCloseTo(0, 4)
    expect(aligned.y).toBeCloseTo(0, 4)
    expect(aligned.z).toBeCloseTo(-1, 4)
  })

  it.each([1, -1])('aligns a nearly collinear face on the %i Z side', (sign) => {
    const normal: [number, number, number] = [0.0005, -0.0004, sign]
    const rotation = computeLayOnFaceRotationDeg(normal, { x: 0, y: 0, z: 0 })
    const radians = THREE.MathUtils.degToRad
    const aligned = new THREE.Vector3(...normal).normalize().applyEuler(new THREE.Euler(
      radians(rotation.x), radians(rotation.y), radians(rotation.z),
    ))
    expect(aligned.distanceTo(new THREE.Vector3(0, 0, -1))).toBeLessThan(0.00002)
  })

  it('corrects local normal by normalize(n_local / k) so non-uniformly scaled oblique faces lay flat on bed', () => {
    // Oblique face with local normal (1, 1, 1) passing through (10, 0, 0), (0, 10, 0), (0, 0, 10)
    const localNormal: [number, number, number] = [1, 1, 1]
    const localScale = { x: 2.0, y: 0.75, z: 1.5 }
    const currentRot = { x: 18, y: -27, z: 40 }
    const nextRot = computeLayOnFaceRotationDeg(localNormal, currentRot, localScale)

    const transform: ModelTransform = {
      position_mm: { x: 100, y: 100, z: 50 },
      rotation_deg: nextRot,
      scale: localScale,
      shrinkage: { x: 1.12, y: 1.18, z: 1.25 },
    }
    const p1 = transformPointFourStep(10, 0, 0, transform)
    const p2 = transformPointFourStep(0, 10, 0, transform)
    const p3 = transformPointFourStep(0, 0, 10, transform)
    // All three vertices of the stretched oblique face must share the exact same world Z height.
    expect(p1[2]).toBeCloseTo(p2[2], 3)
    expect(p2[2]).toBeCloseTo(p3[2], 3)

    // And an interior point (0, 0, 0) on the opposite side of the normal must sit strictly ABOVE the face.
    const interior = transformPointFourStep(0, 0, 0, transform)
    expect(interior[2]).toBeGreaterThan(p1[2] + 1)
  })

  it('rejects a back candidate occluded by the model surface', () => {
    const scene = new THREE.Scene()
    const rig = new ModelRig(scene)
    const overlay = new LayOnFaceOverlay(rig.modelNode)
    const solid = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2))
    rig.setModelObject(solid)
    const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100)
    camera.position.z = 10
    camera.lookAt(0, 0, 0)
    overlay.setActive(true)
    const ndc = new THREE.Vector2(0.02, 0)
    for (const z of [-1, 1]) {
      overlay.setCandidateFaces([{
        id: z, area: 2, normal: [0, 0, z], centroid: [0, 0, z],
        triangles: [[-1, -1, z, 1, -1, z, 0, 1, z]],
      }])
      expect(overlay.handlePointerMove(ndc, camera, solid)?.id).toBe(z === 1 ? 1 : undefined)
      expect(overlay.pickFace(ndc, camera, solid)?.id).toBe(z === 1 ? 1 : undefined)
    }
    overlay.dispose()
    rig.dispose()
  })
})

it('evicts the least recent bitmap under either cache limit and reserves active layer bytes', () => {
  expect(new SharedLayerLruCache().capacity).toBe(30)
  const cache = new SharedLayerLruCache(2, 48)
  const bitmap = () => ({ width: 2, height: 2, close: vi.fn() } as ImageBitmap)
  const first = bitmap()
  const second = bitmap()
  const third = bitmap()
  cache.set(1, first)
  cache.set(2, second)
  cache.set(1, cache.take(1)!)
  cache.set(3, third)
  expect(second.close).toHaveBeenCalledOnce()
  expect(cache.has(1)).toBe(true)
  cache.reserve(40)
  expect(cache.size).toBe(0)
  expect(first.close).toHaveBeenCalledOnce()
  expect(third.close).toHaveBeenCalledOnce()
})

describe('V2 slice estimates and layer midpoints', () => {
  it('computes ceiling pixel dimensions and preserves the nominal midpoint when it fits', () => {
    const est = computeSliceEstimates(
      { x: 200, y: 200, z: 150 },
      { layer_height_um: 100, dpi: 600 },
      { min: [50, 50, 5], max: [150, 150, 43.95], size: [100, 100, 38.95] },
    )
    expect(est.mmPerPx).toBeCloseTo(25.4 / 600, 8)
    expect(est.imageWidthPx).toBe(4725)
    expect(est.imageHeightPx).toBe(4725)
    expect(est.estimatedLayers).toBe(440)
    expect(computeLayerZMm(0, 100, 43.95)).toBeCloseTo(0.05, 6)
    expect(computeLayerZMm(439, 100, 43.95)).toBeCloseTo(43.95, 6)
    expect(computeLayerZMm(50, 100, 5.08)).toBeCloseTo(5.05, 6)
    expect(computeLayerZMm(50, 100, 5.04)).toBeCloseTo(5.02, 6)
    expect(matchBuildVolumePresetId({ x: 200, y: 200, z: 150 })).toBe('desktop')
  })
})

describe('P0 frontend performance optimizations', () => {
  it('P0-1: OnDemandRenderLoop stops scheduling after damping converges and skips when inactive or hidden', () => {
    const queue: Array<() => void> = []
    let nextId = 1
    let hidden = false
    let dampingFramesRemaining = 2
    const onActivated = vi.fn()

    const loop = new OnDemandRenderLoop({
      isDocumentHidden: () => hidden,
      scheduleFrame: (cb) => {
        queue.push(cb)
        return nextId++
      },
      cancelFrame: vi.fn(),
      onActivated,
      onRenderFrame: () => {
        if (dampingFramesRemaining > 0) {
          dampingFramesRemaining -= 1
          return true
        }
        return false
      },
    })

    // First requestRender triggers 2 damping frames + 1 settled frame = 3 frames, then stops
    loop.requestRender()
    expect(queue).toHaveLength(1)
    let executed = 0
    while (queue.length > 0) {
      const cb = queue.shift()!
      cb()
      executed += 1
    }
    expect(executed).toBe(3)
    expect(loop.hasPendingFrame()).toBe(false)

    // When active=false, requestRender must NOT schedule frames
    loop.setActive(false)
    loop.requestRender()
    expect(queue).toHaveLength(0)
    expect(loop.hasPendingFrame()).toBe(false)

    // Re-activating triggers onActivated (resize) and schedules a fresh frame
    loop.setActive(true)
    expect(onActivated).toHaveBeenCalledTimes(1)
    expect(queue).toHaveLength(1)

    // Tab hidden cancels pending frame and ignores requests until visible
    hidden = true
    loop.handleVisibilityChange()
    expect(loop.hasPendingFrame()).toBe(false)
    loop.requestRender()
    expect(queue).toHaveLength(1) // no new frame appended
  })

  it('P0-2: ModelRig only marks materials needsUpdate when clipping plane count changes (0 <-> 1)', () => {
    const scene = new THREE.Scene()
    const rig = new ModelRig(scene)
    const planeA = new THREE.Plane(new THREE.Vector3(0, 0, -1), 1.0)
    const planeB = new THREE.Plane(new THREE.Vector3(0, 0, -1), 2.5)
    const ghostPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), -1.0)

    const v0 = rig.validMaterial.version
    const i0 = rig.invalidMaterial.version
    const g0 = rig.ghostMaterial.version

    // 0 -> 1: must trigger shader recompile once
    rig.setClipPlanes([planeA])
    rig.setGhostVisible(true, ghostPlane)
    expect(rig.validMaterial.version).toBe(v0 + 1)
    expect(rig.invalidMaterial.version).toBe(i0 + 1)
    expect(rig.ghostMaterial.version).toBe(g0 + 1)

    // 1 -> 1 across layer scrubs: must NOT increment material.version
    planeA.constant = 1.5
    rig.setClipPlanes([planeA])
    rig.setClipPlanes([planeB])
    ghostPlane.constant = -2.5
    rig.setGhostVisible(true, ghostPlane)
    expect(rig.validMaterial.version).toBe(v0 + 1)
    expect(rig.invalidMaterial.version).toBe(i0 + 1)
    expect(rig.ghostMaterial.version).toBe(g0 + 1)

    // 1 -> 0 when leaving preview: must trigger shader recompile once
    rig.setClipPlanes(null)
    rig.setGhostVisible(false, null)
    expect(rig.validMaterial.version).toBe(v0 + 2)
    expect(rig.invalidMaterial.version).toBe(i0 + 2)
    expect(rig.ghostMaterial.version).toBe(g0 + 2)

    rig.dispose()
  })

})

describe('3D slice preview', () => {
  it('starts with clip preview closed and has no legacy nozzle strip state', () => {
    setActivePinia(createPinia())
    const store = useSlicerStore()
    expect(store.clipPreviewEnabled).toBe(false)
    expect(Object.keys(store).some((key) => /nozzle/i.test(key))).toBe(false)
  })

  it('exits clip preview and lay-on-face when setGizmoMode("view") is invoked', () => {
    setActivePinia(createPinia())
    const store = useSlicerStore()
    store.uploadedModel = {
      model_id: 'mdl_mode',
      filename: 'mode.step',
      format: 'step',
      preview_mesh_url: '/api/models/mdl_mode/mesh.glb',
      raw_extents_mm: [20, 20, 20],
      triangle_count: 12,
      is_watertight: true,
      cached: false,
      candidate_faces: [],
      warnings: [],
    }
    store.onPreviewMeshLoaded(
      new Float32Array([
        -10, -10, -10,
        10, -10, -10,
        10, 10, -10,
        -10, 10, -10,
        -10, -10, 10,
        10, -10, 10,
        10, 10, 10,
        -10, 10, 10,
      ]),
      store.loadRevision,
    )

    store.toggleLayOnFace(true)
    expect(store.layOnFaceActive).toBe(true)
    expect(store.gizmoMode).toBe('view')
    store.setGizmoMode('view')
    expect(store.layOnFaceActive).toBe(false)

    store.sliceJob = {
      job_id: 'job_mode',
      model_id: 'mdl_mode',
      status: 'completed',
      progress: 1,
      completed_layers: 3,
      total_layers: 3,
      image_width_px: 20,
      image_height_px: 20,
      mm_per_px: 0.05,
      error: null,
      layers_meta: [],
      transformed_bounds_mm: { min: [0, 0, 0], max: [20, 20, 20], size: [20, 20, 20] },
    }
    store.setClipPreviewEnabled(true)
    expect(store.clipPreviewEnabled).toBe(true)
    store.setGizmoMode('view')
    expect(store.clipPreviewEnabled).toBe(false)
  })

  it.each([[true, false], [false, true], [true, true]])(
    'aligns transformed model, ghost and raster with mirror X=%s, Y=%s', (mirror_x, mirror_y) => {
      const scene = new THREE.Scene()
      const rig = new ModelRig(scene)
      const preview = new SliceClipPreview(scene, rig)
      const solid = new THREE.Mesh(new THREE.BoxGeometry(4, 6, 2))
      const texture = new THREE.Texture()
      rig.setModelObject(solid)
      const transform: ModelTransform = {
        position_mm: { x: 115, y: 90, z: 10 },
        rotation_deg: { x: 15, y: -20, z: 35 },
        scale: { x: 1.2, y: 0.9, z: 1.4 },
        shrinkage: { x: 1.05, y: 1.3, z: 1.1 },
      }
      const localPoint = new THREE.Vector3(2, -3, 1)
      const [x, y, z] = transformPointFourStep(2, -3, 1, transform)
      const display = { polarity: 'white_jet' as const, mirror_x, mirror_y, ghost_enabled: true }
      const state = {
        enabled: true, zMm: z, bedSize: { x: 200, y: 180, z: 150 },
        rasterWidthMm: 200.025, rasterHeightMm: 180.025, texture, display,
      }

      preview.update(state)
      rig.applyTransform(transform)
      const quad = preview.group.children[0] as THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>
      const { width, height } = quad.geometry.parameters
      const { uMirrorX, uMirrorY } = quad.material.uniforms
      expect([uMirrorX.value, uMirrorY.value]).toEqual([Number(mirror_x), Number(mirror_y)])
      const slicePoint = quad.localToWorld(new THREE.Vector3(
        (x - width / 2) * (uMirrorX.value ? -1 : 1),
        (y - height / 2) * (uMirrorY.value ? -1 : 1),
        -0.01,
      ))
      expect(slicePoint.x).toBeCloseTo(mirror_x ? width - x : x, 8)
      expect(slicePoint.y).toBeCloseTo(mirror_y ? height - y : y, 8)
      expect(rig.ghostNode.visible).toBe(true)
      expect(rig.getModelObject()!.localToWorld(localPoint.clone()).distanceTo(slicePoint)).toBeLessThan(1e-8)
      expect(rig.ghostNode.children[0].localToWorld(localPoint.clone()).distanceTo(slicePoint)).toBeLessThan(1e-8)
      expect(rig.validMaterial.clippingPlanes![0].distanceToPoint(slicePoint)).toBeCloseTo(0, 8)
      expect(rig.gizmoProxy.position.toArray()).toEqual([115, 90, 10])

      preview.update({ ...state, enabled: false })
      expect(rig.ghostNode.visible).toBe(false)
      expect(rig.validMaterial.clippingPlanes).toBeNull()
      expect(rig.getModelObject()!.localToWorld(localPoint.clone()).distanceTo(new THREE.Vector3(x, y, z))).toBeLessThan(1e-8)
      preview.dispose()
      rig.dispose()
      texture.dispose()
    },
  )

  it('samples top-first bitmap rows on the padded raster and keeps the discard mask for both polarities', () => {
    const scene = new THREE.Scene()
    const rig = new ModelRig(scene)
    const preview = new SliceClipPreview(scene, rig)
    const texture = createNearestSliceTexture({ width: 3, height: 2 } as ImageBitmap)
    const display = { polarity: 'white_jet' as const, mirror_x: true, mirror_y: true, ghost_enabled: false }
    const state = { enabled: true, zMm: 0.05, bedSize: { x: 2.6, y: 1.8, z: 10 },
      rasterWidthMm: 3, rasterHeightMm: 2, texture, display }
    preview.update(state)
    const quad = preview.group.children[0] as THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>
    expect(quad.geometry.parameters).toMatchObject({ width: 3, height: 2 })
    expect(quad.position.toArray().slice(0, 2)).toEqual([1.5, 1])
    expect(quad.position.z).toBeCloseTo(0.06)
    expect(texture.flipY).toBe(false)
    expect(texture.minFilter).toBe(THREE.NearestFilter)
    const { fragmentShader, uniforms } = quad.material
    expect(fragmentShader).toMatch(/vec2\(vUv.x, 1.0 - vUv.y\);\s*if \(uMirrorX[^\n]*\n\s*if \(uMirrorY/)
    expect(fragmentShader).toContain('if (sampleVal < 0.5) discard;')
    expect(uniforms.uMirrorX.value).toBe(1)
    expect(uniforms.uMirrorY.value).toBe(1)
    const whiteJetColor = uniforms.uColor.value.getHex()
    preview.update({ ...state, display: { ...display, polarity: 'black_jet' } })
    expect(uniforms.uColor.value.getHex()).not.toBe(whiteJetColor)
    expect(uniforms.uTexture.value).toBe(texture)
    preview.dispose()
    rig.dispose()
    texture.dispose()
  })

  it('downsamples the 3D texture to the device limit while retaining the original bitmap', () => {
    const context = { imageSmoothingEnabled: true, drawImage: vi.fn() }
    const canvas = { width: 0, height: 0, getContext: () => context }
    const bitmap = { width: 6, height: 4, close: vi.fn() } as ImageBitmap
    vi.stubGlobal('document', { createElement: () => canvas })
    try {
      const texture = createNearestSliceTexture(bitmap, 3)
      expect(texture.image).toBe(canvas)
      expect(texture.flipY).toBe(false)
      expect(context.imageSmoothingEnabled).toBe(false)
      expect(context.drawImage).toHaveBeenCalledWith(bitmap, 0, 0, 3, 2)
      texture.dispose()
      expect(bitmap.close).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('decodes 1-bit filter-0 PNGs into compact R8 DataTextures and toggles SliceClipPreview packed mode', async () => {
    async function build1BitPng(width: number, height: number, raw: Uint8Array<ArrayBuffer>, bitDepth = 1): Promise<ArrayBuffer> {
      const chunk = (type: string, payload: Uint8Array) => {
        const out = new Uint8Array(12 + payload.length)
        const dv = new DataView(out.buffer)
        dv.setUint32(0, payload.length)
        for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
        out.set(payload, 8)
        return out
      }
      const ihdr = new Uint8Array(13)
      const ihdrDv = new DataView(ihdr.buffer)
      ihdrDv.setUint32(0, width)
      ihdrDv.setUint32(4, height)
      ihdr[8] = bitDepth
      ihdr[9] = 0 // grayscale
      const idatBuf = await new Response(
        new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate')),
      ).arrayBuffer()
      const idat = new Uint8Array(idatBuf)
      const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      const parts = [sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', new Uint8Array(0))]
      const total = parts.reduce((sum, p) => sum + p.length, 0)
      const joined = new Uint8Array(total)
      let offset = 0
      for (const p of parts) {
        joined.set(p, offset)
        offset += p.length
      }
      return joined.buffer
    }

    // 11x2 image -> stride = 1 + ceil(11/8) = 3 bytes/row (not a multiple of 4!)
    const raw = new Uint8Array([
      0, 0b1010_0101, 0b1100_0000,
      0, 0b0101_1010, 0b0010_0000,
    ])
    const pngBuf = await build1BitPng(11, 2, raw)
    const packed = await decode1BitPngPacked(pngBuf, 4096)
    expect(packed).not.toBeNull()
    expect(packed!.width).toBe(11)
    expect(packed!.height).toBe(2)
    expect(packed!.stride).toBe(3)
    expect(imageBytes(packed!)).toBe(6)
    expect(Array.from(packed!.data)).toEqual(Array.from(raw))

    // Non-zero filter byte, non-1-bit depth, or exceeding maxTextureSize safely falls back (returns null)
    const nonZeroFilter = raw.slice()
    nonZeroFilter[3] = 1
    expect(await decode1BitPngPacked(await build1BitPng(11, 2, nonZeroFilter), 4096)).toBeNull()
    expect(await decode1BitPngPacked(await build1BitPng(11, 2, raw, 8), 4096)).toBeNull()
    expect(await decode1BitPngPacked(pngBuf, 2)).toBeNull() // stride=3 > maxTextureSize=2

    // Verify DataTexture configuration and SliceClipPreview uniform switching
    const packedTex = createPacked1BitSliceTexture(packed!)
    expect(packedTex.format).toBe(THREE.RedFormat)
    expect(packedTex.unpackAlignment).toBe(1)
    expect(packedTex.flipY).toBe(false)
    expect(packedTex.minFilter).toBe(THREE.NearestFilter)
    expect(packedTex.magFilter).toBe(THREE.NearestFilter)
    expect(textureBytes(packedTex, packed!)).toBe(6)

    const scene = new THREE.Scene()
    const rig = new ModelRig(scene)
    const preview = new SliceClipPreview(scene, rig)
    const display = { polarity: 'white_jet' as const, mirror_x: false, mirror_y: false, ghost_enabled: false }
    const baseState = {
      enabled: true, zMm: 0.1, bedSize: { x: 11, y: 2, z: 10 },
      rasterWidthMm: 11, rasterHeightMm: 2, display,
    }
    preview.update({ ...baseState, texture: packedTex })
    const quad = preview.group.children[0] as THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>
    expect(quad.material.uniforms.uPackedMode.value).toBe(1)
    expect((quad.material.uniforms.uPackedSize.value as THREE.Vector3).toArray()).toEqual([11, 2, 3])

    // Switching back to RGBA fallback texture resets uPackedMode to 0
    const rgbaTex = new THREE.Texture()
    preview.update({ ...baseState, texture: rgbaTex })
    expect(quad.material.uniforms.uPackedMode.value).toBe(0)

    // Exhaustively verify the shader bit-extraction formula over all 256 byte values x 8 bit positions
    for (let byteVal = 0; byteVal <= 255; byteVal++) {
      for (let bitIndex = 0; bitIndex < 8; bitIndex++) {
        const expected = (byteVal >> bitIndex) & 1
        const shaderBit = Math.floor((byteVal + 0.5) / 2 ** bitIndex) % 2
        expect(shaderBit).toBe(expected)
      }
    }

    preview.dispose()
    rig.dispose()
    packedTex.dispose()
    rgbaTex.dispose()
  })

  it('registers multiple distinct model templates in ModelRig and renders heterogeneous extra instances', () => {
    const scene = new THREE.Scene()
    const rig = new ModelRig(scene)
    const meshA = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 10))
    const meshB = new THREE.Mesh(new THREE.BoxGeometry(20, 4, 6))
    const geoA = meshA.geometry
    const geoB = meshB.geometry

    rig.registerModelTemplate('mdl_a', meshA)
    rig.registerModelTemplate('mdl_b', meshB)
    expect(rig.hasModelTemplate('mdl_a')).toBe(true)
    expect(rig.hasModelTemplate('mdl_b')).toBe(true)

    rig.setActiveModel('mdl_a')
    const baseTr: ModelTransform = {
      position_mm: { x: 20, y: 20, z: 5 },
      rotation_deg: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
      shrinkage: { x: 1, y: 1, z: 1 },
    }
    rig.syncExtraInstances([
      { id: 'inst_b', modelId: 'mdl_b', transform: baseTr, outOfBounds: false, colliding: false },
    ])

    const activeMeshes: THREE.Mesh[] = []
    rig.getModelObject()?.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) activeMeshes.push(o as THREE.Mesh)
    })
    const extraMeshes: THREE.Mesh[] = []
    rig.getExtraInstancesRoot().traverse((o) => {
      if ((o as THREE.Mesh).isMesh) extraMeshes.push(o as THREE.Mesh)
    })
    expect(activeMeshes[0].geometry).toBe(geoA)
    expect(extraMeshes[0].geometry).toBe(geoB)

    // Switch active to mdl_b without losing mdl_a template
    rig.setActiveModel('mdl_b')
    const switched: THREE.Mesh[] = []
    rig.getModelObject()?.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) switched.push(o as THREE.Mesh)
    })
    expect(switched[0].geometry).toBe(geoB)
    expect(rig.hasModelTemplate('mdl_a')).toBe(true)

    rig.dispose()
  })
})

describe('Operation-end bed drop & free Z translate regressions', () => {
  function setupStoreWithBoxModel() {
    setActivePinia(createPinia())
    const store = useSlicerStore()
    store.setBuildVolume({ x: 200, y: 200, z: 150 })
    store.uploadedModel = {
      model_id: 'mdl_reg',
      filename: 'asymmetric.step',
      format: 'step',
      preview_mesh_url: '/api/models/mdl_reg/mesh.glb',
      raw_extents_mm: [40, 30, 20],
      triangle_count: 12,
      is_watertight: true,
      cached: false,
      candidate_faces: [
        {
          id: 0,
          normal: [0, 1, 0],
          centroid: [0, 15, 0],
          area: 800,
          triangles: [[-20, 15, -10, 20, 15, -10, 20, 15, 10]],
        },
      ],
      warnings: [],
    }
    const vertices = new Float32Array([
      -20, -15, -10,
      20, -15, -10,
      20, 15, -10,
      -20, 15, -10,
      -20, -15, 10,
      20, -15, 10,
      20, 15, 10,
      -20, 15, 10,
    ])
    store.onPreviewMeshLoaded(vertices, store.loadRevision)
    store.centerXY()
    store.dropToBed()
    return store
  }

  it('removes autoDrop switch/state/setAutoDrop completely from store', () => {
    const store = setupStoreWithBoxModel()
    expect('autoDrop' in store).toBe(false)
    expect('setAutoDrop' in store).toBe(false)
  })

  it('does NOT drop to bed during gizmo drag (objectChange), and drops ONCE on rotate drag end using world AABB', () => {
    const store = setupStoreWithBoxModel()
    const scene = new THREE.Scene()
    const rig = new ModelRig(scene)
    rig.applyTransform(store.transform)

    // Initial centered & dropped state: z = 10, bottomZ = 0
    expect(store.transform.position_mm.z).toBeCloseTo(10, 3)
    expect(store.bottomZ).toBeCloseTo(0, 3)

    // Apply anisotropic shrinkage first -> drops to 10 * 1.22 = 12.2
    store.applyShrinkagePreset({ x: 1.18, y: 1.18, z: 1.22 })
    expect(store.transform.position_mm.z).toBeCloseTo(12.2, 3)
    expect(store.bottomZ).toBeCloseTo(0, 3)
    rig.applyTransform(store.transform)

    // Simulate active gizmo rotation drag (objectChange): rotate Rx = 90 deg WITHOUT releasing
    store.beginGizmoTransform()
    rig.gizmoProxy.rotation.set(THREE.MathUtils.degToRad(90), 0, 0)
    const live = rig.syncFromGizmoProxy()
    store.syncTransformFromGizmo(
      { x: live.position.x, y: live.position.y, z: live.position.z },
      { x: live.rotationDeg.x, y: live.rotationDeg.y, z: live.rotationDeg.z },
    )

    // Mid-drag: position.z MUST NOT jump/drop while mouse is still held!
    expect(store.transform.rotation_deg.x).toBeCloseTo(90, 2)
    expect(store.transform.position_mm.z).toBeCloseTo(12.2, 3)
    // With Rx=90, half-height is 15 * 1.22 = 18.3, so bottomZ = 12.2 - 18.3 = -6.1 (not 0 yet)
    expect(store.bottomZ).toBeCloseTo(-6.1, 3)

    // Drag ends (dragging-changed -> false) in rotate mode: drops ONCE so world AABB min.z === 0
    store.finishGizmoTransform('rotate')
    expect(store.transform.position_mm.z).toBeCloseTo(18.3, 3)
    expect(store.bottomZ).toBeCloseTo(0, 3)

    rig.dispose()
  })

  it('preserves user Z height after explicit Z translate drag end, numeric Z commit, and centerXY()', () => {
    const store = setupStoreWithBoxModel()

    // Explicit Z translate drag via gizmo (pos.z moved to 35)
    store.syncTransformFromGizmo(
      { x: 100, y: 100, z: 35 },
      { x: 0, y: 0, z: 0 },
    )
    store.finishGizmoTransform('translate')
    expect(store.transform.position_mm.z).toBeCloseTo(35, 3)
    expect(store.bottomZ).toBeCloseTo(25, 3)

    // Explicit numeric Z & bottomZ commits preserve user height
    store.setPositionAxis('z', 42)
    expect(store.transform.position_mm.z).toBeCloseTo(42, 3)
    expect(store.bottomZ).toBeCloseTo(32, 3)

    store.setBottomZ(14.5)
    expect(store.bottomZ).toBeCloseTo(14.5, 3)
    expect(store.transform.position_mm.z).toBeCloseTo(24.5, 3)

    // centerXY keeps Z height intact
    store.setPositionAxis('x', 55)
    store.centerXY()
    expect(store.transform.position_mm.x).toBeCloseTo(100, 3)
    expect(store.bottomZ).toBeCloseTo(14.5, 3)

    // Confirmed rotation / scale / shrinkage commits drop to bed; Lay on Face forces drop
    store.setRotationDeg('x', 90)
    expect(store.bottomZ).toBeCloseTo(0, 3)

    store.setBottomZ(12)
    expect(store.bottomZ).toBeCloseTo(12, 3)
    store.setScaleAxisPct('x', 150)
    expect(store.bottomZ).toBeCloseTo(0, 3)
    expect(store.transform.scale).toEqual({ x: 1.5, y: 1.5, z: 1.5 })

    store.setBottomZ(8)
    store.setShrinkageAxis('z', 1.2)
    expect(store.bottomZ).toBeCloseTo(0, 3)

    store.setBottomZ(15)
    store.applyLayOnFace(store.uploadedModel!.candidate_faces[0])
    expect(store.bottomZ).toBeCloseTo(0, 3)
  })

  it('restores snapshot without dropping when cancelling a rotation drag on a hovering model', () => {
    const store = setupStoreWithBoxModel()
    store.setBottomZ(15)
    expect(store.bottomZ).toBeCloseTo(15, 3)

    // Begin rotation drag while hovering at bottomZ=15
    store.beginGizmoTransform()
    store.syncTransformFromGizmo(
      { x: store.transform.position_mm.x, y: store.transform.position_mm.y, z: store.transform.position_mm.z },
      { x: 45, y: 12, z: 0 },
    )
    expect(store.transform.rotation_deg.x).toBeCloseTo(45, 2)

    // Cancel drag (pointercancel / Escape / blur / detach): must restore snapshot and NOT drop to 0
    store.cancelGizmoTransform()
    expect(store.transform.rotation_deg.x).toBeCloseTo(0, 2)
    expect(store.transform.rotation_deg.y).toBeCloseTo(0, 2)
    expect(store.bottomZ).toBeCloseTo(15, 3)
    expect(store.sliceDirty).toBe(false)
  })

  it('does NOT drop to bed or mark dirty on no-op gizmo release or unchanged numeric confirmations', () => {
    const store = setupStoreWithBoxModel()
    store.setBottomZ(15)

    // No-op gizmo rotate click (begin -> finish without transform delta)
    store.beginGizmoTransform()
    store.finishGizmoTransform('rotate')
    expect(store.bottomZ).toBeCloseTo(15, 3)
    expect(store.sliceDirty).toBe(false)

    // Unchanged numeric confirmations for rotation, scale, shrinkage
    store.setRotationDeg('x', 0)
    store.setScaleAxisPct('x', 100)
    store.setShrinkageAxis('x', 1.0)
    store.applyShrinkagePreset({ x: 1.0, y: 1.0, z: 1.0 })
    expect(store.bottomZ).toBeCloseTo(15, 3)
    expect(store.sliceDirty).toBe(false)
  })

  it('supports 3-axis independent scaling and proportional lock ratio preservation', () => {
    const store = setupStoreWithBoxModel()
    expect(store.scaleUniformLock).toBe(true)
    expect(store.transform.scale).toEqual({ x: 1, y: 1, z: 1 })

    // Unlock -> independent Y stretch to 200%
    store.setScaleUniformLock(false)
    store.setBottomZ(10)
    store.setScaleAxisPct('y', 200)
    expect(store.transform.scale).toEqual({ x: 1, y: 2, z: 1 })
    expect(store.bottomZ).toBeCloseTo(0, 3)

    // Re-lock -> changing X from 100% to 150% scales Y/Z proportionally to 300% / 150%
    store.setScaleUniformLock(true)
    store.setScaleAxisPct('x', 150)
    expect(store.transform.scale.x).toBeCloseTo(1.5, 6)
    expect(store.transform.scale.y).toBeCloseTo(3.0, 6)
    expect(store.transform.scale.z).toBeCloseTo(1.5, 6)
    expect(store.bottomZ).toBeCloseTo(0, 3)

    // Locked boundary clamping preserves 1:2:1 ratio without exceeding 1000% on Y
    store.setScaleAxisPct('x', 600)
    expect(store.transform.scale.x).toBeCloseTo(5.0, 6)
    expect(store.transform.scale.y).toBeCloseTo(10.0, 6)
    expect(store.transform.scale.z).toBeCloseTo(5.0, 6)
  })
})

describe('V3 build chamber -Z transparent grid & billboard axis sprites', () => {
  it('uses FrontSide plate, gl_FrontFacing transparent grid shader, Sprite X/Y/Z labels, and flat scale labels', () => {
    const mockCtx = {
      font: '',
      textAlign: '',
      textBaseline: '',
      fillStyle: '',
      measureText: () => ({ width: 24 }),
      scale: vi.fn(),
      clearRect: vi.fn(),
      fillText: vi.fn(),
    }
    vi.stubGlobal('document', {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => mockCtx,
      }),
    })
    try {
      const bedGroup = new THREE.Group()
      const fakeMgr = {
        bedGroup,
        keyLight: new THREE.DirectionalLight(),
        keyLightTarget: new THREE.Object3D(),
        rimLight: new THREE.DirectionalLight(),
        fillLight: new THREE.DirectionalLight(),
        requestRender: vi.fn(),
      }

      SceneManager.prototype.rebuildBuildChamber.call(fakeMgr, { x: 200, y: 200, z: 200 })

      const plate = bedGroup.getObjectByName('bed-plate') as THREE.Mesh<
        THREE.PlaneGeometry,
        THREE.MeshStandardMaterial
      >
      expect(plate).toBeDefined()
      expect(plate.material.side).toBe(THREE.FrontSide)

      const grid = bedGroup.getObjectByName('bed-grid') as THREE.Mesh<
        THREE.PlaneGeometry,
        THREE.ShaderMaterial
      >
      expect(grid).toBeDefined()
      expect(grid.material.side).toBe(THREE.DoubleSide)
      expect(grid.material.transparent).toBe(true)
      expect(grid.material.fragmentShader).toContain('gl_FrontFacing')
      expect(grid.material.fragmentShader).toContain('discard')

      const sprites = bedGroup.children.filter((child) => (child as THREE.Sprite).isSprite)
      expect(sprites.map((s) => s.name).sort()).toEqual([
        'axis-label-X',
        'axis-label-Y',
        'axis-label-Z',
      ])

      // Scale ticks numbers and dimension caption remain flat PlaneGeometry meshes (not sprites)
      const flatLabelMeshes = bedGroup.children.filter(
        (child) =>
          (child as THREE.Mesh).isMesh &&
          ((child as THREE.Mesh).material as THREE.MeshBasicMaterial).isMeshBasicMaterial &&
          Boolean(((child as THREE.Mesh).material as THREE.MeshBasicMaterial).map),
      )
      expect(flatLabelMeshes.length).toBeGreaterThanOrEqual(7) // 3 X ticks + 3 Y ticks + 1 dimension caption

      // Rebuilding chamber disposes sprite materials without disposing Three.js's shared Sprite geometry
      const sharedSpriteGeo = (sprites[0] as THREE.Sprite).geometry
      const geoDisposeSpy = vi.spyOn(sharedSpriteGeo, 'dispose')
      disposeObjectHierarchy(bedGroup)
      expect(geoDisposeSpy).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('V4 shell thickness layer-height multiple validation', () => {
  it('allows zero for top/bottom and validates float-sensitive integer multiples', () => {
    expect(isLayerHeightMultiple(0, 100)).toBe(true)
    expect(isLayerHeightMultiple(0.3, 100)).toBe(true)
    expect(isLayerHeightMultiple(0.075, 25)).toBe(true)
    expect(isLayerHeightMultiple(1.05, 100)).toBe(false)
    expect(isLayerHeightMultiple(0.25, 100)).toBe(false)
    expect(isLayerHeightMultiple(0.1, 30)).toBe(false)

    expect(
      validateShellLayerMultiples({
        layer_height_um: 100,
        top_thickness_mm: 0.3,
        bottom_thickness_mm: 0,
      }),
    ).toEqual([])
    const errors = validateShellLayerMultiples({
      layer_height_um: 100,
      top_thickness_mm: 1.05,
      bottom_thickness_mm: 0.25,
    })
    expect(errors).toHaveLength(2)
    expect(errors[0]).toContain('顶层厚')
    expect(errors[1]).toContain('底层厚')
  })
})

describe('V4 3D selection highlight overlay & ModelRig outline', () => {
  it('renders Z=0 footprint fill + border + 8-corner L-brackets and swaps accent/danger cleanly', () => {
    const scene = new THREE.Scene()
    const overlay = new SelectionOverlay(scene)
    const bounds = {
      min: [10, 20, 0] as [number, number, number],
      max: [50, 60, 30] as [number, number, number],
      size: [40, 40, 30] as [number, number, number],
    }

    overlay.update([{ bounds, outOfBounds: false }], true)
    expect(overlay.group.visible).toBe(true)
    expect(overlay.group.children).toHaveLength(3)

    const fill = overlay.group.getObjectByName('selection-footprint-fill') as THREE.Mesh
    const border = overlay.group.getObjectByName('selection-footprint-border') as THREE.LineLoop
    const brackets = overlay.group.getObjectByName('selection-corner-brackets') as THREE.LineSegments
    expect(fill.material).toBe(overlay.accentFillMaterial)
    expect(border.material).toBe(overlay.accentLineMaterial)
    expect(brackets.material).toBe(overlay.accentLineMaterial)
    // 8 corners * 3 axes * 2 vertices = 48 vertices (no full wireframe cage)
    expect(brackets.geometry.getAttribute('position').count).toBe(48)

    const disposeSpy = vi.spyOn(brackets.geometry, 'dispose')
    overlay.update([{ bounds, outOfBounds: true }], true)
    expect(disposeSpy).toHaveBeenCalledTimes(1)
    expect(
      (overlay.group.getObjectByName('selection-footprint-fill') as THREE.Mesh).material,
    ).toBe(overlay.dangerFillMaterial)
    expect(
      (overlay.group.getObjectByName('selection-corner-brackets') as THREE.LineSegments).material,
    ).toBe(overlay.dangerLineMaterial)

    overlay.update([], false)
    expect(overlay.group.visible).toBe(false)
    expect(overlay.group.children).toHaveLength(0)
    overlay.dispose()
    expect(overlay.group.parent).toBeNull()
  })

  it('builds smooth aOutlineNormal on shared geometry and toggles outline + primary visibility', () => {
    const scene = new THREE.Scene()
    const rig = new ModelRig(scene)
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 10))
    rig.setModelObject(mesh)

    const primaryMesh = rig.getModelObject() as THREE.Mesh
    expect(primaryMesh.geometry.getAttribute('aOutlineNormal')).toBeDefined()
    expect(rig.outlineNode.visible).toBe(true)

    rig.setOutOfBounds(true, false, true)
    expect((rig.outlineNode.children[0] as THREE.Mesh).material).toBe(rig.outlineDangerMaterial)

    rig.setOutOfBounds(false, false, false)
    expect(rig.outlineNode.visible).toBe(false)
    expect(primaryMesh.material).toBe(rig.unselectedMaterial)

    rig.setOutOfBounds(false, false, true)
    expect(rig.outlineNode.visible).toBe(true)
    expect((rig.outlineNode.children[0] as THREE.Mesh).material).toBe(rig.outlineAccentMaterial)

    rig.setPrimaryVisible(false)
    expect(rig.modelNode.visible).toBe(false)
    expect(rig.outlineNode.visible).toBe(false)

    rig.setPrimaryVisible(true)
    rig.setSelectionOutlineEnabled(false)
    expect(rig.modelNode.visible).toBe(true)
    expect(rig.outlineNode.visible).toBe(false)

    rig.dispose()
  })
})

describe('V4 5° stepped rotation dial overlay & dual-zone math', () => {
  it('provides right-handed plane bases, dual-zone snap detection, and readout formatting', () => {
    for (const axis of ['X', 'Y', 'Z'] as const) {
      const { normal, u, v } = getRotatePlaneBasis(axis)
      const cross = new THREE.Vector3().crossVectors(u, v)
      expect(cross.distanceTo(normal)).toBeLessThan(1e-6)
    }

    expect(isPointerInDialSnapZone(10, 26, 34)).toBe(true)
    expect(isPointerInDialSnapZone(30, 26, 34)).toBe(true)
    expect(isPointerInDialSnapZone(36, 26, 34)).toBe(true)
    expect(isPointerInDialSnapZone(45, 26, 34)).toBe(false)
    expect(isPointerInDialSnapZone(60, 26, 34)).toBe(false)

    expect(computeSnappedOrFreeAngleDeg(34.2, true)).toBe(35)
    expect(computeSnappedOrFreeAngleDeg(-12.6, true)).toBe(-15)
    expect(computeSnappedOrFreeAngleDeg(-0.2, true)).toBe(0)
    expect(computeSnappedOrFreeAngleDeg(34.24, false)).toBe(34.2)

    expect(formatRotateReadout('Z', 35, true)).toBe('Z: +35° | 5° 吸附')
    expect(formatRotateReadout('Z', 34.2, false)).toBe('Z: +34.2° | 自由旋转')
    expect(formatRotateReadout('X', -15, true)).toBe('X: -15° | 5° 吸附')

    const inv = computeInvariantDialRadii(
      [40, 20, 10],
      { x: 1.5, y: 1.0, z: 1.0 },
      { x: 1.1, y: 1.1, z: 1.2 },
    )
    expect(inv.outerRadius).toBeGreaterThan(26)
    expect(inv.innerRadius).toBeCloseTo(inv.outerRadius * 0.78, 6)
    expect(
      computeInvariantDialRadii(
        [40, 20, 10],
        { x: 1.5, y: 1.0, z: 1.0 },
        { x: 1.1, y: 1.1, z: 1.2 },
      ),
    ).toEqual(inv)
  })

  it('builds graduated 5/15/45 ticks, drag sweep arc, and disposes cleanly on exit', () => {
    const scene = new THREE.Scene()
    const dial = new RotationDialOverlay(scene)
    const bounds = {
      min: [80, 80, 0] as [number, number, number],
      max: [120, 120, 20] as [number, number, number],
      size: [40, 40, 20] as [number, number, number],
    }

    dial.update({
      enabled: true,
      axis: 'Z',
      center: new THREE.Vector3(100, 100, 10),
      bounds,
      dragging: true,
      startAngleRad: 0,
      deltaDeg: 35,
      snapped: true,
    })
    expect(dial.group.visible).toBe(true)
    expect(dial.staticGroup.getObjectByName('dial-ticks-5')).toBeDefined()
    expect(dial.staticGroup.getObjectByName('dial-ticks-15')).toBeDefined()
    expect(dial.staticGroup.getObjectByName('dial-ticks-45')).toBeDefined()
    expect(dial.sweepGroup.getObjectByName('dial-sweep-fill')).toBeDefined()
    expect(dial.sweepGroup.getObjectByName('dial-sweep-arc')).toBeDefined()
    expect(dial.sweepGroup.getObjectByName('dial-handle-dot')).toBeDefined()
    expect(dial.getHandleWorldPosition()).not.toBeNull()

    dial.update({
      enabled: false,
      axis: 'Z',
      center: new THREE.Vector3(),
      bounds,
      dragging: false,
      startAngleRad: 0,
      deltaDeg: 0,
      snapped: false,
    })
    expect(dial.group.visible).toBe(false)
    expect(dial.staticGroup.children).toHaveLength(0)
    expect(dial.sweepGroup.children).toHaveLength(0)
    expect(dial.getHandleWorldPosition()).toBeNull()

    dial.dispose()
    expect(dial.group.parent).toBeNull()
  })

  it('reskins TransformControls translate gizmo into muted industrial colors and replaces yellow hover with accent blue', () => {
    const xMat = new THREE.MeshBasicMaterial({ color: 0xff0000 })
    const yMat = new THREE.MeshBasicMaterial({ color: 0x00ff00 })
    const zMat = new THREE.MeshBasicMaterial({ color: 0x0000ff })
    const xHandle = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), xMat)
    xHandle.name = 'X'
    const yHandle = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), yMat)
    yHandle.name = 'Y'
    const zHandle = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), zMat)
    zHandle.name = 'Z'

    const translateGroup = new THREE.Group()
    translateGroup.add(xHandle, yHandle, zHandle)

    const gizmoObj = Object.assign(new THREE.Group(), {
      gizmo: { translate: translateGroup },
    })
    gizmoObj.updateMatrixWorld = () => {
      // Simulate Three.js setting the hovered axis to neon yellow (0xffff00)
      xMat.color.setHex(0xffff00)
    }

    const fakeTransformControls = {
      getHelper: () => gizmoObj,
    } as unknown as TransformControls

    styleIndustrialGizmo(fakeTransformControls)
    expect(xMat.color.getHex()).toBe(0xb86b6b)
    expect(yMat.color.getHex()).toBe(0x6b9e78)
    expect(zMat.color.getHex()).toBe(0x5b8bd9)

    gizmoObj.updateMatrixWorld()
    expect(xMat.color.getHex()).toBe(0x3b82f6)

    xMat.dispose()
    yMat.dispose()
    zMat.dispose()
    xHandle.geometry.dispose()
    yHandle.geometry.dispose()
    zHandle.geometry.dispose()
  })
})

import * as THREE from 'three'
import { describe, expect, it, vi } from 'vitest'
import type { ModelTransform } from '../../types/slicer'
import {
  computeCenteredDroppedPosition,
  computePositionZForBottomZ,
  computeRotatedScaledBounds,
  computeTransformedBoundsFromVertices,
  validateBoundsAgainstBuildVolume,
} from '../geometry'
import { LruBitmapCache } from '../lruBitmapCache'
import { computeSliceEstimates, matchBuildVolumePresetId } from '../slicing'

describe('geometry transform & bounds math', () => {
  it('matches Three.js Matrix4 compose with Euler XYZ and anisotropic shrinkage', () => {
    // Asymmetric box centered around origin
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
      uniform_scale: 1.25,
      shrinkage: { x: 1.18, y: 1.18, z: 1.22 },
    }

    const pureBounds = computeTransformedBoundsFromVertices(rawVertices, transform)

    // Compute exact reference bounds using Three.js Mesh/Matrix4
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(rawVertices, 3))
    const mesh = new THREE.Mesh(geo)
    mesh.scale.set(
      transform.uniform_scale * transform.shrinkage.x,
      transform.uniform_scale * transform.shrinkage.y,
      transform.uniform_scale * transform.shrinkage.z,
    )
    mesh.rotation.order = 'XYZ'
    mesh.rotation.set(
      THREE.MathUtils.degToRad(transform.rotation_deg.x),
      THREE.MathUtils.degToRad(transform.rotation_deg.y),
      THREE.MathUtils.degToRad(transform.rotation_deg.z),
    )
    mesh.position.set(transform.position_mm.x, transform.position_mm.y, transform.position_mm.z)
    mesh.updateMatrixWorld(true)

    const threeBox = new THREE.Box3().setFromObject(mesh, true)
    geo.dispose()

    expect(pureBounds.min[0]).toBeCloseTo(threeBox.min.x, 5)
    expect(pureBounds.min[1]).toBeCloseTo(threeBox.min.y, 5)
    expect(pureBounds.min[2]).toBeCloseTo(threeBox.min.z, 5)
    expect(pureBounds.max[0]).toBeCloseTo(threeBox.max.x, 5)
    expect(pureBounds.max[1]).toBeCloseTo(threeBox.max.y, 5)
    expect(pureBounds.max[2]).toBeCloseTo(threeBox.max.z, 5)
  })

  it('computes auto-drop and centered position so world min.z === 0', () => {
    const rawVertices = new Float32Array([
      -20, -15, -10,
      20, 15, 10,
    ])
    const rawBounds = {
      min: [-20, -15, -10] as [number, number, number],
      max: [20, 15, 10] as [number, number, number],
      size: [40, 30, 20] as [number, number, number],
    }

    const rotScaled = computeRotatedScaledBounds(
      {
        rotation_deg: { x: 90, y: 0, z: 0 },
        uniform_scale: 1.0,
        shrinkage: { x: 1.18, y: 1.18, z: 1.22 },
      },
      rawVertices,
      rawBounds,
    )

    // After 90 deg rotation around X, local Y ([-15*1.18, 15*1.18] = [-17.7, 17.7]) becomes Z!
    const bed = { x: 200, y: 200, z: 150 }
    const centered = computeCenteredDroppedPosition(rotScaled, bed)
    expect(centered.x).toBeCloseTo(100, 3)
    expect(centered.y).toBeCloseTo(100, 3)
    expect(centered.z).toBeCloseTo(17.7, 3)

    const zForHover = computePositionZForBottomZ(rotScaled, 12.5)
    expect(zForHover).toBeCloseTo(30.2, 3)
  })

  it('validates out-of-bounds axes with 1e-3 mm tolerance and detects oversized parts', () => {
    const bed = { x: 200, y: 200, z: 150 }

    // Within 1e-3 tolerance -> valid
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

    // Exceeds X max and Z min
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
    expect(invalidResult.summaryMessage).toContain('X 轴正向超出 +5.25 mm')
    expect(invalidResult.summaryMessage).toContain('Z 轴负向超出 -2.50 mm')

    // Oversized part
    const oversized = validateBoundsAgainstBuildVolume(
      {
        min: [-10, 0, 0],
        max: [210, 180, 120],
        size: [220, 180, 120],
      },
      bed,
    )
    expect(oversized.isValid).toBe(false)
    expect(oversized.isOversized).toBe(true)
    expect(oversized.summaryMessage).toContain('调大打印缸尺寸或缩小模型')
  })
})

describe('LruBitmapCache eviction & close() lifecycle', () => {
  it('evicts least recently used entry and invokes .close()', () => {
    const cache = new LruBitmapCache<{ id: number; close: () => void }>(3)
    const close1 = vi.fn()
    const close2 = vi.fn()
    const close3 = vi.fn()
    const close4 = vi.fn()

    cache.set(1, { id: 1, close: close1 })
    cache.set(2, { id: 2, close: close2 })
    cache.set(3, { id: 3, close: close3 })

    // Touch key 1 so key 2 becomes LRU
    expect(cache.get(1)?.id).toBe(1)

    // Adding key 4 should evict key 2 and call close2()
    cache.set(4, { id: 4, close: close4 })

    expect(cache.has(2)).toBe(false)
    expect(cache.has(1)).toBe(true)
    expect(cache.has(3)).toBe(true)
    expect(cache.has(4)).toBe(true)
    expect(close2).toHaveBeenCalledTimes(1)
    expect(close1).not.toHaveBeenCalled()
    expect(close3).not.toHaveBeenCalled()

    // Replacing existing key closes old value
    const close1New = vi.fn()
    cache.set(1, { id: 101, close: close1New })
    expect(close1).toHaveBeenCalledTimes(1)

    // Clear closes all remaining
    cache.clear()
    expect(close3).toHaveBeenCalledTimes(1)
    expect(close4).toHaveBeenCalledTimes(1)
    expect(close1New).toHaveBeenCalledTimes(1)
    expect(cache.size).toBe(0)
  })
})

describe('slicing estimates and presets', () => {
  it('calculates exact pixel canvas dimensions and layer count', () => {
    const est = computeSliceEstimates(
      { x: 200, y: 200, z: 150 },
      { layer_height_um: 100, dpi: 600 },
      { min: [50, 50, 0], max: [150, 150, 36.6], size: [100, 100, 36.6] },
    )
    expect(est.mmPerPx).toBeCloseTo(25.4 / 600, 8)
    expect(est.umPerPx).toBeCloseTo(42.3333, 3)
    expect(est.imageWidthPx).toBe(4724)
    expect(est.imageHeightPx).toBe(4724)
    expect(est.estimatedLayers).toBe(366)
  })

  it('matches known build volume presets and custom dimensions', () => {
    expect(matchBuildVolumePresetId({ x: 200, y: 200, z: 150 })).toBe('desktop')
    expect(matchBuildVolumePresetId({ x: 300, y: 250, z: 200 })).toBe('industrial')
    expect(matchBuildVolumePresetId({ x: 120, y: 120, z: 100 })).toBe('compact')
    expect(matchBuildVolumePresetId({ x: 250, y: 250, z: 180 })).toBe('custom')
  })
})

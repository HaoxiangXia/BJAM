import type {
  AxisOverflow,
  BoundsMM,
  BoundsValidationResult,
  ModelTransform,
  Vec3,
} from '../types/slicer'

export const BOUNDS_TOLERANCE_MM = 1e-3

const DEG_TO_RAD = Math.PI / 180

export interface RotationMatrix3 {
  m00: number
  m01: number
  m02: number
  m10: number
  m11: number
  m12: number
  m20: number
  m21: number
  m22: number
}

/**
 * Builds intrinsic Euler 'XYZ' rotation matrix R = Rx(rx) * Ry(ry) * Rz(rz),
 * matching Three.js THREE.Euler(rx, ry, rz, 'XYZ') and backend spec.
 */
export function buildEulerXYZMatrix(rotationDeg: Vec3): RotationMatrix3 {
  const rx = rotationDeg.x * DEG_TO_RAD
  const ry = rotationDeg.y * DEG_TO_RAD
  const rz = rotationDeg.z * DEG_TO_RAD

  const cx = Math.cos(rx)
  const sx = Math.sin(rx)
  const cy = Math.cos(ry)
  const sy = Math.sin(ry)
  const cz = Math.cos(rz)
  const sz = Math.sin(rz)

  // R = Rx * Ry * Rz
  return {
    m00: cy * cz,
    m01: -cy * sz,
    m02: sy,
    m10: cx * sz + cz * sx * sy,
    m11: cx * cz - sx * sy * sz,
    m12: -cy * sx,
    m20: sx * sz - cx * cz * sy,
    m21: cz * sx + cx * sy * sz,
    m22: cx * cy,
  }
}

export function createBoundsFromMinMax(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): BoundsMM {
  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    size: [
      Math.max(0, maxX - minX),
      Math.max(0, maxY - minY),
      Math.max(0, maxZ - minZ),
    ],
  }
}

/**
 * Computes exact world-space AABB of raw vertices under v_world = R * (S * v_local) + t.
 * Matches backend trimesh vertex transform and Three.js Box3.setFromObject(mesh, true).
 */
export function computeTransformedBoundsFromVertices(
  vertices: ArrayLike<number>,
  transform: ModelTransform,
): BoundsMM {
  if (vertices.length < 3) {
    return createBoundsFromMinMax(
      transform.position_mm.x,
      transform.position_mm.y,
      transform.position_mm.z,
      transform.position_mm.x,
      transform.position_mm.y,
      transform.position_mm.z,
    )
  }

  const sx = transform.uniform_scale * transform.shrinkage.x
  const sy = transform.uniform_scale * transform.shrinkage.y
  const sz = transform.uniform_scale * transform.shrinkage.z
  const R = buildEulerXYZMatrix(transform.rotation_deg)
  const tx = transform.position_mm.x
  const ty = transform.position_mm.y
  const tz = transform.position_mm.z

  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity

  const count = vertices.length - (vertices.length % 3)
  for (let i = 0; i < count; i += 3) {
    const vx = vertices[i] * sx
    const vy = vertices[i + 1] * sy
    const vz = vertices[i + 2] * sz

    const wx = R.m00 * vx + R.m01 * vy + R.m02 * vz + tx
    const wy = R.m10 * vx + R.m11 * vy + R.m12 * vz + ty
    const wz = R.m20 * vx + R.m21 * vy + R.m22 * vz + tz

    if (wx < minX) minX = wx
    if (wx > maxX) maxX = wx
    if (wy < minY) minY = wy
    if (wy > maxY) maxY = wy
    if (wz < minZ) minZ = wz
    if (wz > maxZ) maxZ = wz
  }

  return createBoundsFromMinMax(minX, minY, minZ, maxX, maxY, maxZ)
}

/**
 * Fallback AABB-corner transform when only raw_bounds_mm is available.
 */
export function computeTransformedBoundsFromBox(
  rawBounds: BoundsMM,
  transform: ModelTransform,
): BoundsMM {
  const [minX, minY, minZ] = rawBounds.min
  const [maxX, maxY, maxZ] = rawBounds.max
  const corners = [
    minX, minY, minZ,
    maxX, minY, minZ,
    minX, maxY, minZ,
    maxX, maxY, minZ,
    minX, minY, maxZ,
    maxX, minY, maxZ,
    minX, maxY, maxZ,
    maxX, maxY, maxZ,
  ]
  return computeTransformedBoundsFromVertices(corners, transform)
}

/**
 * Computes transformed bounds with translation = (0, 0, 0), useful for auto-drop and centering.
 */
export function computeRotatedScaledBounds(
  transform: Pick<ModelTransform, 'rotation_deg' | 'uniform_scale' | 'shrinkage'>,
  vertices: ArrayLike<number> | null,
  rawBounds: BoundsMM,
): BoundsMM {
  const originTransform: ModelTransform = {
    position_mm: { x: 0, y: 0, z: 0 },
    rotation_deg: transform.rotation_deg,
    uniform_scale: transform.uniform_scale,
    shrinkage: transform.shrinkage,
  }
  if (vertices && vertices.length >= 3) {
    return computeTransformedBoundsFromVertices(vertices, originTransform)
  }
  return computeTransformedBoundsFromBox(rawBounds, originTransform)
}

/**
 * Computes position.z so that world AABB min.z equals targetBottomZ (0 for auto-drop).
 */
export function computePositionZForBottomZ(
  rotScaledBounds: BoundsMM,
  targetBottomZ = 0,
): number {
  return targetBottomZ - rotScaledBounds.min[2]
}

/**
 * Computes centered + bed-dropped position_mm for the given build volume.
 */
export function computeCenteredDroppedPosition(
  rotScaledBounds: BoundsMM,
  buildVolume: Vec3,
): Vec3 {
  const centerX = (rotScaledBounds.min[0] + rotScaledBounds.max[0]) / 2
  const centerY = (rotScaledBounds.min[1] + rotScaledBounds.max[1]) / 2
  return {
    x: roundTo(buildVolume.x / 2 - centerX, 3),
    y: roundTo(buildVolume.y / 2 - centerY, 3),
    z: roundTo(-rotScaledBounds.min[2], 3),
  }
}

/**
 * Validates world AABB against [0, bedX] x [0, bedY] x [0, bedZ] with 1e-3 mm tolerance.
 */
export function validateBoundsAgainstBuildVolume(
  bounds: BoundsMM,
  buildVolume: Vec3,
  tolerance = BOUNDS_TOLERANCE_MM,
): BoundsValidationResult {
  const overflows: AxisOverflow[] = []
  const [minX, minY, minZ] = bounds.min
  const [maxX, maxY, maxZ] = bounds.max
  const [sizeX, sizeY, sizeZ] = bounds.size

  const checkAxis = (
    axis: 'X' | 'Y' | 'Z',
    minVal: number,
    maxVal: number,
    bedMax: number,
  ) => {
    if (minVal < -tolerance) {
      const amount = -minVal
      overflows.push({
        axis,
        direction: 'min',
        amountMm: amount,
        message: `${axis} 轴负向超出 -${amount.toFixed(2)} mm`,
      })
    }
    if (maxVal > bedMax + tolerance) {
      const amount = maxVal - bedMax
      overflows.push({
        axis,
        direction: 'max',
        amountMm: amount,
        message: `${axis} 轴正向超出 +${amount.toFixed(2)} mm`,
      })
    }
  }

  checkAxis('X', minX, maxX, buildVolume.x)
  checkAxis('Y', minY, maxY, buildVolume.y)
  checkAxis('Z', minZ, maxZ, buildVolume.z)

  const isOversized =
    sizeX > buildVolume.x + tolerance ||
    sizeY > buildVolume.y + tolerance ||
    sizeZ > buildVolume.z + tolerance

  const isValid = overflows.length === 0

  let summaryMessage = ''
  if (!isValid) {
    const axisDetail = overflows.map((o) => o.message).join('；')
    summaryMessage = isOversized
      ? `${axisDetail}。模型包络尺寸大于当前打印缸，请调大打印缸尺寸或缩小模型缩放/收缩系数。`
      : axisDetail
  }

  return {
    isValid,
    isOversized,
    overflows,
    bounds,
    summaryMessage,
  }
}

export function roundTo(value: number, decimals = 3): number {
  const factor = Math.pow(10, decimals)
  const rounded = Math.round(value * factor) / factor
  return Object.is(rounded, -0) ? 0 : rounded
}

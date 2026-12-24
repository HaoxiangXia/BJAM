import * as THREE from 'three'
import type {
  AxisOverflow,
  BoundsMM,
  BoundsValidationResult,
  ModelTransform,
  Vec3,
} from '../types/slicer'

export const BOUNDS_TOLERANCE_MM = 1e-3

const DEG_TO_RAD = Math.PI / 180
const RAD_TO_DEG = 180 / Math.PI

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
 * Converts centered raw_extents_mm [ex, ey, ez] from backend V2 into [-e/2, +e/2] BoundsMM.
 */
export function rawExtentsToBounds(extents: [number, number, number]): BoundsMM {
  const hx = Math.max(0, extents[0]) / 2
  const hy = Math.max(0, extents[1]) / 2
  const hz = Math.max(0, extents[2]) / 2
  return createBoundsFromMinMax(-hx, -hy, -hz, hx, hy, hz)
}

/**
 * Four-step world transform (strictly matching PRD_v3 §4 & dual-layer ModelRig):
 *   v_world = t + s ⊙ ( R_xyz(rx, ry, rz) · ( k ⊙ v_local ) )
 * 1. Local 3-axis scale k = (kx, ky, kz)
 * 2. Intrinsic Euler 'XYZ' rotation R
 * 3. World-axis anisotropic shrinkage s = (sx, sy, sz)
 * 4. World translation t = (tx, ty, tz)
 */
export function transformPointFourStep(
  vx: number,
  vy: number,
  vz: number,
  transform: ModelTransform,
  R = buildEulerXYZMatrix(transform.rotation_deg),
): [number, number, number] {
  const kx = transform.scale.x
  const ky = transform.scale.y
  const kz = transform.scale.z
  const ux = vx * kx
  const uy = vy * ky
  const uz = vz * kz

  const rx = R.m00 * ux + R.m01 * uy + R.m02 * uz
  const ry = R.m10 * ux + R.m11 * uy + R.m12 * uz
  const rz = R.m20 * ux + R.m21 * uy + R.m22 * uz

  return [
    rx * transform.shrinkage.x + transform.position_mm.x,
    ry * transform.shrinkage.y + transform.position_mm.y,
    rz * transform.shrinkage.z + transform.position_mm.z,
  ]
}

/**
 * Computes exact world-space AABB of raw vertices under the strict 4-step transform.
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

  const kx = transform.scale.x
  const ky = transform.scale.y
  const kz = transform.scale.z
  const R = buildEulerXYZMatrix(transform.rotation_deg)
  const sx = transform.shrinkage.x
  const sy = transform.shrinkage.y
  const sz = transform.shrinkage.z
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
    const ux = vertices[i] * kx
    const uy = vertices[i + 1] * ky
    const uz = vertices[i + 2] * kz

    const wx = (R.m00 * ux + R.m01 * uy + R.m02 * uz) * sx + tx
    const wy = (R.m10 * ux + R.m11 * uy + R.m12 * uz) * sy + ty
    const wz = (R.m20 * ux + R.m21 * uy + R.m22 * uz) * sz + tz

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
 * Fallback AABB-corner transform when vertex positions have not yet been extracted.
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
 * Computes transformed bounds with translation = (0, 0, 0) for auto-drop and centering.
 */
export function computeRotatedScaledBounds(
  transform: Pick<ModelTransform, 'rotation_deg' | 'scale' | 'shrinkage'>,
  vertices: ArrayLike<number> | null,
  rawBounds: BoundsMM,
): BoundsMM {
  const originTransform: ModelTransform = {
    position_mm: { x: 0, y: 0, z: 0 },
    rotation_deg: transform.rotation_deg,
    scale: transform.scale,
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
 * Computes X/Y position so the model is centered horizontally in [0, bedX] x [0, bedY],
 * leaving Z untouched.
 */
export function computeCenteredXYPosition(
  rotScaledBounds: BoundsMM,
  buildVolume: Vec3,
): { x: number; y: number } {
  const centerX = (rotScaledBounds.min[0] + rotScaledBounds.max[0]) / 2
  const centerY = (rotScaledBounds.min[1] + rotScaledBounds.max[1]) / 2
  return {
    x: roundTo(buildVolume.x / 2 - centerX, 3),
    y: roundTo(buildVolume.y / 2 - centerY, 3),
  }
}

/**
 * Computes centered + bed-dropped position_mm for the given build volume.
 */
export function computeCenteredDroppedPosition(
  rotScaledBounds: BoundsMM,
  buildVolume: Vec3,
): Vec3 {
  const xy = computeCenteredXYPosition(rotScaledBounds, buildVolume)
  return {
    x: xy.x,
    y: xy.y,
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
        message: `${axis} -${amount.toFixed(2)} mm`,
      })
    }
    if (maxVal > bedMax + tolerance) {
      const amount = maxVal - bedMax
      overflows.push({
        axis,
        direction: 'max',
        amountMm: amount,
        message: `${axis} +${amount.toFixed(2)} mm`,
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
    const axisDetail = overflows.map((o) => o.message).join('，')
    summaryMessage = isOversized
      ? `超出打印盘（${axisDetail}），模型包络大于当前打印缸`
      : `超出打印盘（${axisDetail}）`
  }

  return {
    isValid,
    isOversized,
    overflows,
    bounds,
    summaryMessage,
  }
}

/**
 * Lay-on-Face quaternion alignment (PRD_v3 §4):
 * 1. Correct local face normal for non-uniform local scale k: n_scaled = normalize(n_local / k)
 * 2. n_rot = q_cur * n_scaled (strictly WITHOUT outer anisotropic shrinkage!)
 * 3. Shortest quaternion q_delta rotating n_rot to (0, 0, -1).
 *    When n_rot ≈ (0, 0, +1) (180° opposite), rotate 180° around +X axis.
 * 4. q_new = q_delta * q_cur, converted back to intrinsic Euler 'XYZ' degrees.
 */
export function computeLayOnFaceRotationDeg(
  localNormal: readonly [number, number, number],
  currentRotationDeg: Vec3,
  localScale: Vec3 = { x: 1, y: 1, z: 1 },
): Vec3 {
  const kx = localScale.x > 0 ? localScale.x : 1
  const ky = localScale.y > 0 ? localScale.y : 1
  const kz = localScale.z > 0 ? localScale.z : 1
  const nLocal = new THREE.Vector3(
    localNormal[0] / kx,
    localNormal[1] / ky,
    localNormal[2] / kz,
  )
  if (nLocal.lengthSq() === 0) {
    return { ...currentRotationDeg }
  }
  nLocal.normalize()

  const qCur = new THREE.Quaternion().setFromEuler(
    new THREE.Euler(
      currentRotationDeg.x * DEG_TO_RAD,
      currentRotationDeg.y * DEG_TO_RAD,
      currentRotationDeg.z * DEG_TO_RAD,
      'XYZ',
    ),
  )

  const nRot = nLocal.clone().applyQuaternion(qCur).normalize()
  const target = new THREE.Vector3(0, 0, -1)
  const dot = nRot.dot(target)
  const axis = new THREE.Vector3().crossVectors(nRot, target)
  const sinAngle = Math.hypot(axis.x, axis.y, axis.z)
  const qDelta = new THREE.Quaternion()
  if (sinAngle > 0) {
    qDelta.setFromAxisAngle(axis.divideScalar(sinAngle), Math.atan2(sinAngle, dot))
  } else if (dot < 0) {
    qDelta.setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI)
  }

  const qNew = qDelta.multiply(qCur).normalize()
  const matrix = new THREE.Matrix4().makeRotationFromQuaternion(qNew).elements
  const cosY = Math.hypot(matrix[0], matrix[4])
  const singular = cosY <= Number.EPSILON * 4
  const rx = singular ? Math.atan2(matrix[6], matrix[5]) : Math.atan2(-matrix[9], matrix[10])
  const ry = Math.atan2(matrix[8], cosY)
  const rz = singular ? 0 : Math.atan2(-matrix[4], matrix[0])

  return {
    x: roundTo(rx * RAD_TO_DEG, 3),
    y: roundTo(ry * RAD_TO_DEG, 3),
    z: roundTo(rz * RAD_TO_DEG, 3),
  }
}

export function roundTo(value: number, decimals = 3): number {
  const factor = Math.pow(10, decimals)
  const rounded = Math.round(value * factor) / factor
  return Object.is(rounded, -0) ? 0 : rounded
}

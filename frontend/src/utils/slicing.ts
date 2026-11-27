import type { BoundsMM, BuildVolumePreset, SliceParams, Vec3 } from '../types/slicer'

export const BUILD_VOLUME_STORAGE_KEY = 'bjam.slicer.build_volume.v1'

export const BUILD_VOLUME_PRESETS: BuildVolumePreset[] = [
  {
    id: 'desktop',
    label: '桌面标准 (200×200×150)',
    dimensions: { x: 200, y: 200, z: 150 },
  },
  {
    id: 'industrial',
    label: '工业中试 (300×250×200)',
    dimensions: { x: 300, y: 250, z: 200 },
  },
  {
    id: 'compact',
    label: '紧凑实验 (120×120×100)',
    dimensions: { x: 120, y: 120, z: 100 },
  },
]

export const DEFAULT_BUILD_VOLUME: Vec3 = { x: 200, y: 200, z: 150 }

export const DPI_PRESETS = [300, 600, 1200] as const

export const SINTERING_TYPICAL_METAL: Vec3 = { x: 1.18, y: 1.18, z: 1.22 }
export const SINTERING_IDENTITY: Vec3 = { x: 1.0, y: 1.0, z: 1.0 }

export interface SliceEstimates {
  mmPerPx: number
  umPerPx: number
  imageWidthPx: number
  imageHeightPx: number
  layerHeightMm: number
  modelHeightMm: number
  estimatedLayers: number
}

export function computeSliceEstimates(
  buildVolume: Vec3,
  sliceParams: Pick<SliceParams, 'layer_height_um' | 'dpi'>,
  worldBounds: BoundsMM | null,
): SliceEstimates {
  const safeDpi = Math.max(50, Math.min(2400, Number.isFinite(sliceParams.dpi) ? sliceParams.dpi : 600))
  const safeLayerUm = Math.max(
    10,
    Math.min(2000, Number.isFinite(sliceParams.layer_height_um) ? sliceParams.layer_height_um : 100),
  )

  const mmPerPx = 25.4 / safeDpi
  const umPerPx = mmPerPx * 1000
  const imageWidthPx = Math.max(1, Math.round(Math.max(1, buildVolume.x) / mmPerPx))
  const imageHeightPx = Math.max(1, Math.round(Math.max(1, buildVolume.y) / mmPerPx))
  const layerHeightMm = safeLayerUm / 1000
  const modelHeightMm = worldBounds ? Math.max(0, worldBounds.max[2] - worldBounds.min[2]) : 0
  const estimatedLayers = worldBounds
    ? Math.max(1, Math.ceil(modelHeightMm / layerHeightMm))
    : 0

  return {
    mmPerPx,
    umPerPx,
    imageWidthPx,
    imageHeightPx,
    layerHeightMm,
    modelHeightMm,
    estimatedLayers,
  }
}

export function matchBuildVolumePresetId(volume: Vec3): string {
  const match = BUILD_VOLUME_PRESETS.find(
    (p) =>
      Math.abs(p.dimensions.x - volume.x) < 1e-6 &&
      Math.abs(p.dimensions.y - volume.y) < 1e-6 &&
      Math.abs(p.dimensions.z - volume.z) < 1e-6,
  )
  return match ? match.id : 'custom'
}

export function loadPersistedBuildVolume(): Vec3 {
  if (typeof window === 'undefined' || !window.localStorage) {
    return { ...DEFAULT_BUILD_VOLUME }
  }
  try {
    const raw = window.localStorage.getItem(BUILD_VOLUME_STORAGE_KEY)
    if (!raw) return { ...DEFAULT_BUILD_VOLUME }
    const parsed = JSON.parse(raw) as Partial<Vec3>
    const x = Number(parsed.x)
    const y = Number(parsed.y)
    const z = Number(parsed.z)
    if (x > 0 && y > 0 && z > 0 && Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      return { x, y, z }
    }
  } catch {
    // Ignore malformed localStorage entries
  }
  return { ...DEFAULT_BUILD_VOLUME }
}

export function persistBuildVolume(volume: Vec3): void {
  if (typeof window === 'undefined' || !window.localStorage) {
    return
  }
  try {
    window.localStorage.setItem(BUILD_VOLUME_STORAGE_KEY, JSON.stringify(volume))
  } catch {
    // Ignore storage quota errors
  }
}

import type {
  DisplayOptions, ModelTransform, PlateGroup, PlateInstance, SliceParams, UploadedModel, Vec3,
} from '../types/slicer'

export const MAX_PLATE_INSTANCES = 200

export interface PlateDocument {
  id: string
  name: string
  buildVolume: Vec3
  instances: PlateInstance[]
  groups: Record<string, PlateGroup>
  nextGroupSeq: number
  sliceParams: SliceParams
  displayOptions: DisplayOptions
}

export interface ProjectDocument {
  schemaVersion: 1
  activePlateId: string
  plates: PlateDocument[]
  assets: Record<string, UploadedModel>
}

export function createPlateDocument(
  seq: number,
  volume: Vec3,
): PlateDocument {
  return {
    id: `plate_${seq}`,
    name: `盘 ${seq}`,
    buildVolume: { ...volume },
    instances: [],
    groups: {},
    nextGroupSeq: 1,
    sliceParams: {
      layer_height_um: 100,
      dpi: 600,
      wall_thickness_mm: 1.2,
      top_thickness_mm: 1,
      bottom_thickness_mm: 1,
      infill_density_pct: 100,
      infill_pattern: 'grid',
      infill_line_width_mm: 0.4,
    },
    displayOptions: {
      polarity: 'white_jet',
      mirror_x: false,
      mirror_y: false,
      ghost_enabled: true,
    },
  }
}

export function createProjectDocument(
  volume: Vec3 = { x: 200, y: 200, z: 150 },
): ProjectDocument {
  const plate = createPlateDocument(1, volume)
  return { schemaVersion: 1, activePlateId: plate.id, plates: [plate], assets: {} }
}

export function cloneTransformOf(src: ModelTransform): ModelTransform {
  return {
    position_mm: { ...src.position_mm },
    rotation_deg: { ...src.rotation_deg },
    scale: { ...src.scale },
    shrinkage: { ...src.shrinkage },
  }
}

// Canonical JSON is lossless for the document schema. Object insertion order is
// immaterial, but plate order and instance order affect the UI and slice plan.
export function computeProjectDigest(doc: ProjectDocument): string {
  return JSON.stringify(doc, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
  })
}

// Reserve generated IDs when opening a document or replacing the V4 list.
// Treat arbitrary user IDs as opaque, including numbers beyond the safe range.
export function nextSequence(ids: Iterable<string>, prefix: string, start = 1): number {
  let next = start
  for (const id of ids) {
    if (!id.startsWith(prefix)) continue
    const suffix = id.slice(prefix.length)
    if (!/^\d{1,15}$/.test(suffix)) continue
    next = Math.max(next, Number(suffix) + 1)
  }
  return next
}

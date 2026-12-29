export interface Vec3 {
  x: number
  y: number
  z: number
}

export interface BoundsMM {
  min: [number, number, number]
  max: [number, number, number]
  size: [number, number, number]
}

export interface BuildVolumePreset {
  id: string
  label: string
  dimensions: Vec3
}

export interface ModelTransform {
  position_mm: Vec3
  rotation_deg: Vec3
  scale: Vec3
  shrinkage: Vec3
}

export type PolarityMode = 'white_jet' | 'black_jet'

export const INFILL_PATTERNS = [
  'grid',
  'rectilinear',
  'aligned_rectilinear',
  'triangles',
  'tri_hexagon',
  'honeycomb',
  'gyroid',
  'cubic',
  '3d_honeycomb',
  'concentric',
  'cross_hatch',
  'octagram_spiral',
] as const

export type InfillPattern = (typeof INFILL_PATTERNS)[number]

export interface SliceParams {
  layer_height_um: number
  dpi: number
  wall_thickness_mm: number
  top_thickness_mm: number
  bottom_thickness_mm: number
  infill_density_pct: number
  infill_pattern: InfillPattern
  infill_line_width_mm: number
}

export interface DisplayOptions {
  polarity: PolarityMode
  mirror_x: boolean
  mirror_y: boolean
  ghost_enabled: boolean
}

export interface HealthResponse {
  status: string
  version: string
  cascadio_available: boolean
  ocp_available: boolean
}

export interface CandidateFace {
  id: number
  normal: [number, number, number]
  centroid: [number, number, number]
  area: number
  triangles: number[][]
}

export interface UploadedModel {
  model_id: string
  filename: string
  format: 'stl' | 'step' | 'stp' | string
  preview_mesh_url: string
  raw_extents_mm: [number, number, number]
  triangle_count: number
  is_watertight: boolean
  cached: boolean
  candidate_faces: CandidateFace[]
  warnings: string[]
  volume_mm3?: number
}

export interface ExportSliceRequest {
  polarity: PolarityMode
  mirror_x: boolean
  mirror_y: boolean
  output_path?: string | null
}

export interface ExportSliceResponse {
  exported: boolean
  path: string
  layer_count: number
  bytes: number
}

export interface PlateGroup {
  id: string
  label: string
}

export interface PlateInstance {
  id: string
  label: string
  modelId: string
  transform: ModelTransform
  visible?: boolean
  groupId?: string | null
}

export interface SliceJobItemRequest {
  model_id: string
  transform: ModelTransform
}

export interface SliceJobCreateRequest {
  model_id: string
  bed_size_mm: Vec3
  transform: ModelTransform
  items?: SliceJobItemRequest[]
  slice_params: SliceParams
}

export interface SliceJobCreateResponse {
  job_id: string
  status: SliceJobStatus
  estimated_layers: number
  image_width_px: number
  image_height_px: number
}

export type SliceJobStatus = 'queued' | 'running' | 'completed' | 'cancelled' | 'failed'

export interface LayerMeta {
  index: number
  z_mm: number
  coverage_pct: number
}

export interface SliceJobStatusResponse {
  job_id: string
  model_id: string
  status: SliceJobStatus
  progress: number
  completed_layers: number
  total_layers: number
  image_width_px: number
  image_height_px: number
  mm_per_px: number
  transformed_bounds_mm: BoundsMM
  error: string | null
  layers_meta: LayerMeta[]
}

export interface DeleteJobResponse {
  deleted: boolean
  job_id: string
}

export type GizmoMode = 'view' | 'translate' | 'rotate'
export type CameraViewPreset = 'iso' | 'top' | 'front' | 'right'

export interface AxisOverflow {
  axis: 'X' | 'Y' | 'Z'
  direction: 'min' | 'max'
  amountMm: number
  message: string
}

export interface BoundsValidationResult {
  isValid: boolean
  isOversized: boolean
  overflows: AxisOverflow[]
  bounds: BoundsMM
  summaryMessage: string
}

export type { PlateDocument, ProjectDocument } from '../engine/projectDocument'

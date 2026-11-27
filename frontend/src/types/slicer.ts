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
  uniform_scale: number
  shrinkage: Vec3
}

export type PolarityMode = 'white_jet' | 'black_jet'

export interface SliceParams {
  layer_height_um: number
  dpi: number
  polarity: PolarityMode
  mirror_x: boolean
  mirror_y: boolean
}

export interface HealthResponse {
  status: string
  ocp_available: boolean
  cascadio_available: boolean
  version: string
}

export interface UploadedModel {
  model_id: string
  filename: string
  format: 'stl' | 'step' | 'stp' | string
  preview_mesh_url: string
  raw_bounds_mm: BoundsMM
  triangle_count: number
  is_watertight: boolean
  warnings: string[]
}

export interface SliceJobCreateRequest {
  model_id: string
  build_volume: Vec3
  transform: ModelTransform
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
  model_z_min_mm: number
  model_z_max_mm: number
  transformed_bounds_mm: BoundsMM
  error: string | null
  layers_meta: LayerMeta[]
}

export interface DeleteJobResponse {
  deleted: boolean
  job_id: string
}

export type ViewMode = '3d' | 'split' | '2d'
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

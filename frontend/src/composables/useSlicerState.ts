import { computed, onBeforeUnmount, reactive, ref } from 'vue'
import {
  ApiError,
  createSliceJob,
  deleteSliceJob,
  fetchHealth,
  fetchSliceJobStatus,
  uploadModelFile,
} from '../api/client'
import type {
  BoundsValidationResult,
  GizmoMode,
  HealthResponse,
  ModelTransform,
  PolarityMode,
  SliceJobStatusResponse,
  SliceParams,
  UploadedModel,
  Vec3,
  ViewMode,
} from '../types/slicer'
import {
  computeCenteredDroppedPosition,
  computePositionZForBottomZ,
  computeRotatedScaledBounds,
  computeTransformedBoundsFromBox,
  computeTransformedBoundsFromVertices,
  roundTo,
  validateBoundsAgainstBuildVolume,
} from '../utils/geometry'
import {
  computeSliceEstimates,
  loadPersistedBuildVolume,
  matchBuildVolumePresetId,
  persistBuildVolume,
  SINTERING_IDENTITY,
} from '../utils/slicing'

const MAX_UPLOAD_BYTES = 200 * 1024 * 1024
const POLL_INTERVAL_MS = 350

export function useSlicerState() {
  // Backend health
  const health = ref<HealthResponse | null>(null)
  const healthLoading = ref(false)
  const healthError = ref<string | null>(null)

  // View & Gizmo state
  const viewMode = ref<ViewMode>('3d')
  const gizmoMode = ref<GizmoMode>('translate')

  // Build volume (persisted to localStorage)
  const buildVolume = reactive<Vec3>(loadPersistedBuildVolume())
  const selectedPresetId = computed(() => matchBuildVolumePresetId(buildVolume))

  // Model state
  const uploadedModel = ref<UploadedModel | null>(null)
  const meshVertices = ref<Float32Array | null>(null)
  const uploadState = reactive({
    uploading: false,
    progressPct: 0,
    stageText: '',
    error: null as string | null,
  })

  // Transform state
  const autoDrop = ref(true)
  const transform = reactive<ModelTransform>({
    position_mm: { x: buildVolume.x / 2, y: buildVolume.y / 2, z: 0 },
    rotation_deg: { x: 0, y: 0, z: 0 },
    uniform_scale: 1.0,
    shrinkage: { ...SINTERING_IDENTITY },
  })

  // Slice parameters
  const sliceParams = reactive<SliceParams>({
    layer_height_um: 100,
    dpi: 600,
    polarity: 'white_jet',
    mirror_x: false,
    mirror_y: false,
  })

  // Slice job state
  const sliceJob = ref<SliceJobStatusResponse | null>(null)
  const sliceError = ref<string | null>(null)
  const sliceSubmitting = ref(false)
  const sliceDirty = ref(false)
  const currentLayerIndex = ref(0)

  let pollTimer: number | null = null
  let pollAbortController: AbortController | null = null

  const rotScaledBounds = computed(() => {
    if (!uploadedModel.value) return null
    return computeRotatedScaledBounds(
      transform,
      meshVertices.value,
      uploadedModel.value.raw_bounds_mm,
    )
  })

  const worldBounds = computed(() => {
    if (!uploadedModel.value) return null
    if (meshVertices.value && meshVertices.value.length >= 3) {
      return computeTransformedBoundsFromVertices(meshVertices.value, transform)
    }
    return computeTransformedBoundsFromBox(uploadedModel.value.raw_bounds_mm, transform)
  })

  const bottomZ = computed(() => {
    if (!worldBounds.value) return 0
    return roundTo(worldBounds.value.min[2], 3)
  })

  const boundsValidation = computed<BoundsValidationResult | null>(() => {
    if (!worldBounds.value) return null
    return validateBoundsAgainstBuildVolume(worldBounds.value, buildVolume)
  })

  const sliceEstimates = computed(() =>
    computeSliceEstimates(buildVolume, sliceParams, worldBounds.value),
  )

  const slicingInProgress = computed(() => {
    if (sliceSubmitting.value) return true
    const status = sliceJob.value?.status
    return status === 'queued' || status === 'running'
  })

  const hasCompletedSlice = computed(() => sliceJob.value?.status === 'completed')

  const currentLayerMeta = computed(() => {
    const job = sliceJob.value
    if (!job || job.status !== 'completed') return null
    return job.layers_meta[currentLayerIndex.value] ?? null
  })

  const currentLayerZMm = computed<number | null>(() => {
    const job = sliceJob.value
    if (!job || job.status !== 'completed') return null
    const meta = job.layers_meta[currentLayerIndex.value]
    if (meta) return meta.z_mm
    const layerHeightMm = sliceParams.layer_height_um / 1000
    return job.model_z_min_mm + (currentLayerIndex.value + 0.5) * layerHeightMm
  })

  const canStartSlice = computed(() => {
    if (!uploadedModel.value) return false
    if (uploadState.uploading || slicingInProgress.value) return false
    if (boundsValidation.value && !boundsValidation.value.isValid) return false
    return true
  })

  function markSliceDirty() {
    if (sliceJob.value) {
      sliceDirty.value = true
    }
  }

  function applyAutoDropIfEnabled() {
    if (!autoDrop.value || !rotScaledBounds.value) return
    transform.position_mm.z = roundTo(computePositionZForBottomZ(rotScaledBounds.value, 0), 3)
  }

  async function checkHealth() {
    healthLoading.value = true
    healthError.value = null
    try {
      health.value = await fetchHealth()
    } catch (err) {
      health.value = null
      healthError.value = err instanceof Error ? err.message : '后端连接失败'
    } finally {
      healthLoading.value = false
    }
  }

  function stopPolling() {
    if (pollTimer !== null) {
      window.clearTimeout(pollTimer)
      pollTimer = null
    }
    if (pollAbortController) {
      pollAbortController.abort()
      pollAbortController = null
    }
  }

  async function cleanupJobIfExists(jobId: string | undefined | null) {
    if (!jobId) return
    try {
      await deleteSliceJob(jobId)
    } catch {
      // Best-effort cleanup of server temp cache
    }
  }

  function setBuildVolume(next: Partial<Vec3>) {
    const clampedX = next.x !== undefined ? Math.max(10, Math.min(2000, next.x)) : buildVolume.x
    const clampedY = next.y !== undefined ? Math.max(10, Math.min(2000, next.y)) : buildVolume.y
    const clampedZ = next.z !== undefined ? Math.max(10, Math.min(2000, next.z)) : buildVolume.z
    buildVolume.x = roundTo(clampedX, 2)
    buildVolume.y = roundTo(clampedY, 2)
    buildVolume.z = roundTo(clampedZ, 2)
    persistBuildVolume({ x: buildVolume.x, y: buildVolume.y, z: buildVolume.z })
    markSliceDirty()
  }

  function applyBuildVolumeDimensions(dims: Vec3) {
    setBuildVolume(dims)
  }

  function centerAndDrop() {
    if (!rotScaledBounds.value) return
    const nextPos = computeCenteredDroppedPosition(rotScaledBounds.value, buildVolume)
    transform.position_mm.x = nextPos.x
    transform.position_mm.y = nextPos.y
    transform.position_mm.z = nextPos.z
    markSliceDirty()
  }

  function resetTransform() {
    transform.rotation_deg.x = 0
    transform.rotation_deg.y = 0
    transform.rotation_deg.z = 0
    transform.uniform_scale = 1.0
    autoDrop.value = true
    centerAndDrop()
    markSliceDirty()
  }

  function setAutoDrop(enabled: boolean) {
    autoDrop.value = enabled
    if (enabled) {
      applyAutoDropIfEnabled()
      markSliceDirty()
    }
  }

  function setPositionAxis(axis: 'x' | 'y' | 'z', value: number) {
    if (!Number.isFinite(value)) return
    if (axis === 'z' && autoDrop.value) {
      autoDrop.value = false
    }
    transform.position_mm[axis] = roundTo(value, 3)
    markSliceDirty()
  }

  function setBottomZ(targetBottomZ: number) {
    if (!Number.isFinite(targetBottomZ) || !rotScaledBounds.value) return
    if (autoDrop.value) {
      autoDrop.value = false
    }
    transform.position_mm.z = roundTo(
      computePositionZForBottomZ(rotScaledBounds.value, targetBottomZ),
      3,
    )
    markSliceDirty()
  }

  function setRotationDeg(axis: 'x' | 'y' | 'z', deg: number) {
    if (!Number.isFinite(deg)) return
    transform.rotation_deg[axis] = roundTo(deg, 2)
    applyAutoDropIfEnabled()
    markSliceDirty()
  }

  function setUniformScalePct(pct: number) {
    if (!Number.isFinite(pct) || pct <= 0) return
    transform.uniform_scale = Math.max(0.01, Math.min(100, pct / 100))
    applyAutoDropIfEnabled()
    markSliceDirty()
  }

  function setShrinkageAxis(axis: 'x' | 'y' | 'z', val: number) {
    if (!Number.isFinite(val) || val <= 0) return
    transform.shrinkage[axis] = Math.max(0.05, Math.min(10, roundTo(val, 4)))
    applyAutoDropIfEnabled()
    markSliceDirty()
  }

  function applyShrinkagePreset(preset: Vec3) {
    transform.shrinkage.x = preset.x
    transform.shrinkage.y = preset.y
    transform.shrinkage.z = preset.z
    applyAutoDropIfEnabled()
    markSliceDirty()
  }

  function syncTransformFromGizmo(nextPos: Vec3, nextRotDeg: Vec3) {
    transform.rotation_deg.x = roundTo(nextRotDeg.x, 2)
    transform.rotation_deg.y = roundTo(nextRotDeg.y, 2)
    transform.rotation_deg.z = roundTo(nextRotDeg.z, 2)
    transform.position_mm.x = roundTo(nextPos.x, 3)
    transform.position_mm.y = roundTo(nextPos.y, 3)
    if (autoDrop.value && rotScaledBounds.value) {
      transform.position_mm.z = roundTo(computePositionZForBottomZ(rotScaledBounds.value, 0), 3)
    } else {
      transform.position_mm.z = roundTo(nextPos.z, 3)
    }
    markSliceDirty()
  }

  function updateSliceParam<K extends keyof SliceParams>(key: K, value: SliceParams[K]) {
    if (key === 'layer_height_um') {
      const num = Number(value)
      if (!Number.isFinite(num)) return
      sliceParams.layer_height_um = Math.max(10, Math.min(2000, num))
    } else if (key === 'dpi') {
      const num = Number(value)
      if (!Number.isFinite(num)) return
      sliceParams.dpi = Math.max(50, Math.min(2400, Math.round(num)))
    } else if (key === 'polarity') {
      sliceParams.polarity = value as PolarityMode
    } else if (key === 'mirror_x') {
      sliceParams.mirror_x = Boolean(value)
    } else if (key === 'mirror_y') {
      sliceParams.mirror_y = Boolean(value)
    }
    markSliceDirty()
  }

  function onPreviewMeshLoaded(vertices: Float32Array) {
    meshVertices.value = vertices
    // Snap to exact vertex-based centered & dropped position on initial load
    centerAndDrop()
  }

  async function handleModelUpload(file: File) {
    const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
    if (!['stl', 'step', 'stp'].includes(ext)) {
      uploadState.error = `不支持的文件格式 ".${ext || '未知'}"，请上传 .stl、.step 或 .stp 文件。`
      return
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      uploadState.error = `文件大小 (${(file.size / (1024 * 1024)).toFixed(1)} MB) 超过 200 MB 上限。`
      return
    }

    uploadState.uploading = true
    uploadState.progressPct = 0
    uploadState.stageText = '正在上传模型...'
    uploadState.error = null

    // Clean up any existing slice job before switching model
    const oldJobId = sliceJob.value?.job_id
    stopPolling()
    if (oldJobId) {
      void cleanupJobIfExists(oldJobId)
      sliceJob.value = null
      sliceDirty.value = false
      sliceError.value = null
      currentLayerIndex.value = 0
    }

    try {
      const model = await uploadModelFile(file, {
        linearDeflection: 0.01,
        angularDeflection: 0.1,
        onUploadProgress: (pct) => {
          uploadState.progressPct = pct
          uploadState.stageText =
            pct >= 100 ? '服务端离散与拓扑校验中...' : `正在上传 (${pct}%)`
        },
      })

      meshVertices.value = null
      uploadedModel.value = model
      transform.rotation_deg = { x: 0, y: 0, z: 0 }
      transform.uniform_scale = 1.0
      transform.shrinkage = { ...SINTERING_IDENTITY }
      autoDrop.value = true
      sliceDirty.value = false
      sliceError.value = null

      // Initial approximate centering from raw_bounds_mm before preview.stl vertices finish loading
      const approxBounds = computeRotatedScaledBounds(transform, null, model.raw_bounds_mm)
      const approxPos = computeCenteredDroppedPosition(approxBounds, buildVolume)
      transform.position_mm = approxPos

      if (viewMode.value === '2d') {
        viewMode.value = '3d'
      }
      gizmoMode.value = 'translate'
    } catch (err) {
      uploadState.error =
        err instanceof ApiError || err instanceof Error
          ? err.message
          : '模型解析失败，请检查文件完整性后重试。'
    } finally {
      uploadState.uploading = false
      uploadState.stageText = ''
    }
  }

  function clearUploadError() {
    uploadState.error = null
  }

  async function pollJobStatus(jobId: string) {
    stopPolling()
    const controller = new AbortController()
    pollAbortController = controller

    try {
      const status = await fetchSliceJobStatus(jobId, controller.signal)
      // Ensure this is still the active job
      if (sliceJob.value && sliceJob.value.job_id !== jobId) return
      sliceJob.value = status

      if (status.status === 'completed') {
        sliceDirty.value = false
        currentLayerIndex.value = 0
        if (viewMode.value === '3d') {
          viewMode.value = 'split'
        }
        return
      }

      if (status.status === 'failed') {
        sliceError.value = status.error || '切片任务执行失败。'
        return
      }

      if (status.status === 'cancelled') {
        return
      }

      pollTimer = window.setTimeout(() => {
        void pollJobStatus(jobId)
      }, POLL_INTERVAL_MS)
    } catch (err) {
      if (controller.signal.aborted) return
      sliceError.value =
        err instanceof Error ? err.message : '轮询切片任务状态失败，请检查后端连接。'
    }
  }

  async function startSlice() {
    if (!uploadedModel.value || !canStartSlice.value) return

    const prevJobId = sliceJob.value?.job_id
    stopPolling()
    if (prevJobId) {
      void cleanupJobIfExists(prevJobId)
    }

    sliceSubmitting.value = true
    sliceError.value = null
    sliceDirty.value = false
    currentLayerIndex.value = 0

    try {
      const created = await createSliceJob({
        model_id: uploadedModel.value.model_id,
        build_volume: {
          x: buildVolume.x,
          y: buildVolume.y,
          z: buildVolume.z,
        },
        transform: {
          position_mm: { ...transform.position_mm },
          rotation_deg: { ...transform.rotation_deg },
          uniform_scale: transform.uniform_scale,
          shrinkage: { ...transform.shrinkage },
        },
        slice_params: { ...sliceParams },
      })

      sliceJob.value = {
        job_id: created.job_id,
        model_id: uploadedModel.value.model_id,
        status: created.status,
        progress: 0,
        completed_layers: 0,
        total_layers: created.estimated_layers,
        image_width_px: created.image_width_px,
        image_height_px: created.image_height_px,
        mm_per_px: 25.4 / sliceParams.dpi,
        model_z_min_mm: worldBounds.value?.min[2] ?? 0,
        model_z_max_mm: worldBounds.value?.max[2] ?? 0,
        transformed_bounds_mm: worldBounds.value ?? uploadedModel.value.raw_bounds_mm,
        error: null,
        layers_meta: [],
      }

      sliceSubmitting.value = false
      void pollJobStatus(created.job_id)
    } catch (err) {
      sliceSubmitting.value = false
      sliceError.value =
        err instanceof ApiError || err instanceof Error
          ? err.message
          : '提交切片任务失败。'
    }
  }

  async function cancelSlice() {
    const jobId = sliceJob.value?.job_id
    stopPolling()
    sliceSubmitting.value = false
    if (!jobId) return

    try {
      await deleteSliceJob(jobId)
    } catch {
      // Ignore delete error if already finished/cleaned
    }
    sliceJob.value = null
    sliceDirty.value = false
  }

  function setLayerIndex(index: number) {
    const total = sliceJob.value?.total_layers ?? 0
    if (total <= 0) {
      currentLayerIndex.value = 0
      return
    }
    const clamped = Math.max(0, Math.min(total - 1, Math.round(index)))
    currentLayerIndex.value = clamped
  }

  onBeforeUnmount(() => {
    stopPolling()
    if (sliceJob.value?.job_id) {
      void cleanupJobIfExists(sliceJob.value.job_id)
    }
  })

  return {
    health,
    healthLoading,
    healthError,
    checkHealth,
    viewMode,
    gizmoMode,
    buildVolume,
    selectedPresetId,
    setBuildVolume,
    applyBuildVolumeDimensions,
    uploadedModel,
    uploadState,
    handleModelUpload,
    clearUploadError,
    onPreviewMeshLoaded,
    autoDrop,
    setAutoDrop,
    transform,
    worldBounds,
    bottomZ,
    boundsValidation,
    setPositionAxis,
    setBottomZ,
    setRotationDeg,
    setUniformScalePct,
    setShrinkageAxis,
    applyShrinkagePreset,
    syncTransformFromGizmo,
    centerAndDrop,
    resetTransform,
    sliceParams,
    updateSliceParam,
    sliceEstimates,
    sliceDirty,
    sliceJob,
    sliceError,
    sliceSubmitting,
    slicingInProgress,
    hasCompletedSlice,
    canStartSlice,
    startSlice,
    cancelSlice,
    currentLayerIndex,
    currentLayerMeta,
    currentLayerZMm,
    setLayerIndex,
  }
}

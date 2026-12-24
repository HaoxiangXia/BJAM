import { defineStore } from 'pinia'
import type * as THREE from 'three'
import { computed, reactive, ref, shallowRef } from 'vue'
import {
  ApiError,
  createSliceJob,
  deleteSliceJob,
  downloadSliceJobZip,
  exportSliceJobToPath,
  fetchHealth,
  fetchSliceJobStatus,
  fetchSliceLayerBlob,
  openModelByPath,
  uploadModelFile,
} from '../api/client'
import type {
  BoundsMM,
  BoundsValidationResult,
  CandidateFace,
  DisplayOptions,
  GizmoMode,
  HealthResponse,
  InfillPattern,
  LayerMeta,
  ModelTransform,
  PlateInstance,
  PolarityMode,
  SliceJobCreateRequest,
  SliceJobStatusResponse,
  SliceParams,
  UploadedModel,
  Vec3,
} from '../types/slicer'
import { isTauriRuntime } from '../utils/tauriRuntime'
import {
  computeCenteredXYPosition,
  computeLayOnFaceRotationDeg,
  computePositionZForBottomZ,
  computeRotatedScaledBounds,
  computeTransformedBoundsFromBox,
  computeTransformedBoundsFromVertices,
  rawExtentsToBounds,
  roundTo,
  validateBoundsAgainstBuildVolume,
} from '../utils/geometry'
import {
  createNearestSliceTexture,
  createPacked1BitSliceTexture,
  decode1BitPngPacked,
  imageBytes,
  isPacked1BitLayer,
  type LayerImage,
  SharedLayerLruCache,
  textureBytes,
} from '../utils/layerCache'
import {
  computeSliceEstimates,
  loadPersistedBuildVolume,
  matchBuildVolumePresetId,
  persistBuildVolume,
  SINTERING_IDENTITY,
} from '../utils/slicing'

const MAX_UPLOAD_BYTES = 200 * 1024 * 1024
const POLL_INTERVAL_MS = 350
const POLL_RETRIES = 3
const LAYER_CACHE_CAPACITY = 30
const PREFETCH_RADIUS = 3
const PREFETCH_DEBOUNCE_MS = 120

interface SliceSnapshot extends SliceJobCreateRequest {
  readonly revision: number
}

interface DisplayedLayer {
  jobId: string
  index: number
  zMm: number
  meta: LayerMeta
  image: LayerImage
  texture: THREE.Texture | null
}

export const useSlicerStore = defineStore('slicer', () => {
  // Backend health
  const health = ref<HealthResponse | null>(null)
  const healthLoading = ref(false)
  const healthError = ref<string | null>(null)

  // Workbench & UI mode
  const clipPreviewEnabled = ref(false)
  const gizmoMode = ref<GizmoMode>('view')
  const layOnFaceActive = ref(false)
  const sidebarCollapsed = ref(false)
  const externalDragOver = ref(false)

  // Build volume (persisted to localStorage)
  const buildVolume = reactive<Vec3>(loadPersistedBuildVolume())
  const selectedPresetId = computed(() => matchBuildVolumePresetId(buildVolume))

  // Model state
  const uploadedModel = ref<UploadedModel | null>(null)
  const meshVertices = shallowRef<Float32Array | null>(null)
  const loadRevision = ref(0)
  const uploadState = reactive({
    uploading: false,
    progressPct: 0,
    stageText: '',
    error: null as string | null,
  })
  let activeUploadController: AbortController | null = null

  // Transform state (4-step: local scale k -> R_xyz -> shrinkage s -> position t)
  const transform = reactive<ModelTransform>({
    position_mm: { x: buildVolume.x / 2, y: buildVolume.y / 2, z: 0 },
    rotation_deg: { x: 0, y: 0, z: 0 },
    scale: { x: 1.0, y: 1.0, z: 1.0 },
    shrinkage: { ...SINTERING_IDENTITY },
  })
  const scaleUniformLock = ref(true)

  interface SceneHistorySnapshot {
    instances: PlateInstance[]
    selectedInstanceId: string | null
  }
  const gizmoSnapshot = shallowRef<SceneHistorySnapshot | null>(null)
  const MAX_HISTORY = 50
  const instances = ref<PlateInstance[]>([])
  const selectedInstanceId = ref<string | null>(null)
  const minClearanceMm = ref(2.0)
  let nextInstanceSeq = 1
  const undoStack = ref<SceneHistorySnapshot[]>([])
  const redoStack = ref<SceneHistorySnapshot[]>([])
  const powderDensityGCm3 = ref(7.9)
  const exportingSlice = ref(false)
  const exportError = ref<string | null>(null)
  const lastExportPath = ref<string | null>(null)
  let exportAbortController: AbortController | null = null

  // Backend slice parameters (layer, DPI, shell thicknesses & infill)
  const sliceParams = reactive<SliceParams>({
    layer_height_um: 100,
    dpi: 600,
    wall_thickness_mm: 1.2,
    top_thickness_mm: 1.0,
    bottom_thickness_mm: 1.0,
    infill_density_pct: 100,
    infill_pattern: 'grid',
    infill_line_width_mm: 0.4,
  })

  // Local 0-ms display options (polarity, mirror X/Y, ghost silhouette)
  const displayOptions = reactive<DisplayOptions>({
    polarity: 'white_jet',
    mirror_x: false,
    mirror_y: false,
    ghost_enabled: true,
  })

  // Slice job state
  const sliceJob = ref<SliceJobStatusResponse | null>(null)
  const sliceError = ref<string | null>(null)
  const serverOutOfBoundsError = ref<string | null>(null)
  const sliceSubmitting = ref(false)
  const revision = ref(0)
  const sliceSnapshot = shallowRef<SliceSnapshot | null>(null)
  const sliceDirty = computed(() =>
    sliceSnapshot.value !== null && sliceSnapshot.value.revision !== revision.value,
  )
  let requestGeneration = 0
  const currentLayerIndex = ref(0)

  // Polling controllers
  let pollTimer: number | null = null
  let pollAbortController: AbortController | null = null

  const layerCache = new SharedLayerLruCache(LAYER_CACHE_CAPACITY)
  const cacheCount = ref(0)
  const loadingLayer = ref(false)
  const layerLoadError = ref<string | null>(null)
  const displayedLayer = shallowRef<DisplayedLayer | null>(null)
  const activeLayerBitmap = computed(() => {
    const img = displayedLayer.value?.image
    return img && !isPacked1BitLayer(img) ? img : null
  })
  const activeLayerTexture = computed(() => displayedLayer.value?.texture ?? null)
  const targetLayerMeta = computed<LayerMeta | null>(() => {
    if (!clipPreviewEnabled.value || !hasCompletedSlice.value) return null
    return sliceJob.value?.layers_meta[currentLayerIndex.value] ?? null
  })
  const currentLayerMeta = computed(() => targetLayerMeta.value ?? displayedLayer.value?.meta ?? null)
  const currentLayerZMm = computed(() => currentLayerMeta.value?.z_mm ?? null)
  const layerDownsampled = computed(() => {
    const layer = displayedLayer.value
    if (!layer?.texture || isPacked1BitLayer(layer.image)) return false
    return layer.texture.image !== layer.image
  })
  let maxTextureSize = Infinity
  let activeLayerFetchController: AbortController | null = null
  let prefetchController: AbortController | null = null
  let prefetchDebounceTimer: number | null = null
  let lastStepDirection: 1 | -1 = 1

  const rawBounds = computed(() => {
    if (!uploadedModel.value) return null
    return rawExtentsToBounds(uploadedModel.value.raw_extents_mm)
  })

  const rotScaledBounds = computed(() => {
    if (!rawBounds.value) return null
    return computeRotatedScaledBounds(transform, meshVertices.value, rawBounds.value)
  })

  const worldBounds = computed(() => {
    if (!rawBounds.value) return null
    if (meshVertices.value && meshVertices.value.length >= 3) {
      return computeTransformedBoundsFromVertices(meshVertices.value, transform)
    }
    return computeTransformedBoundsFromBox(rawBounds.value, transform)
  })

  const bottomZ = computed(() => {
    if (!worldBounds.value) return 0
    return roundTo(worldBounds.value.min[2], 3)
  })

  const boundsValidation = computed<BoundsValidationResult | null>(() => {
    if (!worldBounds.value) return null
    return validateBoundsAgainstBuildVolume(worldBounds.value, buildVolume)
  })

  const instanceDiagnostics = computed(() => {
    const boundsMap = new Map<string, BoundsMM>()
    const outOfBoundsIds = new Set<string>()
    const collidingIds = new Set<string>()
    const rb = rawBounds.value
    const list = instances.value

    if (!rb || list.length === 0) {
      const singleOut = Boolean(boundsValidation.value && !boundsValidation.value.isValid)
      return {
        boundsMap,
        outOfBoundsIds,
        collidingIds,
        collisionCount: 0,
        anyOutOfBounds: singleOut,
        unionBounds: worldBounds.value,
      }
    }

    let uMinX = Infinity
    let uMinY = Infinity
    let uMinZ = Infinity
    let uMaxX = -Infinity
    let uMaxY = -Infinity
    let uMaxZ = -Infinity

    const entries: Array<{ id: string; bounds: BoundsMM }> = []
    for (const inst of list) {
      const tr = inst.id === selectedInstanceId.value ? transform : inst.transform
      const b =
        meshVertices.value && meshVertices.value.length >= 3
          ? computeTransformedBoundsFromVertices(meshVertices.value, tr)
          : computeTransformedBoundsFromBox(rb, tr)
      boundsMap.set(inst.id, b)
      entries.push({ id: inst.id, bounds: b })
      const val = validateBoundsAgainstBuildVolume(b, buildVolume)
      if (!val.isValid) outOfBoundsIds.add(inst.id)
      uMinX = Math.min(uMinX, b.min[0])
      uMinY = Math.min(uMinY, b.min[1])
      uMinZ = Math.min(uMinZ, b.min[2])
      uMaxX = Math.max(uMaxX, b.max[0])
      uMaxY = Math.max(uMaxY, b.max[1])
      uMaxZ = Math.max(uMaxZ, b.max[2])
    }

    const gap = Math.max(0, minClearanceMm.value)
    let collisionCount = 0
    for (let i = 0; i < entries.length; i++) {
      const a = entries[i].bounds
      for (let j = i + 1; j < entries.length; j++) {
        const b = entries[j].bounds
        const dx = Math.max(0, a.min[0] - b.max[0], b.min[0] - a.max[0])
        const dy = Math.max(0, a.min[1] - b.max[1], b.min[1] - a.max[1])
        const dz = Math.max(0, a.min[2] - b.max[2], b.min[2] - a.max[2])
        if (dx < gap && dy < gap && dz < gap) {
          collidingIds.add(entries[i].id)
          collidingIds.add(entries[j].id)
          collisionCount++
        }
      }
    }

    const unionBounds: BoundsMM = {
      min: [uMinX, uMinY, uMinZ],
      max: [uMaxX, uMaxY, uMaxZ],
      size: [uMaxX - uMinX, uMaxY - uMinY, uMaxZ - uMinZ],
    }

    return {
      boundsMap,
      outOfBoundsIds,
      collidingIds,
      collisionCount,
      anyOutOfBounds: outOfBoundsIds.size > 0,
      unionBounds,
    }
  })

  const isOutOfBounds = computed(() =>
    Boolean(boundsValidation.value && !boundsValidation.value.isValid),
  )
  const boundsBlocked = computed(
    () =>
      isOutOfBounds.value ||
      instanceDiagnostics.value.anyOutOfBounds ||
      Boolean(serverOutOfBoundsError.value),
  )

  const sliceEstimates = computed(() =>
    computeSliceEstimates(
      buildVolume,
      sliceParams,
      instanceDiagnostics.value.unionBounds ?? worldBounds.value,
    ),
  )

  const slicingInProgress = computed(() => {
    if (sliceSubmitting.value) return true
    const status = sliceJob.value?.status
    return status === 'queued' || status === 'running'
  })

  const hasCompletedSlice = computed(
    () => sliceJob.value?.status === 'completed' && (sliceJob.value.total_layers ?? 0) > 0,
  )

  const previewSnapshot = computed(() =>
    clipPreviewEnabled.value &&
    sliceSnapshot.value?.model_id === uploadedModel.value?.model_id
      ? sliceSnapshot.value
      : null,
  )
  const viewBedSize = computed(() => previewSnapshot.value?.bed_size_mm ?? buildVolume)
  const viewTransform = computed(
    () =>
      previewSnapshot.value?.items?.[0]?.transform ??
      previewSnapshot.value?.transform ??
      transform,
  )
  const viewExtraInstances = computed(() => {
    if (previewSnapshot.value) {
      return (previewSnapshot.value.items ?? []).slice(1).map((item, idx) => ({
        id: `preview_inst_${idx + 1}`,
        transform: item.transform,
      }))
    }
    return instances.value
      .filter((inst) => inst.id !== selectedInstanceId.value)
      .map((inst) => ({
        id: inst.id,
        transform: inst.transform,
      }))
  })
  const viewBounds = computed(() =>
    previewSnapshot.value ? sliceJob.value?.transformed_bounds_mm ?? null : worldBounds.value,
  )

  const needs3DSliceTexture = computed(
    () => clipPreviewEnabled.value && hasCompletedSlice.value,
  )

  const canStartSlice = computed(() => {
    if (!uploadedModel.value || !meshVertices.value?.length || gizmoSnapshot.value) return false
    if (uploadState.uploading || slicingInProgress.value) return false
    if (boundsBlocked.value) return false
    return true
  })

  function markSliceDirty() {
    revision.value++
    serverOutOfBoundsError.value = null
    setClipPreviewEnabled(false)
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

  function cancelPrefetch() {
    prefetchController?.abort()
    prefetchController = null
    if (prefetchDebounceTimer !== null) {
      window.clearTimeout(prefetchDebounceTimer)
      prefetchDebounceTimer = null
    }
  }

  function abortActiveLayerFetch() {
    activeLayerFetchController?.abort()
    activeLayerFetchController = null
  }

  function stopLayerRequests() {
    abortActiveLayerFetch()
    cancelPrefetch()
  }

  function releaseDisplayedLayer(keepImage: boolean) {
    const layer = displayedLayer.value
    displayedLayer.value = null
    layerCache.reserve(0)
    if (!layer) return
    layer.texture?.dispose()
    if (keepImage) layerCache.set(layer.index, layer.image)
    else layer.image.close()
  }

  function clearLayerCache() {
    stopLayerRequests()
    releaseDisplayedLayer(false)
    layerLoadError.value = null
    loadingLayer.value = false
    layerCache.clear()
    cacheCount.value = 0
  }

  async function fetchAndDecodeLayer(
    jobId: string,
    index: number,
    signal: AbortSignal,
  ): Promise<LayerImage> {
    const blob = await fetchSliceLayerBlob(jobId, index, signal)
    if (signal.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    if (typeof blob.arrayBuffer === 'function') {
      const buffer = await blob.arrayBuffer()
      if (signal.aborted || sliceJob.value?.job_id !== jobId) {
        throw new DOMException('Aborted', 'AbortError')
      }
      const packed = await decode1BitPngPacked(buffer, maxTextureSize)
      if (signal.aborted || sliceJob.value?.job_id !== jobId) {
        packed?.close()
        throw new DOMException('Aborted', 'AbortError')
      }
      if (packed) {
        return packed
      }
    }
    const bitmap = await createImageBitmap(blob)
    if (signal.aborted || sliceJob.value?.job_id !== jobId) {
      bitmap.close()
      throw new DOMException('Aborted', 'AbortError')
    }
    return bitmap
  }

  function schedulePrefetch(jobId: string, centerIndex: number) {
    cancelPrefetch()
    const currentImage = displayedLayer.value?.image
    const capacity = currentImage ? layerCache.availableEntries(imageBytes(currentImage)) : 0
    if (capacity === 0) return

    prefetchDebounceTimer = window.setTimeout(() => {
      prefetchDebounceTimer = null
      const job = sliceJob.value
      const total = job?.total_layers ?? 0
      if (
        !job ||
        job.job_id !== jobId ||
        job.status !== 'completed' ||
        !clipPreviewEnabled.value ||
        activeLayerFetchController !== null ||
        total <= 0
      ) {
        return
      }

      const controller = new AbortController()
      prefetchController = controller

      const targets: number[] = []
      for (let d = 1; d <= PREFETCH_RADIUS; d++) {
        const forward = centerIndex + d * lastStepDirection
        const backward = centerIndex - d * lastStepDirection
        if (forward >= 0 && forward < total) targets.push(forward)
        if (backward >= 0 && backward < total) targets.push(backward)
      }

      void (async () => {
        for (const idx of targets.slice(0, capacity)) {
          if (controller.signal.aborted) return
          if (layerCache.has(idx)) continue
          try {
            const img = await fetchAndDecodeLayer(jobId, idx, controller.signal)
            if (controller.signal.aborted || sliceJob.value?.job_id !== jobId) {
              img.close()
              return
            }
            layerCache.set(idx, img)
            cacheCount.value = layerCache.size + (displayedLayer.value ? 1 : 0)
          } catch {
            if (controller.signal.aborted) return
          }
        }
      })()
    }, PREFETCH_DEBOUNCE_MS)
  }

  function createLayerTexture(image: LayerImage): THREE.Texture {
    if (isPacked1BitLayer(image)) {
      return createPacked1BitSliceTexture(image)
    }
    const availableBytes = layerCache.maxBytes - imageBytes(image)
    return createNearestSliceTexture(image, maxTextureSize, Math.max(16 * 1024 ** 2, availableBytes))
  }

  function publishLayer(layer: DisplayedLayer) {
    layerCache.reserve(imageBytes(layer.image) + textureBytes(layer.texture, layer.image))
    displayedLayer.value = layer
    cacheCount.value = layerCache.size + 1
  }

  function showDisplayedLayer(
    jobId: string,
    index: number,
    meta: LayerMeta,
    image: LayerImage,
  ) {
    const previous = displayedLayer.value
    const texture = needs3DSliceTexture.value ? createLayerTexture(image) : null
    publishLayer({
      jobId,
      index,
      meta,
      zMm: meta.z_mm,
      image,
      texture,
    })
    if (previous) {
      previous.texture?.dispose()
      if (previous.jobId === jobId && previous.index !== index) {
        layerCache.set(previous.index, previous.image)
      } else if (previous.image !== image) {
        previous.image.close()
      }
    }
    cacheCount.value = layerCache.size + 1
  }

  function syncActiveLayerTextureForCurrentView() {
    const layer = displayedLayer.value
    if (!layer || Boolean(layer.texture) === needs3DSliceTexture.value) return
    publishLayer({
      ...layer,
      texture: needs3DSliceTexture.value ? createLayerTexture(layer.image) : null,
    })
    layer.texture?.dispose()
    schedulePrefetch(layer.jobId, layer.index)
  }

  function setMaxTextureSize(size: number) {
    maxTextureSize = size
  }

  async function requestLayer(index: number) {
    const job = sliceJob.value
    const meta = job?.layers_meta[index]
    if (!job || job.status !== 'completed' || !meta || !clipPreviewEnabled.value) return
    if (index !== currentLayerIndex.value) return

    // Never let background prefetch compete with active scrubbing on low-core CPUs.
    cancelPrefetch()

    if (displayedLayer.value?.jobId === job.job_id && displayedLayer.value.index === index) {
      abortActiveLayerFetch()
      loadingLayer.value = false
      layerLoadError.value = null
      schedulePrefetch(job.job_id, index)
      return
    }

    const cached = layerCache.take(index)
    if (cached) {
      abortActiveLayerFetch()
      loadingLayer.value = false
      layerLoadError.value = null
      showDisplayedLayer(job.job_id, index, meta, cached)
      schedulePrefetch(job.job_id, index)
      return
    }

    // Keep the single in-flight decode alive so rapid key-repeat / slider scrubbing
    // renders live frames continuously instead of starving via per-tick abort.
    if (activeLayerFetchController) {
      loadingLayer.value = true
      return
    }

    layerLoadError.value = null
    loadingLayer.value = true

    while (true) {
      const liveJob = sliceJob.value
      const targetIndex = currentLayerIndex.value
      const targetMeta = liveJob?.layers_meta[targetIndex]
      if (
        !liveJob ||
        liveJob.job_id !== job.job_id ||
        liveJob.status !== 'completed' ||
        !clipPreviewEnabled.value ||
        !targetMeta
      ) {
        loadingLayer.value = false
        return
      }

      if (displayedLayer.value?.jobId === liveJob.job_id && displayedLayer.value.index === targetIndex) {
        loadingLayer.value = false
        layerLoadError.value = null
        schedulePrefetch(liveJob.job_id, targetIndex)
        return
      }

      const cachedTarget = layerCache.take(targetIndex)
      if (cachedTarget) {
        loadingLayer.value = false
        layerLoadError.value = null
        showDisplayedLayer(liveJob.job_id, targetIndex, targetMeta, cachedTarget)
        schedulePrefetch(liveJob.job_id, targetIndex)
        return
      }

      const controller = new AbortController()
      activeLayerFetchController = controller
      loadingLayer.value = true

      try {
        const img = await fetchAndDecodeLayer(liveJob.job_id, targetIndex, controller.signal)
        if (
          controller.signal.aborted ||
          sliceJob.value?.job_id !== liveJob.job_id ||
          !clipPreviewEnabled.value
        ) {
          img.close()
          return
        }
        layerLoadError.value = null
        showDisplayedLayer(liveJob.job_id, targetIndex, targetMeta, img)
      } catch (err) {
        if (controller.signal.aborted) return
        if (sliceJob.value?.job_id !== liveJob.job_id || !clipPreviewEnabled.value) return
        if (currentLayerIndex.value === targetIndex) {
          releaseDisplayedLayer(true)
          cacheCount.value = layerCache.size
          layerLoadError.value = err instanceof Error ? err.message : '切片图像加载失败'
          loadingLayer.value = false
          return
        }
      } finally {
        if (activeLayerFetchController === controller) {
          activeLayerFetchController = null
        }
      }

      if (currentLayerIndex.value === targetIndex) {
        loadingLayer.value = false
        schedulePrefetch(liveJob.job_id, targetIndex)
        return
      }
    }
  }

  function setLayerIndex(index: number) {
    const total = sliceJob.value?.total_layers ?? 0
    if (total <= 0) {
      currentLayerIndex.value = 0
      return
    }
    const clamped = Math.max(0, Math.min(total - 1, Math.round(index)))
    if (clamped !== currentLayerIndex.value) {
      lastStepDirection = clamped > currentLayerIndex.value ? 1 : -1
    }
    if (clamped === currentLayerIndex.value && loadingLayer.value) return
    currentLayerIndex.value = clamped
    if (hasCompletedSlice.value && clipPreviewEnabled.value) {
      void requestLayer(clamped)
    }
  }

  function stepLayer(delta: number) {
    if (!hasCompletedSlice.value) return
    setLayerIndex(currentLayerIndex.value + delta)
  }

  async function cleanupJobIfExists(jobId: string | undefined | null) {
    if (!jobId) return
    try {
      await deleteSliceJob(jobId)
    } catch {
      // Best-effort cleanup
    }
  }

  function setClipPreviewEnabled(enabled: boolean) {
    const next = enabled && hasCompletedSlice.value
    if (clipPreviewEnabled.value === next) {
      if (next && !displayedLayer.value && !loadingLayer.value) {
        void requestLayer(currentLayerIndex.value)
      }
      return
    }

    clipPreviewEnabled.value = next
    if (!next) {
      stopLayerRequests()
      releaseDisplayedLayer(true)
      cacheCount.value = layerCache.size
      return
    }

    layOnFaceActive.value = false
    if (displayedLayer.value && !displayedLayer.value.texture) {
      syncActiveLayerTextureForCurrentView()
    }
    if (!displayedLayer.value && !loadingLayer.value) {
      void requestLayer(currentLayerIndex.value)
    }
  }

  function toggleClipPreview() {
    setClipPreviewEnabled(!clipPreviewEnabled.value)
  }

  function setGizmoMode(mode: GizmoMode) {
    layOnFaceActive.value = false
    setClipPreviewEnabled(false)
    gizmoMode.value = mode
  }

  function toggleLayOnFace(force?: boolean) {
    if (!meshVertices.value?.length) {
      layOnFaceActive.value = false
      return
    }
    const next = force !== undefined ? force : !layOnFaceActive.value
    if (next) {
      setClipPreviewEnabled(false)
    }
    layOnFaceActive.value = next
    if (next) {
      gizmoMode.value = 'view'
    }
  }

  function cloneTransformOf(src: ModelTransform): ModelTransform {
    return {
      position_mm: { ...src.position_mm },
      rotation_deg: { ...src.rotation_deg },
      scale: { ...src.scale },
      shrinkage: { ...src.shrinkage },
    }
  }

  function cloneTransform(): ModelTransform {
    return cloneTransformOf(transform)
  }

  function ensurePrimaryInstance() {
    if (instances.value.length > 0 || !uploadedModel.value) return
    const id = `inst_${nextInstanceSeq++}`
    instances.value = [
      {
        id,
        label: '#1',
        modelId: uploadedModel.value.model_id,
        transform: cloneTransform(),
      },
    ]
    selectedInstanceId.value = id
  }

  function syncSelectedInstanceFromTransform() {
    if (!selectedInstanceId.value) return
    const target = instances.value.find((item) => item.id === selectedInstanceId.value)
    if (!target) return
    target.transform = cloneTransform()
  }

  function captureSceneSnapshot(): SceneHistorySnapshot {
    ensurePrimaryInstance()
    syncSelectedInstanceFromTransform()
    return {
      instances: instances.value.map((inst) => ({
        id: inst.id,
        label: inst.label,
        modelId: inst.modelId,
        transform: cloneTransformOf(inst.transform),
      })),
      selectedInstanceId: selectedInstanceId.value,
    }
  }

  function restoreSceneSnapshot(snap: SceneHistorySnapshot) {
    instances.value = snap.instances.map((inst) => ({
      id: inst.id,
      label: inst.label,
      modelId: inst.modelId,
      transform: cloneTransformOf(inst.transform),
    }))
    const fallback = instances.value[0]?.id ?? null
    selectedInstanceId.value =
      snap.selectedInstanceId &&
      instances.value.some((inst) => inst.id === snap.selectedInstanceId)
        ? snap.selectedInstanceId
        : fallback
    const active = instances.value.find((inst) => inst.id === selectedInstanceId.value)
    if (active) {
      applyTransformSnapshot(active.transform)
    }
  }

  function applyTransformSnapshot(snap: ModelTransform) {
    transform.position_mm.x = snap.position_mm.x
    transform.position_mm.y = snap.position_mm.y
    transform.position_mm.z = snap.position_mm.z
    transform.rotation_deg.x = snap.rotation_deg.x
    transform.rotation_deg.y = snap.rotation_deg.y
    transform.rotation_deg.z = snap.rotation_deg.z
    transform.scale.x = snap.scale.x
    transform.scale.y = snap.scale.y
    transform.scale.z = snap.scale.z
    transform.shrinkage.x = snap.shrinkage.x
    transform.shrinkage.y = snap.shrinkage.y
    transform.shrinkage.z = snap.shrinkage.z
  }

  function recordHistory(before: SceneHistorySnapshot) {
    undoStack.value.push(before)
    if (undoStack.value.length > MAX_HISTORY) {
      undoStack.value.shift()
    }
    redoStack.value = []
  }

  function clearHistory() {
    undoStack.value = []
    redoStack.value = []
  }

  const canUndo = computed(() => undoStack.value.length > 0 && !slicingInProgress.value)
  const canRedo = computed(() => redoStack.value.length > 0 && !slicingInProgress.value)

  function undoTransform() {
    if (!canUndo.value) return
    const prev = undoStack.value.pop()
    if (!prev) return
    redoStack.value.push(captureSceneSnapshot())
    restoreSceneSnapshot(prev)
    markSliceDirty()
  }

  function redoTransform() {
    if (!canRedo.value) return
    const next = redoStack.value.pop()
    if (!next) return
    undoStack.value.push(captureSceneSnapshot())
    restoreSceneSnapshot(next)
    markSliceDirty()
  }

  function selectInstance(id: string) {
    if (slicingInProgress.value) return
    if (clipPreviewEnabled.value) {
      setClipPreviewEnabled(false)
    }
    if (id === selectedInstanceId.value) return
    syncSelectedInstanceFromTransform()
    const target = instances.value.find((inst) => inst.id === id)
    if (!target) return
    selectedInstanceId.value = id
    applyTransformSnapshot(target.transform)
  }

  function cloneSelectedInstance(gapMm = 3.0) {
    if (!uploadedModel.value || !rawBounds.value || slicingInProgress.value) return
    ensurePrimaryInstance()
    syncSelectedInstanceFromTransform()
    const active = instances.value.find((inst) => inst.id === selectedInstanceId.value)
    if (!active) return
    const before = captureSceneSnapshot()
    const baseTr = cloneTransformOf(active.transform)
    const rsBounds = computeRotatedScaledBounds(baseTr, meshVertices.value, rawBounds.value)
    const sizeX = rsBounds.max[0] - rsBounds.min[0]
    const sizeY = rsBounds.max[1] - rsBounds.min[1]
    const sizeZ = rsBounds.max[2] - rsBounds.min[2]
    const gap = Math.max(0, gapMm)
    const stepX = sizeX + gap
    const stepY = sizeY + gap
    const stepZ = sizeZ + gap

    const existingBounds = instances.value.map((inst) => {
      const tr = inst.id === selectedInstanceId.value ? transform : inst.transform
      return meshVertices.value && meshVertices.value.length >= 3
        ? computeTransformedBoundsFromVertices(meshVertices.value, tr)
        : computeTransformedBoundsFromBox(rawBounds.value!, tr)
    })

    const activeMinX = rsBounds.min[0] + baseTr.position_mm.x
    const activeMinY = rsBounds.min[1] + baseTr.position_mm.y
    const activeMinZ = rsBounds.min[2] + baseTr.position_mm.z
    const marginX = sizeX + 2 * gap <= buildVolume.x ? gap : Math.max(0, (buildVolume.x - sizeX) / 2)
    const marginY = sizeY + 2 * gap <= buildVolume.y ? gap : Math.max(0, (buildVolume.y - sizeY) / 2)

    const isFree = (cand: BoundsMM): boolean => {
      if (
        cand.min[0] < -1e-3 ||
        cand.max[0] > buildVolume.x + 1e-3 ||
        cand.min[1] < -1e-3 ||
        cand.max[1] > buildVolume.y + 1e-3 ||
        cand.min[2] < -1e-3 ||
        cand.max[2] > buildVolume.z + 1e-3
      ) {
        return false
      }
      for (const b of existingBounds) {
        const dx = Math.max(0, cand.min[0] - b.max[0], b.min[0] - cand.max[0])
        const dy = Math.max(0, cand.min[1] - b.max[1], b.min[1] - cand.max[1])
        const dz = Math.max(0, cand.min[2] - b.max[2], b.min[2] - cand.max[2])
        if (dx < gap - 1e-3 && dy < gap - 1e-3 && dz < gap - 1e-3) {
          return false
        }
      }
      return true
    }

    const clonedTr = cloneTransformOf(baseTr)
    // Default fallback: one X-step to the right of active instance.
    clonedTr.position_mm.x = roundTo(baseTr.position_mm.x + stepX, 3)

    const makeCandidate = (minX: number, minY: number, minZ: number): BoundsMM => ({
      min: [minX, minY, minZ],
      max: [minX + sizeX, minY + sizeY, minZ + sizeZ],
      size: [sizeX, sizeY, sizeZ],
    })

    let found = false
    // 1. Try stepping along +X / +Y from the active instance first.
    const directCandidates: Array<[number, number, number]> = [
      [activeMinX + stepX, activeMinY, activeMinZ],
      [activeMinX, activeMinY + stepY, activeMinZ],
      [marginX, activeMinY + stepY, activeMinZ],
    ]
    for (const [cx, cy, cz] of directCandidates) {
      if (isFree(makeCandidate(cx, cy, cz))) {
        clonedTr.position_mm.x = roundTo(cx - rsBounds.min[0], 3)
        clonedTr.position_mm.y = roundTo(cy - rsBounds.min[1], 3)
        clonedTr.position_mm.z = roundTo(cz - rsBounds.min[2], 3)
        found = true
        break
      }
    }

    // 2. Otherwise scan grid slots across X/Y/Z within build volume.
    if (!found && stepX > 1e-3 && stepY > 1e-3 && stepZ > 1e-3) {
      const maxCols = Math.max(1, Math.floor((buildVolume.x - marginX + gap) / stepX))
      const maxRows = Math.max(1, Math.floor((buildVolume.y - marginY + gap) / stepY))
      const maxLayers = Math.max(1, Math.floor((buildVolume.z + gap) / stepZ))
      outer: for (let lz = 0; lz < maxLayers; lz++) {
        const cz = lz * stepZ
        for (let ry = 0; ry < maxRows; ry++) {
          const cy = marginY + ry * stepY
          for (let cx = 0; cx < maxCols; cx++) {
            const cminX = marginX + cx * stepX
            if (isFree(makeCandidate(cminX, cy, cz))) {
              clonedTr.position_mm.x = roundTo(cminX - rsBounds.min[0], 3)
              clonedTr.position_mm.y = roundTo(cy - rsBounds.min[1], 3)
              clonedTr.position_mm.z = roundTo(cz - rsBounds.min[2], 3)
              break outer
            }
          }
        }
      }
    }

    const newId = `inst_${nextInstanceSeq++}`
    instances.value.push({
      id: newId,
      label: `#${instances.value.length + 1}`,
      modelId: active.modelId,
      transform: clonedTr,
    })
    selectedInstanceId.value = newId
    applyTransformSnapshot(clonedTr)
    recordHistory(before)
    markSliceDirty()
  }

  function generateArrayCopies(nx: number, ny: number, nz: number, gapMm = 3.0) {
    if (!uploadedModel.value || !rawBounds.value || slicingInProgress.value) return
    const cx = Math.max(1, Math.min(10, Math.round(nx)))
    const cy = Math.max(1, Math.min(10, Math.round(ny)))
    const cz = Math.max(1, Math.min(10, Math.round(nz)))
    if (cx * cy * cz > 100) return
    ensurePrimaryInstance()
    syncSelectedInstanceFromTransform()
    const active = instances.value.find((inst) => inst.id === selectedInstanceId.value)
    if (!active) return

    const before = captureSceneSnapshot()
    const baseTr = cloneTransformOf(active.transform)
    const rsBounds = computeRotatedScaledBounds(baseTr, meshVertices.value, rawBounds.value)
    const sizeX = rsBounds.max[0] - rsBounds.min[0]
    const sizeY = rsBounds.max[1] - rsBounds.min[1]
    const sizeZ = rsBounds.max[2] - rsBounds.min[2]
    const gap = Math.max(0, gapMm)

    const totalW = cx * sizeX + (cx - 1) * gap
    const totalD = cy * sizeY + (cy - 1) * gap
    const originX = (buildVolume.x - totalW) / 2 - rsBounds.min[0]
    const originY = (buildVolume.y - totalD) / 2 - rsBounds.min[1]
    const originZ = -rsBounds.min[2]

    const nextList: PlateInstance[] = []
    for (let kz = 0; kz < cz; kz++) {
      for (let ky = 0; ky < cy; ky++) {
        for (let kx = 0; kx < cx; kx++) {
          const itemTr = cloneTransformOf(baseTr)
          itemTr.position_mm.x = roundTo(originX + kx * (sizeX + gap), 3)
          itemTr.position_mm.y = roundTo(originY + ky * (sizeY + gap), 3)
          itemTr.position_mm.z = roundTo(originZ + kz * (sizeZ + gap), 3)
          nextList.push({
            id: `inst_${nextInstanceSeq++}`,
            label: `#${nextList.length + 1}`,
            modelId: active.modelId,
            transform: itemTr,
          })
        }
      }
    }
    instances.value = nextList
    selectedInstanceId.value = nextList[0].id
    applyTransformSnapshot(nextList[0].transform)
    recordHistory(before)
    markSliceDirty()
  }

  function removeInstance(id: string) {
    if (slicingInProgress.value || instances.value.length <= 1) return
    const idx = instances.value.findIndex((inst) => inst.id === id)
    if (idx === -1) return
    const before = captureSceneSnapshot()
    instances.value.splice(idx, 1)
    instances.value.forEach((inst, i) => {
      inst.label = `#${i + 1}`
    })
    if (selectedInstanceId.value === id) {
      const next = instances.value[Math.min(idx, instances.value.length - 1)]
      selectedInstanceId.value = next.id
      applyTransformSnapshot(next.transform)
    }
    recordHistory(before)
    markSliceDirty()
  }

  function autoArrangeInstances(gapMm = 3.0) {
    if (!uploadedModel.value || !rawBounds.value || slicingInProgress.value) return
    ensurePrimaryInstance()
    syncSelectedInstanceFromTransform()
    if (instances.value.length === 0) return

    const before = captureSceneSnapshot()
    const gap = Math.max(0, gapMm)
    const firstBounds = computeRotatedScaledBounds(
      instances.value[0].transform,
      meshVertices.value,
      rawBounds.value,
    )
    const firstSx = firstBounds.max[0] - firstBounds.min[0]
    const firstSy = firstBounds.max[1] - firstBounds.min[1]
    const marginX = firstSx + 2 * gap <= buildVolume.x ? gap : Math.max(0, (buildVolume.x - firstSx) / 2)
    const marginY = firstSy + 2 * gap <= buildVolume.y ? gap : Math.max(0, (buildVolume.y - firstSy) / 2)
    let cursorX = marginX
    let cursorY = marginY
    let cursorZ = 0
    let rowDepth = 0
    let layerHeight = 0

    for (const inst of instances.value) {
      const rb = computeRotatedScaledBounds(inst.transform, meshVertices.value, rawBounds.value)
      const sx = rb.max[0] - rb.min[0]
      const sy = rb.max[1] - rb.min[1]
      const sz = rb.max[2] - rb.min[2]

      if (cursorX + sx > buildVolume.x - marginX && cursorX > marginX) {
        cursorX = marginX
        cursorY += rowDepth + gap
        rowDepth = 0
      }
      if (cursorY + sy > buildVolume.y - marginY && cursorY > marginY) {
        cursorX = marginX
        cursorY = marginY
        cursorZ += layerHeight + gap
        rowDepth = 0
        layerHeight = 0
      }
      inst.transform.position_mm.x = roundTo(cursorX - rb.min[0], 3)
      inst.transform.position_mm.y = roundTo(cursorY - rb.min[1], 3)
      inst.transform.position_mm.z = roundTo(cursorZ - rb.min[2], 3)
      cursorX += sx + gap
      rowDepth = Math.max(rowDepth, sy)
      layerHeight = Math.max(layerHeight, sz)
    }

    const active = instances.value.find((inst) => inst.id === selectedInstanceId.value)
    if (active) applyTransformSnapshot(active.transform)
    recordHistory(before)
    markSliceDirty()
  }

  function setPowderDensity(value: number) {
    if (!Number.isFinite(value)) return
    powderDensityGCm3.value = roundTo(Math.max(0.5, Math.min(25, value)), 2)
  }

  const processAnalytics = computed(() => {
    const rawVolMm3 = uploadedModel.value?.volume_mm3 ?? 0
    const rawVolumeCm3 = rawVolMm3 / 1000
    let greenVolumeCm3 = 0
    let sinteredMassG = 0
    if (instances.value.length > 0) {
      for (const inst of instances.value) {
        const tr = inst.id === selectedInstanceId.value ? transform : inst.transform
        const sf = tr.scale.x * tr.scale.y * tr.scale.z
        const kf = tr.shrinkage.x * tr.shrinkage.y * tr.shrinkage.z
        greenVolumeCm3 += rawVolumeCm3 * sf * kf
        sinteredMassG += rawVolumeCm3 * sf * powderDensityGCm3.value
      }
    } else {
      const scaleFactor = transform.scale.x * transform.scale.y * transform.scale.z
      const shrinkFactor =
        transform.shrinkage.x * transform.shrinkage.y * transform.shrinkage.z
      greenVolumeCm3 = rawVolumeCm3 * scaleFactor * shrinkFactor
      sinteredMassG = rawVolumeCm3 * scaleFactor * powderDensityGCm3.value
    }

    const job = sliceJob.value
    const layers = job?.status === 'completed' ? job.layers_meta : []
    let avgCoveragePct = 0
    let peakCoveragePct = 0
    let maxJumpPct = 0
    let jettedVolumeCm3 = 0
    let estimatedBinderMl = 0
    if (job && layers.length > 0) {
      const rasterAreaMm2 = job.image_width_px * job.mm_per_px * (job.image_height_px * job.mm_per_px)
      const layerH = (sliceSnapshot.value?.slice_params.layer_height_um ?? sliceParams.layer_height_um) / 1000
      let sumCov = 0
      let prevCov = layers[0].coverage_pct
      for (const layer of layers) {
        const c = layer.coverage_pct
        sumCov += c
        if (c > peakCoveragePct) peakCoveragePct = c
        const jump = Math.abs(c - prevCov)
        if (jump > maxJumpPct) maxJumpPct = jump
        prevCov = c
      }
      avgCoveragePct = sumCov / layers.length
      jettedVolumeCm3 = (sumCov / 100) * rasterAreaMm2 * layerH / 1000
      estimatedBinderMl = jettedVolumeCm3 * 0.12
    }

    return {
      rawVolumeCm3,
      greenVolumeCm3,
      sinteredMassG,
      avgCoveragePct,
      peakCoveragePct,
      maxJumpPct,
      jettedVolumeCm3,
      estimatedBinderMl,
      hasSliceStats: layers.length > 0,
      volumeApproximate: Boolean(uploadedModel.value && !uploadedModel.value.is_watertight),
    }
  })

  function applyLayOnFace(face: CandidateFace) {
    if (!uploadedModel.value || !rawBounds.value) return
    const before = captureSceneSnapshot()
    const nextRot = computeLayOnFaceRotationDeg(
      face.normal,
      transform.rotation_deg,
      transform.scale,
    )
    transform.rotation_deg.x = nextRot.x
    transform.rotation_deg.y = nextRot.y
    transform.rotation_deg.z = nextRot.z

    // Forced bed drop so world AABB min.z === 0
    dropToBed(true)

    syncSelectedInstanceFromTransform()
    recordHistory(before)
    layOnFaceActive.value = false
    markSliceDirty()
  }

  function setBuildVolume(next: Partial<Vec3>) {
    const clampedX = next.x !== undefined ? Math.max(10, Math.min(2000, next.x)) : buildVolume.x
    const clampedY = next.y !== undefined ? Math.max(10, Math.min(2000, next.y)) : buildVolume.y
    const clampedZ = next.z !== undefined ? Math.max(10, Math.min(2000, next.z)) : buildVolume.z
    const nx = roundTo(clampedX, 2)
    const ny = roundTo(clampedY, 2)
    const nz = roundTo(clampedZ, 2)
    if (nx === buildVolume.x && ny === buildVolume.y && nz === buildVolume.z) return
    buildVolume.x = nx
    buildVolume.y = ny
    buildVolume.z = nz
    persistBuildVolume({ x: buildVolume.x, y: buildVolume.y, z: buildVolume.z })
    markSliceDirty()
  }

  function applyBuildVolumeDimensions(dims: Vec3) {
    setBuildVolume(dims)
  }

  /**
   * Centers model horizontally (X/Y) inside build chamber without modifying Z.
   */
  function centerXY(skipHistory = false) {
    if (!rotScaledBounds.value) return
    const nextXY = computeCenteredXYPosition(rotScaledBounds.value, buildVolume)
    if (nextXY.x === transform.position_mm.x && nextXY.y === transform.position_mm.y) return
    if (!skipHistory) recordHistory(captureSceneSnapshot())
    transform.position_mm.x = nextXY.x
    transform.position_mm.y = nextXY.y
    syncSelectedInstanceFromTransform()
    markSliceDirty()
  }

  /**
   * Drops model vertically so world AABB min.z === 0 without modifying X/Y.
   */
  function dropToBed(skipHistory = false) {
    if (!rotScaledBounds.value) return
    const nextZ = roundTo(computePositionZForBottomZ(rotScaledBounds.value, 0), 3)
    if (nextZ === transform.position_mm.z) return
    if (!skipHistory) recordHistory(captureSceneSnapshot())
    transform.position_mm.z = nextZ
    syncSelectedInstanceFromTransform()
    markSliceDirty()
  }

  function resetTransform() {
    recordHistory(captureSceneSnapshot())
    transform.rotation_deg.x = 0
    transform.rotation_deg.y = 0
    transform.rotation_deg.z = 0
    transform.scale.x = 1.0
    transform.scale.y = 1.0
    transform.scale.z = 1.0
    centerXY(true)
    dropToBed(true)
    syncSelectedInstanceFromTransform()
    markSliceDirty()
  }

  function setPositionAxis(axis: 'x' | 'y' | 'z', value: number) {
    if (!Number.isFinite(value)) return
    const nextVal = roundTo(value, 3)
    if (nextVal === transform.position_mm[axis]) return
    recordHistory(captureSceneSnapshot())
    transform.position_mm[axis] = nextVal
    syncSelectedInstanceFromTransform()
    markSliceDirty()
  }

  function setBottomZ(targetBottomZ: number) {
    if (!Number.isFinite(targetBottomZ) || !rotScaledBounds.value) return
    const nextZ = roundTo(computePositionZForBottomZ(rotScaledBounds.value, targetBottomZ), 3)
    if (nextZ === transform.position_mm.z) return
    recordHistory(captureSceneSnapshot())
    transform.position_mm.z = nextZ
    syncSelectedInstanceFromTransform()
    markSliceDirty()
  }

  function setRotationDeg(axis: 'x' | 'y' | 'z', deg: number) {
    if (!Number.isFinite(deg)) return
    const nextDeg = roundTo(deg, 2)
    if (nextDeg === transform.rotation_deg[axis]) return
    recordHistory(captureSceneSnapshot())
    transform.rotation_deg[axis] = nextDeg
    dropToBed(true)
    syncSelectedInstanceFromTransform()
    markSliceDirty()
  }

  function setScaleUniformLock(locked: boolean) {
    scaleUniformLock.value = locked
  }

  function toggleScaleUniformLock() {
    scaleUniformLock.value = !scaleUniformLock.value
  }

  const MIN_SCALE = 0.01
  const MAX_SCALE = 10

  function setScaleAxisPct(axis: 'x' | 'y' | 'z', pct: number) {
    if (!Number.isFinite(pct) || pct <= 0) return
    const target = Math.max(MIN_SCALE, Math.min(MAX_SCALE, roundTo(pct / 100, 6)))
    const prev = transform.scale[axis]
    if (Math.abs(target - prev) <= 1e-6) return

    let nx = transform.scale.x
    let ny = transform.scale.y
    let nz = transform.scale.z

    if (scaleUniformLock.value && prev > 0) {
      const rawFactor = target / prev
      const minFactor = Math.max(
        MIN_SCALE / transform.scale.x,
        MIN_SCALE / transform.scale.y,
        MIN_SCALE / transform.scale.z,
      )
      const maxFactor = Math.min(
        MAX_SCALE / transform.scale.x,
        MAX_SCALE / transform.scale.y,
        MAX_SCALE / transform.scale.z,
      )
      const factor = Math.max(minFactor, Math.min(maxFactor, rawFactor))
      nx = Math.max(MIN_SCALE, Math.min(MAX_SCALE, roundTo(transform.scale.x * factor, 6)))
      ny = Math.max(MIN_SCALE, Math.min(MAX_SCALE, roundTo(transform.scale.y * factor, 6)))
      nz = Math.max(MIN_SCALE, Math.min(MAX_SCALE, roundTo(transform.scale.z * factor, 6)))
      if (Math.abs(factor - rawFactor) <= 1e-9) {
        if (axis === 'x') nx = target
        else if (axis === 'y') ny = target
        else nz = target
      }
    } else {
      if (axis === 'x') nx = target
      else if (axis === 'y') ny = target
      else nz = target
    }

    if (
      Math.abs(nx - transform.scale.x) <= 1e-6 &&
      Math.abs(ny - transform.scale.y) <= 1e-6 &&
      Math.abs(nz - transform.scale.z) <= 1e-6
    ) {
      return
    }

    recordHistory(captureSceneSnapshot())
    transform.scale.x = nx
    transform.scale.y = ny
    transform.scale.z = nz
    dropToBed(true)
    syncSelectedInstanceFromTransform()
    markSliceDirty()
  }

  function setShrinkageAxis(axis: 'x' | 'y' | 'z', val: number) {
    if (!Number.isFinite(val) || val <= 0) return
    const nextVal = Math.max(0.5, Math.min(2.0, roundTo(val, 2)))
    if (nextVal === transform.shrinkage[axis]) return
    recordHistory(captureSceneSnapshot())
    transform.shrinkage[axis] = nextVal
    dropToBed(true)
    syncSelectedInstanceFromTransform()
    markSliceDirty()
  }

  function applyShrinkagePreset(preset: Vec3) {
    const nx = Math.max(0.5, Math.min(2.0, roundTo(preset.x, 2)))
    const ny = Math.max(0.5, Math.min(2.0, roundTo(preset.y, 2)))
    const nz = Math.max(0.5, Math.min(2.0, roundTo(preset.z, 2)))
    if (
      nx === transform.shrinkage.x &&
      ny === transform.shrinkage.y &&
      nz === transform.shrinkage.z
    ) {
      return
    }
    recordHistory(captureSceneSnapshot())
    transform.shrinkage.x = nx
    transform.shrinkage.y = ny
    transform.shrinkage.z = nz
    dropToBed(true)
    syncSelectedInstanceFromTransform()
    markSliceDirty()
  }

  function beginGizmoTransform() {
    setClipPreviewEnabled(false)
    gizmoSnapshot.value = captureSceneSnapshot()
  }

  function hasTransformChangedFromSnapshot(snap: SceneHistorySnapshot): boolean {
    const active = snap.instances.find((inst) => inst.id === snap.selectedInstanceId)
    if (!active) return false
    const t = active.transform
    return (
      t.position_mm.x !== transform.position_mm.x ||
      t.position_mm.y !== transform.position_mm.y ||
      t.position_mm.z !== transform.position_mm.z ||
      t.rotation_deg.x !== transform.rotation_deg.x ||
      t.rotation_deg.y !== transform.rotation_deg.y ||
      t.rotation_deg.z !== transform.rotation_deg.z ||
      t.scale.x !== transform.scale.x ||
      t.scale.y !== transform.scale.y ||
      t.scale.z !== transform.scale.z
    )
  }

  /**
   * Live sync during gizmo drag (objectChange): updates position/rotation only, never drops to bed.
   */
  function syncTransformFromGizmo(nextPos: Vec3, nextRotDeg: Vec3) {
    transform.rotation_deg.x = roundTo(nextRotDeg.x, 2)
    transform.rotation_deg.y = roundTo(nextRotDeg.y, 2)
    transform.rotation_deg.z = roundTo(nextRotDeg.z, 2)
    transform.position_mm.x = roundTo(nextPos.x, 3)
    transform.position_mm.y = roundTo(nextPos.y, 3)
    transform.position_mm.z = roundTo(nextPos.z, 3)
    syncSelectedInstanceFromTransform()
  }

  /**
   * Cancels an interrupted gizmo drag (pointercancel / Escape / blur / detach):
   * restores pre-drag snapshot without dropping to bed or marking dirty.
   */
  function cancelGizmoTransform() {
    const snap = gizmoSnapshot.value
    if (!snap) return
    gizmoSnapshot.value = null
    restoreSceneSnapshot(snap)
  }

  /**
   * Called once on normal gizmo release (dragging-changed -> false).
   * No-op clicks (zero effective change) skip drop & dirty; only changed rotate/scale drop to bed.
   */
  function finishGizmoTransform(mode: GizmoMode | 'scale') {
    const snap = gizmoSnapshot.value
    gizmoSnapshot.value = null
    const changed = snap ? hasTransformChangedFromSnapshot(snap) : true
    if (!changed) return
    if (snap) recordHistory(snap)
    if (mode === 'rotate' || mode === 'scale') {
      dropToBed(true)
    }
    syncSelectedInstanceFromTransform()
    markSliceDirty()
  }

  const VALID_INFILL_PATTERNS: readonly InfillPattern[] = [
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
  ]

  function updateSliceParam<K extends keyof SliceParams>(key: K, value: SliceParams[K]) {
    if (key === 'infill_pattern') {
      const candidate = value as InfillPattern
      if (!VALID_INFILL_PATTERNS.includes(candidate)) return
      if (candidate === sliceParams.infill_pattern) return
      sliceParams.infill_pattern = candidate
      markSliceDirty()
      return
    }
    const num = Number(value)
    if (!Number.isFinite(num)) return
    if (key === 'layer_height_um') {
      const next = Math.max(20, Math.min(500, num))
      if (next === sliceParams.layer_height_um) return
      sliceParams.layer_height_um = next
    } else if (key === 'dpi') {
      const next = Math.max(50, Math.min(2400, Math.round(num)))
      if (next === sliceParams.dpi) return
      sliceParams.dpi = next
    } else if (
      key === 'wall_thickness_mm' ||
      key === 'top_thickness_mm' ||
      key === 'bottom_thickness_mm'
    ) {
      const next = roundTo(Math.max(0, Math.min(50, num)), 2)
      if (next === sliceParams[key]) return
      const shellKey: 'wall_thickness_mm' | 'top_thickness_mm' | 'bottom_thickness_mm' = key
      sliceParams[shellKey] = next
    } else if (key === 'infill_density_pct') {
      const next = roundTo(Math.max(0, Math.min(100, num)), 1)
      if (next === sliceParams.infill_density_pct) return
      sliceParams.infill_density_pct = next
    } else if (key === 'infill_line_width_mm') {
      const next = roundTo(Math.max(0.05, Math.min(10, num)), 2)
      if (next === sliceParams.infill_line_width_mm) return
      sliceParams.infill_line_width_mm = next
    }
    markSliceDirty()
  }

  function setPolarity(polarity: PolarityMode) {
    displayOptions.polarity = polarity
  }

  function setMirrorAxis(axis: 'mirror_x' | 'mirror_y', val: boolean) {
    displayOptions[axis] = val
  }

  function setGhostEnabled(enabled: boolean) {
    displayOptions.ghost_enabled = enabled
  }

  function onPreviewMeshLoaded(vertices: Float32Array, modelRevision: number) {
    if (modelRevision === loadRevision.value) meshVertices.value = vertices
  }

  function applyLoadedModel(model: UploadedModel) {
    loadRevision.value++
    clearHistory()
    gizmoSnapshot.value = null
    meshVertices.value = null
    uploadedModel.value = model
    transform.rotation_deg = { x: 0, y: 0, z: 0 }
    transform.scale = { x: 1.0, y: 1.0, z: 1.0 }
    transform.shrinkage = { ...SINTERING_IDENTITY }
    layOnFaceActive.value = false
    sliceError.value = null
    serverOutOfBoundsError.value = null
    clipPreviewEnabled.value = false
    gizmoMode.value = 'view'

    centerXY(true)
    dropToBed(true)
    instances.value = [
      {
        id: `inst_${nextInstanceSeq++}`,
        label: '#1',
        modelId: model.model_id,
        transform: cloneTransform(),
      },
    ]
    selectedInstanceId.value = instances.value[0].id
    clearHistory()
  }

  function resetCurrentJobState() {
    requestGeneration++
    const oldJobId = sliceJob.value?.job_id
    stopPolling()
    clearLayerCache()
    exportAbortController?.abort()
    exportAbortController = null
    exportError.value = null
    lastExportPath.value = null
    if (oldJobId) {
      void cleanupJobIfExists(oldJobId)
    }
    sliceJob.value = null
    sliceSnapshot.value = null
    sliceSubmitting.value = false
    sliceError.value = null
    serverOutOfBoundsError.value = null
    currentLayerIndex.value = 0
    clipPreviewEnabled.value = false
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

    activeUploadController?.abort()
    const controller = new AbortController()
    activeUploadController = controller

    uploadState.uploading = true
    uploadState.progressPct = 0
    uploadState.stageText = '正在上传模型...'
    uploadState.error = null
    resetCurrentJobState()

    try {
      const model = await uploadModelFile(file, {
        signal: controller.signal,
        onUploadProgress: (pct) => {
          if (controller.signal.aborted) return
          uploadState.progressPct = pct
          uploadState.stageText =
            pct >= 100 ? '服务端离散与拓扑校验中...' : `正在上传 (${pct}%)`
        },
      })
      if (controller.signal.aborted) return
      applyLoadedModel(model)
    } catch (err) {
      if (controller.signal.aborted) return
      uploadState.error =
        err instanceof ApiError || err instanceof Error
          ? err.message
          : '模型解析失败，请检查文件完整性后重试。'
    } finally {
      if (activeUploadController === controller) {
        uploadState.uploading = false
        uploadState.stageText = ''
      }
    }
  }

  async function handleOpenLocalPath(filePath: string) {
    const trimmed = filePath.trim()
    if (!trimmed) return

    activeUploadController?.abort()
    const controller = new AbortController()
    activeUploadController = controller

    uploadState.uploading = true
    uploadState.progressPct = 100
    uploadState.stageText = '正在读取本地模型...'
    uploadState.error = null
    resetCurrentJobState()

    try {
      const model = await openModelByPath(trimmed, controller.signal)
      if (controller.signal.aborted) return
      applyLoadedModel(model)
    } catch (err) {
      if (controller.signal.aborted) return
      uploadState.error =
        err instanceof ApiError || err instanceof Error ? err.message : '本地模型打开失败。'
    } finally {
      if (activeUploadController === controller) {
        uploadState.uploading = false
        uploadState.stageText = ''
      }
    }
  }

  function setExternalDragOver(active: boolean) {
    externalDragOver.value = active
  }

  async function pickAndOpenModel() {
    if (!isTauriRuntime()) return
    try {
      const { open } = await import('@tauri-apps/plugin-dialog')
      const selected = await open({
        multiple: false,
        directory: false,
        title: '打开模型',
        filters: [
          {
            name: '3D CAD Models',
            extensions: ['stl', 'step', 'stp', 'STL', 'STEP', 'STP'],
          },
        ],
      })
      if (typeof selected === 'string' && selected) {
        await handleOpenLocalPath(selected)
      }
    } catch (err) {
      uploadState.error =
        err instanceof Error ? err.message : '无法打开原生文件选择器，请重试。'
    }
  }

  function clearUploadError() {
    uploadState.error = null
  }

  async function pollJobStatus(jobId: string, generation: number, retries = 0) {
    if (generation !== requestGeneration || sliceJob.value?.job_id !== jobId) return
    stopPolling()
    const controller = new AbortController()
    pollAbortController = controller

    try {
      const status = await fetchSliceJobStatus(jobId, controller.signal)
      if (generation !== requestGeneration || controller.signal.aborted) return
      sliceJob.value = status

      if (status.status === 'completed') {
        currentLayerIndex.value = 0
        layOnFaceActive.value = false
        setClipPreviewEnabled(true)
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
        void pollJobStatus(jobId, generation)
      }, POLL_INTERVAL_MS)
    } catch (err) {
      if (generation !== requestGeneration || controller.signal.aborted) return
      const transient = err instanceof TypeError || (err instanceof ApiError && err.status >= 500)
      if (transient && retries < POLL_RETRIES) {
        pollTimer = window.setTimeout(() => {
          void pollJobStatus(jobId, generation, retries + 1)
        }, POLL_INTERVAL_MS * 2 ** retries)
        return
      }
      const job = sliceJob.value
      if (job) sliceJob.value = { ...job, status: 'failed' }
      sliceError.value =
        err instanceof Error ? err.message : '轮询切片任务状态失败，请检查后端连接。'
    }
  }

  async function startSlice() {
    if (!uploadedModel.value || !canStartSlice.value) return

    resetCurrentJobState()
    ensurePrimaryInstance()
    syncSelectedInstanceFromTransform()
    const generation = requestGeneration
    const frozenItems = instances.value.map((inst) =>
      Object.freeze({
        model_id: inst.modelId,
        transform: Object.freeze({
          position_mm: Object.freeze({ ...inst.transform.position_mm }),
          rotation_deg: Object.freeze({ ...inst.transform.rotation_deg }),
          scale: Object.freeze({ ...inst.transform.scale }),
          shrinkage: Object.freeze({ ...inst.transform.shrinkage }),
        }),
      }),
    )
    const snapshot = Object.freeze({
      model_id: uploadedModel.value.model_id,
      bed_size_mm: Object.freeze({ ...buildVolume }),
      transform: Object.freeze({
        position_mm: Object.freeze({ ...transform.position_mm }),
        rotation_deg: Object.freeze({ ...transform.rotation_deg }),
        scale: Object.freeze({ ...transform.scale }),
        shrinkage: Object.freeze({ ...transform.shrinkage }),
      }),
      items: Object.freeze(frozenItems) as unknown as typeof frozenItems,
      slice_params: Object.freeze({ ...sliceParams }),
    })
    const bounds =
      instanceDiagnostics.value.unionBounds ??
      worldBounds.value ??
      rawExtentsToBounds(uploadedModel.value.raw_extents_mm)
    sliceSnapshot.value = Object.freeze({ ...snapshot, revision: revision.value })
    sliceSubmitting.value = true

    try {
      const created = await createSliceJob(snapshot)
      if (generation !== requestGeneration) {
        void cleanupJobIfExists(created.job_id)
        return
      }
      sliceJob.value = {
        job_id: created.job_id,
        model_id: snapshot.model_id,
        status: created.status,
        progress: 0,
        completed_layers: 0,
        total_layers: created.estimated_layers,
        image_width_px: created.image_width_px,
        image_height_px: created.image_height_px,
        mm_per_px: 25.4 / snapshot.slice_params.dpi,
        transformed_bounds_mm: bounds,
        error: null,
        layers_meta: [],
      }

      sliceSubmitting.value = false
      void pollJobStatus(created.job_id, generation)
    } catch (err) {
      if (generation !== requestGeneration) return
      sliceSubmitting.value = false
      sliceSnapshot.value = null
      if (err instanceof ApiError && err.code === 'out_of_bounds') {
        // Out-of-bounds stays inside ParamPanel diagnostics and never pops a top red banner.
        serverOutOfBoundsError.value = err.message
      } else {
        sliceError.value =
          err instanceof ApiError || err instanceof Error ? err.message : '提交切片任务失败。'
      }
    }
  }

  function cancelSlice() {
    resetCurrentJobState()
  }

  function clearExportError() {
    exportError.value = null
  }

  async function exportSlicePackage(): Promise<boolean> {
    const job = sliceJob.value
    if (!job || job.status !== 'completed' || sliceDirty.value || exportingSlice.value) {
      return false
    }
    exportAbortController?.abort()
    const controller = new AbortController()
    exportAbortController = controller
    exportingSlice.value = true
    exportError.value = null
    lastExportPath.value = null
    const payload = {
      polarity: displayOptions.polarity,
      mirror_x: displayOptions.mirror_x,
      mirror_y: displayOptions.mirror_y,
    }
    try {
      if (isTauriRuntime()) {
        const { save } = await import('@tauri-apps/plugin-dialog')
        const baseName = (uploadedModel.value?.filename ?? job.job_id).replace(/\.[^.]+$/, '')
        const selected = await save({
          title: '导出切片包 (.zip)',
          defaultPath: `${baseName}_slices.zip`,
          filters: [{ name: 'ZIP 切片包', extensions: ['zip'] }],
        })
        if (!selected || controller.signal.aborted) return false
        const res = await exportSliceJobToPath(
          job.job_id,
          {
            ...payload,
            output_path: selected,
          },
          controller.signal,
        )
        if (controller.signal.aborted) return false
        lastExportPath.value = res.path
        return true
      }

      const blob = await downloadSliceJobZip(job.job_id, payload, controller.signal)
      if (controller.signal.aborted) return false
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `bjam_${job.job_id}.zip`
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      lastExportPath.value = anchor.download
      return true
    } catch (err) {
      if (controller.signal.aborted) return false
      exportError.value =
        err instanceof ApiError || err instanceof Error ? err.message : '导出切片包失败。'
      return false
    } finally {
      if (exportAbortController === controller) {
        exportAbortController = null
        exportingSlice.value = false
      }
    }
  }

  function disposeResources() {
    activeUploadController?.abort()
    resetCurrentJobState()
  }

  return {
    health,
    healthLoading,
    healthError,
    checkHealth,
    clipPreviewEnabled,
    gizmoMode,
    layOnFaceActive,
    sidebarCollapsed,
    setClipPreviewEnabled,
    toggleClipPreview,
    setGizmoMode,
    toggleLayOnFace,
    applyLayOnFace,
    buildVolume,
    selectedPresetId,
    setBuildVolume,
    applyBuildVolumeDimensions,
    uploadedModel,
    loadRevision,
    meshVertices,
    rawBounds,
    uploadState,
    handleModelUpload,
    handleOpenLocalPath,
    pickAndOpenModel,
    clearUploadError,
    onPreviewMeshLoaded,
    transform,
    scaleUniformLock,
    worldBounds,
    bottomZ,
    boundsValidation,
    isOutOfBounds,
    boundsBlocked,
    setPositionAxis,
    setBottomZ,
    setRotationDeg,
    setScaleUniformLock,
    toggleScaleUniformLock,
    setScaleAxisPct,
    setShrinkageAxis,
    applyShrinkagePreset,
    beginGizmoTransform,
    syncTransformFromGizmo,
    cancelGizmoTransform,
    finishGizmoTransform,
    centerXY,
    dropToBed,
    resetTransform,
    instances,
    selectedInstanceId,
    minClearanceMm,
    instanceDiagnostics,
    selectInstance,
    cloneSelectedInstance,
    generateArrayCopies,
    removeInstance,
    autoArrangeInstances,
    canUndo,
    canRedo,
    undoTransform,
    redoTransform,
    powderDensityGCm3,
    setPowderDensity,
    processAnalytics,
    exportingSlice,
    exportError,
    lastExportPath,
    clearExportError,
    exportSlicePackage,
    sliceParams,
    updateSliceParam,
    displayOptions,
    setPolarity,
    setMirrorAxis,
    setGhostEnabled,
    sliceEstimates,
    sliceDirty,
    viewTransform,
    viewExtraInstances,
    viewBedSize,
    viewBounds,
    sliceJob,
    sliceError,
    serverOutOfBoundsError,
    externalDragOver,
    setExternalDragOver,
    sliceSubmitting,
    slicingInProgress,
    hasCompletedSlice,
    needs3DSliceTexture,
    canStartSlice,
    startSlice,
    cancelSlice,
    currentLayerIndex,
    currentLayerMeta,
    currentLayerZMm,
    setLayerIndex,
    stepLayer,
    cacheCount,
    cacheCapacity: LAYER_CACHE_CAPACITY,
    loadingLayer,
    layerLoadError,
    activeLayerBitmap,
    activeLayerTexture,
    layerDownsampled,
    setMaxTextureSize,
    requestLayer,
    disposeResources,
  }
})

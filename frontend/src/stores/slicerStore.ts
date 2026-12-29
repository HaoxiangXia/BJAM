import { defineStore } from 'pinia'
import * as THREE from 'three'
import { computed, reactive, ref, shallowReactive, shallowRef } from 'vue'
import {
  captureStructure, captureTransforms, CommandHistory, copyToPlatePatch,
  PlateListPatch, PlatePatch, structurePatch, transformPatch, type CommandPatch,
} from '../engine/commandHistory'
import {
  cloneTransformOf, createPlateDocument, createProjectDocument, MAX_PLATE_INSTANCES, nextSequence,
} from '../engine/projectDocument'
import { deserializeProjectFile, serializeProjectFile } from '../engine/projectFile'
import { INFILL_PATTERNS } from '../types/slicer'
import { saveProjectJson } from '../utils/projectDownload'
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
  GizmoMode,
  HealthResponse,
  InfillPattern,
  LayerMeta,
  ModelTransform,
  PlateGroup,
  PlateInstance,
  PolarityMode,
  ProjectDocument,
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
  validateShellLayerMultiples,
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
  const activeRotateAxis = ref<'x' | 'y' | 'z' | null>(null)
  const layOnFaceActive = ref(false)
  const sidebarCollapsed = ref(false)
  const externalDragOver = ref(false)

  // V4 callers keep their existing bindings. Each binding projects the same
  // active document, so there is no second copy to flush when changing plates.
  const projectDocument = ref(createProjectDocument(loadPersistedBuildVolume()))
  const plates = computed(() => projectDocument.value.plates)
  const activePlateId = computed(() => projectDocument.value.activePlateId)
  const activePlate = computed(() => plates.value.find((p) => p.id === activePlateId.value)!)
  const buildVolume = computed(() => activePlate.value.buildVolume)
  const sliceParams = computed(() => activePlate.value.sliceParams)
  const displayOptions = computed(() => activePlate.value.displayOptions)
  const selectedPresetId = computed(() => matchBuildVolumePresetId(buildVolume.value))

  // Model registry (supports heterogeneous multi-model nesting on one plate)
  const modelsById = computed({
    get: () => projectDocument.value.assets,
    set: (assets: Record<string, UploadedModel>) => { projectDocument.value.assets = assets },
  })
  const meshVerticesByModelId = shallowRef<Record<string, Float32Array>>({})
  // Active model view (mirrors the currently selected instance's model)
  const currentModel = ref<UploadedModel | null>(null)
  const uploadedModel = computed({
    get: () => currentModel.value,
    set(model: UploadedModel | null) {
      currentModel.value = model
      if (model) modelsById.value[model.model_id] = model
    },
  })
  const meshVertices = shallowRef<Float32Array | null>(null)
  const loadRevision = ref(0)

  function getModelById(modelId: string | null | undefined): UploadedModel | null {
    if (!modelId) return null
    return (
      modelsById.value[modelId] ??
      (uploadedModel.value?.model_id === modelId ? uploadedModel.value : null)
    )
  }

  function getVerticesByModelId(modelId: string | null | undefined): Float32Array | null {
    if (!modelId) return null
    return (
      meshVerticesByModelId.value[modelId] ??
      (uploadedModel.value?.model_id === modelId ? meshVertices.value : null)
    )
  }

  function getRawBoundsForModel(modelId: string | null | undefined): BoundsMM | null {
    const model = getModelById(modelId)
    if (!model) return null
    return rawExtentsToBounds(model.raw_extents_mm)
  }

  function syncActiveModelFromId(modelId: string | null | undefined) {
    const nextModel = getModelById(modelId)
    meshVertices.value = nextModel ? getVerticesByModelId(nextModel.model_id) : null
    uploadedModel.value = nextModel
  }
  const uploadState = reactive({
    uploading: false,
    progressPct: 0,
    stageText: '',
    error: null as string | null,
  })
  let activeUploadController: AbortController | null = null

  // Transform state (4-step: local scale k -> R_xyz -> shrinkage s -> position t)
  const transform = reactive<ModelTransform>({
    position_mm: { x: buildVolume.value.x / 2, y: buildVolume.value.y / 2, z: 0 },
    rotation_deg: { x: 0, y: 0, z: 0 },
    scale: { x: 1.0, y: 1.0, z: 1.0 },
    shrinkage: { ...SINTERING_IDENTITY },
  })
  const scaleUniformLock = ref(true)

  let nextInstanceSeq = 1
  let nextPlateSeq = 2
  const history = shallowReactive(new CommandHistory())
  const gizmoSnapshot = shallowRef<ReturnType<typeof captureTransformEdit> | null>(null)
  const instances = computed({
    get: () => activePlate.value.instances,
    set: (items: PlateInstance[]) => {
      nextInstanceSeq = nextSequence(items.map((item) => item.id), 'inst_', nextInstanceSeq)
      activePlate.value.instances = items
    },
  })
  const groups = computed({
    get: () => activePlate.value.groups,
    set: (items: Record<string, PlateGroup>) => { activePlate.value.groups = items },
  })
  const selectedInstanceId = ref<string | null>(null)
  const selectedInstanceIds = ref<string[]>([])
  const minClearanceMm = ref(2.0)
  const projectError = ref<string | null>(null)
  const powderDensityGCm3 = ref(7.9)
  const exportingSlice = ref(false)
  const exportError = ref<string | null>(null)
  const lastExportPath = ref<string | null>(null)
  const plateCapacityError = ref<string | null>(null)
  let exportAbortController: AbortController | null = null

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
    return validateBoundsAgainstBuildVolume(worldBounds.value, buildVolume.value)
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
      const instVerts = getVerticesByModelId(inst.modelId)
      const instRawBounds = getRawBoundsForModel(inst.modelId) ?? rb
      const b =
        instVerts && instVerts.length >= 3
          ? computeTransformedBoundsFromVertices(instVerts, tr)
          : computeTransformedBoundsFromBox(instRawBounds, tr)
      boundsMap.set(inst.id, b)
      entries.push({ id: inst.id, bounds: b })
      const val = validateBoundsAgainstBuildVolume(b, buildVolume.value)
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

  /**
   * Union world AABB of the current selection (multi-select = all selected
   * instances, single-select = the active instance). Falls back to the
   * pre-instance single model bounds when no instances exist yet.
   */
  const selectedGroupBounds = computed<BoundsMM | null>(() => {
    if (instances.value.length === 0) return worldBounds.value
    const ids = new Set(getSelectedIds())
    if (ids.size === 0) return null
    const items = instances.value
      .filter((inst) => ids.has(inst.id))
      .map((inst) => ({
        modelId: inst.modelId,
        transform: inst.id === selectedInstanceId.value ? transform : inst.transform,
      }))
    return unionBoundsOf(items)
  })

  const selectedGroupCenter = computed<Vec3>(() => {
    const bounds = selectedGroupBounds.value
    if (!bounds) {
      return {
        x: transform.position_mm.x,
        y: transform.position_mm.y,
        z: transform.position_mm.z,
      }
    }
    return {
      x: (bounds.min[0] + bounds.max[0]) / 2,
      y: (bounds.min[1] + bounds.max[1]) / 2,
      z: (bounds.min[2] + bounds.max[2]) / 2,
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

  const shellThicknessErrors = computed(() => validateShellLayerMultiples(sliceParams.value))
  const shellThicknessBlocked = computed(() => shellThicknessErrors.value.length > 0)

  const sliceEstimates = computed(() =>
    computeSliceEstimates(
      buildVolume.value,
      sliceParams.value,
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
    clipPreviewEnabled.value && sliceSnapshot.value !== null && hasCompletedSlice.value
      ? sliceSnapshot.value
      : null,
  )
  const viewBedSize = computed(() => previewSnapshot.value?.bed_size_mm ?? buildVolume.value)
  const viewPrimaryModelId = computed(
    () =>
      previewSnapshot.value?.items?.[0]?.model_id ??
      previewSnapshot.value?.model_id ??
      (selectedInstanceId.value
        ? uploadedModel.value?.model_id
        : instances.value[0]?.modelId) ??
      uploadedModel.value?.model_id ??
      null,
  )
  const viewTransform = computed(() => {
    if (previewSnapshot.value) {
      return (
        previewSnapshot.value.items?.[0]?.transform ??
        previewSnapshot.value.transform ??
        transform
      )
    }
    if (selectedInstanceId.value) return transform
    return instances.value[0]?.transform ?? transform
  })
  const viewExtraInstances = computed(() => {
    if (previewSnapshot.value) {
      return (previewSnapshot.value.items ?? []).slice(1).map((item, idx) => ({
        id: `preview_inst_${idx + 1}`,
        modelId: item.model_id,
        transform: item.transform,
      }))
    }
    const primaryId = selectedInstanceId.value ?? instances.value[0]?.id ?? null
    return instances.value
      .filter((inst) => inst.id !== primaryId)
      .map((inst) => ({
        id: inst.id,
        modelId: inst.modelId,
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
    if (uploadState.uploading || slicingInProgress.value || exportingSlice.value) return false
    if (instances.value.length > MAX_PLATE_INSTANCES) return false
    if (boundsBlocked.value || shellThicknessBlocked.value) return false
    for (const inst of instances.value) {
      if (!getVerticesByModelId(inst.modelId)?.length) return false
    }
    return true
  })

  const canLayOnFace = computed(() => {
    if (slicingInProgress.value || selectedInstanceIds.value.length !== 1) return false
    const id = selectedInstanceIds.value[0]
    const inst = instances.value.find((item) => item.id === id)
    return Boolean(inst && !inst.groupId && inst.visible !== false && meshVertices.value?.length)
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
    loadingLayer.value = false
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

  function disableClipPreview() {
    clipPreviewEnabled.value = false
    stopLayerRequests()
    releaseDisplayedLayer(true)
    cacheCount.value = layerCache.size
    loadingLayer.value = false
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
    if (!job || job.status !== 'completed' || !meta || !clipPreviewEnabled.value) {
      loadingLayer.value = false
      return
    }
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
          if (activeLayerFetchController === controller) loadingLayer.value = false
          return
        }
        layerLoadError.value = null
        showDisplayedLayer(liveJob.job_id, targetIndex, targetMeta, img)
      } catch (err) {
        if (controller.signal.aborted) {
          if (activeLayerFetchController === controller) loadingLayer.value = false
          return
        }
        if (sliceJob.value?.job_id !== liveJob.job_id || !clipPreviewEnabled.value) {
          if (activeLayerFetchController === controller) loadingLayer.value = false
          return
        }
        if (currentLayerIndex.value === targetIndex) {
          releaseDisplayedLayer(true)
          cacheCount.value = layerCache.size
          layerLoadError.value = err instanceof Error ? err.message : '切片图像加载失败'
          loadingLayer.value = false
          return
        }
      } finally {
        const ownsController = activeLayerFetchController === controller
        if (ownsController) {
          activeLayerFetchController = null
        }
        if (ownsController && (controller.signal.aborted || !clipPreviewEnabled.value)) {
          loadingLayer.value = false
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
    if (!next) {
      disableClipPreview()
      return
    }
    if (clipPreviewEnabled.value === next) {
      if (!displayedLayer.value && !loadingLayer.value) void requestLayer(currentLayerIndex.value)
      return
    }

    clipPreviewEnabled.value = next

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
    if (mode !== 'rotate') {
      activeRotateAxis.value = null
    }
  }

  function setActiveRotateAxis(axis: 'x' | 'y' | 'z' | null) {
    activeRotateAxis.value = axis
  }

  function toggleLayOnFace(force?: boolean) {
    if (!meshVertices.value?.length) {
      layOnFaceActive.value = false
      return
    }
    const next = force !== undefined ? force : !layOnFaceActive.value
    if (next && !canLayOnFace.value) {
      layOnFaceActive.value = false
      return
    }
    if (next) {
      setClipPreviewEnabled(false)
    }
    layOnFaceActive.value = next
    if (next) {
      gizmoMode.value = 'view'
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
        visible: true,
        groupId: null,
      },
    ]
    selectedInstanceId.value = id
    selectedInstanceIds.value = [id]
  }

  function isInstanceSelected(id: string): boolean {
    return selectedInstanceIds.value.includes(id)
  }

  function isInstanceVisible(id: string): boolean {
    const inst = instances.value.find((item) => item.id === id)
    return inst ? inst.visible !== false : true
  }

  function toggleInstanceVisibility(id: string) {
    const inst = instances.value.find((item) => item.id === id)
    if (!inst) return
    const nextVisible = inst.visible === false
    inst.visible = nextVisible
    if (!nextVisible && selectedInstanceId.value === id) {
      layOnFaceActive.value = false
    }
  }

  function getSelectedIds(): string[] {
    if (selectedInstanceIds.value.length > 0) return selectedInstanceIds.value
    return selectedInstanceId.value ? [selectedInstanceId.value] : []
  }

  function getSelectedInstances(): PlateInstance[] {
    if (instances.value.length === 0) return []
    const idSet = new Set(getSelectedIds())
    if (idSet.size === 0) return []
    return instances.value.filter((inst) => idSet.has(inst.id))
  }

  function computeInstanceBounds(modelId: string, tr: ModelTransform): BoundsMM | null {
    const rb = getRawBoundsForModel(modelId)
    if (!rb) return null
    const verts = getVerticesByModelId(modelId)
    return verts && verts.length >= 3
      ? computeTransformedBoundsFromVertices(verts, tr)
      : computeTransformedBoundsFromBox(rb, tr)
  }

  function unionBoundsOf(
    items: Array<{ modelId: string; transform: ModelTransform }>,
  ): BoundsMM | null {
    let minX = Infinity
    let minY = Infinity
    let minZ = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    let maxZ = -Infinity
    let found = false
    for (const item of items) {
      const b = computeInstanceBounds(item.modelId, item.transform)
      if (!b) continue
      found = true
      if (b.min[0] < minX) minX = b.min[0]
      if (b.min[1] < minY) minY = b.min[1]
      if (b.min[2] < minZ) minZ = b.min[2]
      if (b.max[0] > maxX) maxX = b.max[0]
      if (b.max[1] > maxY) maxY = b.max[1]
      if (b.max[2] > maxZ) maxZ = b.max[2]
    }
    if (!found) return null
    return {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
      size: [maxX - minX, maxY - minY, maxZ - minZ],
    }
  }

  function getGroupMembers(groupId: string | null | undefined): PlateInstance[] {
    if (!groupId) return []
    return instances.value.filter((inst) => inst.groupId === groupId)
  }

  function getGroupMemberIds(groupId: string | null | undefined): string[] {
    return getGroupMembers(groupId).map((inst) => inst.id)
  }

  function getGroupLabel(groupId: string | null | undefined): string | null {
    if (!groupId) return null
    return groups.value[groupId]?.label ?? null
  }

  function allocateGroup(): PlateGroup {
    const seq = activePlate.value.nextGroupSeq++
    const group: PlateGroup = { id: `group_${seq}`, label: `组合 ${seq}` }
    groups.value = { ...groups.value, [group.id]: group }
    return group
  }

  function allocateClonedGroupMap(originals: PlateInstance[]): Map<string, string> {
    const map = new Map<string, string>()
    for (const inst of originals) {
      const groupId = inst.groupId
      if (!groupId || map.has(groupId)) continue
      map.set(groupId, allocateGroup().id)
    }
    return map
  }

  function expandSelectionToGroups(selected: PlateInstance[]): PlateInstance[] {
    const ids = new Set(selected.map((inst) => inst.id))
    let expanded = false
    for (const inst of selected) {
      if (!inst.groupId) continue
      for (const member of getGroupMembers(inst.groupId)) {
        if (!ids.has(member.id)) {
          ids.add(member.id)
          expanded = true
        }
      }
    }
    if (!expanded) return selected
    return instances.value.filter((inst) => ids.has(inst.id))
  }

  /**
   * Drops any group that no longer has at least two members, clearing the
   * dangling `groupId` on the remaining singleton (delete / undo / reload).
   */
  function pruneInvalidGroups(): boolean {
    const counts = new Map<string, number>()
    for (const inst of instances.value) {
      if (inst.groupId) {
        counts.set(inst.groupId, (counts.get(inst.groupId) ?? 0) + 1)
      }
    }
    let changed = false
    for (const inst of instances.value) {
      if (inst.groupId && (counts.get(inst.groupId) ?? 0) < 2) {
        inst.groupId = null
        changed = true
      }
    }
    let groupsChanged = false
    const nextGroups: Record<string, PlateGroup> = {}
    for (const [id, group] of Object.entries(groups.value)) {
      if ((counts.get(id) ?? 0) >= 2) {
        nextGroups[id] = group
      } else {
        groupsChanged = true
      }
    }
    if (groupsChanged) groups.value = nextGroups
    return changed || groupsChanged
  }

  const canGroupSelected = computed(() => {
    const selected = getSelectedInstances()
    if (selected.length < 2) return false
    const firstGroupId = selected[0].groupId ?? null
    if (!firstGroupId) return true
    return selected.some((inst) => (inst.groupId ?? null) !== firstGroupId)
  })

  const canUngroupSelected = computed(() =>
    getSelectedInstances().some((inst) => Boolean(inst.groupId)),
  )

  function isGroupVisible(groupId: string | null | undefined): boolean {
    const members = getGroupMembers(groupId)
    if (members.length === 0) return false
    return members.some((inst) => inst.visible !== false)
  }

  /**
   * Whole-group eye toggle: pure viewport state, never records undo history
   * and never marks the slice dirty.
   */
  function toggleGroupVisibility(groupId: string | null | undefined) {
    const members = getGroupMembers(groupId)
    if (members.length === 0) return
    const nextVisible = !members.some((inst) => inst.visible !== false)
    for (const inst of members) inst.visible = nextVisible
    if (!nextVisible && selectedInstanceId.value) {
      const primary = members.find((inst) => inst.id === selectedInstanceId.value)
      if (primary) layOnFaceActive.value = false
    }
  }

  /**
   * Batch-hides every selected instance as pure viewport state: no undo entry
   * and no slice-dirty marking.
   */
  function hideSelectedInstances() {
    const idSet = new Set(getSelectedIds())
    if (idSet.size === 0) return
    for (const inst of instances.value) {
      if (idSet.has(inst.id)) inst.visible = false
    }
    if (selectedInstanceId.value && idSet.has(selectedInstanceId.value)) {
      layOnFaceActive.value = false
    }
  }

  /**
   * Translates the primary instance (mirrored by `transform`) and every other
   * selected instance by the same world-axis delta.
   */
  function shiftSelectedBy(axis: 'x' | 'y' | 'z', delta: number): boolean {
    if (!Number.isFinite(delta)) return false
    const step = roundTo(delta, 3)
    if (step === 0) return false
    if (instances.value.length === 0) {
      transform.position_mm[axis] = roundTo(transform.position_mm[axis] + step, 3)
      return true
    }
    if (!selectedInstanceId.value) return false
    transform.position_mm[axis] = roundTo(transform.position_mm[axis] + step, 3)
    syncSelectedInstanceFromTransform()
    if (selectedInstanceIds.value.length > 1) {
      const selectedSet = new Set(selectedInstanceIds.value)
      for (const inst of instances.value) {
        if (inst.id === selectedInstanceId.value || !selectedSet.has(inst.id)) continue
        inst.transform.position_mm[axis] = roundTo(inst.transform.position_mm[axis] + step, 3)
      }
    }
    return true
  }

  function rotateTransformRigid(tr: ModelTransform, pivot: Vec3, q: THREE.Quaternion) {
    const rel = new THREE.Vector3(
      tr.position_mm.x - pivot.x,
      tr.position_mm.y - pivot.y,
      tr.position_mm.z - pivot.z,
    ).applyQuaternion(q)
    tr.position_mm.x = roundTo(pivot.x + rel.x, 3)
    tr.position_mm.y = roundTo(pivot.y + rel.y, 3)
    tr.position_mm.z = roundTo(pivot.z + rel.z, 3)
    const qOld = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(
        THREE.MathUtils.degToRad(tr.rotation_deg.x),
        THREE.MathUtils.degToRad(tr.rotation_deg.y),
        THREE.MathUtils.degToRad(tr.rotation_deg.z),
        'XYZ',
      ),
    )
    const euler = new THREE.Euler().setFromQuaternion(q.clone().multiply(qOld).normalize(), 'XYZ')
    tr.rotation_deg.x = roundTo(THREE.MathUtils.radToDeg(euler.x), 2)
    tr.rotation_deg.y = roundTo(THREE.MathUtils.radToDeg(euler.y), 2)
    tr.rotation_deg.z = roundTo(THREE.MathUtils.radToDeg(euler.z), 2)
  }

  function rotateSelectedGroup(axis: 'x' | 'y' | 'z', deltaDeg: number, pivot: Vec3) {
    if (!Number.isFinite(deltaDeg) || Math.abs(deltaDeg) <= 1e-9) return
    const axisVec = new THREE.Vector3(
      axis === 'x' ? 1 : 0,
      axis === 'y' ? 1 : 0,
      axis === 'z' ? 1 : 0,
    )
    const q = new THREE.Quaternion().setFromAxisAngle(axisVec, THREE.MathUtils.degToRad(deltaDeg))
    for (const inst of getSelectedInstances()) {
      const tr = inst.id === selectedInstanceId.value ? transform : inst.transform
      rotateTransformRigid(tr, pivot, q)
    }
    syncSelectedInstanceFromTransform()
  }

  function syncSelectedInstanceFromTransform() {
    if (!selectedInstanceId.value) return
    const target = instances.value.find((item) => item.id === selectedInstanceId.value)
    if (!target) return
    target.transform = cloneTransform()
  }

  function selection() {
    return {
      selectedInstanceId: selectedInstanceId.value,
      selectedInstanceIds: [...selectedInstanceIds.value],
    }
  }
  type Selection = ReturnType<typeof selection>
  const historySelections = new WeakMap<CommandPatch, { before: Selection; after: Selection }>()
  const plateSelections = new Map<string, Selection>()

  function projectSelection(saved?: Selection) {
    const list = instances.value
    const primary = list.find((item) => item.id === saved?.selectedInstanceId)
    const active = primary ?? list[0]
    const select = primary || !saved || saved.selectedInstanceId !== null
    selectedInstanceId.value = select && active ? active.id : null
    const ids = new Set(primary ? saved?.selectedInstanceIds : [active?.id])
    selectedInstanceIds.value = selectedInstanceId.value
      ? expandSelectionToGroups(list.filter((item) => ids.has(item.id))).map((item) => item.id)
      : []
    syncActiveModelFromId(active?.modelId)
    applyTransformSnapshot(active?.transform ?? {
      position_mm: { x: buildVolume.value.x / 2, y: buildVolume.value.y / 2, z: 0 },
      rotation_deg: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
      shrinkage: { ...SINTERING_IDENTITY },
    })
    layOnFaceActive.value = false
  }

  function captureTransformEdit(all = false) {
    ensurePrimaryInstance()
    syncSelectedInstanceFromTransform()
    return {
      ...selection(),
      instances: captureTransforms(all ? instances.value : getSelectedInstances()),
    }
  }

  function captureStructureEdit() {
    ensurePrimaryInstance()
    syncSelectedInstanceFromTransform()
    return { ...selection(), structure: captureStructure(activePlate.value) }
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

  function recordHistory(
    before: ReturnType<typeof captureStructureEdit> | ReturnType<typeof captureTransformEdit>,
    assetChanges: PlatePatch['assets'] = [],
  ) {
    const patch = 'structure' in before
      ? structurePatch(activePlate.value, before.structure)
      : transformPatch(activePlate.value, before.instances)
    patch.assets.push(...assetChanges)
    historySelections.set(patch, {
      before: {
        selectedInstanceId: before.selectedInstanceId,
        selectedInstanceIds: before.selectedInstanceIds,
      },
      after: selection(),
    })
    history.record(patch)
  }

  // Include any secondary coordinate changes (e.g. dropping after a scale)
  // when protecting later sidebar assignments from older transform commands.
  function sidebarEdit<Args extends unknown[]>(edit: (...args: Args) => void) {
    return (...args: Args) => {
      const before = captureTransforms(getSelectedInstances())
      edit(...args)
      if (before.length) history.rebase(transformPatch(activePlate.value, before))
    }
  }

  const projectBusy = computed(() =>
    slicingInProgress.value || uploadState.uploading || exportingSlice.value,
  )
  const canUndo = computed(() => history.canUndo && !projectBusy.value && !gizmoSnapshot.value)
  const canRedo = computed(() => history.canRedo && !projectBusy.value && !gizmoSnapshot.value)

  function replay(direction: 'undo' | 'redo') {
    if (!(direction === 'undo' ? canUndo.value : canRedo.value)) return
    const previous = activePlateId.value
    const saved = selection()
    const patch = history[direction](projectDocument.value)
    if (!patch) return
    projectError.value = null
    plateCapacityError.value = null
    if (previous !== activePlateId.value) {
      plateSelections.set(previous, saved)
      enterActivePlate()
    } else if (patch instanceof PlatePatch && patch.plateId === previous) {
      const focus = historySelections.get(patch)
      projectSelection(focus ? focus[direction === 'undo' ? 'before' : 'after'] : saved)
      if (patch.affectsSlice) markSliceDirty()
    }
  }

  function undoTransform() { replay('undo') }
  function redoTransform() { replay('redo') }

  function enterActivePlate() {
    resetCurrentJobState()
    projectError.value = null
    plateCapacityError.value = null
    uploadState.error = null
    gizmoMode.value = 'view'
    loadRevision.value++
    projectSelection(plateSelections.get(activePlateId.value))
  }

  function switchPlate(plateId: string): boolean {
    if (plateId === activePlateId.value) return true
    if (projectBusy.value || !plates.value.some((plate) => plate.id === plateId)) return false
    cancelGizmoTransform()
    plateSelections.set(activePlateId.value, selection())
    projectDocument.value.activePlateId = plateId
    enterActivePlate()
    return true
  }

  function createPlate(): string | null {
    if (projectBusy.value) return null
    cancelGizmoTransform()
    const previous = activePlateId.value
    plateSelections.set(previous, selection())
    const plate = createPlateDocument(nextPlateSeq++, buildVolume.value)
    history.execute(projectDocument.value, new PlateListPatch(
      'create', plate, plates.value.length, previous, true,
    ))
    enterActivePlate()
    return plate.id
  }

  function removePlate(plateId: string): boolean {
    const index = plates.value.findIndex((plate) => plate.id === plateId)
    if (projectBusy.value || plates.value.length <= 1 || index < 0) return false
    const active = plateId === activePlateId.value
    if (active) {
      cancelGizmoTransform()
      plateSelections.set(plateId, selection())
    }
    const fallback = plates.value[index > 0 ? index - 1 : 1]
    history.execute(projectDocument.value, new PlateListPatch(
      'remove', plates.value[index], index, fallback.id, active,
    ))
    if (active) enterActivePlate()
    return true
  }

  function copySelectedToPlate(targetPlateId: string): boolean {
    if (projectBusy.value || gizmoSnapshot.value) return false
    let seq = nextInstanceSeq
    try {
      const patch = copyToPlatePatch(
        projectDocument.value, targetPlateId, getSelectedIds(),
        (item, target) => {
          const bounds = computeInstanceBounds(item.modelId, item.transform)
          return !!bounds && validateBoundsAgainstBuildVolume(bounds, target.buildVolume).isValid
        },
        () => `inst_${seq++}`,
      )
      history.execute(projectDocument.value, patch)
      nextInstanceSeq = seq
      projectError.value = null
      return true
    } catch (error) {
      projectError.value = error instanceof Error ? error.message : '无法复制到目标盘'
      return false
    }
  }

  function exportProjectFile(): string {
    const doc = projectDocument.value
    try {
      if (gizmoSnapshot.value) throw new Error('请先结束当前拖动')
      const raw = serializeProjectFile(doc)
      projectError.value = null
      void saveProjectJson(raw).catch((error) => {
        if (projectDocument.value !== doc || error?.name === 'AbortError') return
        projectError.value = error instanceof Error ? error.message : '工程保存失败'
      })
      return raw
    } catch (error) {
      projectError.value = error instanceof Error ? error.message : '工程保存失败'
      return ''
    }
  }

  function importProjectFile(rawJson: string): boolean {
    if (projectBusy.value) {
      projectError.value = '请等待当前任务完成后再打开工程'
      return false
    }
    let doc: ProjectDocument
    try {
      doc = deserializeProjectFile(rawJson)
    } catch (error) {
      projectError.value = error instanceof Error ? error.message : '工程打开失败'
      return false
    }

    // Only the fully validated document can replace the current editing session.
    nextInstanceSeq = nextSequence(doc.plates.flatMap((p) => p.instances.map((i) => i.id)), 'inst_')
    nextPlateSeq = nextSequence(doc.plates.map((p) => p.id), 'plate_')
    cancelGizmoTransform()
    history.clear()
    plateSelections.clear()
    currentModel.value = null
    meshVertices.value = null
    meshVerticesByModelId.value = {}
    projectDocument.value = doc
    enterActivePlate()
    return true
  }

  function selectInstance(id: string) {
    if (slicingInProgress.value) return
    layOnFaceActive.value = false
    if (clipPreviewEnabled.value) {
      setClipPreviewEnabled(false)
    }
    const target = instances.value.find((inst) => inst.id === id)
    if (!target) return
    const nextIds = target.groupId ? getGroupMemberIds(target.groupId) : [id]
    const currentIds = getSelectedIds()
    if (
      id === selectedInstanceId.value &&
      currentIds.length === nextIds.length &&
      currentIds.every((entry, idx) => entry === nextIds[idx])
    ) {
      return
    }
    syncSelectedInstanceFromTransform()
    selectedInstanceId.value = id
    selectedInstanceIds.value = nextIds
    syncActiveModelFromId(target.modelId)
    applyTransformSnapshot(target.transform)
  }

  function toggleSelectInstance(id: string) {
    if (slicingInProgress.value) return
    layOnFaceActive.value = false
    if (clipPreviewEnabled.value) {
      setClipPreviewEnabled(false)
    }
    const target = instances.value.find((inst) => inst.id === id)
    if (!target) return
    syncSelectedInstanceFromTransform()

    const currentIds = getSelectedIds()
    const memberIds = target.groupId ? getGroupMemberIds(target.groupId) : [id]
    const currentSet = new Set(currentIds)
    const isMemberSelected = memberIds.some((memberId) => currentSet.has(memberId))
    if (isMemberSelected) {
      const removeSet = new Set(memberIds)
      const nextIds = currentIds.filter((entry) => !removeSet.has(entry))
      selectedInstanceIds.value = nextIds
      if (selectedInstanceId.value && removeSet.has(selectedInstanceId.value)) {
        const nextPrimary = nextIds.length > 0 ? nextIds[nextIds.length - 1] : null
        selectedInstanceId.value = nextPrimary
        if (nextPrimary) {
          const nextInst = instances.value.find((inst) => inst.id === nextPrimary)
          if (nextInst) {
            syncActiveModelFromId(nextInst.modelId)
            applyTransformSnapshot(nextInst.transform)
          }
        } else {
          layOnFaceActive.value = false
          if (instances.value[0]) {
            syncActiveModelFromId(instances.value[0].modelId)
          }
        }
      }
      return
    }

    const nextIds = [...currentIds]
    for (const memberId of memberIds) {
      if (!nextIds.includes(memberId)) nextIds.push(memberId)
    }
    selectedInstanceIds.value = nextIds
    selectedInstanceId.value = id
    syncActiveModelFromId(target.modelId)
    applyTransformSnapshot(target.transform)
  }

  /**
   * Flat single-level merge of the current selection (plus every member of any
   * selected group) into one freshly named group. One undo step, never dirty.
   */
  function groupSelectedInstances(): boolean {
    if (slicingInProgress.value || !canGroupSelected.value) return false
    const selected = getSelectedInstances()
    if (selected.length < 2) return false
    const targetIds = new Set<string>()
    for (const inst of selected) {
      if (inst.groupId) {
        for (const member of getGroupMembers(inst.groupId)) targetIds.add(member.id)
      } else {
        targetIds.add(inst.id)
      }
    }
    if (targetIds.size < 2) return false

    const before = captureStructureEdit()
    const group = allocateGroup()
    for (const inst of instances.value) {
      if (targetIds.has(inst.id)) inst.groupId = group.id
    }
    pruneInvalidGroups()
    recordHistory(before)

    const memberIds = getGroupMemberIds(group.id)
    selectedInstanceIds.value = memberIds
    if (!selectedInstanceId.value || !memberIds.includes(selectedInstanceId.value)) {
      selectedInstanceId.value = memberIds[0] ?? null
    }
    return true
  }

  /**
   * Dissolves every group touched by the current selection. Selection keeps
   * all original members selected. One undo step, never dirty.
   */
  function ungroupSelectedInstances(): boolean {
    if (slicingInProgress.value || !canUngroupSelected.value) return false
    const selected = getSelectedInstances()
    const targetGroupIds = new Set<string>()
    for (const inst of selected) {
      if (inst.groupId) targetGroupIds.add(inst.groupId)
    }
    if (targetGroupIds.size === 0) return false

    const before = captureStructureEdit()
    const affectedIds = new Set<string>(selected.map((inst) => inst.id))
    for (const inst of instances.value) {
      if (inst.groupId && targetGroupIds.has(inst.groupId)) {
        inst.groupId = null
        affectedIds.add(inst.id)
      }
    }
    pruneInvalidGroups()
    recordHistory(before)

    const nextIds = instances.value
      .filter((inst) => affectedIds.has(inst.id))
      .map((inst) => inst.id)
    selectedInstanceIds.value = nextIds
    if (!selectedInstanceId.value || !nextIds.includes(selectedInstanceId.value)) {
      selectedInstanceId.value = nextIds[0] ?? null
    }
    return true
  }

  function clearSelection() {
    if (slicingInProgress.value) return
    if (selectedInstanceIds.value.length === 0 && selectedInstanceId.value === null) return
    syncSelectedInstanceFromTransform()
    selectedInstanceIds.value = []
    selectedInstanceId.value = null
    activeRotateAxis.value = null
    layOnFaceActive.value = false
    if (instances.value[0]) {
      syncActiveModelFromId(instances.value[0].modelId)
    }
  }

  function findFreePlacementForModel(
    baseTr: ModelTransform,
    rsBounds: BoundsMM,
    gapMm = 3.0,
    preferredAnchorMin?: [number, number, number],
  ): ModelTransform {
    const sizeX = rsBounds.max[0] - rsBounds.min[0]
    const sizeY = rsBounds.max[1] - rsBounds.min[1]
    const sizeZ = rsBounds.max[2] - rsBounds.min[2]
    const gap = Math.max(0, gapMm)
    const stepX = sizeX + gap
    const stepY = sizeY + gap
    const stepZ = sizeZ + gap

    const existingBounds = instances.value.map((inst) => {
      const tr = inst.id === selectedInstanceId.value ? transform : inst.transform
      const verts = getVerticesByModelId(inst.modelId)
      const rb = getRawBoundsForModel(inst.modelId) ?? rsBounds
      return verts && verts.length >= 3
        ? computeTransformedBoundsFromVertices(verts, tr)
        : computeTransformedBoundsFromBox(rb, tr)
    })

    const marginX = sizeX + 2 * gap <= buildVolume.value.x ? gap : Math.max(0, (buildVolume.value.x - sizeX) / 2)
    const marginY = sizeY + 2 * gap <= buildVolume.value.y ? gap : Math.max(0, (buildVolume.value.y - sizeY) / 2)

    const isFree = (cand: BoundsMM): boolean => {
      if (
        cand.min[0] < -1e-3 ||
        cand.max[0] > buildVolume.value.x + 1e-3 ||
        cand.min[1] < -1e-3 ||
        cand.max[1] > buildVolume.value.y + 1e-3 ||
        cand.min[2] < -1e-3 ||
        cand.max[2] > buildVolume.value.z + 1e-3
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

    const makeCandidate = (minX: number, minY: number, minZ: number): BoundsMM => ({
      min: [minX, minY, minZ],
      max: [minX + sizeX, minY + sizeY, minZ + sizeZ],
      size: [sizeX, sizeY, sizeZ],
    })

    const placed = cloneTransformOf(baseTr)
    const anchorMinX = preferredAnchorMin ? preferredAnchorMin[0] : rsBounds.min[0] + baseTr.position_mm.x
    const anchorMinY = preferredAnchorMin ? preferredAnchorMin[1] : rsBounds.min[1] + baseTr.position_mm.y
    const anchorMinZ = preferredAnchorMin ? preferredAnchorMin[2] : rsBounds.min[2] + baseTr.position_mm.z

    // Default fallback: one X-step to the right of anchor.
    placed.position_mm.x = roundTo(anchorMinX + stepX - rsBounds.min[0], 3)
    placed.position_mm.y = roundTo(anchorMinY - rsBounds.min[1], 3)
    placed.position_mm.z = roundTo(anchorMinZ - rsBounds.min[2], 3)

    // 1. Try centered position first when adding a new model, or nearby steps around anchor.
    const centeredMinX = (buildVolume.value.x - sizeX) / 2
    const centeredMinY = (buildVolume.value.y - sizeY) / 2
    const directCandidates: Array<[number, number, number]> = preferredAnchorMin
      ? [
          [anchorMinX + stepX, anchorMinY, anchorMinZ],
          [anchorMinX, anchorMinY + stepY, anchorMinZ],
          [marginX, anchorMinY + stepY, anchorMinZ],
        ]
      : [
          [centeredMinX, centeredMinY, 0],
          [marginX, marginY, 0],
        ]
    for (const [cx, cy, cz] of directCandidates) {
      if (isFree(makeCandidate(cx, cy, cz))) {
        placed.position_mm.x = roundTo(cx - rsBounds.min[0], 3)
        placed.position_mm.y = roundTo(cy - rsBounds.min[1], 3)
        placed.position_mm.z = roundTo(cz - rsBounds.min[2], 3)
        return placed
      }
    }

    // 2. Otherwise scan grid slots across X/Y/Z within build volume.
    if (stepX > 1e-3 && stepY > 1e-3 && stepZ > 1e-3) {
      const maxCols = Math.max(1, Math.floor((buildVolume.value.x - marginX + gap) / stepX))
      const maxRows = Math.max(1, Math.floor((buildVolume.value.y - marginY + gap) / stepY))
      const maxLayers = Math.max(1, Math.floor((buildVolume.value.z + gap) / stepZ))
      for (let lz = 0; lz < maxLayers; lz++) {
        const cz = lz * stepZ
        for (let ry = 0; ry < maxRows; ry++) {
          const cy = marginY + ry * stepY
          for (let cx = 0; cx < maxCols; cx++) {
            const cminX = marginX + cx * stepX
            if (isFree(makeCandidate(cminX, cy, cz))) {
              placed.position_mm.x = roundTo(cminX - rsBounds.min[0], 3)
              placed.position_mm.y = roundTo(cy - rsBounds.min[1], 3)
              placed.position_mm.z = roundTo(cz - rsBounds.min[2], 3)
              return placed
            }
          }
        }
      }
    }

    return placed
  }

  function findFreeGroupPlacementMin(
    groupBounds: BoundsMM,
    existingBounds: BoundsMM[],
    gapMm: number,
  ): [number, number, number] {
    const [sizeX, sizeY, sizeZ] = groupBounds.size
    const gap = Math.max(0, gapMm)
    const stepX = sizeX + gap
    const stepY = sizeY + gap
    const stepZ = sizeZ + gap
    const anchor: [number, number, number] = [
      groupBounds.min[0],
      groupBounds.min[1],
      groupBounds.min[2],
    ]
    const marginX = sizeX + 2 * gap <= buildVolume.value.x ? gap : Math.max(0, (buildVolume.value.x - sizeX) / 2)
    const marginY = sizeY + 2 * gap <= buildVolume.value.y ? gap : Math.max(0, (buildVolume.value.y - sizeY) / 2)

    const isFree = (min: [number, number, number]): boolean => {
      const maxX = min[0] + sizeX
      const maxY = min[1] + sizeY
      const maxZ = min[2] + sizeZ
      if (
        min[0] < -1e-3 ||
        maxX > buildVolume.value.x + 1e-3 ||
        min[1] < -1e-3 ||
        maxY > buildVolume.value.y + 1e-3 ||
        min[2] < -1e-3 ||
        maxZ > buildVolume.value.z + 1e-3
      ) {
        return false
      }
      for (const b of existingBounds) {
        const dx = Math.max(0, min[0] - b.max[0], b.min[0] - maxX)
        const dy = Math.max(0, min[1] - b.max[1], b.min[1] - maxY)
        const dz = Math.max(0, min[2] - b.max[2], b.min[2] - maxZ)
        if (dx < gap - 1e-3 && dy < gap - 1e-3 && dz < gap - 1e-3) {
          return false
        }
      }
      return true
    }

    const directCandidates: Array<[number, number, number]> = [
      [anchor[0] + stepX, anchor[1], anchor[2]],
      [anchor[0], anchor[1] + stepY, anchor[2]],
      [marginX, anchor[1] + stepY, anchor[2]],
      [marginX, marginY, anchor[2]],
    ]
    for (const cand of directCandidates) {
      if (isFree(cand)) return cand
    }

    if (stepX > 1e-3 && stepY > 1e-3 && stepZ > 1e-3) {
      const maxCols = Math.max(1, Math.floor((buildVolume.value.x - marginX + gap) / stepX))
      const maxRows = Math.max(1, Math.floor((buildVolume.value.y - marginY + gap) / stepY))
      const maxLayers = Math.max(1, Math.floor((buildVolume.value.z + gap) / stepZ))
      for (let lz = 0; lz < maxLayers; lz++) {
        const cz = lz * stepZ
        for (let ry = 0; ry < maxRows; ry++) {
          const cy = marginY + ry * stepY
          for (let cx = 0; cx < maxCols; cx++) {
            const cand: [number, number, number] = [marginX + cx * stepX, cy, cz]
            if (isFree(cand)) return cand
          }
        }
      }
    }

    return [anchor[0] + stepX, anchor[1], anchor[2]]
  }

  function rejectPlateCapacity(additionalCount: number): boolean {
    if (instances.value.length + additionalCount <= MAX_PLATE_INSTANCES) return false
    plateCapacityError.value = `盘面最多支持 ${MAX_PLATE_INSTANCES} 件模型，当前操作已拦截。`
    return true
  }

  function cloneSelectedInstance(gapMm = 3.0) {
    if (!uploadedModel.value || !rawBounds.value || slicingInProgress.value) return
    ensurePrimaryInstance()
    syncSelectedInstanceFromTransform()
    const active = instances.value.find((inst) => inst.id === selectedInstanceId.value)
    if (!active) return
    const selected = expandSelectionToGroups(getSelectedInstances())
    if (rejectPlateCapacity(selected.length)) return
    plateCapacityError.value = null

    if (selected.length > 1) {
      const groupBounds = unionBoundsOf(
        selected.map((inst) => ({
          modelId: inst.modelId,
          transform: inst.id === selectedInstanceId.value ? transform : inst.transform,
        })),
      )
      if (!groupBounds) return
      const before = captureStructureEdit()
      const clonedGroupMap = allocateClonedGroupMap(selected)
      const existingBounds = instances.value
        .map((inst) =>
          computeInstanceBounds(
            inst.modelId,
            inst.id === selectedInstanceId.value ? transform : inst.transform,
          ),
        )
        .filter((b): b is BoundsMM => b !== null)
      const placedMin = findFreeGroupPlacementMin(groupBounds, existingBounds, gapMm)
      const dx = placedMin[0] - groupBounds.min[0]
      const dy = placedMin[1] - groupBounds.min[1]
      const dz = placedMin[2] - groupBounds.min[2]
      const newIds: string[] = []
      let newPrimaryId: string | null = null
      for (const inst of selected) {
        const srcTr = inst.id === selectedInstanceId.value ? transform : inst.transform
        const clonedTr = cloneTransformOf(srcTr)
        clonedTr.position_mm.x = roundTo(clonedTr.position_mm.x + dx, 3)
        clonedTr.position_mm.y = roundTo(clonedTr.position_mm.y + dy, 3)
        clonedTr.position_mm.z = roundTo(clonedTr.position_mm.z + dz, 3)
        const newId = `inst_${nextInstanceSeq++}`
        instances.value.push({
          id: newId,
          label: `#${instances.value.length + 1}`,
          modelId: inst.modelId,
          transform: clonedTr,
          visible: true,
          groupId: inst.groupId ? (clonedGroupMap.get(inst.groupId) ?? null) : null,
        })
        newIds.push(newId)
        if (inst.id === selectedInstanceId.value) newPrimaryId = newId
      }
      pruneInvalidGroups()
      selectedInstanceIds.value = newIds
      selectedInstanceId.value = newPrimaryId ?? newIds[newIds.length - 1]
      const primaryInst = instances.value.find((inst) => inst.id === selectedInstanceId.value)
      if (primaryInst) {
        syncActiveModelFromId(primaryInst.modelId)
        applyTransformSnapshot(primaryInst.transform)
      }
      recordHistory(before)
      markSliceDirty()
      return
    }

    const before = captureStructureEdit()
    const baseTr = cloneTransformOf(active.transform)
    const activeVerts = getVerticesByModelId(active.modelId)
    const activeRawBounds = getRawBoundsForModel(active.modelId) ?? rawBounds.value
    const rsBounds = computeRotatedScaledBounds(baseTr, activeVerts, activeRawBounds)
    const clonedTr = findFreePlacementForModel(baseTr, rsBounds, gapMm, [
      rsBounds.min[0] + baseTr.position_mm.x,
      rsBounds.min[1] + baseTr.position_mm.y,
      rsBounds.min[2] + baseTr.position_mm.z,
    ])

    const newId = `inst_${nextInstanceSeq++}`
    instances.value.push({
      id: newId,
      label: `#${instances.value.length + 1}`,
      modelId: active.modelId,
      transform: clonedTr,
      visible: true,
      groupId: null,
    })
    selectedInstanceId.value = newId
    selectedInstanceIds.value = [newId]
    applyTransformSnapshot(clonedTr)
    recordHistory(before)
    markSliceDirty()
  }

  function generateArrayCopies(nx: number, ny: number, nz: number, gapMm = 3.0) {
    if (!uploadedModel.value || !rawBounds.value || slicingInProgress.value) return
    const cx = Math.max(1, Math.min(10, Math.round(nx)))
    const cy = Math.max(1, Math.min(10, Math.round(ny)))
    const cz = Math.max(1, Math.min(10, Math.round(nz)))
    ensurePrimaryInstance()
    syncSelectedInstanceFromTransform()
    const active = instances.value.find((inst) => inst.id === selectedInstanceId.value)
    if (!active) return
    const selected = expandSelectionToGroups(getSelectedInstances())
    const copyCount = cx * cy * cz
    if (selected.length * copyCount > MAX_PLATE_INSTANCES) {
      plateCapacityError.value = `盘面最多支持 ${MAX_PLATE_INSTANCES} 件模型，当前阵列将生成 ${selected.length * copyCount} 件。`
      return
    }
    plateCapacityError.value = null

    if (selected.length > 1) {
      const groupBounds = unionBoundsOf(
        selected.map((inst) => ({
          modelId: inst.modelId,
          transform: inst.id === selectedInstanceId.value ? transform : inst.transform,
        })),
      )
      if (!groupBounds) return
      const before = captureStructureEdit()
      const [sizeX, sizeY, sizeZ] = groupBounds.size
      const gap = Math.max(0, gapMm)
      const totalW = cx * sizeX + (cx - 1) * gap
      const totalD = cy * sizeY + (cy - 1) * gap
      const originX = (buildVolume.value.x - totalW) / 2
      const originY = (buildVolume.value.y - totalD) / 2
      const originZ = 0
      const nextList: PlateInstance[] = []
      const firstGroupIds: string[] = []
      let firstPrimaryId: string | null = null
      for (let kz = 0; kz < cz; kz++) {
        for (let ky = 0; ky < cy; ky++) {
          for (let kx = 0; kx < cx; kx++) {
            const dx = originX + kx * (sizeX + gap) - groupBounds.min[0]
            const dy = originY + ky * (sizeY + gap) - groupBounds.min[1]
            const dz = originZ + kz * (sizeZ + gap) - groupBounds.min[2]
            const cellGroupMap = allocateClonedGroupMap(selected)
            for (const inst of selected) {
              const srcTr = inst.id === selectedInstanceId.value ? transform : inst.transform
              const itemTr = cloneTransformOf(srcTr)
              itemTr.position_mm.x = roundTo(itemTr.position_mm.x + dx, 3)
              itemTr.position_mm.y = roundTo(itemTr.position_mm.y + dy, 3)
              itemTr.position_mm.z = roundTo(itemTr.position_mm.z + dz, 3)
              const newId = `inst_${nextInstanceSeq++}`
              nextList.push({
                id: newId,
                label: `#${nextList.length + 1}`,
                modelId: inst.modelId,
                transform: itemTr,
                visible: true,
                groupId: inst.groupId ? (cellGroupMap.get(inst.groupId) ?? null) : null,
              })
              if (kx === 0 && ky === 0 && kz === 0) {
                firstGroupIds.push(newId)
                if (inst.id === selectedInstanceId.value) firstPrimaryId = newId
              }
            }
          }
        }
      }
      instances.value = nextList
      pruneInvalidGroups()
      selectedInstanceIds.value = firstGroupIds
      selectedInstanceId.value = firstPrimaryId ?? firstGroupIds[0] ?? null
      const primaryInst = instances.value.find((inst) => inst.id === selectedInstanceId.value)
      if (primaryInst) {
        syncActiveModelFromId(primaryInst.modelId)
        applyTransformSnapshot(primaryInst.transform)
      }
      recordHistory(before)
      markSliceDirty()
      return
    }

    const before = captureStructureEdit()
    const baseTr = cloneTransformOf(active.transform)
    const rsBounds = computeRotatedScaledBounds(baseTr, meshVertices.value, rawBounds.value)
    const sizeX = rsBounds.max[0] - rsBounds.min[0]
    const sizeY = rsBounds.max[1] - rsBounds.min[1]
    const sizeZ = rsBounds.max[2] - rsBounds.min[2]
    const gap = Math.max(0, gapMm)

    const totalW = cx * sizeX + (cx - 1) * gap
    const totalD = cy * sizeY + (cy - 1) * gap
    const originX = (buildVolume.value.x - totalW) / 2 - rsBounds.min[0]
    const originY = (buildVolume.value.y - totalD) / 2 - rsBounds.min[1]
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
            visible: true,
            groupId: null,
          })
        }
      }
    }
    instances.value = nextList
    pruneInvalidGroups()
    selectedInstanceId.value = nextList[0].id
    selectedInstanceIds.value = [nextList[0].id]
    applyTransformSnapshot(nextList[0].transform)
    recordHistory(before)
    markSliceDirty()
  }

  function removeInstance(id: string) {
    if (slicingInProgress.value || instances.value.length <= 1) return
    const idx = instances.value.findIndex((inst) => inst.id === id)
    if (idx === -1) return
    const before = captureStructureEdit()
    const wasPrimary = selectedInstanceId.value === id
    const remainingSelectedIds = selectedInstanceIds.value.filter((entry) => entry !== id)
    instances.value.splice(idx, 1)
    instances.value.forEach((inst, i) => {
      inst.label = `#${i + 1}`
    })
    pruneInvalidGroups()
    const validSelectedIds = remainingSelectedIds.filter((entry) =>
      instances.value.some((inst) => inst.id === entry),
    )
    let nextId: string | null = null
    if (wasPrimary) {
      nextId =
        validSelectedIds[validSelectedIds.length - 1] ??
        instances.value[Math.min(idx, instances.value.length - 1)]?.id ??
        null
    } else if (instances.value.some((inst) => inst.id === selectedInstanceId.value)) {
      nextId = selectedInstanceId.value
    } else {
      nextId = validSelectedIds[validSelectedIds.length - 1] ?? instances.value[0]?.id ?? null
    }
    if (nextId) selectInstance(nextId)
    else clearSelection()
    plateCapacityError.value = null
    recordHistory(before)
    markSliceDirty()
  }

  function removeSelectedInstances() {
    if (slicingInProgress.value) return
    if (
      selectedInstanceIds.value.length === 0 ||
      selectedInstanceIds.value.length >= instances.value.length
    ) {
      return
    }
    const before = captureStructureEdit()
    const removeSet = new Set(selectedInstanceIds.value)
    instances.value = instances.value.filter((inst) => !removeSet.has(inst.id))
    instances.value.forEach((inst, i) => {
      inst.label = `#${i + 1}`
    })
    pruneInvalidGroups()
    const next = instances.value[0]
    if (next) selectInstance(next.id)
    else clearSelection()
    plateCapacityError.value = null
    recordHistory(before)
    markSliceDirty()
  }

  function autoArrangeInstances(gapMm = 3.0) {
    if (!uploadedModel.value || !rawBounds.value || slicingInProgress.value) return
    ensurePrimaryInstance()
    syncSelectedInstanceFromTransform()
    if (instances.value.length === 0) return

    const before = captureTransformEdit(true)
    const gap = Math.max(0, gapMm)
    const blocks: Array<{ members: PlateInstance[]; bounds: BoundsMM }> = []
    const blockIndexByKey = new Map<string, number>()
    for (const inst of instances.value) {
      const key = inst.groupId ? `group:${inst.groupId}` : `inst:${inst.id}`
      const existingIdx = blockIndexByKey.get(key)
      if (existingIdx !== undefined) {
        blocks[existingIdx].members.push(inst)
      } else {
        const bounds = computeInstanceBounds(inst.modelId, inst.transform)
        if (!bounds) continue
        blockIndexByKey.set(key, blocks.length)
        blocks.push({ members: [inst], bounds })
      }
    }
    for (const block of blocks) {
      if (block.members.length < 2) continue
      const bounds = unionBoundsOf(
        block.members.map((inst) => ({ modelId: inst.modelId, transform: inst.transform })),
      )
      if (!bounds) return
      block.bounds = bounds
    }
    if (blocks.length === 0) return

    const firstSx = blocks[0].bounds.size[0]
    const firstSy = blocks[0].bounds.size[1]
    const marginX = firstSx + 2 * gap <= buildVolume.value.x ? gap : Math.max(0, (buildVolume.value.x - firstSx) / 2)
    const marginY = firstSy + 2 * gap <= buildVolume.value.y ? gap : Math.max(0, (buildVolume.value.y - firstSy) / 2)
    let cursorX = marginX
    let cursorY = marginY
    let cursorZ = 0
    let rowDepth = 0
    let layerHeight = 0

    for (const block of blocks) {
      const [sx, sy, sz] = block.bounds.size

      if (cursorX + sx > buildVolume.value.x - marginX && cursorX > marginX) {
        cursorX = marginX
        cursorY += rowDepth + gap
        rowDepth = 0
      }
      if (cursorY + sy > buildVolume.value.y - marginY && cursorY > marginY) {
        cursorX = marginX
        cursorY = marginY
        cursorZ += layerHeight + gap
        rowDepth = 0
        layerHeight = 0
      }
      const dx = roundTo(cursorX - block.bounds.min[0], 3)
      const dy = roundTo(cursorY - block.bounds.min[1], 3)
      const dz = roundTo(cursorZ - block.bounds.min[2], 3)
      for (const inst of block.members) {
        inst.transform.position_mm.x = roundTo(inst.transform.position_mm.x + dx, 3)
        inst.transform.position_mm.y = roundTo(inst.transform.position_mm.y + dy, 3)
        inst.transform.position_mm.z = roundTo(inst.transform.position_mm.z + dz, 3)
      }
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
    const activeRawVolMm3 = uploadedModel.value?.volume_mm3 ?? 0
    const rawVolumeCm3 = activeRawVolMm3 / 1000
    let greenVolumeCm3 = 0
    let sinteredMassG = 0
    let volumeApproximate = Boolean(uploadedModel.value && !uploadedModel.value.is_watertight)
    if (instances.value.length > 0) {
      volumeApproximate = false
      for (const inst of instances.value) {
        const instModel = getModelById(inst.modelId)
        if (instModel && !instModel.is_watertight) volumeApproximate = true
        const instVolMm3 = instModel?.volume_mm3 ?? activeRawVolMm3
        const tr = inst.id === selectedInstanceId.value ? transform : inst.transform
        const sf = tr.scale.x * tr.scale.y * tr.scale.z
        const kf = tr.shrinkage.x * tr.shrinkage.y * tr.shrinkage.z
        greenVolumeCm3 += (instVolMm3 / 1000) * sf * kf
        sinteredMassG += (instVolMm3 / 1000) * sf * powderDensityGCm3.value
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
      const layerH = (sliceSnapshot.value?.slice_params.layer_height_um ?? sliceParams.value.layer_height_um) / 1000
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
      volumeApproximate,
    }
  })

  function applyLayOnFace(face: CandidateFace) {
    if (!uploadedModel.value || !rawBounds.value) return
    const before = captureTransformEdit()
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
    const clampedX = next.x !== undefined ? Math.max(10, Math.min(2000, next.x)) : buildVolume.value.x
    const clampedY = next.y !== undefined ? Math.max(10, Math.min(2000, next.y)) : buildVolume.value.y
    const clampedZ = next.z !== undefined ? Math.max(10, Math.min(2000, next.z)) : buildVolume.value.z
    const nx = roundTo(clampedX, 2)
    const ny = roundTo(clampedY, 2)
    const nz = roundTo(clampedZ, 2)
    if (nx === buildVolume.value.x && ny === buildVolume.value.y && nz === buildVolume.value.z) return
    buildVolume.value.x = nx
    buildVolume.value.y = ny
    buildVolume.value.z = nz
    persistBuildVolume({ x: buildVolume.value.x, y: buildVolume.value.y, z: buildVolume.value.z })
    markSliceDirty()
  }

  function applyBuildVolumeDimensions(dims: Vec3) {
    setBuildVolume(dims)
  }

  /**
   * Centers model horizontally (X/Y) inside build chamber without modifying Z.
   */
  function centerXY(skipHistory = false) {
    if (selectedInstanceIds.value.length > 1) {
      const bounds = selectedGroupBounds.value
      if (!bounds) return
      const dx = roundTo(buildVolume.value.x / 2 - (bounds.min[0] + bounds.max[0]) / 2, 3)
      const dy = roundTo(buildVolume.value.y / 2 - (bounds.min[1] + bounds.max[1]) / 2, 3)
      if (dx === 0 && dy === 0) return
      const before = skipHistory ? null : captureTransformEdit()
      shiftSelectedBy('x', dx)
      shiftSelectedBy('y', dy)
      if (before) recordHistory(before)
      markSliceDirty()
      return
    }
    if (!rotScaledBounds.value) return
    const nextXY = computeCenteredXYPosition(rotScaledBounds.value, buildVolume.value)
    if (nextXY.x === transform.position_mm.x && nextXY.y === transform.position_mm.y) return
    const before = skipHistory ? null : captureTransformEdit()
    transform.position_mm.x = nextXY.x
    transform.position_mm.y = nextXY.y
    syncSelectedInstanceFromTransform()
    if (before) recordHistory(before)
    markSliceDirty()
  }

  /**
   * Drops model vertically so world AABB min.z === 0 without modifying X/Y.
   */
  function dropToBed(skipHistory = false) {
    if (selectedInstanceIds.value.length > 1) {
      const bounds = selectedGroupBounds.value
      if (!bounds) return
      const dz = roundTo(-bounds.min[2], 3)
      if (dz === 0) return
      const before = skipHistory ? null : captureTransformEdit()
      shiftSelectedBy('z', dz)
      if (before) recordHistory(before)
      markSliceDirty()
      return
    }
    if (!rotScaledBounds.value) return
    const nextZ = roundTo(computePositionZForBottomZ(rotScaledBounds.value, 0), 3)
    if (nextZ === transform.position_mm.z) return
    const before = skipHistory ? null : captureTransformEdit()
    transform.position_mm.z = nextZ
    syncSelectedInstanceFromTransform()
    if (before) recordHistory(before)
    markSliceDirty()
  }

  function resetTransform() {
    const before = captureTransformEdit()
    if (selectedInstanceIds.value.length > 1) {
      for (const inst of getSelectedInstances()) {
        const tr = inst.id === selectedInstanceId.value ? transform : inst.transform
        tr.rotation_deg.x = 0
        tr.rotation_deg.y = 0
        tr.rotation_deg.z = 0
        tr.scale.x = 1.0
        tr.scale.y = 1.0
        tr.scale.z = 1.0
        tr.shrinkage.x = 1.0
        tr.shrinkage.y = 1.0
        tr.shrinkage.z = 1.0
      }
      syncSelectedInstanceFromTransform()
      dropToBed(true)
      recordHistory(before)
      markSliceDirty()
      return
    }
    transform.rotation_deg.x = 0
    transform.rotation_deg.y = 0
    transform.rotation_deg.z = 0
    transform.scale.x = 1.0
    transform.scale.y = 1.0
    transform.scale.z = 1.0
    centerXY(true)
    dropToBed(true)
    syncSelectedInstanceFromTransform()
    recordHistory(before)
    markSliceDirty()
  }

  function setPositionAxis(axis: 'x' | 'y' | 'z', value: number) {
    if (!Number.isFinite(value)) return
    if (instances.value.length > 0 && !selectedInstanceId.value) return
    if (selectedInstanceIds.value.length > 1) {
      const center = selectedGroupCenter.value
      const delta = roundTo(value - center[axis], 3)
      if (delta === 0) return
      if (shiftSelectedBy(axis, delta)) markSliceDirty()
      return
    }
    const nextVal = roundTo(value, 3)
    if (nextVal === transform.position_mm[axis]) return
    transform.position_mm[axis] = nextVal
    syncSelectedInstanceFromTransform()
    markSliceDirty()
  }

  /**
   * Offsets the active instance along a world axis, translating every other
   * selected instance by the same delta. Sidebar edits never enter undo history.
   */
  function offsetPositionAxis(axis: 'x' | 'y' | 'z', delta: number) {
    if (!Number.isFinite(delta)) return
    if (instances.value.length > 0 && !selectedInstanceId.value) return
    if (shiftSelectedBy(axis, delta)) markSliceDirty()
  }

  function setBottomZ(targetBottomZ: number) {
    if (!Number.isFinite(targetBottomZ) || !rotScaledBounds.value) return
    const nextZ = roundTo(computePositionZForBottomZ(rotScaledBounds.value, targetBottomZ), 3)
    if (nextZ === transform.position_mm.z) return
    transform.position_mm.z = nextZ
    syncSelectedInstanceFromTransform()
    markSliceDirty()
  }

  function setRotationDeg(axis: 'x' | 'y' | 'z', deg: number) {
    if (!Number.isFinite(deg)) return
    const nextDeg = roundTo(deg, 2)
    if (selectedInstanceIds.value.length > 1) {
      const deltaDeg = roundTo(nextDeg - transform.rotation_deg[axis], 2)
      if (Math.abs(deltaDeg) <= 1e-6) return
      rotateSelectedGroup(axis, deltaDeg, selectedGroupCenter.value)
      dropToBed(true)
      markSliceDirty()
      return
    }
    if (nextDeg === transform.rotation_deg[axis]) return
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
    if (selectedInstanceIds.value.length > 1) {
      const selected = getSelectedInstances()
      if (selected.length === 0) return
      const prev = transform.scale[axis]
      if (prev <= 0) return
      const uniform = scaleUniformLock.value
      let factor = target / prev
      for (const inst of selected) {
        const s = (inst.id === selectedInstanceId.value ? transform : inst.transform).scale
        if (uniform) {
          const minS = Math.min(s.x, s.y, s.z)
          const maxS = Math.max(s.x, s.y, s.z)
          factor = Math.max(MIN_SCALE / minS, Math.min(MAX_SCALE / maxS, factor))
        } else {
          factor = Math.max(MIN_SCALE / s[axis], Math.min(MAX_SCALE / s[axis], factor))
        }
      }
      if (!Number.isFinite(factor) || Math.abs(factor - 1) <= 1e-9) return
      const center = selectedGroupCenter.value
      for (const inst of selected) {
        const tr = inst.id === selectedInstanceId.value ? transform : inst.transform
        if (uniform) {
          tr.scale.x = Math.max(MIN_SCALE, Math.min(MAX_SCALE, roundTo(tr.scale.x * factor, 6)))
          tr.scale.y = Math.max(MIN_SCALE, Math.min(MAX_SCALE, roundTo(tr.scale.y * factor, 6)))
          tr.scale.z = Math.max(MIN_SCALE, Math.min(MAX_SCALE, roundTo(tr.scale.z * factor, 6)))
          tr.position_mm.x = roundTo(center.x + factor * (tr.position_mm.x - center.x), 3)
          tr.position_mm.y = roundTo(center.y + factor * (tr.position_mm.y - center.y), 3)
          tr.position_mm.z = roundTo(center.z + factor * (tr.position_mm.z - center.z), 3)
        } else {
          tr.scale[axis] = Math.max(
            MIN_SCALE,
            Math.min(MAX_SCALE, roundTo(tr.scale[axis] * factor, 6)),
          )
          tr.position_mm[axis] = roundTo(
            center[axis] + factor * (tr.position_mm[axis] - center[axis]),
            3,
          )
        }
      }
      syncSelectedInstanceFromTransform()
      dropToBed(true)
      markSliceDirty()
      return
    }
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
    if (selectedInstanceIds.value.length > 1) {
      let changed = false
      for (const inst of getSelectedInstances()) {
        const tr = inst.id === selectedInstanceId.value ? transform : inst.transform
        if (tr.shrinkage[axis] !== nextVal) {
          tr.shrinkage[axis] = nextVal
          changed = true
        }
      }
      if (!changed) return
      syncSelectedInstanceFromTransform()
      dropToBed(true)
      markSliceDirty()
      return
    }
    if (nextVal === transform.shrinkage[axis]) return
    transform.shrinkage[axis] = nextVal
    dropToBed(true)
    syncSelectedInstanceFromTransform()
    markSliceDirty()
  }

  function applyShrinkagePreset(preset: Vec3) {
    const nx = Math.max(0.5, Math.min(2.0, roundTo(preset.x, 2)))
    const ny = Math.max(0.5, Math.min(2.0, roundTo(preset.y, 2)))
    const nz = Math.max(0.5, Math.min(2.0, roundTo(preset.z, 2)))
    if (selectedInstanceIds.value.length > 1) {
      let changed = false
      for (const inst of getSelectedInstances()) {
        const tr = inst.id === selectedInstanceId.value ? transform : inst.transform
        if (tr.shrinkage.x !== nx || tr.shrinkage.y !== ny || tr.shrinkage.z !== nz) {
          tr.shrinkage.x = nx
          tr.shrinkage.y = ny
          tr.shrinkage.z = nz
          changed = true
        }
      }
      if (!changed) return
      syncSelectedInstanceFromTransform()
      dropToBed(true)
      markSliceDirty()
      return
    }
    if (
      nx === transform.shrinkage.x &&
      ny === transform.shrinkage.y &&
      nz === transform.shrinkage.z
    ) {
      return
    }
    transform.shrinkage.x = nx
    transform.shrinkage.y = ny
    transform.shrinkage.z = nz
    dropToBed(true)
    syncSelectedInstanceFromTransform()
    markSliceDirty()
  }

  function beginGizmoTransform() {
    setClipPreviewEnabled(false)
    gizmoSnapshot.value = captureTransformEdit()
  }

  /**
   * Live sync during gizmo drag (objectChange): updates position/rotation only, never drops to bed.
   * When multiple instances are selected, translates all other selected instances by the same delta.
   */
  function syncTransformFromGizmo(nextPos: Vec3, nextRotDeg: Vec3) {
    const prevX = transform.position_mm.x
    const prevY = transform.position_mm.y
    const prevZ = transform.position_mm.z
    const rx = roundTo(nextPos.x, 3)
    const ry = roundTo(nextPos.y, 3)
    const rz = roundTo(nextPos.z, 3)

    transform.rotation_deg.x = roundTo(nextRotDeg.x, 2)
    transform.rotation_deg.y = roundTo(nextRotDeg.y, 2)
    transform.rotation_deg.z = roundTo(nextRotDeg.z, 2)
    transform.position_mm.x = rx
    transform.position_mm.y = ry
    transform.position_mm.z = rz
    syncSelectedInstanceFromTransform()

    if (selectedInstanceIds.value.length > 1) {
      const selectedSet = new Set(selectedInstanceIds.value)
      const snap = gizmoSnapshot.value
      const snapPrimary = snap?.instances.find((inst) => inst.id === selectedInstanceId.value)
      if (snap && snapPrimary) {
        const totalDx = rx - snapPrimary.transform.position_mm.x
        const totalDy = ry - snapPrimary.transform.position_mm.y
        const totalDz = rz - snapPrimary.transform.position_mm.z
        for (const inst of instances.value) {
          if (inst.id === selectedInstanceId.value || !selectedSet.has(inst.id)) continue
          const orig = snap.instances.find((entry) => entry.id === inst.id)
          if (!orig) continue
          inst.transform.position_mm.x = roundTo(orig.transform.position_mm.x + totalDx, 3)
          inst.transform.position_mm.y = roundTo(orig.transform.position_mm.y + totalDy, 3)
          inst.transform.position_mm.z = roundTo(orig.transform.position_mm.z + totalDz, 3)
        }
      } else {
        const dx = rx - prevX
        const dy = ry - prevY
        const dz = rz - prevZ
        if (dx !== 0 || dy !== 0 || dz !== 0) {
          for (const inst of instances.value) {
            if (inst.id === selectedInstanceId.value || !selectedSet.has(inst.id)) continue
            inst.transform.position_mm.x = roundTo(inst.transform.position_mm.x + dx, 3)
            inst.transform.position_mm.y = roundTo(inst.transform.position_mm.y + dy, 3)
            inst.transform.position_mm.z = roundTo(inst.transform.position_mm.z + dz, 3)
          }
        }
      }
    }
  }

  /**
   * Live sync for multi-select rotation dial drags: rotates every selected
   * instance as a rigid body about the snapshot's union AABB center using the
   * cumulative drag angle (relative to the drag-start snapshot).
   */
  function syncGroupRotationFromGizmo(axis: 'x' | 'y' | 'z', deltaDeg: number) {
    const snap = gizmoSnapshot.value
    if (!snap || !Number.isFinite(deltaDeg)) return
    const ids =
      snap.selectedInstanceIds.length > 0
        ? snap.selectedInstanceIds
        : snap.selectedInstanceId
          ? [snap.selectedInstanceId]
          : []
    if (ids.length === 0) return
    const idSet = new Set(ids)
    const pivotBounds = unionBoundsOf(
      snap.instances
        .filter((entry) => idSet.has(entry.id))
        .map((entry) => ({ modelId: entry.modelId, transform: entry.transform })),
    )
    if (!pivotBounds) return
    const pivot: Vec3 = {
      x: (pivotBounds.min[0] + pivotBounds.max[0]) / 2,
      y: (pivotBounds.min[1] + pivotBounds.max[1]) / 2,
      z: (pivotBounds.min[2] + pivotBounds.max[2]) / 2,
    }
    const axisVec = new THREE.Vector3(
      axis === 'x' ? 1 : 0,
      axis === 'y' ? 1 : 0,
      axis === 'z' ? 1 : 0,
    )
    const q = new THREE.Quaternion().setFromAxisAngle(
      axisVec,
      THREE.MathUtils.degToRad(deltaDeg),
    )
    for (const inst of instances.value) {
      if (!idSet.has(inst.id)) continue
      const start = snap.instances.find((entry) => entry.id === inst.id)
      if (!start) continue
      const nextTr = cloneTransformOf(start.transform)
      rotateTransformRigid(nextTr, pivot, q)
      if (inst.id === selectedInstanceId.value) {
        applyTransformSnapshot(nextTr)
        syncSelectedInstanceFromTransform()
      } else {
        inst.transform = nextTr
      }
    }
  }

  /**
   * Cancels an interrupted gizmo drag (pointercancel / Escape / blur / detach):
   * restores pre-drag snapshot without dropping to bed or marking dirty.
   */
  function cancelGizmoTransform() {
    activeRotateAxis.value = null
    const snap = gizmoSnapshot.value
    if (!snap) return
    gizmoSnapshot.value = null
    transformPatch(activePlate.value, snap.instances).revert(projectDocument.value)
    projectSelection(snap)
  }

  /**
   * Called once on normal gizmo release (dragging-changed -> false).
   * No-op clicks (zero effective change) skip drop & dirty; only changed rotate/scale drop to bed.
   */
  function finishGizmoTransform(mode: GizmoMode | 'scale') {
    activeRotateAxis.value = null
    const snap = gizmoSnapshot.value
    gizmoSnapshot.value = null
    if (snap && transformPatch(activePlate.value, snap.instances).empty) return
    if (mode === 'rotate' || mode === 'scale') {
      dropToBed(true)
    }
    syncSelectedInstanceFromTransform()
    if (snap) recordHistory(snap)
    markSliceDirty()
  }

  function updateSliceParam<K extends keyof SliceParams>(key: K, value: SliceParams[K]) {
    if (key === 'infill_pattern') {
      const candidate = value as InfillPattern
      if (!INFILL_PATTERNS.includes(candidate)) return
      if (candidate === sliceParams.value.infill_pattern) return
      sliceParams.value.infill_pattern = candidate
      markSliceDirty()
      return
    }
    const num = Number(value)
    if (!Number.isFinite(num)) return
    if (key === 'layer_height_um') {
      const next = Math.max(20, Math.min(500, num))
      if (next === sliceParams.value.layer_height_um) return
      sliceParams.value.layer_height_um = next
    } else if (key === 'dpi') {
      const next = Math.max(50, Math.min(2400, Math.round(num)))
      if (next === sliceParams.value.dpi) return
      sliceParams.value.dpi = next
    } else if (
      key === 'wall_thickness_mm' ||
      key === 'top_thickness_mm' ||
      key === 'bottom_thickness_mm'
    ) {
      const decimals = key === 'wall_thickness_mm' ? 2 : 3
      const next = roundTo(Math.max(0, Math.min(50, num)), decimals)
      if (next === sliceParams.value[key]) return
      const shellKey: 'wall_thickness_mm' | 'top_thickness_mm' | 'bottom_thickness_mm' = key
      sliceParams.value[shellKey] = next
    } else if (key === 'infill_density_pct') {
      const next = roundTo(Math.max(0, Math.min(100, num)), 1)
      if (next === sliceParams.value.infill_density_pct) return
      sliceParams.value.infill_density_pct = next
    } else if (key === 'infill_line_width_mm') {
      const next = roundTo(Math.max(0.05, Math.min(10, num)), 2)
      if (next === sliceParams.value.infill_line_width_mm) return
      sliceParams.value.infill_line_width_mm = next
    }
    markSliceDirty()
  }

  function setPolarity(polarity: PolarityMode) {
    displayOptions.value.polarity = polarity
  }

  function setMirrorAxis(axis: 'mirror_x' | 'mirror_y', val: boolean) {
    displayOptions.value[axis] = val
  }

  function setGhostEnabled(enabled: boolean) {
    displayOptions.value.ghost_enabled = enabled
  }

  function onPreviewMeshLoaded(
    vertices: Float32Array,
    modelRevision: number,
    modelId?: string,
  ) {
    if (modelRevision !== loadRevision.value) return
    const targetModelId = modelId ?? uploadedModel.value?.model_id
    if (!targetModelId || !getModelById(targetModelId)) return
    meshVerticesByModelId.value = { ...meshVerticesByModelId.value, [targetModelId]: vertices }
    if (uploadedModel.value?.model_id === targetModelId) meshVertices.value = vertices
  }

  function applyLoadedModel(
    model: UploadedModel,
    options: { append?: boolean } = {},
  ) {
    const append = Boolean(options.append) && instances.value.length > 0
    if (append && rejectPlateCapacity(1)) return
    cancelGizmoTransform()
    const before = captureStructureEdit()
    const assets: PlatePatch['assets'] = []
    const previousModel = modelsById.value[model.model_id]
    if (model !== previousModel) {
      assets.push({ id: model.model_id, before: previousModel, after: model })
    }
    if (!append) {
      // Replacing the active plate must not remove another plate's assets.
      const replacedIds = new Set(instances.value.map((item) => item.modelId))
      instances.value = []
      groups.value = {}
      activePlate.value.nextGroupSeq = 1
      for (const plate of plates.value) {
        for (const item of plate.instances) replacedIds.delete(item.modelId)
      }
      replacedIds.delete(model.model_id)
      for (const id of replacedIds) {
        assets.push({ id, before: modelsById.value[id], after: undefined })
        delete modelsById.value[id]
      }
    }

    const vertices = meshVerticesByModelId.value[model.model_id] ?? null
    const base: ModelTransform = {
      position_mm: { x: buildVolume.value.x / 2, y: buildVolume.value.y / 2, z: 0 },
      rotation_deg: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
      shrinkage: { ...SINTERING_IDENTITY },
    }
    const bounds = computeRotatedScaledBounds(base, vertices, rawExtentsToBounds(model.raw_extents_mm))
    const placed = append ? findFreePlacementForModel(base, bounds, 3) : base
    if (!append) {
      Object.assign(placed.position_mm, computeCenteredXYPosition(bounds, buildVolume.value))
      placed.position_mm.z = roundTo(computePositionZForBottomZ(bounds, 0), 3)
    }
    const id = `inst_${nextInstanceSeq++}`
    instances.value.push({
      id, label: `#${instances.value.length + 1}`, modelId: model.model_id,
      transform: placed, visible: true, groupId: null,
    })
    selectedInstanceId.value = id
    selectedInstanceIds.value = [id]
    uploadedModel.value = model
    meshVertices.value = vertices
    applyTransformSnapshot(placed)
    plateCapacityError.value = null
    layOnFaceActive.value = false
    sliceError.value = null
    gizmoMode.value = 'view'
    loadRevision.value++
    recordHistory(before, assets)
    markSliceDirty()
  }

  function resolveAppendMode(options?: { append?: boolean }): boolean {
    if (options?.append !== undefined) {
      return options.append && instances.value.length > 0
    }
    return instances.value.length > 0
  }

  function resetCurrentJobState() {
    requestGeneration++
    const oldJobId = sliceJob.value?.job_id
    stopPolling()
    clearLayerCache()
    exportAbortController?.abort()
    exportAbortController = null
    exportingSlice.value = false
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
    setClipPreviewEnabled(false)
  }

  async function handleModelUpload(file: File, options?: { append?: boolean }) {
    const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
    if (!['stl', 'step', 'stp'].includes(ext)) {
      uploadState.error = `不支持的文件格式 ".${ext || '未知'}"，请上传 .stl、.step 或 .stp 文件。`
      return
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      uploadState.error = `文件大小 (${(file.size / (1024 * 1024)).toFixed(1)} MB) 超过 200 MB 上限。`
      return
    }

    const append = resolveAppendMode(options)
    if (append && rejectPlateCapacity(1)) return
    activeUploadController?.abort()
    const controller = new AbortController()
    activeUploadController = controller

    uploadState.uploading = true
    uploadState.progressPct = 0
    uploadState.stageText = append ? '正在添加模型...' : '正在上传模型...'
    uploadState.error = null
    if (!append) {
      resetCurrentJobState()
    }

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
      applyLoadedModel(model, { append })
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

  async function handleOpenLocalPath(filePath: string, options?: { append?: boolean }) {
    const trimmed = filePath.trim()
    if (!trimmed) return

    const append = resolveAppendMode(options)
    if (append && rejectPlateCapacity(1)) return
    activeUploadController?.abort()
    const controller = new AbortController()
    activeUploadController = controller

    uploadState.uploading = true
    uploadState.progressPct = 100
    uploadState.stageText = append ? '正在添加本地模型...' : '正在读取本地模型...'
    uploadState.error = null
    if (!append) {
      resetCurrentJobState()
    }

    try {
      const model = await openModelByPath(trimmed, controller.signal)
      if (controller.signal.aborted) return
      applyLoadedModel(model, { append })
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

  async function pickAndOpenModel(options?: { append?: boolean }) {
    if (!isTauriRuntime()) return
    try {
      const { open } = await import('@tauri-apps/plugin-dialog')
      const isReplace = options?.append === false
      const dialogTitle = isReplace
        ? '替换当前盘面模型'
        : instances.value.length > 0
          ? '添加模型到当前打印盘'
          : '打开模型'
      const selected = await open({
        multiple: !isReplace,
        directory: false,
        title: dialogTitle,
        filters: [
          {
            name: '3D CAD Models',
            extensions: ['stl', 'step', 'stp', 'STL', 'STEP', 'STP'],
          },
        ],
      })
      const paths = Array.isArray(selected)
        ? selected.filter((p): p is string => typeof p === 'string' && Boolean(p))
        : typeof selected === 'string' && selected
          ? [selected]
          : []
      for (let i = 0; i < paths.length; i++) {
        const mode = i === 0 ? options : { append: true }
        await handleOpenLocalPath(paths[i], mode)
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
      bed_size_mm: Object.freeze({ ...buildVolume.value }),
      transform: Object.freeze({
        position_mm: Object.freeze({ ...transform.position_mm }),
        rotation_deg: Object.freeze({ ...transform.rotation_deg }),
        scale: Object.freeze({ ...transform.scale }),
        shrinkage: Object.freeze({ ...transform.shrinkage }),
      }),
      items: Object.freeze(frozenItems) as unknown as typeof frozenItems,
      slice_params: Object.freeze({ ...sliceParams.value }),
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
      polarity: displayOptions.value.polarity,
      mirror_x: displayOptions.value.mirror_x,
      mirror_y: displayOptions.value.mirror_y,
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
    projectDocument,
    plates,
    activePlateId,
    activePlate,
    projectBusy,
    projectError,
    createPlate,
    switchPlate,
    removePlate,
    copySelectedToPlate,
    exportProjectFile,
    importProjectFile,
    health,
    healthLoading,
    healthError,
    checkHealth,
    clipPreviewEnabled,
    gizmoMode,
    activeRotateAxis,
    setActiveRotateAxis,
    layOnFaceActive,
    canLayOnFace,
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
    modelsById,
    getModelById,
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
    selectedGroupBounds,
    selectedGroupCenter,
    setPositionAxis: sidebarEdit(setPositionAxis),
    offsetPositionAxis: sidebarEdit(offsetPositionAxis),
    setBottomZ: sidebarEdit(setBottomZ),
    setRotationDeg: sidebarEdit(setRotationDeg),
    setScaleUniformLock,
    toggleScaleUniformLock,
    setScaleAxisPct: sidebarEdit(setScaleAxisPct),
    setShrinkageAxis: sidebarEdit(setShrinkageAxis),
    applyShrinkagePreset: sidebarEdit(applyShrinkagePreset),
    beginGizmoTransform,
    syncTransformFromGizmo,
    syncGroupRotationFromGizmo,
    cancelGizmoTransform,
    finishGizmoTransform,
    centerXY,
    dropToBed,
    resetTransform,
    instances,
    groups,
    selectedInstanceId,
    selectedInstanceIds,
    getGroupLabel,
    getGroupMembers,
    isGroupVisible,
    toggleGroupVisibility,
    canGroupSelected,
    canUngroupSelected,
    groupSelectedInstances,
    ungroupSelectedInstances,
    isInstanceSelected,
    isInstanceVisible,
    toggleInstanceVisibility,
    hideSelectedInstances,
    minClearanceMm,
    instanceDiagnostics,
    selectInstance,
    toggleSelectInstance,
    clearSelection,
    cloneSelectedInstance,
    generateArrayCopies,
    removeInstance,
    removeSelectedInstances,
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
    plateCapacityError,
    maxPlateInstances: MAX_PLATE_INSTANCES,
    clearExportError,
    exportSlicePackage,
    sliceParams,
    updateSliceParam,
    shellThicknessErrors,
    shellThicknessBlocked,
    displayOptions,
    setPolarity,
    setMirrorAxis,
    setGhostEnabled,
    sliceEstimates,
    sliceDirty,
    viewTransform,
    viewPrimaryModelId,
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

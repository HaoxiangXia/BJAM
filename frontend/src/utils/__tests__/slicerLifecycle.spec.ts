import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApiError } from '../../api/client'
import * as api from '../../api/client'
import { useSlicerStore } from '../../stores/slicerStore'
import type { SliceJobCreateResponse, SliceJobStatusResponse, UploadedModel } from '../../types/slicer'

const model: UploadedModel = {
  model_id: 'mdl_a', filename: 'part.step', format: 'step', preview_mesh_url: '/mesh.glb',
  raw_extents_mm: [2, 2, 2], triangle_count: 12, is_watertight: true,
  cached: false, candidate_faces: [], warnings: [],
}
const accepted: SliceJobCreateResponse = {
  job_id: 'job_a', status: 'queued', estimated_layers: 2, image_width_px: 20, image_height_px: 20,
}
const completed: SliceJobStatusResponse = {
  ...accepted, model_id: model.model_id, status: 'completed', completed_layers: 2, total_layers: 2,
  progress: 1, mm_per_px: 0.05, error: null,
  transformed_bounds_mm: { min: [0, 0, 0], max: [2, 2, 0.2], size: [2, 2, 0.2] },
  layers_meta: [{ index: 0, z_mm: 0.05, coverage_pct: 5 }, { index: 1, z_mm: 0.15, coverage_pct: 0 }],
}
const vertices = new Float32Array([-1, -1, -1, 1, 1, 1])

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((success, failure) => {
    resolve = success
    reject = failure
  })
  return { promise, resolve, reject }
}

function mockBitmap() {
  return { width: 20, height: 20, close: vi.fn() } as ImageBitmap
}

function readyStore() {
  const store = useSlicerStore()
  store.uploadedModel = model
  store.onPreviewMeshLoaded(vertices, store.loadRevision)
  store.dropToBed()
  return store
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('window', { setTimeout, clearTimeout })
  setActivePinia(createPinia())
  vi.spyOn(api, 'deleteSliceJob').mockImplementation(async (job_id) => ({ deleted: true, job_id }))
})

afterEach(() => {
  useSlicerStore().disposeResources()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('cancels an unacknowledged POST and deletes its late job without touching the replacement', async () => {
  const store = readyStore()
  const pending = deferred<SliceJobCreateResponse>()
  vi.spyOn(api, 'createSliceJob').mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({ ...accepted, job_id: 'job_b' })
  const poll = vi.spyOn(api, 'fetchSliceJobStatus').mockResolvedValue({
    ...completed, job_id: 'job_b', status: 'running',
  })
  const stale = store.startSlice()
  store.cancelSlice()
  expect(store.sliceSubmitting).toBe(false)
  await store.startSlice()
  pending.resolve(accepted)
  await stale
  expect(api.deleteSliceJob).toHaveBeenCalledOnce()
  expect(api.deleteSliceJob).toHaveBeenCalledWith('job_a')
  expect(poll).toHaveBeenCalledTimes(1)
  expect(store.sliceJob?.job_id).toBe('job_b')
})

it('keeps the submitted preview snapshot and dirty state through a temporary poll failure', async () => {
  const store = readyStore()
  const pending = deferred<SliceJobCreateResponse>()
  const start = vi.spyOn(api, 'createSliceJob').mockReturnValue(pending.promise)
  const poll = vi.spyOn(api, 'fetchSliceJobStatus')
    .mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(completed)
  vi.spyOn(api, 'fetchSliceLayerBlob').mockResolvedValue(new Blob())
  vi.stubGlobal('createImageBitmap', vi.fn(async () => mockBitmap()))

  const submission = store.startSlice()
  store.setPositionAxis('x', 70)
  store.setBuildVolume({ x: 250 })
  store.updateSliceParam('dpi', 300)
  expect(store.sliceDirty).toBe(true)
  expect(start.mock.calls[0][0]).toMatchObject({
    model_id: model.model_id, bed_size_mm: { x: 200 },
    transform: { position_mm: { x: 100 }, scale: { x: 1, y: 1, z: 1 } }, slice_params: { dpi: 600 },
  })
  pending.resolve(accepted)
  await submission
  await vi.advanceTimersByTimeAsync(350)
  expect(poll).toHaveBeenCalledTimes(2)
  expect(store.clipPreviewEnabled).toBe(true)
  expect(store.sliceDirty).toBe(true)
  expect(store.viewBedSize.x).toBe(200)
  expect(store.viewTransform.position_mm.x).toBe(100)
  expect(store.currentLayerZMm).toBe(0.05)
  store.setClipPreviewEnabled(false)
  expect(store.viewBedSize.x).toBe(250)
  expect(store.viewTransform.position_mm.x).toBe(70)
})

it('releases GPU textures when clip preview closes and recovers cached layers after a failed load', async () => {
  const store = readyStore()
  const delayed = deferred<Blob>()
  const bitmap = mockBitmap()
  const fetchLayer = vi.spyOn(api, 'fetchSliceLayerBlob')
    .mockResolvedValueOnce(new Blob()).mockReturnValueOnce(delayed.promise)
  vi.stubGlobal('createImageBitmap', vi.fn(async () => bitmap))
  store.sliceJob = completed
  store.clipPreviewEnabled = true
  await store.requestLayer(0)
  expect(store.activeLayerBitmap).toBe(bitmap)
  const texture = store.activeLayerTexture!
  const dispose = vi.spyOn(texture, 'dispose')
  store.setClipPreviewEnabled(false)
  expect(dispose).toHaveBeenCalledOnce()
  expect(bitmap.close).not.toHaveBeenCalled()
  expect(store.activeLayerTexture).toBeNull()
  expect(fetchLayer).toHaveBeenCalledTimes(1)

  store.setClipPreviewEnabled(true)
  expect(store.activeLayerBitmap).toBe(bitmap)
  store.setLayerIndex(1)
  expect(store.loadingLayer).toBe(true)
  // Target clip height & metadata update immediately at 0 ms while previous texture stays visible without flicker.
  expect(store.currentLayerZMm).toBe(0.15)
  expect(store.currentLayerMeta).toEqual(completed.layers_meta[1])
  expect(store.activeLayerBitmap).toBe(bitmap)
  delayed.reject(new Error('offline'))
  await vi.advanceTimersByTimeAsync(0)
  expect(store.layerLoadError).toBe('offline')
  expect(store.activeLayerTexture).toBeNull()
  store.setLayerIndex(0)
  expect(store.currentLayerZMm).toBe(0.05)
  expect(store.activeLayerBitmap).toBe(bitmap)
  expect(fetchLayer).toHaveBeenCalledTimes(2)
})

it('clears the export lock on reset without letting the aborted export clear a newer export', async () => {
  const store = readyStore()
  store.sliceJob = completed
  const first = deferred<Blob>()
  const second = deferred<Blob>()
  vi.spyOn(api, 'downloadSliceJobZip')
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)

  const staleExport = store.exportSlicePackage()
  expect(store.exportingSlice).toBe(true)
  expect(store.canStartSlice).toBe(false)

  store.cancelSlice()
  expect(store.exportingSlice).toBe(false)

  store.sliceJob = completed
  const liveExport = store.exportSlicePackage()
  expect(store.exportingSlice).toBe(true)

  first.resolve(new Blob())
  await staleExport
  expect(store.exportingSlice).toBe(true)

  second.reject(new Error('cancelled'))
  await liveExport
  expect(store.exportingSlice).toBe(false)
})

it('resets loadingLayer on preview abort and can reopen the preview with a fresh layer request', async () => {
  const store = readyStore()
  const first = deferred<Blob>()
  const second = deferred<Blob>()
  vi.spyOn(api, 'fetchSliceLayerBlob')
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
  vi.stubGlobal('createImageBitmap', vi.fn(async () => mockBitmap()))

  store.sliceJob = completed
  store.clipPreviewEnabled = true
  const staleRequest = store.requestLayer(0)
  expect(store.loadingLayer).toBe(true)

  store.setClipPreviewEnabled(false)
  expect(store.loadingLayer).toBe(false)

  store.clipPreviewEnabled = true
  const liveRequest = store.requestLayer(0)
  expect(store.loadingLayer).toBe(true)

  first.resolve(new Blob())
  await vi.advanceTimersByTimeAsync(0)
  expect(store.loadingLayer).toBe(true)

  second.resolve(new Blob())
  await Promise.all([staleRequest, liveRequest])
  expect(store.loadingLayer).toBe(false)
  expect(store.activeLayerBitmap).not.toBeNull()
})

it('releases the displayed layer texture when appending a model', async () => {
  const store = readyStore()
  const bitmap = mockBitmap()
  vi.spyOn(api, 'fetchSliceLayerBlob').mockResolvedValue(new Blob())
  vi.stubGlobal('createImageBitmap', vi.fn(async () => bitmap))
  store.sliceJob = completed
  store.clipPreviewEnabled = true
  await store.requestLayer(0)
  const texture = store.activeLayerTexture!
  const dispose = vi.spyOn(texture, 'dispose')

  vi.spyOn(api, 'openModelByPath').mockResolvedValue({
    ...model,
    model_id: 'mdl_b',
    filename: 'second.step',
  })
  await store.handleOpenLocalPath('/second.step', { append: true })

  expect(dispose).toHaveBeenCalledOnce()
  expect(store.activeLayerTexture).toBeNull()
})

it('rejects append imports once the plate already contains 200 instances', async () => {
  const store = readyStore()
  const base = store.instances[0]
  store.instances = Array.from({ length: 200 }, (_, index) => ({
    ...base,
    id: `inst_${index + 1}`,
    label: `#${index + 1}`,
  }))
  store.selectedInstanceId = store.instances[0].id
  store.selectedInstanceIds = [store.instances[0].id]
  const openModel = vi.spyOn(api, 'openModelByPath').mockResolvedValue({
    ...model,
    model_id: 'mdl_b',
  })

  await store.handleOpenLocalPath('/blocked.step', { append: true })

  expect(openModel).not.toHaveBeenCalled()
  expect(store.instances).toHaveLength(200)
  expect(store.plateCapacityError).toContain('200')
})

it('streams live texture updates during rapid key-repeat scrubbing without abort starvation or concurrent decodes', async () => {
  const store = readyStore()
  const layers_meta = Array.from({ length: 6 }, (_, index) => ({
    index,
    z_mm: Number(((index + 0.5) * 0.1).toFixed(2)),
    coverage_pct: 10 + index,
  }))
  store.sliceJob = { ...completed, total_layers: 6, completed_layers: 6, layers_meta }
  store.clipPreviewEnabled = true

  const pendingByIndex = new Map<number, ReturnType<typeof deferred<Blob>>>()
  const fetchedIndices: number[] = []
  const abortedSignals: boolean[] = []
  vi.spyOn(api, 'fetchSliceLayerBlob').mockImplementation((_jobId, index, signal) => {
    fetchedIndices.push(index)
    signal?.addEventListener('abort', () => abortedSignals.push(true))
    const d = deferred<Blob>()
    pendingByIndex.set(index, d)
    return d.promise
  })
  const bitmaps = new Map<number, ImageBitmap>()
  vi.stubGlobal('createImageBitmap', vi.fn(async () => {
    const idx = fetchedIndices[fetchedIndices.length - 1]
    const bmp = mockBitmap()
    bitmaps.set(idx, bmp)
    return bmp
  }))

  // Load initial layer 0
  const initialReq = store.requestLayer(0)
  pendingByIndex.get(0)!.resolve(new Blob())
  await initialReq
  expect(store.activeLayerBitmap).toBe(bitmaps.get(0))

  // Hold ArrowUp rapidly: 0 -> 1 -> 2 -> 3 while layer 1 is still decoding
  store.stepLayer(1)
  expect(store.currentLayerZMm).toBe(0.15)
  store.stepLayer(1)
  expect(store.currentLayerZMm).toBe(0.25)
  store.stepLayer(1)
  expect(store.currentLayerZMm).toBe(0.35)

  // Strictly single-slot in-flight: only layer 1 was requested so far, never aborted!
  expect(fetchedIndices).toEqual([0, 1])
  expect(abortedSignals).toHaveLength(0)

  // Layer 1 finishes -> publishes live immediately AND skips layer 2 straight to latest layer 3!
  pendingByIndex.get(1)!.resolve(new Blob())
  await vi.advanceTimersByTimeAsync(0)
  expect(store.activeLayerBitmap).toBe(bitmaps.get(1))
  expect(fetchedIndices).toEqual([0, 1, 3])
  expect(store.loadingLayer).toBe(true)

  // User continues holding to layer 5 before layer 3 finishes
  store.stepLayer(1)
  store.stepLayer(1)
  expect(store.currentLayerIndex).toBe(5)
  expect(store.currentLayerZMm).toBe(0.55)
  expect(fetchedIndices).toEqual([0, 1, 3])

  // Layer 3 finishes -> live update, then chases layer 5 (skipping layer 4)
  pendingByIndex.get(3)!.resolve(new Blob())
  await vi.advanceTimersByTimeAsync(0)
  expect(store.activeLayerBitmap).toBe(bitmaps.get(3))
  expect(fetchedIndices).toEqual([0, 1, 3, 5])

  // Layer 5 finishes -> caught up, idle
  pendingByIndex.get(5)!.resolve(new Blob())
  await vi.advanceTimersByTimeAsync(0)
  expect(store.activeLayerBitmap).toBe(bitmaps.get(5))
  expect(store.loadingLayer).toBe(false)
})

it('exits clip preview on model or slice edits while keeping local display options instant', () => {
  const store = readyStore()
  store.sliceJob = completed
  store.clipPreviewEnabled = true

  store.setPolarity('black_jet')
  store.setMirrorAxis('mirror_x', true)
  store.setGhostEnabled(false)
  expect(store.clipPreviewEnabled).toBe(true)
  expect(store.needs3DSliceTexture).toBe(true)

  store.updateSliceParam('dpi', 300)
  expect(store.clipPreviewEnabled).toBe(false)
  expect(store.needs3DSliceTexture).toBe(false)

  store.clipPreviewEnabled = true
  store.setPositionAxis('x', 90)
  expect(store.clipPreviewEnabled).toBe(false)
})

it('guards the mesh load by model revision and preserves a position committed during loading', async () => {
  const store = readyStore()
  const oldRevision = store.loadRevision
  vi.spyOn(api, 'openModelByPath').mockResolvedValue({ ...model, model_id: 'mdl_b' })
  await store.handleOpenLocalPath('/part.step')
  store.setPositionAxis('z', 30)
  store.onPreviewMeshLoaded(vertices, oldRevision)
  expect(store.meshVertices).toBeNull()
  expect(store.canStartSlice).toBe(false)
  store.onPreviewMeshLoaded(vertices, store.loadRevision)
  expect(store.canStartSlice).toBe(true)
  expect(store.transform.position_mm.z).toBe(30)
})

it('routes server out_of_bounds errors to ParamPanel diagnostics instead of the top error strip', async () => {
  const store = readyStore()
  vi.spyOn(api, 'createSliceJob').mockRejectedValue(
    new ApiError(400, '模型越界：X +0.01 mm', {
      code: 'out_of_bounds',
      overflowMm: { x: 0.01, y: 0, z: 0 },
    }),
  )

  await store.startSlice()

  expect(store.sliceError).toBeNull()
  expect(store.serverOutOfBoundsError).toBe('模型越界：X +0.01 mm')
  expect(store.canStartSlice).toBe(false)

  store.setPositionAxis('x', 95)
  expect(store.serverOutOfBoundsError).toBeNull()
  expect(store.canStartSlice).toBe(true)
})

it('uses compact R8 DataTexture lifecycle for standard 1-bit filter-0 PNG blobs', async () => {
  const { DataTexture, RedFormat } = await import('three')
  async function make1BitPngBlob(width: number, height: number): Promise<Blob> {
    const chunk = (type: string, payload: Uint8Array) => {
      const out = new Uint8Array(12 + payload.length)
      const dv = new DataView(out.buffer)
      dv.setUint32(0, payload.length)
      for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
      out.set(payload, 8)
      return out
    }
    const ihdr = new Uint8Array(13)
    const dv = new DataView(ihdr.buffer)
    dv.setUint32(0, width)
    dv.setUint32(4, height)
    ihdr[8] = 1
    ihdr[9] = 0
    const rowBytes = Math.ceil(width / 8)
    const raw = new Uint8Array(height * (1 + rowBytes))
    for (let r = 0; r < height; r++) {
      raw[r * (1 + rowBytes)] = 0
      raw[r * (1 + rowBytes) + 1] = 0b1100_1100
    }
    const idatBuf = await new Response(
      new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate')),
    ).arrayBuffer()
    const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    return new Blob([sig, chunk('IHDR', ihdr), chunk('IDAT', new Uint8Array(idatBuf)), chunk('IEND', new Uint8Array(0))])
  }

  const store = readyStore()
  const pngBlob = await make1BitPngBlob(20, 20)
  const fetchLayer = vi.spyOn(api, 'fetchSliceLayerBlob').mockResolvedValue(pngBlob)
  const bitmapSpy = vi.fn(async () => mockBitmap())
  vi.stubGlobal('createImageBitmap', bitmapSpy)

  store.sliceJob = completed
  store.clipPreviewEnabled = true
  await store.requestLayer(0)

  expect(bitmapSpy).not.toHaveBeenCalled()
  expect(store.activeLayerBitmap).toBeNull()
  expect(store.activeLayerTexture).toBeInstanceOf(DataTexture)
  const tex = store.activeLayerTexture as InstanceType<typeof DataTexture>
  expect(tex.format).toBe(RedFormat)
  expect(tex.unpackAlignment).toBe(1)
  expect(tex.flipY).toBe(false)
  expect(tex.userData.packed1Bit).toEqual({ width: 20, height: 20, stride: 4 })

  const disposeSpy = vi.spyOn(tex, 'dispose')
  store.setClipPreviewEnabled(false)
  expect(disposeSpy).toHaveBeenCalledOnce()
  expect(store.activeLayerTexture).toBeNull()

  store.setClipPreviewEnabled(true)
  expect(store.activeLayerTexture).toBeInstanceOf(DataTexture)
  expect(store.activeLayerBitmap).toBeNull()
  expect(fetchLayer).toHaveBeenCalledTimes(1)
})

it('keeps the displayed job on invalid project input and disposes its resources on plate switch', async () => {
  const store = readyStore()
  const source = store.activePlateId
  const other = store.createPlate()!
  store.switchPlate(source)
  const bitmap = mockBitmap()
  vi.spyOn(api, 'fetchSliceLayerBlob').mockResolvedValue(new Blob())
  vi.stubGlobal('createImageBitmap', vi.fn(async () => bitmap))
  store.sliceJob = completed
  store.clipPreviewEnabled = true
  await store.requestLayer(0)
  const texture = store.activeLayerTexture!
  const dispose = vi.spyOn(texture, 'dispose')
  expect(store.importProjectFile('{')).toBe(false)
  expect(store.activeLayerTexture).toBe(texture)
  expect(dispose).not.toHaveBeenCalled()
  expect(store.switchPlate(other)).toBe(true)
  expect(dispose).toHaveBeenCalledOnce()
  expect(bitmap.close).toHaveBeenCalledOnce()
  expect(store.clipPreviewEnabled).toBe(false)
  expect(store.sliceJob).toBeNull()
  expect(store.activeLayerTexture).toBeNull()
  expect(store.cacheCount).toBe(0)
  expect(store.meshVertices).toBeNull()
})

import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as api from '../../api/client'
import { useSlicerStore } from '../../stores/slicerStore'
import type { UploadedModel } from '../../types/slicer'

const invokeMock = vi.fn()
const dialogOpenMock = vi.fn()
const webviewDragDropMock = vi.fn()
const webviewUnlistenMock = vi.fn()

vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invokeMock(...args) }))
vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: (...args: unknown[]) => dialogOpenMock(...args),
}))
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({ onDragDropEvent: webviewDragDropMock }),
}))

const model: UploadedModel = {
  model_id: 'mdl_tauri',
  filename: 'part.step',
  format: 'step',
  preview_mesh_url: '/api/models/mdl_tauri/mesh.glb',
  raw_extents_mm: [2, 2, 2],
  triangle_count: 12,
  is_watertight: true,
  cached: false,
  candidate_faces: [],
  warnings: [],
}

beforeEach(() => {
  vi.resetModules()
  invokeMock.mockReset()
  dialogOpenMock.mockReset()
  webviewDragDropMock.mockReset()
  webviewUnlistenMock.mockReset()
  setActivePinia(createPinia())
})

afterEach(() => {
  useSlicerStore().disposeResources()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('keeps relative API paths and avoids invoke outside Tauri', async () => {
  vi.stubGlobal('window', {})
  const { buildApiUrl, isTauriRuntime, resolveApiBaseUrl } = await import('../tauriRuntime')

  expect(isTauriRuntime()).toBe(false)
  expect(await resolveApiBaseUrl()).toBe('')
  expect(await buildApiUrl('/api/health')).toBe('/api/health')
  expect(invokeMock).not.toHaveBeenCalled()
})

it('builds dynamic Tauri URLs and caches the backend base URL', async () => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} })
  invokeMock.mockResolvedValue('http://127.0.0.1:41731/')
  const { buildApiUrl, resolveApiBaseUrl } = await import('../tauriRuntime')

  expect(await buildApiUrl('/api/health')).toBe('http://127.0.0.1:41731/api/health')
  expect(await buildApiUrl('/api/models/mdl_1234/mesh.glb')).toBe(
    'http://127.0.0.1:41731/api/models/mdl_1234/mesh.glb',
  )
  expect(await buildApiUrl('https://cdn.example.test/mesh.glb')).toBe(
    'https://cdn.example.test/mesh.glb',
  )
  expect(await resolveApiBaseUrl()).toBe('http://127.0.0.1:41731')
  expect(invokeMock).toHaveBeenCalledTimes(1)
  expect(invokeMock).toHaveBeenCalledWith('get_backend_url')
})

it('retries after a failed backend URL resolution', async () => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} })
  invokeMock.mockRejectedValueOnce(new Error('still starting')).mockResolvedValue('http://127.0.0.1:5555')
  const { resolveApiBaseUrl } = await import('../tauriRuntime')

  await expect(resolveApiBaseUrl()).rejects.toThrow('still starting')
  expect(await resolveApiBaseUrl()).toBe('http://127.0.0.1:5555')
  expect(invokeMock).toHaveBeenCalledTimes(2)
})

it('opens the native-dialog path through the local-file API', async () => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} })
  dialogOpenMock.mockResolvedValue('C:\\models\\part.step')
  const openSpy = vi.spyOn(api, 'openModelByPath').mockResolvedValue(model)
  const store = useSlicerStore()

  await store.pickAndOpenModel()

  expect(dialogOpenMock).toHaveBeenCalledWith({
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
  expect(openSpy).toHaveBeenCalledWith('C:\\models\\part.step', expect.any(AbortSignal))
  expect(store.uploadedModel?.model_id).toBe('mdl_tauri')
  expect(store.uploadState.error).toBeNull()
})

it('forwards native webview drag payloads through the runtime helper', async () => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} })
  const callback = vi.fn()
  webviewDragDropMock.mockImplementation(async (handler: (event: unknown) => void) => {
    handler({ payload: { type: 'drop', paths: ['C:\\models\\part.step'] } })
    return webviewUnlistenMock
  })
  const { onCurrentWebviewDragDrop } = await import('../tauriRuntime')

  const unlisten = await onCurrentWebviewDragDrop(callback)

  expect(callback).toHaveBeenCalledWith({
    type: 'drop',
    paths: ['C:\\models\\part.step'],
  })
  expect(unlisten).toBe(webviewUnlistenMock)
})

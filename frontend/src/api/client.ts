import type {
  DeleteJobResponse,
  ExportSliceRequest,
  ExportSliceResponse,
  HealthResponse,
  SliceJobCreateRequest,
  SliceJobCreateResponse,
  SliceJobStatusResponse,
  UploadedModel,
} from '../types/slicer'
import { buildApiUrl } from '../utils/tauriRuntime'

export class ApiError extends Error {
  readonly status: number
  readonly detail: string
  readonly code?: string
  readonly overflowMm?: { x: number; y: number; z: number }

  constructor(
    status: number,
    detail: string,
    extra?: { code?: string; overflowMm?: { x: number; y: number; z: number } },
  ) {
    super(detail)
    this.name = 'ApiError'
    this.status = status
    this.detail = detail
    this.code = extra?.code
    this.overflowMm = extra?.overflowMm
  }
}

interface ParsedError {
  detail: string
  code?: string
  overflowMm?: { x: number; y: number; z: number }
}

function formatErrorObject(obj: unknown, fallback: string): ParsedError {
  if (typeof obj === 'string' && obj.trim()) {
    return { detail: obj }
  }
  if (obj && typeof obj === 'object') {
    const rec = obj as Record<string, unknown>
    if (rec.code === 'out_of_bounds' && rec.overflow_mm && typeof rec.overflow_mm === 'object') {
      const ov = rec.overflow_mm as Record<string, unknown>
      const ox = Number(ov.x) || 0
      const oy = Number(ov.y) || 0
      const oz = Number(ov.z) || 0
      const parts: string[] = []
      if (ox > 0) parts.push(`X +${ox.toFixed(2)} mm`)
      if (oy > 0) parts.push(`Y +${oy.toFixed(2)} mm`)
      if (oz > 0) parts.push(`Z +${oz.toFixed(2)} mm`)
      return {
        detail: parts.length > 0 ? `模型越界：${parts.join(', ')}` : '模型超出打印缸有效空间',
        code: 'out_of_bounds',
        overflowMm: { x: ox, y: oy, z: oz },
      }
    }
    if (typeof rec.detail === 'string' && rec.detail.trim()) {
      return { detail: rec.detail }
    }
    if (rec.detail && typeof rec.detail === 'object') {
      return formatErrorObject(rec.detail, fallback)
    }
    if (typeof rec.message === 'string' && rec.message.trim()) {
      return { detail: rec.message }
    }
    return { detail: JSON.stringify(obj) }
  }
  return { detail: fallback }
}

async function parseErrorDetail(response: Response): Promise<ParsedError> {
  const fallback = `请求失败 (${response.status} ${response.statusText || 'Error'})`
  try {
    const contentType = response.headers.get('content-type') || ''
    if (contentType.includes('application/json')) {
      const data = (await response.json()) as unknown
      return formatErrorObject(data, fallback)
    }
    const text = await response.text()
    return { detail: text.trim() || fallback }
  } catch {
    return { detail: fallback }
  }
}

async function fetchJson<T>(input: RequestInfo | URL, init?: RequestInit): Promise<T> {
  const url = typeof input === 'string' ? await buildApiUrl(input) : input
  const response = await fetch(url, init)
  if (!response.ok) {
    const parsed = await parseErrorDetail(response)
    throw new ApiError(response.status, parsed.detail, {
      code: parsed.code,
      overflowMm: parsed.overflowMm,
    })
  }
  return (await response.json()) as T
}

export async function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  return fetchJson<HealthResponse>('/api/health', { signal })
}

export interface UploadModelOptions {
  signal?: AbortSignal
  onUploadProgress?: (pct: number) => void
}

/**
 * Uploads .stl/.step/.stp via XMLHttpRequest to report real upload progress
 * up to 200 MB and support AbortSignal cancellation.
 */
export async function uploadModelFile(
  file: File,
  options: UploadModelOptions = {},
): Promise<UploadedModel> {
  const uploadUrl = await buildApiUrl('/api/models/upload')
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }

    const formData = new FormData()
    formData.append('file', file)

    const xhr = new XMLHttpRequest()
    xhr.open('POST', uploadUrl, true)

    const onAbort = () => {
      xhr.abort()
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && options.onUploadProgress) {
        const pct = Math.min(100, Math.round((event.loaded / event.total) * 100))
        options.onUploadProgress(pct)
      }
    }

    xhr.onload = () => {
      options.signal?.removeEventListener('abort', onAbort)
      const status = xhr.status
      let parsed: unknown = null
      try {
        parsed = JSON.parse(xhr.responseText) as unknown
      } catch {
        parsed = null
      }

      if (status >= 200 && status < 300 && parsed) {
        resolve(parsed as UploadedModel)
        return
      }

      if (status === 413) {
        reject(new ApiError(413, '文件体积超过 200 MB 上限，无法上传解析。'))
        return
      }

      const formatted = formatErrorObject(parsed, `模型上传解析失败 (HTTP ${status})`)
      reject(
        new ApiError(status, formatted.detail, {
          code: formatted.code,
          overflowMm: formatted.overflowMm,
        }),
      )
    }

    xhr.onerror = () => {
      options.signal?.removeEventListener('abort', onAbort)
      reject(new ApiError(0, '网络错误：无法连接到后端服务，请确认后端已启动。'))
    }

    xhr.onabort = () => {
      options.signal?.removeEventListener('abort', onAbort)
      reject(new DOMException('Aborted', 'AbortError'))
    }

    xhr.send(formData)
  })
}

export async function openModelByPath(
  filePath: string,
  signal?: AbortSignal,
): Promise<UploadedModel> {
  return fetchJson<UploadedModel>('/api/models/open', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file_path: filePath }),
    signal,
  })
}

export async function fetchModelGlbBuffer(
  url: string,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  const resolvedUrl = await buildApiUrl(url)
  const response = await fetch(resolvedUrl, { signal })
  if (!response.ok) {
    const parsed = await parseErrorDetail(response)
    throw new ApiError(response.status, parsed.detail)
  }
  return response.arrayBuffer()
}

export async function createSliceJob(
  payload: SliceJobCreateRequest,
  signal?: AbortSignal,
): Promise<SliceJobCreateResponse> {
  return fetchJson<SliceJobCreateResponse>('/api/slice/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  })
}

export async function fetchSliceJobStatus(
  jobId: string,
  signal?: AbortSignal,
): Promise<SliceJobStatusResponse> {
  return fetchJson<SliceJobStatusResponse>(`/api/slice/jobs/${encodeURIComponent(jobId)}`, {
    signal,
  })
}

export async function fetchSliceLayerBlob(
  jobId: string,
  layerIndex: number,
  signal?: AbortSignal,
): Promise<Blob> {
  const layerUrl = await buildApiUrl(
    `/api/slice/jobs/${encodeURIComponent(jobId)}/layers/${layerIndex}`,
  )
  const response = await fetch(layerUrl, { signal })
  if (!response.ok) {
    const parsed = await parseErrorDetail(response)
    throw new ApiError(response.status, parsed.detail)
  }
  return response.blob()
}

export async function deleteSliceJob(
  jobId: string,
  signal?: AbortSignal,
): Promise<DeleteJobResponse> {
  return fetchJson<DeleteJobResponse>(`/api/slice/jobs/${encodeURIComponent(jobId)}`, {
    method: 'DELETE',
    signal,
  })
}

export async function exportSliceJobToPath(
  jobId: string,
  payload: ExportSliceRequest,
  signal?: AbortSignal,
): Promise<ExportSliceResponse> {
  return fetchJson<ExportSliceResponse>(`/api/slice/jobs/${encodeURIComponent(jobId)}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  })
}

export async function downloadSliceJobZip(
  jobId: string,
  payload: ExportSliceRequest,
  signal?: AbortSignal,
): Promise<Blob> {
  const url = await buildApiUrl(`/api/slice/jobs/${encodeURIComponent(jobId)}/export`)
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, output_path: null }),
    signal,
  })
  if (!response.ok) {
    const parsed = await parseErrorDetail(response)
    throw new ApiError(response.status, parsed.detail)
  }
  return response.blob()
}

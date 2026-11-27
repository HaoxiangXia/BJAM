import type {
  DeleteJobResponse,
  HealthResponse,
  SliceJobCreateRequest,
  SliceJobCreateResponse,
  SliceJobStatusResponse,
  UploadedModel,
} from '../types/slicer'

export class ApiError extends Error {
  readonly status: number
  readonly detail: string

  constructor(status: number, detail: string) {
    super(detail)
    this.name = 'ApiError'
    this.status = status
    this.detail = detail
  }
}

async function parseErrorDetail(response: Response): Promise<string> {
  const fallback = `请求失败 (${response.status} ${response.statusText || 'Error'})`
  try {
    const contentType = response.headers.get('content-type') || ''
    if (contentType.includes('application/json')) {
      const data = (await response.json()) as { detail?: unknown; message?: unknown }
      if (typeof data.detail === 'string' && data.detail.trim()) return data.detail
      if (typeof data.message === 'string' && data.message.trim()) return data.message
      if (data.detail) return JSON.stringify(data.detail)
    }
    const text = await response.text()
    return text.trim() || fallback
  } catch {
    return fallback
  }
}

async function fetchJson<T>(input: RequestInfo | URL, init?: RequestInit): Promise<T> {
  const response = await fetch(input, init)
  if (!response.ok) {
    const detail = await parseErrorDetail(response)
    throw new ApiError(response.status, detail)
  }
  return (await response.json()) as T
}

export async function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  return fetchJson<HealthResponse>('/api/health', { signal })
}

export interface UploadModelOptions {
  linearDeflection?: number
  angularDeflection?: number
  onUploadProgress?: (pct: number) => void
}

/**
 * Uploads .stl/.step/.stp via XMLHttpRequest to expose real upload progress events
 * for CAD files up to 200 MB.
 */
export function uploadModelFile(
  file: File,
  options: UploadModelOptions = {},
): Promise<UploadedModel> {
  return new Promise((resolve, reject) => {
    const formData = new FormData()
    formData.append('file', file)
    if (options.linearDeflection !== undefined) {
      formData.append('linear_deflection', String(options.linearDeflection))
    }
    if (options.angularDeflection !== undefined) {
      formData.append('angular_deflection', String(options.angularDeflection))
    }

    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/api/models/upload', true)

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && options.onUploadProgress) {
        const pct = Math.min(100, Math.round((event.loaded / event.total) * 100))
        options.onUploadProgress(pct)
      }
    }

    xhr.onload = () => {
      const status = xhr.status
      let parsed: Record<string, unknown> | null = null
      try {
        parsed = JSON.parse(xhr.responseText) as Record<string, unknown>
      } catch {
        parsed = null
      }

      if (status >= 200 && status < 300 && parsed) {
        resolve(parsed as unknown as UploadedModel)
        return
      }

      if (status === 413) {
        reject(new ApiError(413, '文件体积超过 200 MB 上限，无法上传解析。'))
        return
      }

      const detail =
        (parsed && typeof parsed.detail === 'string' && parsed.detail) ||
        (parsed && typeof parsed.message === 'string' && parsed.message) ||
        `模型上传解析失败 (HTTP ${status})`
      reject(new ApiError(status, detail))
    }

    xhr.onerror = () => {
      reject(new ApiError(0, '网络错误：无法连接到后端服务，请确认后端已启动。'))
    }

    xhr.onabort = () => {
      reject(new ApiError(0, '上传已取消。'))
    }

    xhr.send(formData)
  })
}

export async function createSliceJob(
  payload: SliceJobCreateRequest,
): Promise<SliceJobCreateResponse> {
  return fetchJson<SliceJobCreateResponse>('/api/slice/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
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
  const response = await fetch(
    `/api/slice/jobs/${encodeURIComponent(jobId)}/layers/${layerIndex}`,
    { signal },
  )
  if (!response.ok) {
    const detail = await parseErrorDetail(response)
    throw new ApiError(response.status, detail)
  }
  return response.blob()
}

export async function deleteSliceJob(jobId: string): Promise<DeleteJobResponse> {
  return fetchJson<DeleteJobResponse>(`/api/slice/jobs/${encodeURIComponent(jobId)}`, {
    method: 'DELETE',
  })
}

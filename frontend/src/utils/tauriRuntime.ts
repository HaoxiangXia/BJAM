/**
 * Runtime helpers for the Tauri desktop shell.
 *
 * In a plain browser the frontend keeps using Vite's `/api` proxy (empty base
 * URL). In Tauri, the backend listens on an OS-assigned loopback port and the
 * Rust shell exposes it through the `get_backend_url` command.
 */

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

let backendUrlPromise: Promise<string> | null = null

export async function resolveApiBaseUrl(forceRefresh = false): Promise<string> {
  if (!isTauriRuntime()) {
    return ''
  }
  if (forceRefresh) {
    backendUrlPromise = null
  }
  if (!backendUrlPromise) {
    backendUrlPromise = (async () => {
      try {
        const { invoke } = await import('@tauri-apps/api/core')
        const rawUrl = await invoke<string>('get_backend_url')
        return rawUrl.replace(/\/+$/, '')
      } catch (error) {
        // Do not cache a failed startup probe: the next request may arrive
        // after the sidecar finished its handshake.
        backendUrlPromise = null
        throw error
      }
    })()
  }
  return backendUrlPromise
}

export async function buildApiUrl(pathOrUrl: string): Promise<string> {
  if (/^https?:\/\//i.test(pathOrUrl)) {
    return pathOrUrl
  }
  const baseUrl = await resolveApiBaseUrl()
  if (!baseUrl) {
    return pathOrUrl
  }
  return `${baseUrl}${pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`}`
}

export async function showCurrentWindow(): Promise<void> {
  if (!isTauriRuntime()) return
  const { getCurrentWindow } = await import('@tauri-apps/api/window')
  await getCurrentWindow().show()
}

export async function minimizeCurrentWindow(): Promise<void> {
  if (!isTauriRuntime()) return
  const { getCurrentWindow } = await import('@tauri-apps/api/window')
  await getCurrentWindow().minimize()
}

export async function toggleMaximizeCurrentWindow(): Promise<void> {
  if (!isTauriRuntime()) return
  const { getCurrentWindow } = await import('@tauri-apps/api/window')
  await getCurrentWindow().toggleMaximize()
}

export async function closeCurrentWindow(): Promise<void> {
  if (!isTauriRuntime()) return
  const { getCurrentWindow } = await import('@tauri-apps/api/window')
  await getCurrentWindow().close()
}

export async function isCurrentWindowMaximized(): Promise<boolean> {
  if (!isTauriRuntime()) return false
  const { getCurrentWindow } = await import('@tauri-apps/api/window')
  return getCurrentWindow().isMaximized()
}

export async function onCurrentWindowResized(
  callback: () => void,
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {}
  const { getCurrentWindow } = await import('@tauri-apps/api/window')
  return getCurrentWindow().onResized(() => callback())
}

export interface TauriDragDropPayload {
  type: 'enter' | 'over' | 'leave' | 'drop'
  paths?: string[]
}

export async function onCurrentWebviewDragDrop(
  callback: (payload: TauriDragDropPayload) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {}
  const { getCurrentWebview } = await import('@tauri-apps/api/webview')
  return getCurrentWebview().onDragDropEvent((event) => {
    callback(event.payload as TauriDragDropPayload)
  })
}

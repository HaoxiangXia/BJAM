import { isTauriRuntime } from './tauriRuntime'

type ProjectWindow = Window & {
  showSaveFilePicker?: (options: {
    suggestedName: string
    types: Array<{ description: string; accept: Record<string, string[]> }>
  }) => Promise<FileSystemFileHandle>
}

// A dialog path by itself cannot write a file. Use WebView2's writable file
// handle where supported, with ordinary browser download as the fallback.
export async function saveProjectJson(raw: string) {
  if (typeof document === 'undefined' || !document.createElement) return
  const host = window as ProjectWindow
  const filename = 'BJAM.bjam'
  if (isTauriRuntime() && host.showSaveFilePicker) {
    const file = await host.showSaveFilePicker({
      suggestedName: filename,
      types: [{ description: 'BJAM 工程', accept: { 'application/json': ['.bjam'] } }],
    })
    const writer = await file.createWritable()
    try {
      await writer.write(raw)
      await writer.close()
    } catch (error) {
      await writer.abort().catch(() => {})
      throw error
    }
    return
  }
  const url = URL.createObjectURL(new Blob([raw], { type: 'application/json' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  try {
    anchor.click()
  } finally {
    anchor.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}

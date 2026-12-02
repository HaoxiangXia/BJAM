import * as THREE from 'three'

export const LAYER_CACHE_BYTES = 512 * 1024 ** 2

export function imageBytes(image: { width: number; height: number }): number {
  return image.width * image.height * 4
}

export function createNearestSliceTexture(
  bitmap: ImageBitmap,
  maxTextureSize = Infinity,
  maxBytes = Infinity,
): THREE.Texture {
  let scale = Math.min(
    1,
    maxTextureSize / Math.max(bitmap.width, bitmap.height),
    Math.sqrt(maxBytes / imageBytes(bitmap)),
  )
  let source: ImageBitmap | HTMLCanvasElement = bitmap
  if (scale < 1) {
    scale = Math.min(scale, Math.sqrt(maxBytes / (2 * imageBytes(bitmap))))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.floor(bitmap.width * scale))
    canvas.height = Math.max(1, Math.floor(bitmap.height * scale))
    const context = canvas.getContext('2d')!
    context.imageSmoothingEnabled = false
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    source = canvas
  }
  const texture = new THREE.Texture(source)
  texture.minFilter = THREE.NearestFilter
  texture.magFilter = THREE.NearestFilter
  texture.generateMipmaps = false
  texture.flipY = false
  texture.needsUpdate = true
  return texture
}

export function textureBytes(texture: THREE.Texture | null, bitmap: ImageBitmap): number {
  if (!texture) return 0
  return imageBytes(texture.image) * (texture.image === bitmap ? 1 : 2)
}

export class SharedLayerLruCache {
  private readonly entries = new Map<number, ImageBitmap>()
  private bytes = 0
  private reservedBytes = 0

  constructor(readonly capacity = 30, readonly maxBytes = LAYER_CACHE_BYTES) {}

  get size(): number {
    return this.entries.size
  }

  availableEntries(bitmapBytes: number): number {
    return Math.max(0, Math.min(
      this.capacity - Number(this.reservedBytes > 0),
      Math.floor((this.maxBytes - this.reservedBytes) / bitmapBytes),
    ))
  }

  reserve(bytes: number): void {
    this.reservedBytes = bytes
    this.trim()
  }

  has(index: number): boolean {
    return this.entries.has(index)
  }

  take(index: number): ImageBitmap | undefined {
    const bitmap = this.entries.get(index)
    if (bitmap) {
      this.entries.delete(index)
      this.bytes -= imageBytes(bitmap)
    }
    return bitmap
  }

  set(index: number, bitmap: ImageBitmap): void {
    this.take(index)?.close()
    if (this.availableEntries(imageBytes(bitmap)) === 0) {
      bitmap.close()
      return
    }
    this.entries.set(index, bitmap)
    this.bytes += imageBytes(bitmap)
    this.trim()
  }

  private trim(): void {
    const maxEntries = this.capacity - Number(this.reservedBytes > 0)
    while (this.entries.size > maxEntries || this.bytes + this.reservedBytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.take(oldest)?.close()
    }
  }

  clear(): void {
    for (const bitmap of this.entries.values()) bitmap.close()
    this.entries.clear()
    this.bytes = 0
    this.reservedBytes = 0
  }
}

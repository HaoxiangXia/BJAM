import * as THREE from 'three'

export const LAYER_CACHE_BYTES = 512 * 1024 ** 2

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const CHUNK_IHDR = 0x49484452
const CHUNK_IDAT = 0x49444154
const CHUNK_IEND = 0x49454e44

export interface Packed1BitLayer {
  readonly kind: 'packed1bit'
  readonly width: number
  readonly height: number
  readonly stride: number
  readonly data: Uint8Array<ArrayBuffer>
  close(): void
}

export interface Packed1BitTextureMeta {
  readonly width: number
  readonly height: number
  readonly stride: number
}

export type LayerImage = ImageBitmap | Packed1BitLayer

export function isPacked1BitLayer(value: unknown): value is Packed1BitLayer {
  return Boolean(
    value &&
    typeof value === 'object' &&
    (value as { kind?: unknown }).kind === 'packed1bit',
  )
}

export function imageBytes(
  image: { width: number; height: number } | Packed1BitLayer,
): number {
  if (isPacked1BitLayer(image)) {
    return image.data.byteLength
  }
  return image.width * image.height * 4
}

/**
 * Decodes a standard 1-bit grayscale PNG (filter type 0 on every scanline) directly
 * into its inflated raw scanlines without expanding 1-bit pixels to 32-bit RGBA.
 * Returns null when the input is not a supported 1-bit filter-0 PNG or exceeds maxTextureSize,
 * allowing callers to fall back to createImageBitmap().
 */
export async function decode1BitPngPacked(
  buffer: ArrayBuffer,
  maxTextureSize = Infinity,
): Promise<Packed1BitLayer | null> {
  if (typeof DecompressionStream === 'undefined' || buffer.byteLength < 33) {
    return null
  }
  const bytes = new Uint8Array(buffer)
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return null
  }

  const view = new DataView(buffer)
  let width = 0
  let height = 0
  let hasIhdr = false
  const idatChunks: Uint8Array[] = []
  let offset = 8

  while (offset + 12 <= bytes.byteLength) {
    const length = view.getUint32(offset)
    const type = view.getUint32(offset + 4)
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd + 4 > bytes.byteLength) return null

    if (type === CHUNK_IHDR) {
      if (length !== 13) return null
      width = view.getUint32(dataStart)
      height = view.getUint32(dataStart + 4)
      const bitDepth = bytes[dataStart + 8]
      const colorType = bytes[dataStart + 9]
      const compression = bytes[dataStart + 10]
      const filter = bytes[dataStart + 11]
      const interlace = bytes[dataStart + 12]
      if (
        width <= 0 ||
        height <= 0 ||
        bitDepth !== 1 ||
        colorType !== 0 ||
        compression !== 0 ||
        filter !== 0 ||
        interlace !== 0
      ) {
        return null
      }
      hasIhdr = true
    } else if (type === CHUNK_IDAT) {
      if (length > 0) {
        idatChunks.push(bytes.subarray(dataStart, dataEnd))
      }
    } else if (type === CHUNK_IEND) {
      break
    }

    offset = dataEnd + 4
  }

  if (!hasIhdr || idatChunks.length === 0) return null

  const stride = 1 + Math.ceil(width / 8)
  if (stride > maxTextureSize || height > maxTextureSize) {
    return null
  }

  try {
    const idatBlob = new Blob(idatChunks as BlobPart[])
    const inflated = await new Response(
      idatBlob.stream().pipeThrough(new DecompressionStream('deflate')),
    ).arrayBuffer()
    const data = new Uint8Array(inflated)
    if (data.byteLength !== height * stride) {
      return null
    }
    for (let row = 0; row < height; row++) {
      if (data[row * stride] !== 0) {
        return null
      }
    }
    return {
      kind: 'packed1bit',
      width,
      height,
      stride,
      data,
      close() {},
    }
  } catch {
    return null
  }
}

export function createPacked1BitSliceTexture(layer: Packed1BitLayer): THREE.DataTexture {
  const texture = new THREE.DataTexture(
    layer.data,
    layer.stride,
    layer.height,
    THREE.RedFormat,
    THREE.UnsignedByteType,
  )
  texture.minFilter = THREE.NearestFilter
  texture.magFilter = THREE.NearestFilter
  texture.generateMipmaps = false
  texture.flipY = false
  texture.unpackAlignment = 1
  const meta: Packed1BitTextureMeta = {
    width: layer.width,
    height: layer.height,
    stride: layer.stride,
  }
  texture.userData.packed1Bit = meta
  texture.needsUpdate = true
  return texture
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

export function textureBytes(texture: THREE.Texture | null, image: LayerImage): number {
  if (!texture) return 0
  if (isPacked1BitLayer(image)) {
    return image.data.byteLength
  }
  return imageBytes(texture.image) * (texture.image === image ? 1 : 2)
}

export class SharedLayerLruCache {
  private readonly entries = new Map<number, LayerImage>()
  private bytes = 0
  private reservedBytes = 0

  constructor(readonly capacity = 30, readonly maxBytes = LAYER_CACHE_BYTES) {}

  get size(): number {
    return this.entries.size
  }

  availableEntries(entryBytes: number): number {
    return Math.max(0, Math.min(
      this.capacity - Number(this.reservedBytes > 0),
      Math.floor((this.maxBytes - this.reservedBytes) / entryBytes),
    ))
  }

  reserve(bytes: number): void {
    this.reservedBytes = bytes
    this.trim()
  }

  has(index: number): boolean {
    return this.entries.has(index)
  }

  take(index: number): LayerImage | undefined {
    const entry = this.entries.get(index)
    if (entry) {
      this.entries.delete(index)
      this.bytes -= imageBytes(entry)
    }
    return entry
  }

  set(index: number, entry: LayerImage): void {
    this.take(index)?.close()
    if (this.availableEntries(imageBytes(entry)) === 0) {
      entry.close()
      return
    }
    this.entries.set(index, entry)
    this.bytes += imageBytes(entry)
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
    for (const entry of this.entries.values()) entry.close()
    this.entries.clear()
    this.bytes = 0
    this.reservedBytes = 0
  }
}

import type { DisplayOptions } from '../types/slicer'

export const MIN_2D_ZOOM = 0.1 // 10%
export const MAX_2D_ZOOM = 40.0 // 4000%

export interface Slice2DDrawParams {
  drawX: number
  drawY: number
  drawW: number
  drawH: number
  scaleX: -1 | 1
  scaleY: -1 | 1
  translateX: number
  translateY: number
  invertPolarity: boolean
  imageSmoothingEnabled: boolean
}

/**
 * Pure computation of 2D canvas draw parameters for local 0-ms polarity inversion,
 * X/Y mirroring, and crisp nearest-neighbor rendering when zoom > 100%.
 */
export function compute2DDrawParams(params: {
  originX: number
  originY: number
  imageWidthPx: number
  imageHeightPx: number
  zoomScale: number
  display: Pick<DisplayOptions, 'polarity' | 'mirror_x' | 'mirror_y'>
}): Slice2DDrawParams {
  const drawW = params.imageWidthPx * params.zoomScale
  const drawH = params.imageHeightPx * params.zoomScale
  const scaleX: -1 | 1 = params.display.mirror_x ? -1 : 1
  const scaleY: -1 | 1 = params.display.mirror_y ? -1 : 1

  return {
    drawX: params.originX,
    drawY: params.originY,
    drawW,
    drawH,
    scaleX,
    scaleY,
    translateX: params.originX + (params.display.mirror_x ? drawW : 0),
    translateY: params.originY + (params.display.mirror_y ? drawH : 0),
    invertPolarity: params.display.polarity === 'black_jet',
    imageSmoothingEnabled: params.zoomScale <= 1.0,
  }
}

export function clamp2DZoom(scale: number, minScale = MIN_2D_ZOOM): number {
  const effectiveMin = Math.min(MIN_2D_ZOOM, minScale)
  return Math.max(effectiveMin, Math.min(MAX_2D_ZOOM, scale))
}

// Turn a pasted, dropped or picked picture into what goes to Claude: at most
// about 2000 px on its longest side and under the API's 5 MB, drawn on a canvas
// when it needs shrinking. Screenshots (PNG) and pictures with see-through parts
// stay PNG; photos go as JPEG. A picture already small enough goes as it is (a
// GIF keeps its animation). Rules and errors: src/shared/imageAttach.ts.

import { MAX_IMAGE_BYTES, MAX_SIDE, scaledSize, shrinkType, tooLargeError, unreadableError } from '../../shared/imageAttach'
import type { ImageAttachment } from '../../shared/types'

function dataUrlOf(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

const base64Of = (url: string) => url.slice(url.indexOf(',') + 1)
// base64 is 4 characters per 3 bytes.
const base64Size = (bytes: number) => Math.ceil(bytes / 3) * 4

function canvasBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality))
}

// Any pixel not fully opaque (sampled, so a 2000 px picture stays quick).
function hasTransparency(ctx: CanvasRenderingContext2D, width: number, height: number): boolean {
  const data = ctx.getImageData(0, 0, width, height).data
  const step = Math.max(1, Math.floor(data.length / 4 / 250_000)) * 4
  for (let i = 3; i < data.length; i += step) if (data[i] < 255) return true
  return false
}

export interface PreparedImage extends ImageAttachment {
  url: string // a data: URL for the thumbnail
  name: string
}

// Throws an Error with a plain-words message when the picture can't be used.
export async function prepareImage(file: Blob, mediaType: string, name = 'picture'): Promise<PreparedImage> {
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    throw new Error(unreadableError(name))
  }
  try {
    const fit = scaledSize(bitmap.width, bitmap.height, MAX_SIDE)
    // Small enough already: as it is.
    if (!fit.scaled && base64Size(file.size) <= MAX_IMAGE_BYTES) {
      const url = await dataUrlOf(file)
      return { mediaType, data: base64Of(url), url: `data:${mediaType};base64,${base64Of(url)}`, name }
    }
    let { width, height } = fit
    let alpha: boolean | undefined
    // Shrink, then if it's still too big: lower JPEG quality, then smaller again.
    for (let round = 0; round < 6; round++) {
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error(unreadableError(name))
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(bitmap, 0, 0, width, height)
      if (alpha === undefined) alpha = mediaType !== 'image/jpeg' && hasTransparency(ctx, width, height)
      const first = shrinkType(mediaType, alpha)
      const tries: [string, number | undefined][] = first === 'image/png' ? [['image/png', undefined]] : []
      if (!alpha) tries.push(['image/jpeg', 0.88], ['image/jpeg', 0.75])
      for (const [type, quality] of tries) {
        const blob = await canvasBlob(canvas, type, quality)
        if (!blob || base64Size(blob.size) > MAX_IMAGE_BYTES) continue
        const url = await dataUrlOf(blob)
        return { mediaType: type, data: base64Of(url), url: `data:${type};base64,${base64Of(url)}`, name }
      }
      width = Math.max(1, Math.round(width * 0.75))
      height = Math.max(1, Math.round(height * 0.75))
    }
    throw new Error(tooLargeError(name))
  } finally {
    bitmap.close?.()
  }
}

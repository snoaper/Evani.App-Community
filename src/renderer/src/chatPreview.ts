// Drawing a chat picture's small preview in the window (the main process keeps it: src/main/chatThumbsCore.ts), and
// the window's own memory of previews, so a thread opened again paints its tiles at once.
//
// The picture is decoded off the page's main thread (createImageBitmap) and drawn at most PREVIEW_LONG_SIDE on its
// longer side, as WebP. The original is never changed.

import { PREVIEW_LONG_SIDE, PREVIEW_MAX_BYTES } from '../../shared/chatPreview'

const KEEP = 600 // previews kept in memory (a few tens of KB each)
const previews = new Map<string, string>() // tile id -> preview address (data: or blob:)

export function knownPreview(id: string): string | undefined {
  const src = previews.get(id)
  if (src) {
    previews.delete(id)
    previews.set(id, src)
  }
  return src
}

export function keepPreview(id: string, src: string): void {
  previews.delete(id)
  previews.set(id, src)
  while (previews.size > KEEP) {
    const [oldId, old] = previews.entries().next().value!
    previews.delete(oldId)
    if (old.startsWith('blob:')) URL.revokeObjectURL(old)
  }
}

function dataBytes(src: string): Blob | null {
  const m = /^data:(image\/[a-z+.-]+);base64,(.*)$/i.exec(src)
  if (!m) return null
  const text = atob(m[2])
  const bytes = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i)
  return new Blob([bytes], { type: m[1] })
}

// A small WebP of the picture at `src` (a data address). Null: this window can't draw one (the full picture is shown).
export async function drawPreview(src: string): Promise<{ url: string; bytes: Uint8Array | null } | null> {
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') return null
  const blob = dataBytes(src)
  if (!blob) return null
  const bitmap = await createImageBitmap(blob)
  try {
    const scale = Math.min(1, PREVIEW_LONG_SIDE / Math.max(bitmap.width, bitmap.height))
    const w = Math.max(1, Math.round(bitmap.width * scale))
    const h = Math.max(1, Math.round(bitmap.height * scale))
    const canvas = new OffscreenCanvas(w, h)
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(bitmap, 0, 0, w, h)
    const out = await canvas.convertToBlob({ type: 'image/webp', quality: 0.85 })
    const bytes = out.type === 'image/webp' && out.size <= PREVIEW_MAX_BYTES ? new Uint8Array(await out.arrayBuffer()) : null
    return { url: URL.createObjectURL(out), bytes }
  } finally {
    bitmap.close()
  }
}

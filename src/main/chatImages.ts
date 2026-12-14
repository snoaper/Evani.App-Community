// Pictures in tool results (e.g. Chrome screenshots), kept in memory so the
// chat can show them as thumbnails. Only the newest few are kept, and very
// large ones not at all, so a long browser session can't fill memory. The chat
// items carry just an id; the window fetches the picture when it scrolls into
// view. Pure: no Electron, so tests can load it directly.

import type { ChatImage } from '../shared/types'

export const MAX_IMAGES = 40
export const MAX_IMAGE_BYTES = 6 * 1024 * 1024 // base64 characters of one picture
export const MAX_TOTAL_BYTES = 60 * 1024 * 1024 // base64 characters of all of them

const images = new Map<string, { mediaType: string; data: string }>() // oldest first
let total = 0

const kb = (base64Length: number) => Math.max(1, Math.round((base64Length * 3) / 4 / 1024))

function drop(id: string): void {
  const image = images.get(id)
  if (!image) return
  total -= image.data.length
  images.delete(id)
}

// Both chat engines keep the image bytes out of the visible text and saved chat history.
export function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((c: any) => (c?.type === 'text' ? c.text : c?.type === 'image' ? '[image]' : '')).join('\n')
  return ''
}

// The pictures in a tool result: API blocks ({type: 'image', source: {type:
// 'base64', media_type, data}}) or MCP ones ({type: 'image', data, mimeType}).
export function imageBlocks(content: unknown): { mediaType: string; data: string }[] {
  if (!Array.isArray(content)) return []
  const out: { mediaType: string; data: string }[] = []
  for (const b of content as any[]) {
    if (b?.type !== 'image') continue
    if (b.source?.type === 'base64' && typeof b.source.data === 'string') out.push({ mediaType: String(b.source.media_type || 'image/png'), data: b.source.data })
    else if (typeof b.data === 'string') out.push({ mediaType: String(b.mimeType || b.media_type || 'image/png'), data: b.data })
  }
  return out
}

// Keep a picture under `id` (the same id again replaces it) and describe it.
export function keepImage(id: string, mediaType: string, data: string): ChatImage {
  drop(id)
  // Only bitmap types (never SVG), only real base64.
  if (!/^image\/(png|jpe?g|gif|webp)$/.test(mediaType) || data.length > MAX_IMAGE_BYTES || !/^[A-Za-z0-9+/=\r\n]*$/.test(data)) {
    return { id, mediaType, kb: kb(data.length), tooLarge: true }
  }
  images.set(id, { mediaType, data })
  total += data.length
  while (images.size > MAX_IMAGES || total > MAX_TOTAL_BYTES) drop(images.keys().next().value!)
  return { id, mediaType, kb: kb(data.length) }
}

// Keep every picture in a tool result; ids are `${toolUseId}:${n}` so reloading
// history finds the same ones.
export function keepResultImages(toolUseId: string, content: unknown): ChatImage[] {
  return imageBlocks(content).map((img, n) => keepImage(`${toolUseId}:${n}`, img.mediaType, img.data))
}

// A picture as a data: URL, or null once it's no longer kept.
export function imageUrl(id: string): string | null {
  const image = images.get(id)
  return image ? `data:${image.mediaType};base64,${image.data}` : null
}

export function imageStats(): { count: number; bytes: number } {
  return { count: images.size, bytes: total }
}

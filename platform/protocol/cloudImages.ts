// Inline screenshot inputs only. No URL resolution, image execution or decompression.
// Header/container checks bound decoder dimensions before the provider sees data.
export const MAX_CLOUD_IMAGE_BYTES = 2 * 1024 * 1024
export const MAX_CLOUD_IMAGES = 8
export const MAX_CLOUD_REQUEST_BYTES = 4 * 1024 * 1024
export type CloudImage = { type: 'image'; source: { type: 'base64'; media_type: 'image/png' | 'image/jpeg' | 'image/webp'; data: string } }
export interface ImageBudget { bytes: number; count: number }
function invalid(): never { throw new Error('Invalid or unsupported cloud screenshot. Use bounded inline PNG, JPEG or WebP images.') }
function dimensions(width: number, height: number) {
  if (!width || !height || width > 4096 || height > 4096 || width * height > 16_000_000) invalid()
}
// Byte budgets belong to the caller: Cloud still enforces its own 2 MiB budget,
// while local artifact transport applies its separate read cap before inspection.
// This function only inspects the static raster container; it never decodes pixels.
export function inspectStaticRaster(b: Buffer, mime: string): void {
  if (mime === 'image/png') {
    if (b.length < 45 || !b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) invalid()
    let at = 8, header = false, pixels = false, ended = false
    while (at + 12 <= b.length) {
      const size = b.readUInt32BE(at), kind = b.toString('ascii', at + 4, at + 8)
      if (at + 12 + size > b.length || (!header && kind !== 'IHDR')) invalid()
      if (kind === 'IHDR') { if (header || size !== 13) invalid(); dimensions(b.readUInt32BE(at + 8), b.readUInt32BE(at + 12)); header = true }
      if (kind === 'acTL' || kind === 'fcTL' || kind === 'fdAT') invalid() // no animated PNG
      if (kind === 'IDAT') pixels = true
      at += size + 12
      if (kind === 'IEND') { if (size || at !== b.length) invalid(); ended = true; break }
    }
    if (!header || !pixels || !ended) invalid()
    return
  }
  if (mime === 'image/jpeg') {
    if (b.length < 16 || b.readUInt16BE(0) !== 0xffd8 || b.readUInt16BE(b.length - 2) !== 0xffd9) invalid()
    let at = 2, frame = false, scan = false, scans = 0
    while (at < b.length) {
      // Entropy data escapes literal FF bytes as FF00; restart markers belong
      // to this same scan. A real segment marker resumes container inspection.
      if (scan) {
        while (at < b.length) {
          if (b[at] !== 0xff) { at++; continue }
          const start = at
          while (b[at] === 0xff) at++
          const marker = b[at]
          if (marker === 0 || marker >= 0xd0 && marker <= 0xd7) { at++; continue }
          at = start; break
        }
      }
      if (b[at++] !== 0xff) invalid()
      while (b[at] === 0xff) at++
      const marker = b[at++]
      if (marker === 0xd9) { if (!frame || at !== b.length) invalid(); return }
      if (!marker || marker === 0xd8 || marker === 1 || marker >= 0xd0 && marker <= 0xd7 || at + 2 > b.length) invalid()
      // DNL can redefine height; DHP/EXP introduce hierarchical dimensions.
      // None belongs to the bounded baseline/progressive screenshot subset.
      if ([0xdc, 0xde, 0xdf].includes(marker)) invalid()
      const size = b.readUInt16BE(at)
      if (size < 2 || at + size > b.length) invalid()
      if ([0xc0, 0xc1, 0xc2].includes(marker)) {
        if (frame || size < 8 || size !== 8 + 3 * b[at + 7]) invalid()
        dimensions(b.readUInt16BE(at + 5), b.readUInt16BE(at + 3)); frame = true
      }
      else if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) invalid()
      scan = marker === 0xda
      if (scan && (!frame || ++scans > 128)) invalid()
      at += size
    }
    return invalid()
  }
  // WebP RIFF/container and VP8/VP8L dimension fields:
  // https://developers.google.com/speed/webp/docs/riff_container
  if (mime === 'image/webp') {
    if (b.length < 26 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WEBP' || b.readUInt32LE(4) + 8 !== b.length) invalid()
    let at = 12, pixels = false, canvas: [number, number] | undefined
    while (at + 8 <= b.length) {
      const kind = b.toString('ascii', at, at + 4), size = b.readUInt32LE(at + 4), start = at + 8
      if (start + size + (size & 1) > b.length || (size & 1) && b[start + size] !== 0) invalid()
      if (kind === 'ANIM' || kind === 'ANMF') invalid()
      if (kind === 'VP8X') { if (at !== 12 || pixels || canvas || size !== 10 || b[start] & 2) invalid(); canvas = [1 + b.readUIntLE(start + 4, 3), 1 + b.readUIntLE(start + 7, 3)]; dimensions(...canvas) }
      if (kind === 'VP8 ' || kind === 'VP8L') {
        if (pixels) invalid()
        let width: number, height: number
        if (kind === 'VP8 ') {
          if (size < 10 || b[start] & 1 || !b.subarray(start + 3, start + 6).equals(Buffer.from([0x9d, 0x01, 0x2a]))) invalid()
          width = b.readUInt16LE(start + 6) & 0x3fff; height = b.readUInt16LE(start + 8) & 0x3fff
        } else {
          if (size < 5 || b[start] !== 0x2f) invalid()
          const bits = b.readUInt32LE(start + 1); if (bits >>> 29) invalid()
          width = (bits & 0x3fff) + 1; height = ((bits >>> 14) & 0x3fff) + 1
        }
        dimensions(width, height)
        if (canvas && (canvas[0] !== width || canvas[1] !== height)) invalid()
        pixels = true
      }
      at = start + size + (size & 1)
    }
    if (!pixels || at !== b.length) invalid()
    return
  }
  invalid()
}
export function validateCloudImage(value: any, budget: ImageBudget): CloudImage {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !['type', 'source'].includes(k)) || value.type !== 'image') invalid()
  const s = value.source
  if (!s || typeof s !== 'object' || Array.isArray(s) || Object.keys(s).some(k => !['type', 'media_type', 'data'].includes(k)) || s.type !== 'base64' || !['image/png', 'image/jpeg', 'image/webp'].includes(s.media_type)) invalid()
  if (typeof s.data !== 'string' || !s.data.length || s.data.length > Math.ceil(MAX_CLOUD_IMAGE_BYTES / 3) * 4 || s.data.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(s.data)) invalid()
  const bytes = Buffer.from(s.data, 'base64')
  if (bytes.toString('base64') !== s.data || ++budget.count > MAX_CLOUD_IMAGES || (budget.bytes += bytes.length) > MAX_CLOUD_IMAGE_BYTES) invalid()
  inspectStaticRaster(bytes, s.media_type)
  return { type: 'image', source: { type: 'base64', media_type: s.media_type, data: s.data } }
}

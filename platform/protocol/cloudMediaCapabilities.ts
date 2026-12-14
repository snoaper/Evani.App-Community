// What each Evani Cloud model accepts at its provider (Together AI), with the
// source of every fact. Shared by the desktop (checks before anything is sent,
// helper-facing descriptions, the approval card's estimate) and the platform
// (re-checks, reservation, provider request). Defaults match the presets that
// were live before this manifest, so a request without options is unchanged.
import { createHash } from 'node:crypto'
import { inspectStaticRaster } from './cloudImages.ts'
import { refuse, MediaCapabilityError, type MediaRef } from './cloudMediaModels.ts'
export * from './cloudMediaModels.ts'
// ---- File checks (both sides run these on the real bytes) -----------------
export interface MediaFacts { mimeType: string; bytes: number; sha256: string; width?: number; height?: number; durationMs?: number }
const unreadable = (what: string): never => refuse(`${what} could not be read as a supported picture, video or audio file.`)
function imageSize(b: Buffer, mime: string): [number, number] {
  if (mime === 'image/png') return [b.readUInt32BE(16), b.readUInt32BE(20)]
  if (mime === 'image/webp') {
    const kind = b.toString('ascii', 12, 16)
    if (kind === 'VP8X') return [1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3)]
    if (kind === 'VP8L') { const bits = b.readUInt32LE(21); return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1] }
    return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff]
  }
  let at = 2
  while (at + 9 < b.length) {
    if (b[at] !== 0xff) break
    const marker = b[at + 1], size = b.readUInt16BE(at + 2)
    if (marker >= 0xc0 && marker <= 0xc2) return [b.readUInt16BE(at + 7), b.readUInt16BE(at + 5)]
    at += 2 + size
  }
  return unreadable('The picture')
}
function boxes(b: Buffer, start: number, end: number, visit: (type: string, body: number, end: number) => boolean | void) {
  let at = start, n = 0
  while (at + 8 <= end && n++ < 4096) {
    let size = b.readUInt32BE(at), header = 8
    const type = b.toString('ascii', at + 4, at + 8)
    if (size === 1) { if (at + 16 > end) return; size = Number(b.readBigUInt64BE(at + 8)); header = 16 } else if (size === 0) size = end - at
    if (size < header || at + size > end) return
    if (visit(type, at + header, at + size)) return
    at += size
  }
}
function mp4Duration(b: Buffer): number {
  if (b.length < 16 || b.toString('ascii', 4, 8) !== 'ftyp') return unreadable('The video')
  let ms = 0
  boxes(b, 0, b.length, (type, body, end) => {
    if (type !== 'moov') return
    boxes(b, body, end, (inner, at) => {
      if (inner !== 'mvhd') return
      const v1 = b[at] === 1, scale = b.readUInt32BE(at + (v1 ? 20 : 12)), duration = v1 ? Number(b.readBigUInt64BE(at + 24)) : b.readUInt32BE(at + 16)
      if (scale > 0) ms = Math.round(duration * 1000 / scale)
      return true
    })
    return true
  })
  return ms > 0 ? ms : unreadable('The video')
}
function wavDuration(b: Buffer): number {
  if (b.length < 44 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') return unreadable('The audio')
  let at = 12, byteRate = 0, data = 0, n = 0
  while (at + 8 <= b.length && n++ < 128) {
    const kind = b.toString('ascii', at, at + 4), size = b.readUInt32LE(at + 4)
    if (kind === 'fmt ' && size >= 16) byteRate = b.readUInt32LE(at + 16)
    if (kind === 'data') { data = Math.min(size, b.length - at - 8); break }
    at += 8 + size + (size & 1)
  }
  return byteRate > 0 && data > 0 ? Math.round(data * 1000 / byteRate) : unreadable('The audio')
}
function mp3Duration(b: Buffer): number {
  let at = 0
  if (b.toString('ascii', 0, 3) === 'ID3' && b.length > 10) at = 10 + ((b[6] & 0x7f) << 21 | (b[7] & 0x7f) << 14 | (b[8] & 0x7f) << 7 | (b[9] & 0x7f)) + (b[5] & 0x10 ? 10 : 0)
  while (at + 4 <= b.length && !(b[at] === 0xff && (b[at + 1] & 0xe0) === 0xe0)) { at++; if (at > 64 * 1024 + 4096) break }
  if (at + 4 > b.length) return unreadable('The audio')
  const h = b.readUInt32BE(at), version = (h >>> 19) & 3, layer = (h >>> 17) & 3, rateIndex = (h >>> 12) & 15, srIndex = (h >>> 10) & 3, mono = ((h >>> 6) & 3) === 3
  if (layer !== 1 || version === 1 || rateIndex === 0 || rateIndex === 15 || srIndex === 3) return unreadable('The audio')
  const mpeg1 = version === 3
  const kbps = (mpeg1 ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320] : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160])[rateIndex]
  const sampleRate = [44100, 48000, 32000][srIndex] / (mpeg1 ? 1 : version === 2 ? 2 : 4), samples = mpeg1 ? 1152 : 576
  const xing = at + 4 + (mpeg1 ? (mono ? 17 : 32) : (mono ? 9 : 17))
  const tag = b.toString('ascii', xing, xing + 4)
  if ((tag === 'Xing' || tag === 'Info') && b.length >= xing + 12 && (b.readUInt32BE(xing + 4) & 1)) return Math.round(b.readUInt32BE(xing + 8) * samples * 1000 / sampleRate)
  if (b.toString('ascii', at + 36, at + 40) === 'VBRI' && b.length >= at + 54) return Math.round(b.readUInt32BE(at + 50) * samples * 1000 / sampleRate)
  return Math.round((b.length - at) * 8 / kbps)
}
export function mimeFromBytes(b: Buffer): string | undefined {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WAVE') return 'audio/wav'
  if (b.length >= 12 && b.toString('ascii', 4, 8) === 'ftyp') return b.toString('ascii', 8, 10) === 'qt' ? 'video/quicktime' : 'video/mp4'
  if (b.length >= 3 && (b.toString('ascii', 0, 3) === 'ID3' || b[0] === 0xff && (b[1] & 0xe6) === 0xe2)) return 'audio/mpeg'
  return undefined
}
// Reads the real type, size and length from the bytes. Never decodes pixels.
export function inspectMediaBytes(b: Buffer): MediaFacts {
  const mimeType = mimeFromBytes(b)
  if (!mimeType) return unreadable('The file')
  const sha256 = createHash('sha256').update(b).digest('hex'), facts: MediaFacts = { mimeType, bytes: b.length, sha256 }
  try {
    if (mimeType.startsWith('image/')) { inspectStaticRaster(b, mimeType); const [width, height] = imageSize(b, mimeType); facts.width = width; facts.height = height }
    else facts.durationMs = mimeType === 'audio/wav' ? wavDuration(b) : mimeType === 'audio/mpeg' ? mp3Duration(b) : mp4Duration(b)
  } catch (e) { if (e instanceof MediaCapabilityError) throw e; return unreadable(mimeType.startsWith('image/') ? 'The picture' : mimeType.startsWith('video/') ? 'The video' : 'The audio') }
  return facts
}
export const refFromFacts = (f: MediaFacts): MediaRef => ({ sha256: f.sha256, mimeType: f.mimeType, bytes: f.bytes, ...(f.width !== undefined ? { width: f.width, height: f.height } : { durationMs: f.durationMs }) })
export const mediaUploadKey = (userId: string, sha256: string) => `cloud-media-input/${userId}/${sha256}`

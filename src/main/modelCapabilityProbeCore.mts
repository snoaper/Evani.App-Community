// Synthetic admission challenge shared by desktop and operator tools. No user
// image, secret or provider-specific model claim is part of the challenge.
import { createHash, randomInt } from 'node:crypto'
import { deflateSync } from 'node:zlib'

export const IMAGE_PROBE_VERSION = 'evani-color-order-v1' as const
const palette = [
  ['red', 255, 0, 0], ['green', 0, 160, 0], ['blue', 0, 0, 255], ['yellow', 255, 255, 0],
  ['orange', 255, 128, 0], ['purple', 128, 0, 128], ['black', 0, 0, 0], ['white', 255, 255, 255]
] as const
function crc32(bytes: Buffer): number {
  let value = 0xffffffff
  for (const byte of bytes) { value ^= byte; for (let n = 0; n < 8; n++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0) }
  return (value ^ 0xffffffff) >>> 0
}
function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type), data]), size = Buffer.alloc(4), crc = Buffer.alloc(4)
  size.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(body))
  return Buffer.concat([size, body, crc])
}
export function imageCapabilityChallenge(pick: (max: number) => number = randomInt) {
  const colors = [...palette]
  for (let i = colors.length - 1; i > 0; i--) { const j = pick(i + 1); if (!Number.isInteger(j) || j < 0 || j > i) throw Error('Invalid challenge randomness'); [colors[i], colors[j]] = [colors[j], colors[i]] }
  const selected = colors.slice(0, 6), width = 384, height = 64, raw = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const color = selected[Math.floor(x / 64)], at = y * (width * 3 + 1) + 1 + x * 3
    raw[at] = color[1]; raw[at + 1] = color[2]; raw[at + 2] = color[3]
  }
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
  return {
    png, expected: selected.map(c => c[0]), hash: createHash('sha256').update(png).digest('hex'),
    prompt: 'This image contains six adjacent solid-color panels. Read their colors from left to right. Reply only with a JSON array of six lowercase basic English color names, with no explanation.'
  }
}
export function imageCapabilityAnswer(text: string | null, expected: readonly string[]): boolean {
  if (!text || text.length > 400) return false
  try { const answer = JSON.parse(text.trim()); return Array.isArray(answer) && answer.length === expected.length && answer.every((v, i) => v === expected[i]) } catch { return false }
}
export function capabilityResponseHash(text: string): string { return createHash('sha256').update(text).digest('hex') }

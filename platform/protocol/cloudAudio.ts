import { createHash } from 'node:crypto'

export interface CloudAudioUsage { frames: number; sampleRate: number; bytes: number; sha256: string }
export const MAX_CLOUD_AUDIO_BYTES = 12 * 1024 * 1024
const invalid = (): never => { throw Error('The audio duration could not be verified.') }

// Duration comes from complete, uncompressed WAV frames, never prompt length,
// provider execution time, a URL suffix or a floating-point duration claim.
export function inspectCloudWav(bytes: Buffer): CloudAudioUsage {
  if (bytes.length < 44 || bytes.length > MAX_CLOUD_AUDIO_BYTES || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE' || bytes.readUInt32LE(4) + 8 !== bytes.length) invalid()
  let at = 12, chunks = 0, sampleRate = 0, blockAlign = 0, dataBytes = 0, dataSeen = false, factFrames: number | undefined
  while (at + 8 <= bytes.length) {
    if (++chunks > 128) invalid()
    const kind = bytes.toString('ascii', at, at + 4), size = bytes.readUInt32LE(at + 4), start = at + 8
    if (start + size + (size & 1) > bytes.length) invalid()
    if (kind === 'fmt ') {
      if (sampleRate || size < 16 || size > 40 || dataSeen) invalid()
      const format = bytes.readUInt16LE(start), channels = bytes.readUInt16LE(start + 2), bits = bytes.readUInt16LE(start + 14)
      sampleRate = bytes.readUInt32LE(start + 4); blockAlign = bytes.readUInt16LE(start + 12)
      if (![1, 3].includes(format) || channels < 1 || channels > 2 || sampleRate < 8000 || sampleRate > 192000 || !(format === 1 ? [8, 16, 24, 32] : [32, 64]).includes(bits) || blockAlign !== channels * bits / 8 || bytes.readUInt32LE(start + 8) !== sampleRate * blockAlign) invalid()
    } else if (kind === 'data') {
      if (!sampleRate || dataSeen || !size || size % blockAlign) invalid()
      dataSeen = true; dataBytes = size
    } else if (kind === 'fact') {
      if (factFrames !== undefined || size !== 4) invalid()
      factFrames = bytes.readUInt32LE(start)
    } else if (['wavl', 'slnt', 'ds64'].includes(kind) || kind === 'LIST' && size >= 4 && bytes.toString('ascii', start, start + 4) === 'wavl') invalid()
    at = start + size + (size & 1)
  }
  if (at !== bytes.length || !dataSeen || !sampleRate || !blockAlign || factFrames !== undefined && factFrames !== dataBytes / blockAlign) invalid()
  return { frames: dataBytes / blockAlign, sampleRate, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
}

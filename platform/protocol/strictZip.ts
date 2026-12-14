// The small, strict ZIP dialect the Evani server reads (ordinary files and folders, stored or
// deflated, one disk, no encryption, ZIP64, links, extra paths or appended data), in memory, never
// extracted. Shared by the Tabs gallery (tabZip.ts) and Evani.commons (commons.ts); each passes its
// own names and limits. Throws plain words on anything outside the dialect.
import { inflateRawSync } from 'node:zlib'

export interface ZipFile {
  path: string
  body: Buffer
}

export interface StrictZipLimits {
  maxZipBytes: number
  maxFiles: number
  maxTotalBytes: number
  maxFileBytes: number // the largest any one file may be
  fileLimit?: (rel: string) => number // a smaller limit for some files
  pathProblem: (rel: string, directory: boolean) => string | null
  words: string // what it is, for the messages ("tab", "Evani.commons package")
  overLimit?: string // the whole message for a file over its limit (the gallery keeps its own words)
}

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
export function crc32(body: Buffer): number {
  let c = 0xffffffff
  for (const b of body) c = CRC[(c ^ b) & 255] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function extrasOk(buf: Buffer): void {
  for (let p = 0; p < buf.length; ) {
    if (p + 4 > buf.length) throw new Error('Malformed ZIP metadata.')
    const type = buf.readUInt16LE(p)
    const n = buf.readUInt16LE(p + 2)
    p += 4
    if (![0x5455, 0x000a].includes(type) || p + n > buf.length || n > 64) throw new Error('Unsupported ZIP metadata (links and alternate paths are not allowed).')
    p += n
  }
}

export function readStrictZip(input: Buffer, o: StrictZipLimits): ZipFile[] {
  const maxEntries = o.maxFiles + 100
  if (input.length < 22 || input.length > o.maxZipBytes) throw new Error('The ZIP is empty or too big.')
  let end = input.length - 22
  while (end >= Math.max(0, input.length - 65557) && input.readUInt32LE(end) !== 0x06054b50) end--
  if (end < 0 || input.readUInt32LE(end) !== 0x06054b50 || end + 22 + input.readUInt16LE(end + 20) !== input.length) throw new Error('The ZIP’s end record is invalid.')
  const count = input.readUInt16LE(end + 10)
  const size = input.readUInt32LE(end + 12)
  const start = input.readUInt32LE(end + 16)
  if (input.readUInt16LE(end + 4) || input.readUInt16LE(end + 6) || input.readUInt16LE(end + 8) !== count || !count || count > maxEntries || start + size !== end) throw new Error('The ZIP directory is unsupported or too big.')
  const files: ZipFile[] = []
  const names = new Map<string, boolean>()
  let p = start
  let local = 0
  let total = 0
  const utf8 = new TextDecoder('utf-8', { fatal: true })
  for (let i = 0; i < count; i++) {
    if (p + 46 > end || input.readUInt32LE(p) !== 0x02014b50) throw new Error('A ZIP directory entry is invalid.')
    const made = input.readUInt16LE(p + 4) >>> 8
    const version = input.readUInt16LE(p + 6)
    const flags = input.readUInt16LE(p + 8)
    const method = input.readUInt16LE(p + 10)
    const crc = input.readUInt32LE(p + 16)
    const packed = input.readUInt32LE(p + 20)
    const expanded = input.readUInt32LE(p + 24)
    const n = input.readUInt16LE(p + 28)
    const x = input.readUInt16LE(p + 30)
    const comment = input.readUInt16LE(p + 32)
    const attrs = input.readUInt32LE(p + 38)
    const offset = input.readUInt32LE(p + 42)
    if (version > 20 || flags & ~0x080e || (flags & 6 && method !== 8) || ![0, 8].includes(method) || input.readUInt16LE(p + 34) || ![0, 3, 10].includes(made) || n > 200 || !n || p + 46 + n + x + comment > end) throw new Error('The ZIP uses an unsupported structure or compression.')
    const nameBytes = input.subarray(p + 46, p + 46 + n)
    const name = utf8.decode(nameBytes)
    const directory = name.endsWith('/')
    const rel = directory ? name.slice(0, -1) : name
    const why = o.pathProblem(rel, directory)
    if (why) throw new Error(why)
    const type = (attrs >>> 16) & 0xf000
    if (attrs & 0x400 || attrs & 0x8 || (type && type !== (directory ? 0x4000 : 0x8000)) || (!directory && attrs & 0x10)) throw new Error('ZIP links, devices and reparse points are not allowed.')
    const key = rel.toLowerCase()
    if (names.has(key)) throw new Error('The ZIP has duplicate or case-colliding paths.')
    for (const [prev, isDir] of names) if ((!isDir && key.startsWith(prev + '/')) || (!directory && prev.startsWith(key + '/'))) throw new Error('A ZIP file is also used as a folder.')
    names.set(key, directory)
    extrasOk(input.subarray(p + 46 + n, p + 46 + n + x))
    if (offset !== local || local + 30 > start || input.readUInt32LE(local) !== 0x04034b50) throw new Error('ZIP records overlap or are inconsistent.')
    const ln = input.readUInt16LE(local + 26)
    const lx = input.readUInt16LE(local + 28)
    const data = local + 30 + ln + lx
    if (input.readUInt16LE(local + 4) !== version || input.readUInt16LE(local + 6) !== flags || input.readUInt16LE(local + 8) !== method || ln !== n || !input.subarray(local + 30, local + 30 + ln).equals(nameBytes) || data + packed > start) throw new Error('A ZIP local header is inconsistent.')
    extrasOk(input.subarray(local + 30 + ln, data))
    const descriptor = !!(flags & 8)
    for (const [at, want] of [[14, crc], [18, packed], [22, expanded]]) {
      const got = input.readUInt32LE(local + at)
      if (descriptor ? got !== 0 && got !== want : got !== want) throw new Error('ZIP sizes or checksums are inconsistent.')
    }
    const fileMax = directory ? 0 : Math.min(o.maxFileBytes, o.fileLimit?.(rel) ?? o.maxFileBytes)
    if (expanded > fileMax || total + expanded > o.maxTotalBytes || (directory && (expanded || packed))) {
      if (directory) throw new Error('A ZIP folder entry has data.')
      throw new Error(o.overLimit ?? `The ${o.words}’s files are over the size limit (${Math.floor(fileMax / 1024 / 1024)} MB for ${rel}, ${Math.floor(o.maxTotalBytes / 1024 / 1024)} MB in all).`)
    }
    if (method === 0 && packed !== expanded) throw new Error('Stored ZIP sizes do not match.')
    const raw = input.subarray(data, data + packed)
    let body: Buffer
    if (method === 0) body = Buffer.from(raw)
    else {
      const inflated = inflateRawSync(raw, { maxOutputLength: Math.min(fileMax, o.maxTotalBytes - total) + 1, info: true }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } }
      body = inflated.buffer
      if (inflated.engine.bytesWritten !== packed) throw new Error('ZIP compression has trailing data.')
    }
    total += body.length
    if (body.length !== expanded || crc32(body) !== crc) throw new Error('A ZIP checksum or size does not match.')
    local = data + packed
    if (descriptor) {
      if (local + 12 > start) throw new Error('A ZIP data descriptor is missing.')
      if (input.readUInt32LE(local) === 0x08074b50) local += 4
      if (local + 12 > start || input.readUInt32LE(local) !== crc || input.readUInt32LE(local + 4) !== packed || input.readUInt32LE(local + 8) !== expanded) throw new Error('A ZIP data descriptor is invalid.')
      local += 12
    }
    if (!directory) files.push({ path: rel, body })
    p += 46 + n + x + comment
  }
  if (p !== end || local !== start) throw new Error('The ZIP has unaccounted records or data.')
  if (!files.length || files.length > o.maxFiles) throw new Error('The ZIP is empty or has too many files.')
  return files
}

// A plain stored ZIP of these files, in this order (the reader above takes it). For the app's
// uploads and the tests; no compression, so it stays byte-exact and simple.
export function writeStoredZip(files: readonly ZipFile[]): Buffer {
  const parts: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const f of files) {
    const name = Buffer.from(f.path, 'utf8')
    const crc = crc32(f.body)
    const head = Buffer.alloc(30)
    head.writeUInt32LE(0x04034b50, 0)
    head.writeUInt16LE(20, 4)
    head.writeUInt16LE(0x0800, 6) // UTF-8 names
    head.writeUInt16LE(0, 8)
    head.writeUInt32LE(0, 10) // time and date
    head.writeUInt32LE(crc, 14)
    head.writeUInt32LE(f.body.length, 18)
    head.writeUInt32LE(f.body.length, 22)
    head.writeUInt16LE(name.length, 26)
    head.writeUInt16LE(0, 28)
    parts.push(head, name, f.body)
    const c = Buffer.alloc(46)
    c.writeUInt32LE(0x02014b50, 0)
    c.writeUInt16LE(20, 4) // made by: MS-DOS, version 2.0
    c.writeUInt16LE(20, 6)
    c.writeUInt16LE(0x0800, 8)
    c.writeUInt16LE(0, 10)
    c.writeUInt32LE(0, 12)
    c.writeUInt32LE(crc, 16)
    c.writeUInt32LE(f.body.length, 20)
    c.writeUInt32LE(f.body.length, 24)
    c.writeUInt16LE(name.length, 28)
    c.writeUInt32LE(0, 38) // attributes
    c.writeUInt32LE(offset, 42)
    central.push(c, name)
    offset += 30 + name.length + f.body.length
  }
  const dir = Buffer.concat(central)
  const endRec = Buffer.alloc(22)
  endRec.writeUInt32LE(0x06054b50, 0)
  endRec.writeUInt16LE(files.length, 8)
  endRec.writeUInt16LE(files.length, 10)
  endRec.writeUInt32LE(dir.length, 12)
  endRec.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, dir, endRec])
}

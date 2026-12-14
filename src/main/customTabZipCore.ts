// A deliberately small ZIP dialect: ordinary files/directories, stored or deflated,
// single disk, no encryption/ZIP64/link metadata. No extraction to disk, shell or dependencies.
import { inflateRawSync } from 'node:zlib'
import { performance } from 'node:perf_hooks'
import { TextDecoder } from 'node:util'
import { apiSupported, lintTabPage, MANIFEST_FILE, MAX_TAB_BYTES, MAX_TAB_FILES, MAX_TAB_FILE_BYTES, tabPathProblem, validateManifest, type CustomTabManifest } from '../shared/customTabs'
import { servedMime } from './artifactServe'

export const MAX_ZIP_BYTES = MAX_TAB_BYTES + 1024 * 1024
export const MAX_ZIP_ENTRIES = MAX_TAB_FILES + 100 // includes empty directory records
const MAX_MANIFEST_BYTES = 64 * 1024
const MAX_ZIP_MS = 3000
export interface PackageFile { path: string; body: Buffer }
export interface TabPackage { manifest: CustomTabManifest; files: PackageFile[] }

// Never transport runtime state, grants, credentials or caches, even if disguised as JSON.
export function packagePathProblem(rel: string, directory = false): string | null {
  const why = tabPathProblem(rel)
  if (why) return why
  if (rel.normalize('NFC') !== rel || /[^\x20-\x7e]/.test(rel)) return 'ZIP paths must use unambiguous ASCII names.'
  for (const part of rel.split('/')) {
    if (part.length > 100 || part.trim() !== part || /[%#~]/.test(part) || /^clock\$(\.|$)/i.test(part)) return 'Ambiguous ZIP path.'
    if (/^(data|cache|caches|logs?|quarantine|node_modules|credentials?|secrets?|tokens?|sessions?|storage|runtime|state)(\.|$)/i.test(part) || /(^|[._-])(passwords?|credentials?|secrets?|tokens?|api[-_]?keys?|permissions|grants)([._-]|$)/i.test(part) || /^(custom-tabs-state)(\.|$)/i.test(part) || /\.(key|pem|pfx|p12|p8|db|sqlite|log)$/i.test(part) || /^id_(rsa|dsa|ecdsa|ed25519)(\.|$)/i.test(part)) return 'Private or runtime files cannot be shared.'
  }
  if (!directory && !servedMime(rel)) return 'This file type cannot be shared in a custom tab.'
  return null
}

const table = new Uint32Array(256).map((_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
export function zipCrc(body: Buffer): number {
  let c = 0xffffffff
  for (const byte of body) c = table[(c ^ byte) & 255] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function validateFiles(files: PackageFile[]): TabPackage {
  if (files.length > MAX_TAB_FILES || !files.length) throw new Error('Too many files, or an empty ZIP.')
  let total = 0
  const seen = new Set<string>()
  for (const f of files) {
    const why = packagePathProblem(f.path)
    if (why) throw new Error(why)
    const key = f.path.toLowerCase()
    if (seen.has(key)) throw new Error('Duplicate or case-colliding ZIP paths.')
    for (const prev of seen) if (prev.startsWith(key + '/') || key.startsWith(prev + '/')) throw new Error('A file is also used as a folder.')
    seen.add(key)
    total += f.body.length
    if (f.body.length > MAX_TAB_FILE_BYTES || total > MAX_TAB_BYTES) throw new Error('Expanded tab files exceed the size limit.')
    if (/\.html?$/i.test(f.path) && lintTabPage(f.body.toString('utf8')).length) throw new Error('A tab page uses scripts the custom-tab sandbox does not support. Ask Evani to fix the tab before sharing it.')
  }
  const manifestFile = files.find((f) => f.path === MANIFEST_FILE)
  if (!manifestFile || manifestFile.body.length > MAX_MANIFEST_BYTES) throw new Error('A small tab.json is required at the ZIP root.')
  const check = validateManifest(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestFile.body)))
  if (!check.ok) throw new Error(`Invalid tab manifest: ${check.errors.slice(0, 3).join('; ')}`)
  if (!apiSupported(check.manifest.apiVersion)) throw new Error('This tab needs a different version of Evani.App. It has not been installed.')
  for (const required of [check.manifest.entry, check.manifest.icon].filter((x): x is string => !!x)) {
    if (!files.some((f) => f.path === required)) throw new Error('The tab entry page or icon is missing.')
  }
  return { manifest: check.manifest, files }
}

function extras(buf: Buffer): void {
  for (let p = 0; p < buf.length;) {
    if (p + 4 > buf.length) throw new Error('Malformed ZIP metadata.')
    const type = buf.readUInt16LE(p), n = buf.readUInt16LE(p + 2)
    p += 4
    // Other fields can describe alternate paths, links, encryption or ZIP64 sizes.
    if (![0x5455, 0x000a].includes(type) || p + n > buf.length || n > 64) throw new Error('Unsupported ZIP metadata (links and alternate paths are not allowed).')
    p += n
  }
}

export function readTabZip(input: Buffer): TabPackage {
  if (input.length < 22 || input.length > MAX_ZIP_BYTES) throw new Error('ZIP is empty or exceeds the compressed size limit.')
  const until = performance.now() + MAX_ZIP_MS
  const budget = () => { if (performance.now() > until) throw new Error('ZIP validation took too long.') }
  // The EOCD must end exactly at EOF; no appended payload, multi-disk or ZIP64.
  let end = input.length - 22
  while (end >= Math.max(0, input.length - 65557) && input.readUInt32LE(end) !== 0x06054b50) end--
  if (end < 0 || input.readUInt32LE(end) !== 0x06054b50 || end + 22 + input.readUInt16LE(end + 20) !== input.length) throw new Error('Invalid ZIP end record.')
  const count = input.readUInt16LE(end + 10), size = input.readUInt32LE(end + 12), start = input.readUInt32LE(end + 16)
  if (input.readUInt16LE(end + 4) || input.readUInt16LE(end + 6) || input.readUInt16LE(end + 8) !== count || !count || count > MAX_ZIP_ENTRIES || start + size !== end) throw new Error('Unsupported or oversized ZIP directory.')
  const files: PackageFile[] = [], names = new Map<string, boolean>(), spellings = new Map<string, string>()
  let p = start, local = 0, declared = 0, actual = 0, compressed = 0
  const utf8 = new TextDecoder('utf-8', { fatal: true })
  for (let i = 0; i < count; i++) {
    budget()
    if (p + 46 > end || input.readUInt32LE(p) !== 0x02014b50) throw new Error('Invalid ZIP directory entry.')
    const made = input.readUInt16LE(p + 4) >>> 8, version = input.readUInt16LE(p + 6), flags = input.readUInt16LE(p + 8), method = input.readUInt16LE(p + 10)
    const crc = input.readUInt32LE(p + 16), packed = input.readUInt32LE(p + 20), expanded = input.readUInt32LE(p + 24)
    const n = input.readUInt16LE(p + 28), x = input.readUInt16LE(p + 30), comment = input.readUInt16LE(p + 32), attrs = input.readUInt32LE(p + 38), offset = input.readUInt32LE(p + 42)
    if (version > 20 || (flags & ~0x080e) || (flags & 6 && method !== 8) || ![0, 8].includes(method) || input.readUInt16LE(p + 34) || ![0, 3, 10].includes(made) || n > 200 || !n || p + 46 + n + x + comment > end) throw new Error('Unsupported ZIP structure or compression.')
    const nameBytes = input.subarray(p + 46, p + 46 + n)
    const name = utf8.decode(nameBytes), directory = name.endsWith('/'), rel = directory ? name.slice(0, -1) : name
    const why = packagePathProblem(rel, directory)
    if (why || /[^\x20-\x7e]/.test(rel) || rel.split('/').some((s) => s.length > 100 || s.trim() !== s || /[%#]/.test(s))) throw new Error(why ?? 'Ambiguous ZIP path.')
    const type = (attrs >>> 16) & 0xf000
    if ((attrs & 0x400) || (attrs & 0x8) || (type && type !== (directory ? 0x4000 : 0x8000)) || (!directory && (attrs & 0x10))) throw new Error('ZIP links, devices and reparse points are not allowed.')
    const key = rel.toLowerCase()
    const parts = rel.split('/')
    for (let j = 1; j <= parts.length; j++) {
      const prefix = parts.slice(0, j).join('/'), lower = prefix.toLowerCase(), previous = spellings.get(lower)
      if (previous && previous !== prefix) throw new Error('Case-colliding ZIP paths.')
      spellings.set(lower, prefix)
    }
    if (names.has(key)) throw new Error('Duplicate or case-colliding ZIP paths.')
    for (const [prev, isDir] of names) if ((!isDir && key.startsWith(prev + '/')) || (!directory && prev.startsWith(key + '/'))) throw new Error('A ZIP file is also used as a folder.')
    names.set(key, directory)
    extras(input.subarray(p + 46 + n, p + 46 + n + x))
    if (offset !== local || local + 30 > start || input.readUInt32LE(local) !== 0x04034b50) throw new Error('ZIP records overlap or are inconsistent.')
    const ln = input.readUInt16LE(local + 26), lx = input.readUInt16LE(local + 28), data = local + 30 + ln + lx
    if (input.readUInt16LE(local + 4) !== version || input.readUInt16LE(local + 6) !== flags || input.readUInt16LE(local + 8) !== method || ln !== n || !input.subarray(local + 30, local + 30 + ln).equals(nameBytes) || data + packed > start) throw new Error('Inconsistent ZIP local header.')
    extras(input.subarray(local + 30 + ln, data))
    const descriptor = !!(flags & 8)
    for (const [at, want] of [[14, crc], [18, packed], [22, expanded]]) {
      const got = input.readUInt32LE(local + at)
      if (descriptor ? got !== 0 && got !== want : got !== want) throw new Error('Inconsistent ZIP sizes or checksum.')
    }
    declared += expanded; compressed += packed
    if (expanded > MAX_TAB_FILE_BYTES || declared > MAX_TAB_BYTES || compressed > MAX_ZIP_BYTES || (directory && (expanded || packed))) throw new Error('ZIP expanded size limit exceeded.')
    if (method === 0 && packed !== expanded) throw new Error('Stored ZIP sizes do not match.')
    const raw = input.subarray(data, data + packed)
    let body: Buffer
    if (method === 0) body = Buffer.from(raw)
    else {
      // Node returns {buffer, engine} with info:true; older @types/node omits this overload.
      const inflated = inflateRawSync(raw, { maxOutputLength: Math.min(MAX_TAB_FILE_BYTES, MAX_TAB_BYTES - actual) + 1, info: true }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } }
      body = inflated.buffer
      if (inflated.engine.bytesWritten !== packed) throw new Error('ZIP compression has trailing data.')
    }
    actual += body.length
    if (body.length !== expanded || body.length > MAX_TAB_FILE_BYTES || actual > MAX_TAB_BYTES || zipCrc(body) !== crc) throw new Error('ZIP checksum or expanded size does not match.')
    local = data + packed
    if (descriptor) {
      if (local + 12 > start) throw new Error('Missing ZIP data descriptor.')
      if (input.readUInt32LE(local) === 0x08074b50) local += 4
      if (local + 12 > start || input.readUInt32LE(local) !== crc || input.readUInt32LE(local + 4) !== packed || input.readUInt32LE(local + 8) !== expanded) throw new Error('Invalid ZIP data descriptor.')
      local += 12
    }
    if (!directory) files.push({ path: rel, body })
    p += 46 + n + x + comment
  }
  budget()
  if (p !== end || local !== start) throw new Error('Unaccounted ZIP records or data.')
  return validateFiles(files)
}

// Stored ZIPs export predictably with CRCs and no platform metadata or private state.
export function writeTabZip(files: PackageFile[]): Buffer {
  validateFiles(files)
  const locals: Buffer[] = [], central: Buffer[] = []
  let offset = 0
  for (const file of files) {
    const name = Buffer.from(file.path), crc = zipCrc(file.body)
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x800, 6); h.writeUInt32LE(crc, 14); h.writeUInt32LE(file.body.length, 18); h.writeUInt32LE(file.body.length, 22); h.writeUInt16LE(name.length, 26)
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x800, 8); c.writeUInt32LE(crc, 16); c.writeUInt32LE(file.body.length, 20); c.writeUInt32LE(file.body.length, 24); c.writeUInt16LE(name.length, 28); c.writeUInt32LE(offset, 42)
    locals.push(h, name, file.body); central.push(c, name); offset += h.length + name.length + file.body.length
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16)
  const out = Buffer.concat([...locals, directory, end])
  if (out.length > MAX_ZIP_BYTES) throw new Error('ZIP exceeds the compressed size limit.')
  readTabZip(out) // guarantee that an exported archive meets the recipient's portable format
  return out
}

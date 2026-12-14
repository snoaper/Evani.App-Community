// Getting E.Mesh's own files onto a PC that has none (the Evani Bible's TOOL-47; the plain part: src/shared/emeshSource.ts).
// Only on the owner's Install click, only into E.Mesh's own default folder, and only the one version pinned when Evani.App was
// built (src/shared/emeshSourcePin.ts):
//
//   1. download GitHub's archive of the pinned commit from https://codeload.github.com/... (that host only, no redirects
//      followed, size-capped, a time limit; no git, no credentials, nothing from this PC's settings or the page);
//   2. read the archive in memory (readZip): only stored or deflated plain files and folders, every name a safe relative path
//      (no drive, no "..", no backslash, no device name, no stream, no link, no duplicate), counts, sizes and the
//      compression ratio capped, each file's CRC checked; nothing is written yet;
//   3. check it is exactly the pinned version: the tree hash of every file's path, size and SHA-256 (treeHashOf) and the file
//      count must equal the pin, or none of it is used ("bad-download");
//   4. write it into a NEW folder of Evani.App's own beside E.Mesh's folder (<folder>.download-<random>), every file new;
//   5. move it into place with one rename, only if E.Mesh's folder is still missing or empty; never over anything;
//   6. remove the download folder, whatever happened, without following any link or junction in it (SAFE-48).
//
// On only for a whole pin written and re-proven by scripts/emesh-tab-vendor.mjs (src/shared/emeshSource.ts downloadOn): with the
// "none" pin fetchEmesh refuses before anything else, and the service plans no download (emeshService.ts fetchReady). fetchPinned
// is reached only from fetchEmesh past that check, only from the service's fetch dependency on the owner's consenting Install
// click (emeshServiceCore.ts), and from its tests (tests/emeshFetch.test.mjs proves no other code reaches it).
//
// Nothing from the download is run here: E.Mesh's own `emesh.cmd ctl install` runs afterwards, as for any E.Mesh folder
// (emeshServiceCore.ts). Electron-free: tests/emeshFetch.test.mjs runs it with archives it builds itself (never the internet).

import crypto from 'node:crypto'
import fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import zlib from 'node:zlib'
import { ARCHIVE_HOST, EMESH_REQUIRED_FILES, archiveUrl, downloadOn, pinReady, type FetchReason, type SourcePin } from '../shared/emeshSource'

export const ARCHIVE_MAX = 64 * 1024 * 1024 // the download, at most
export const UNPACKED_MAX = 256 * 1024 * 1024 // all files together, unpacked
export const FILE_MAX = 64 * 1024 * 1024 // one file, unpacked
export const ENTRIES_MAX = 20_000 // files and folders in the archive
export const FILES_MAX = 5000
export const RATIO_MAX = 200 // unpacked : packed, for a file over RATIO_FROM bytes (a zip bomb)
const RATIO_FROM = 1024 * 1024
export const REL_MAX = 200 // a file's path inside E.Mesh's folder, in characters
const PART_MAX = 120
const DEPTH_MAX = 24
export const DOWNLOAD_TIMEOUT_MS = 10 * 60_000
export const IDLE_TIMEOUT_MS = 60_000

export type Fail = { ok: false; reason: FetchReason; detail?: string }

// ---- The archive ----

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()
export function crc32(buf: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

const DEVICE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(?:\..*)?$/i

/** Why an archive name can't be a path inside E.Mesh's folder (null: it can). `dir`: a folder entry (its name ends in "/"). */
export function entryNameProblem(name: string): string | null {
  if (!name) return 'an empty name'
  if (name.includes('\\')) return 'a backslash in a name'
  if (name.startsWith('/')) return 'an absolute path'
  if (/[\u0000-\u001f\u007f]/.test(name)) return 'a control character in a name'
  if (/[<>:"|?*]/.test(name)) return 'a character Windows can’t take (< > : " | ? *) in a name'
  const body = name.endsWith('/') ? name.slice(0, -1) : name
  const parts = body.split('/')
  if (parts.length > DEPTH_MAX) return 'folders nested too deep'
  for (const p of parts) {
    if (!p) return 'an empty part in a path'
    if (p === '.' || p === '..') return 'a "." or ".." in a path'
    if (/[. ]$/.test(p)) return 'a name ending in a dot or space'
    if (DEVICE.test(p)) return 'a Windows device name'
    if (p.length > PART_MAX) return 'a name too long'
    if (p.toLowerCase() === '.git') return 'a .git folder'
  }
  return null
}

export interface ZipEntry {
  name: string
  dir: boolean
  method: number
  crc: number
  csize: number
  usize: number
  dataStart: number
}

/** The archive's table of contents, checked (no data unpacked yet). */
export function readZip(buf: Buffer): { ok: true; entries: ZipEntry[]; comment: string } | Fail {
  const bad = (detail: string): Fail => ({ ok: false, reason: 'bad-download', detail })
  if (buf.length < 22) return bad('not an archive')
  // The end record: within the last 22 + 65535 bytes.
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return bad('not an archive')
  const disk = buf.readUInt16LE(eocd + 4)
  const cdDisk = buf.readUInt16LE(eocd + 6)
  const onDisk = buf.readUInt16LE(eocd + 8)
  const total = buf.readUInt16LE(eocd + 10)
  const cdSize = buf.readUInt32LE(eocd + 12)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  const commentLen = buf.readUInt16LE(eocd + 20)
  if (disk !== 0 || cdDisk !== 0 || onDisk !== total) return bad('a split archive')
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) return bad('a ZIP64 archive')
  if (total > ENTRIES_MAX) return bad('too many entries')
  if (eocd + 22 + commentLen !== buf.length) return bad('bytes after the archive')
  if (cdOffset + cdSize !== eocd) return bad('a table of contents in the wrong place')
  const comment = buf.subarray(eocd + 22, eocd + 22 + commentLen).toString('latin1')
  const utf8 = new TextDecoder('utf-8', { fatal: true })
  const entries: ZipEntry[] = []
  const seen = new Set<string>()
  const ranges: [number, number][] = []
  let at = cdOffset
  for (let i = 0; i < total; i++) {
    if (at + 46 > eocd || buf.readUInt32LE(at) !== 0x02014b50) return bad('a broken table of contents')
    const madeBy = buf.readUInt16LE(at + 4)
    const flags = buf.readUInt16LE(at + 8)
    const method = buf.readUInt16LE(at + 10)
    const crc = buf.readUInt32LE(at + 16)
    const csize = buf.readUInt32LE(at + 20)
    const usize = buf.readUInt32LE(at + 24)
    const nameLen = buf.readUInt16LE(at + 28)
    const extraLen = buf.readUInt16LE(at + 30)
    const cmtLen = buf.readUInt16LE(at + 32)
    const diskStart = buf.readUInt16LE(at + 34)
    const ext = buf.readUInt32LE(at + 38)
    const local = buf.readUInt32LE(at + 42)
    const end = at + 46 + nameLen + extraLen + cmtLen
    if (end > eocd) return bad('a broken table of contents')
    const nameBytes = buf.subarray(at + 46, at + 46 + nameLen)
    at = end
    if (flags & 0x1 || flags & 0x40) return bad('an encrypted entry')
    if (diskStart !== 0) return bad('a split archive')
    if (csize === 0xffffffff || usize === 0xffffffff || local === 0xffffffff) return bad('a ZIP64 entry')
    let name: string
    try {
      name = utf8.decode(nameBytes)
    } catch {
      return bad('a name that isn’t text')
    }
    const problem = entryNameProblem(name)
    if (problem) return bad(problem)
    // What kind of entry: a folder or a plain file only (a link, device or anything else is refused).
    const host = madeBy >>> 8
    const mode = host === 3 ? ext >>> 16 : 0
    const type = mode & 0o170000
    const dirName = name.endsWith('/')
    const dosDir = host === 0 && (ext & 0x10) !== 0
    if (type !== 0 && type !== 0o100000 && type !== 0o040000) return bad(type === 0o120000 ? 'a link' : 'a special file')
    const dir = dirName || type === 0o040000 || dosDir
    if (dir !== dirName) return bad('a folder whose name doesn’t end in /')
    if (dir && (usize !== 0 || csize > 2)) return bad('a folder with data')
    if (method !== 0 && method !== 8) return bad('an unknown compression')
    if (method === 0 && csize !== usize) return bad('a stored file of the wrong size')
    if (!dir && usize > FILE_MAX) return bad('a file too large')
    if (!dir && usize > RATIO_FROM && usize / Math.max(1, csize) > RATIO_MAX) return bad('a file packed too tightly (a zip bomb)')
    const key = name.normalize('NFC').toLowerCase().replace(/\/$/, '')
    if (seen.has(key)) return bad('two entries with the same name')
    seen.add(key)
    // Its local header: the same name; its data inside the archive, before the table of contents.
    if (local + 30 > cdOffset || buf.readUInt32LE(local) !== 0x04034b50) return bad('a broken entry')
    const lNameLen = buf.readUInt16LE(local + 26)
    const lExtraLen = buf.readUInt16LE(local + 28)
    const dataStart = local + 30 + lNameLen + lExtraLen
    if (lNameLen !== nameLen || !buf.subarray(local + 30, local + 30 + lNameLen).equals(nameBytes)) return bad('an entry whose two names differ')
    if (dataStart + csize > cdOffset) return bad('an entry past its archive')
    ranges.push([local, dataStart + csize])
    entries.push({ name, dir, method, crc, csize, usize, dataStart })
  }
  // No two entries share bytes (an overlapping-entries zip bomb).
  ranges.sort((a, b) => a[0] - b[0])
  for (let i = 1; i < ranges.length; i++) if (ranges[i][0] < ranges[i - 1][1]) return bad('entries that overlap')
  return { ok: true, entries, comment }
}

export interface TreeFile {
  rel: string // inside E.Mesh's folder, with "/"
  body: Buffer
}

/**
 * Every file of the archive, unpacked in memory and checked (CRC, sizes, caps), under its one top folder (GitHub's
 * "<repo>-<commit>/"), which is taken off. Folders are only implied by their files.
 */
export function unpack(buf: Buffer): { ok: true; files: TreeFile[]; top: string; comment: string } | Fail {
  const z = readZip(buf)
  if (!z.ok) return z
  const bad = (detail: string): Fail => ({ ok: false, reason: 'bad-download', detail })
  const tops = new Set(z.entries.map((e) => e.name.split('/')[0]))
  if (tops.size !== 1) return bad('not one top folder')
  const top = [...tops][0]
  const files: TreeFile[] = []
  let total = 0
  for (const e of z.entries) {
    const rel = e.name.slice(top.length + 1)
    if (e.dir) continue
    if (!e.name.startsWith(`${top}/`) || !rel) return bad('a file beside the top folder')
    if (rel.length > REL_MAX) return bad('a path too long') // the review's M5: checked, not only declared
    if (files.length >= FILES_MAX) return bad('too many files')
    total += e.usize
    if (total > UNPACKED_MAX) return bad('too large unpacked')
    const raw = buf.subarray(e.dataStart, e.dataStart + e.csize)
    let body: Buffer
    try {
      body = e.method === 0 ? Buffer.from(raw) : e.usize === 0 ? zlib.inflateRawSync(raw, { maxOutputLength: 1 }) : zlib.inflateRawSync(raw, { maxOutputLength: e.usize })
    } catch {
      return bad('a file that doesn’t unpack to its size')
    }
    if (body.length !== e.usize) return bad('a file that doesn’t unpack to its size')
    if (crc32(body) !== e.crc) return bad('a file whose check sum is wrong')
    files.push({ rel, body })
  }
  if (!files.length) return bad('no files')
  return { ok: true, files, top, comment: z.comment }
}

const sha256 = (b: Buffer | string): string => crypto.createHash('sha256').update(b).digest('hex')

/**
 * The tree hash the pin records: the SHA-256 of "emesh-tree/1\n" then, for every file in byte order of its path,
 * "<path>\n<size>\n<SHA-256 of its bytes>\n". Paths, sizes and every byte count; nothing else (dates, modes, order) does.
 */
export function treeHashOf(files: readonly TreeFile[]): { tree: string; files: number; bytes: number } {
  const rows = files
    .map((f) => ({ key: Buffer.from(f.rel, 'utf8'), rel: f.rel, size: f.body.length, hash: sha256(f.body) }))
    .sort((a, b) => Buffer.compare(a.key, b.key))
  const text = `emesh-tree/1\n${rows.map((r) => `${r.rel}\n${r.size}\n${r.hash}\n`).join('')}`
  return { tree: sha256(text), files: rows.length, bytes: rows.reduce((n, r) => n + r.size, 0) }
}

/** The archive checked against the pin: exactly the pinned files, or nothing ("bad-download"). */
export function checkAgainstPin(buf: Buffer, pin: SourcePin): { ok: true; files: TreeFile[] } | Fail {
  const u = unpack(buf)
  if (!u.ok) return u
  // GitHub's archive says the commit it was made from (git archive's comment); when it says one, it must be the pinned one.
  const said = u.comment.trim()
  if (/^[0-9a-f]{40}$/.test(said) && said !== pin.commit) return { ok: false, reason: 'bad-download', detail: 'another commit' }
  const t = treeHashOf(u.files)
  if (t.tree !== pin.tree || t.files !== pin.files || t.bytes !== pin.bytes) return { ok: false, reason: 'bad-download', detail: 'not the pinned files' }
  const rels = new Set(u.files.map((f) => f.rel))
  if (!EMESH_REQUIRED_FILES.every((r) => rels.has(r))) return { ok: false, reason: 'bad-download', detail: 'not E.Mesh' }
  return { ok: true, files: u.files }
}

// ---- The download ----

export interface TransportAnswer {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: AsyncIterable<Buffer | Uint8Array>
}
/** One GET, no redirects followed (tests give their own; the real one: httpsGet). */
export type Transport = (url: URL, o: { signal: AbortSignal; idleMs: number }) => Promise<TransportAnswer>

/** Node's own https GET: system certificates, no proxy, no redirect followed, no cookies or credentials sent. */
export const httpsGet: Transport = (url, o) =>
  new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'Evani.App (E.Mesh install)', Accept: 'application/zip' }, signal: o.signal, timeout: o.idleMs }, (res) => {
      resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res })
    })
    req.on('timeout', () => req.destroy(Object.assign(new Error('idle'), { code: 'ETIMEDOUT' })))
    req.on('error', reject)
  })

const OFFLINE_CODES = /^(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ENETDOWN|ECONNABORTED|EPIPE|UND_ERR_.*|CERT_.*|ERR_TLS_.*|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_.*|ERR_SSL_.*)$/

/**
 * The archive's bytes from `url`, which must be https on GitHub's archive host (anything else is refused before any
 * connection). A redirect is never followed; at most `max` bytes; offline, no access and too large each say so.
 */
export async function download(
  url: string,
  o: { transport?: Transport; signal: AbortSignal; max?: number; timeoutMs?: number; onBytes?: (got: number, total: number) => void }
): Promise<{ ok: true; body: Buffer } | Fail> {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return { ok: false, reason: 'no-source', detail: 'no address' }
  }
  if (u.protocol !== 'https:' || u.hostname !== ARCHIVE_HOST || u.port || u.username || u.password || u.search || u.hash) return { ok: false, reason: 'no-source', detail: 'not GitHub’s archive' }
  const max = o.max ?? ARCHIVE_MAX
  const timer = new AbortController()
  const limit = setTimeout(() => timer.abort(), o.timeoutMs ?? DOWNLOAD_TIMEOUT_MS)
  ;(limit as { unref?: () => void }).unref?.()
  const signal = AbortSignal.any([o.signal, timer.signal])
  const stopped = (): Fail => (o.signal.aborted ? { ok: false, reason: 'stopped' } : { ok: false, reason: 'offline', detail: 'took too long' })
  try {
    let res: TransportAnswer
    try {
      res = await (o.transport ?? httpsGet)(u, { signal, idleMs: IDLE_TIMEOUT_MS })
    } catch (e) {
      if (signal.aborted) return stopped()
      const code = String((e as { code?: unknown })?.code ?? '')
      return OFFLINE_CODES.test(code) ? { ok: false, reason: 'offline', detail: code } : { ok: false, reason: 'fetch-failed', detail: code || 'request' }
    }
    const drain = () => {
      try {
        ;(res.body as { destroy?: () => void }).destroy?.()
      } catch {
        // gone
      }
    }
    if (res.status >= 300 && res.status < 400) return (drain(), { ok: false, reason: 'bad-download', detail: 'moved elsewhere' })
    if ([401, 403, 404, 410, 451].includes(res.status)) return (drain(), { ok: false, reason: 'no-access', detail: String(res.status) })
    if (res.status !== 200) return (drain(), { ok: false, reason: res.status >= 500 || res.status === 429 ? 'offline' : 'fetch-failed', detail: String(res.status) })
    const lenHeader = res.headers['content-length']
    const total = Number(Array.isArray(lenHeader) ? lenHeader[0] : (lenHeader ?? 0)) || 0
    if (total > max) return (drain(), { ok: false, reason: 'bad-download', detail: 'too large' })
    const chunks: Buffer[] = []
    let got = 0
    try {
      for await (const c of res.body) {
        if (signal.aborted) return (drain(), stopped())
        got += c.length
        if (got > max) return (drain(), { ok: false, reason: 'bad-download', detail: 'too large' })
        chunks.push(Buffer.from(c))
        o.onBytes?.(got, total)
      }
    } catch (e) {
      if (signal.aborted) return stopped()
      const code = String((e as { code?: unknown })?.code ?? '')
      return { ok: false, reason: 'offline', detail: code || 'cut off' }
    }
    if (signal.aborted) return stopped()
    if (total && got !== total) return { ok: false, reason: 'offline', detail: 'cut off' }
    return { ok: true, body: Buffer.concat(chunks, got) }
  } finally {
    clearTimeout(limit)
  }
}

// ---- On disk ----

/** Whether a folder is missing, or a real (not linked) empty folder. */
export function missingOrEmpty(dir: string): boolean {
  try {
    const st = fs.lstatSync(dir)
    if (st.isSymbolicLink() || !st.isDirectory()) return false
    return fs.readdirSync(dir).length === 0
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'ENOENT'
  }
}

/**
 * Removes a folder Evani.App made itself and everything in it, never through a link: a link or junction met on the way is
 * removed itself, never followed (SAFE-48). At most `depth` folders deep.
 */
export function removeOwnTree(dir: string, depth = 64): void {
  let st: fs.Stats
  try {
    st = fs.lstatSync(dir)
  } catch {
    return
  }
  if (st.isSymbolicLink()) {
    // A link (or a junction, which Node reads as one): only the link goes.
    try {
      fs.unlinkSync(dir)
    } catch {
      try {
        fs.rmdirSync(dir)
      } catch {
        // left
      }
    }
    return
  }
  if (!st.isDirectory()) {
    try {
      fs.unlinkSync(dir)
    } catch {
      // left
    }
    return
  }
  if (depth <= 0) return
  let names: string[] = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    // unreadable: left
  }
  for (const n of names) removeOwnTree(path.join(dir, n), depth - 1)
  try {
    fs.rmdirSync(dir)
  } catch {
    // not empty (something was left): left
  }
}

/** The download folders an earlier fetch into `dest` left behind: `<dest>.download-<16 hex>` beside it. Removed by removeOwnTree. */
export function sweepStaleDownloads(dest: string): string[] {
  const clean = dest.replace(/[\\/]+$/, '')
  const parent = path.dirname(clean)
  const prefix = `${path.basename(clean)}.download-`.toLowerCase()
  const own = { test: (n: string): boolean => n.toLowerCase().startsWith(prefix) && /^[0-9a-f]{16}$/i.test(n.slice(prefix.length)) }
  let names: string[] = []
  try {
    names = fs.readdirSync(parent)
  } catch {
    return []
  }
  const gone: string[] = []
  for (const n of names) {
    if (!own.test(n)) continue
    removeOwnTree(path.join(parent, n))
    gone.push(n)
  }
  return gone
}

/** Writes the files into `root` (a folder made just now, empty), each one new; no file or folder is written through a link. */
export function writeTree(root: string, files: readonly TreeFile[]): void {
  const made = new Set<string>([''])
  for (const f of files) {
    const parts = f.rel.split('/')
    let rel = ''
    for (const p of parts.slice(0, -1)) {
      rel = rel ? `${rel}/${p}` : p
      if (made.has(rel)) continue
      fs.mkdirSync(path.join(root, ...rel.split('/'))) // new, never an existing one
      made.add(rel)
    }
    fs.writeFileSync(path.join(root, ...parts), f.body, { flag: 'wx' })
  }
}

export interface FetchDeps {
  repo: string // EMESH_SOURCE_REPO
  pin: Partial<SourcePin> // EMESH_SOURCE_PIN
  transport?: Transport // tests; the real one: httpsGet
  signal: AbortSignal
  onProgress?: (pct: number) => void // 0-99
  random?: () => string // tests: the download folder's name
}

/**
 * Gets the pinned E.Mesh into `dest` (E.Mesh's default folder) when this build's download is on (downloadOn: a whole pin); with
 * the "none" pin it answers "no-source" before anything is read, made or fetched. Never throws.
 */
export async function fetchEmesh(dest: string, d: FetchDeps): Promise<{ ok: true; files: number } | Fail> {
  if (!downloadOn(d.pin)) return { ok: false, reason: 'no-source', detail: 'off in this version' }
  return fetchPinned(dest, d)
}

/**
 * Behind fetchEmesh (above): gets the pinned E.Mesh into `dest`: missing or empty there, or nothing is done. Never throws.
 * { ok: true } once E.Mesh's files are in place; otherwise why not, and nothing is left behind. Only fetchEmesh and the tests
 * call it.
 */
export async function fetchPinned(dest: string, d: FetchDeps): Promise<{ ok: true; files: number } | Fail> {
  const progress = (p: number) => {
    try {
      d.onProgress?.(Math.max(0, Math.min(99, Math.round(p))))
    } catch {
      // only a nicety
    }
  }
  if (!pinReady(d.pin)) return { ok: false, reason: 'no-source', detail: 'no pin' }
  const pin = d.pin
  const url = archiveUrl(d.repo, pin.commit)
  if (!url) return { ok: false, reason: 'no-source', detail: 'no address' }
  if (!path.isAbsolute(dest) || !missingOrEmpty(dest)) return { ok: false, reason: 'folder-not-empty' }
  progress(0)
  const got = await download(url, {
    transport: d.transport,
    signal: d.signal,
    onBytes: (n, total) => progress((80 * n) / (total || pin.archiveBytes || Math.max(n, 1))),
  })
  if (!got.ok) return got
  if (d.signal.aborted) return { ok: false, reason: 'stopped' }
  progress(85)
  const checked = checkAgainstPin(got.body, pin)
  if (!checked.ok) return checked
  progress(90)
  // A download folder an earlier fetch left behind (Evani.App ended hard while writing): removed first, without following a
  // link (the review's M6). Only folders of exactly this name form, beside E.Mesh's folder; one fetch runs at a time.
  sweepStaleDownloads(dest)
  // A new folder of Evani.App's own beside E.Mesh's folder (same drive: placing it is one rename).
  const staging = `${dest.replace(/[\\/]+$/, '')}.download-${(d.random ?? (() => crypto.randomBytes(8).toString('hex')))()}`
  try {
    fs.mkdirSync(path.dirname(staging), { recursive: true })
    fs.mkdirSync(staging) // fails if it exists: never a folder Evani.App didn't just make
  } catch (e) {
    return { ok: false, reason: 'fetch-failed', detail: String((e as NodeJS.ErrnoException)?.code ?? 'folder') }
  }
  try {
    const tree = path.join(staging, 'E.Mesh')
    fs.mkdirSync(tree)
    writeTree(tree, checked.files)
    progress(97)
    if (d.signal.aborted) return { ok: false, reason: 'stopped' }
    // Placed only now, and only while E.Mesh's folder is still missing or empty.
    if (!missingOrEmpty(dest)) return { ok: false, reason: 'folder-not-empty' }
    try {
      fs.rmdirSync(dest) // an empty folder (missingOrEmpty): only it
    } catch {
      // it wasn't there
    }
    try {
      fs.renameSync(tree, dest)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code
      return code === 'EEXIST' || code === 'ENOTEMPTY' ? { ok: false, reason: 'folder-not-empty' } : { ok: false, reason: 'fetch-failed', detail: String(code ?? 'rename') }
    }
    progress(99)
    return { ok: true, files: checked.files.length }
  } catch (e) {
    return { ok: false, reason: 'fetch-failed', detail: String((e as NodeJS.ErrnoException)?.code ?? 'write') }
  } finally {
    removeOwnTree(staging)
  }
}

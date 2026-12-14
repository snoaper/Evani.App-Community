// A custom tab reading files in the current project (the `files` ability, TOOL-26; the words: src/shared/tabAbilities.ts).
// Read only, apart from evani.files.copy: one file copied into the tab's own .evani/tabs/<tab id>/ folder. Checked here in the main process, never in the tab:
//   - the path is a plain relative path inside the project folder (forward slashes; no drive, root, "..", or empty part);
//   - the real place it resolves to (links and junctions followed) is still inside the project's real folder, so a link
//     can't lead out of it;
//   - secrets are never read: .git, .ssh, .aws, .env files, private keys and certificates, credential and token files;
//   - sizes are capped (a text read, a binary read, a folder listing). A bigger file is read in parts (offset and length,
//     each part within the binary cap): the same files as before, only more of one. The main process reads just that part
//     from disk, never the whole file, so its memory stays flat however big the file is; each part says the file's
//     version, and a file that changes between parts (or while a part is read) is refused as "changed".
// No Electron. tests/tabAbilities.test.mjs.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { CUSTOM_TAB_ID_RE } from '../shared/customTabs'
import { FILE_COPY_MAX_BYTES, FILE_LIST_MAX, FILE_READ_MAX_BYTES, FILE_TEXT_MAX_BYTES, secretPathWhy } from '../shared/tabAbilities'

const caseless = process.platform === 'win32' || process.platform === 'darwin'
const keyOf = (p: string) => (caseless ? p.toLowerCase() : p)
const within = (base: string, full: string) => {
  const b = keyOf(path.resolve(base))
  const f = keyOf(path.resolve(full))
  return f === b || f.startsWith(b.endsWith(path.sep) ? b : b + path.sep)
}

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.ts': 'text/plain',
  '.css': 'text/css',
  '.html': 'text/html',
  '.xml': 'application/xml',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json'
}
export const mimeOf = (p: string): string => MIME[path.extname(p).toLowerCase()] ?? 'application/octet-stream'
const isText = (mime: string) => mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml' || mime === 'image/svg+xml' || mime === 'model/gltf+json'

// Why a relative path can't be read (null: fine to try).
export function relPathProblem(rel: unknown): string | null {
  if (typeof rel !== 'string' || !rel.trim()) return 'path is needed: a path inside the project, e.g. "assets/catalog.json"'
  if (rel.length > 400) return 'that path is too long'
  if (rel.includes('\\')) return 'use forward slashes in the path'
  if (rel.startsWith('/') || /^[a-z]:/i.test(rel) || rel.startsWith('//')) return 'the path must be inside the project, not a full path'
  // eslint-disable-next-line no-control-regex
  for (const part of rel.split('/')) if (!part || part === '..' || /[\x00-\x1f<>:"|?*]/.test(part)) return 'the path leaves the project folder or has a part a file name can’t have'
  return secretPathWhy(rel)
}

export type FileReadResult =
  | { ok: true; path: string; size: number; mime: string; text?: string; base64?: string; dataUrl?: string; offset?: number; length?: number; version?: string; done?: boolean }
  | { ok: false; error: string; code: 'bad-path' | 'outside' | 'secret' | 'missing' | 'too-big' | 'not-file' | 'bad-range' | 'changed'; size?: number; max?: number; version?: string }

// A part of a file: where it starts, how long it may be, and the version the earlier parts came from.
export interface FileRange {
  offset?: unknown
  length?: unknown
  version?: unknown
}

// The file's name and size in plain words, for a refusal the owner may see through a tab ("model.glb", "39 MB").
const plainName = (rel: string) => rel.split('/').pop() || rel
const plainSize = (bytes: number) => (bytes >= 1024 * 1024 ? `${Math.round(bytes / 1024 / 1024)} MB` : `${Math.ceil(bytes / 1024)} KB`)

// Resolve a relative path to a real file or folder inside the project, or say why not.
function resolveInside(root: string, rel: string): { ok: true; real: string; realRoot: string } | { ok: false; error: string; code: 'bad-path' | 'outside' | 'secret' | 'missing' } {
  const why = relPathProblem(rel)
  if (why) return { ok: false, error: why, code: secretPathWhy(rel) ? 'secret' : 'bad-path' }
  let realRoot: string
  try {
    realRoot = fs.realpathSync.native(root)
  } catch {
    return { ok: false, error: 'The project folder isn’t there.', code: 'missing' }
  }
  const full = path.resolve(root, ...rel.split('/'))
  if (!within(root, full)) return { ok: false, error: 'That path is outside the project.', code: 'outside' }
  let real: string
  try {
    real = fs.realpathSync.native(full)
  } catch {
    return { ok: false, error: `There is no "${rel}" in the project.`, code: 'missing' }
  }
  // A link or junction that leads out of the project is refused, wherever it is on the way.
  if (!within(realRoot, real)) return { ok: false, error: `"${rel}" leads outside the project (a link), so it can’t be read.`, code: 'outside' }
  const relReal = path.relative(realRoot, real).split(path.sep).join('/')
  const secret = relReal ? secretPathWhy(relReal) : null
  if (secret) return { ok: false, error: secret, code: 'secret' }
  return { ok: true, real, realRoot }
}

export function readProjectFile(root: string, rel: unknown, as: unknown, range?: FileRange): FileReadResult {
  const r = resolveInside(root, String(rel ?? ''))
  if (!r.ok) return r
  if (range) return readPart(r.real, String(rel), as, range)
  const st = fs.statSync(r.real)
  if (!st.isFile()) return { ok: false, error: `"${rel}" is a folder; use evani.files.list`, code: 'not-file' }
  const mime = mimeOf(r.real)
  const want = as === 'text' || as === 'base64' || as === 'dataUrl' ? as : isText(mime) ? 'text' : 'base64'
  const cap = want === 'text' ? FILE_TEXT_MAX_BYTES : FILE_READ_MAX_BYTES
  if (st.size > cap) {
    const how = want === 'text' ? `a tab opens text of up to ${Math.round(cap / 1024 / 1024)} MB at a time` : `a tab opens up to ${Math.round(cap / 1024 / 1024)} MB at a time, or a bigger file in parts`
    return { ok: false, error: `"${plainName(String(rel))}" is too big to open in one go (${plainSize(st.size)}; ${how}).`, code: 'too-big', size: st.size, max: cap }
  }
  const body = fs.readFileSync(r.real)
  const out = { ok: true as const, path: String(rel), size: st.size, mime }
  if (want === 'text') return { ...out, text: body.toString('utf8') }
  if (want === 'dataUrl') return { ...out, dataUrl: `data:${mime};base64,${body.toString('base64')}` }
  return { ...out, base64: body.toString('base64') }
}

// One part of a file, as base64: at most FILE_READ_MAX_BYTES from `offset`. Read straight from the open file into a buffer of
// that part's size (never the whole file). The version is the file's size and change time, taken from the open file before
// and after the read: a file that differs from the `version` the tab passed, or changes while this part is read, is refused
// as "changed" (the tab starts again), so a tab never joins parts of two different versions.
function readPart(real: string, rel: string, as: unknown, range: FileRange): FileReadResult {
  if (as !== undefined && as !== null && as !== '' && as !== 'base64') return { ok: false, error: 'A part of a file comes as base64: leave "as" out or use "base64".', code: 'bad-range' }
  const offset = range.offset === undefined || range.offset === null ? 0 : range.offset
  const length = range.length === undefined || range.length === null ? FILE_READ_MAX_BYTES : range.length
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) return { ok: false, error: 'offset is where the part starts: a whole number of bytes from 0.', code: 'bad-range' }
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 1 || length > FILE_READ_MAX_BYTES) return { ok: false, error: `length is how many bytes to read: a whole number from 1 to ${FILE_READ_MAX_BYTES} (${FILE_READ_MAX_BYTES / 1024 / 1024} MB).`, code: 'bad-range', max: FILE_READ_MAX_BYTES }
  if (range.version !== undefined && range.version !== null && typeof range.version !== 'string') return { ok: false, error: 'version is the text an earlier part of this file gave back.', code: 'bad-range' }
  let fd: number
  try {
    fd = fs.openSync(real, 'r')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EISDIR') return { ok: false, error: `"${rel}" is a folder; use evani.files.list`, code: 'not-file' }
    return { ok: false, error: `There is no "${rel}" in the project.`, code: 'missing' }
  }
  try {
    const versionOf = (st: fs.BigIntStats) => `${st.size}-${st.mtimeNs}`
    const st = fs.fstatSync(fd, { bigint: true })
    if (!st.isFile()) return { ok: false, error: `"${rel}" is a folder; use evani.files.list`, code: 'not-file' }
    const size = Number(st.size)
    const version = versionOf(st)
    const changed = { ok: false as const, error: `"${plainName(rel)}" changed while it was being read; read it again from the start.`, code: 'changed' as const, version, size }
    if (typeof range.version === 'string' && range.version !== version) return changed
    if (offset > size) return { ok: false, error: `offset ${offset} is past the end of "${plainName(rel)}" (${size} bytes).`, code: 'bad-range', size, version }
    const want = Math.min(length, size - offset)
    const body = Buffer.allocUnsafe(want)
    let got = 0
    while (got < want) {
      const n = fs.readSync(fd, body, got, want - got, offset + got)
      if (n === 0) break
      got += n
    }
    const after = fs.fstatSync(fd, { bigint: true })
    if (got < want || versionOf(after) !== version) return { ...changed, version: versionOf(after), size: Number(after.size) }
    return { ok: true, path: rel, size, mime: mimeOf(real), offset, length: got, version, done: offset + got >= size, base64: body.toString('base64') }
  } finally {
    fs.closeSync(fd)
  }
}

export type FileListResult = { ok: true; path: string; entries: { name: string; type: 'file' | 'folder'; size?: number }[]; cut: boolean } | { ok: false; error: string; code: string }

export function listProjectFolder(root: string, rel: unknown): FileListResult {
  const p = rel === undefined || rel === null || rel === '' || rel === '.' ? '' : String(rel)
  let real: string
  if (!p) {
    try {
      real = fs.realpathSync.native(root)
    } catch {
      return { ok: false, error: 'The project folder isn’t there.', code: 'missing' }
    }
  } else {
    const r = resolveInside(root, p)
    if (!r.ok) return r
    real = r.real
  }
  let st: fs.Stats
  try {
    st = fs.statSync(real)
  } catch {
    return { ok: false, error: `There is no "${p}" in the project.`, code: 'missing' }
  }
  if (!st.isDirectory()) return { ok: false, error: `"${p}" is a file; use evani.files.read`, code: 'not-folder' }
  const entries: { name: string; type: 'file' | 'folder'; size?: number }[] = []
  let cut = false
  for (const e of fs.readdirSync(real, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const child = p ? `${p}/${e.name}` : e.name
    if (secretPathWhy(child)) continue
    if (entries.length >= FILE_LIST_MAX) {
      cut = true
      break
    }
    if (e.isDirectory()) entries.push({ name: e.name, type: 'folder' })
    else if (e.isFile()) {
      let size: number | undefined
      try {
        size = fs.statSync(path.join(real, e.name)).size
      } catch {
        size = undefined
      }
      entries.push({ name: e.name, type: 'file', ...(size !== undefined ? { size } : {}) })
    }
    // Links are left out of a listing (a read follows one only while it stays inside the project).
  }
  return { ok: true, path: p, entries, cut }
}

// ---- evani.files.copy: a project file into the tab's own folder ----

export type FileCopyResult =
  | { ok: true; path: string; size: number; sha256: string }
  | { ok: false; error: string; code: 'bad-path' | 'outside' | 'secret' | 'missing' | 'too-big' | 'not-file' | 'exists' | 'bad-target' }

// The one place a tab may copy into, as a relative path with a trailing slash.
export const tabCopyFolder = (tabId: string): string => `.evani/tabs/${tabId}/`

// Copy `from` (anything evani.files.read could read) to `to` (only under .evani/tabs/<tab id>/ in this project).
// Refused: ".." and full paths, a link or junction anywhere on the way to the target, a target that exists (never
// overwritten), a source over FILE_COPY_MAX_BYTES, and the secret files a read refuses. Parent folders are made.
export function copyProjectFile(root: string, tabId: string, from: unknown, to: unknown): FileCopyResult {
  if (!CUSTOM_TAB_ID_RE.test(String(tabId ?? ''))) return { ok: false, error: 'This tab has no folder to copy into.', code: 'bad-target' }
  const src = resolveInside(root, String(from ?? ''))
  if (!src.ok) return src
  const why = relPathProblem(to)
  if (why) return { ok: false, error: `"to": ${why}`, code: secretPathWhy(String(to ?? '')) ? 'secret' : 'bad-path' }
  const dest = String(to)
  const home = tabCopyFolder(tabId)
  if (!dest.startsWith(home) || dest.length === home.length) return { ok: false, error: `"to" must be a file under "${home}" (this tab's own folder in the project), e.g. "${home}original.png".`, code: 'bad-target' }
  const st = fs.statSync(src.real)
  if (!st.isFile()) return { ok: false, error: `"${from}" is a folder; copy one file at a time`, code: 'not-file' }
  if (st.size > FILE_COPY_MAX_BYTES) return { ok: false, error: `"${from}" is ${Math.ceil(st.size / 1024 / 1024)} MB; a tab can copy up to ${FILE_COPY_MAX_BYTES / 1024 / 1024} MB.`, code: 'too-big' }
  // Walk the target's way down from the project folder: no link or junction on any part that exists.
  const parts = dest.split('/')
  let cur = path.resolve(root)
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i])
    let l: fs.Stats
    try {
      l = fs.lstatSync(cur)
    } catch {
      break // the rest isn't there yet: made below
    }
    if (l.isSymbolicLink()) return { ok: false, error: `"${dest}" goes through a link, so it can't be written.`, code: 'outside' }
    if (i === parts.length - 1) return { ok: false, error: `"${dest}" already exists; a copy never overwrites. Pick another name.`, code: 'exists' }
    if (!l.isDirectory()) return { ok: false, error: `"${parts.slice(0, i + 1).join('/')}" is a file, not a folder.`, code: 'bad-target' }
  }
  const full = path.resolve(root, ...parts)
  const folder = path.dirname(full)
  try {
    fs.mkdirSync(folder, { recursive: true })
    // Made now: still inside the project's real folder, still no link on the way (a race with a link made meanwhile).
    const realHome = fs.realpathSync.native(path.resolve(root, ...home.split('/').filter(Boolean)))
    if (!within(src.realRoot, realHome) || !within(realHome, fs.realpathSync.native(folder))) return { ok: false, error: `"${dest}" leads outside the tab's folder (a link), so it can't be written.`, code: 'outside' }
    const body = fs.readFileSync(src.real)
    if (body.length > FILE_COPY_MAX_BYTES) return { ok: false, error: `"${from}" is over ${FILE_COPY_MAX_BYTES / 1024 / 1024} MB; a tab can copy up to that.`, code: 'too-big' }
    // 'wx': fails if anything is there, so a copy can't replace a file even if one appeared since the check.
    let fd: number
    try {
      fd = fs.openSync(full, 'wx')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') return { ok: false, error: `"${dest}" already exists; a copy never overwrites. Pick another name.`, code: 'exists' }
      throw e
    }
    try {
      fs.writeSync(fd, body)
    } catch (e) {
      fs.closeSync(fd)
      fs.rmSync(full, { force: true })
      throw e
    }
    fs.closeSync(fd)
    return { ok: true, path: dest, size: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex') }
  } catch (e) {
    return { ok: false, error: `It couldn't be copied: ${String((e as Error)?.message ?? e).replace(/[A-Za-z]:[\\/][^\s'"]*/g, '…').slice(0, 160)}`, code: 'missing' }
  }
}

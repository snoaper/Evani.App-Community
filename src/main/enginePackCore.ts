// The engine pack on disk, without Electron (docs/evani-engine-in-app.md; tests in
// tests/enginePack.test.mjs, temp folders only):
//   - verifyPack: every file against the pack's manifest (the same check as Evani.Dev's
//     `engine-pack --verify`): changed, missing and extra files; off the UI, a few files at a time,
//   - placeStaged: the first start after an install (route A): the installer's
//     resources/evani-engine/<v>/ moved (a rename, else a resumable copy) to D/incoming/<v>,
//     checked, then renamed into D/engines/.evani-build-evani-dev-engine-<v> and marked live,
//   - fetchHosted: route B, an engine change after install: the signed descriptor, the archive
//     (resumed with HTTP Range), its SHA-256, unpacked into D/incoming/<v>, checked, renamed in,
//   - installedPacks / markLive: what is in D/engines and which pack is live.
// An interrupted start resumes from the step it reached; nothing half-placed is ever in engines/.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { pipeline } from 'node:stream/promises'
import { Writable } from 'node:stream'
import {
  ENGINES_DIR,
  ENGINE_DAMAGED,
  INCOMING_DIR,
  PACK_LIVE_MARKER,
  PACK_RECORD,
  STAGED_DIR,
  hostedNames,
  noSpaceText,
  packFolderName,
  packFolderOf,
  parseDescriptor,
  parseManifest,
  type PackManifest,
  type PackStatus
} from '../shared/enginePack'
import { verifyRelease } from '../../rust-shell/scripts/releaseVerify.mjs'

export const MANIFEST = 'manifest.json'

export async function hashFile(file: string): Promise<string> {
  const h = crypto.createHash('sha256')
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1 << 20 })) h.update(chunk as Buffer)
  return h.digest('hex')
}

// Every file under `dir` (relative, / between parts), never following links.
export async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  const stack = ['']
  while (stack.length) {
    const rel = stack.pop()!
    const entries = await fs.promises.readdir(path.join(dir, rel), { withFileTypes: true })
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isSymbolicLink()) out.push(r) // listed (so it shows as extra), never entered
      else if (e.isDirectory()) stack.push(r)
      else out.push(r)
    }
  }
  return out.sort()
}

export interface VerifyResult {
  ok: boolean
  manifest: PackManifest | null
  reason?: string
  changed: string[]
  missing: string[]
  extra: string[]
  files: number
}

export interface VerifyOptions {
  expect?: { platform?: string; version?: string; commit?: string }
  onProgress?: (done: number, total: number) => void
  concurrency?: number
}

// The pack at `dir` against its manifest. Files Evani.App itself adds at the top (the live marker)
// don't count as extra.
export async function verifyPack(dir: string, o: VerifyOptions = {}): Promise<VerifyResult> {
  const empty = (reason: string): VerifyResult => ({ ok: false, manifest: null, reason, changed: [], missing: [], extra: [], files: 0 })
  let text: string
  try {
    text = await fs.promises.readFile(path.join(dir, MANIFEST), 'utf8')
  } catch {
    return empty('the pack has no manifest')
  }
  const parsed = parseManifest(text, o.expect)
  if (!parsed.ok) return empty(parsed.reason)
  const m = parsed.manifest
  let present: string[]
  try {
    present = await listFiles(dir)
  } catch (e) {
    return empty(`the pack can’t be read (${(e as Error).message})`)
  }
  const listed = new Map(m.files.map((f) => [f.path, f]))
  const extra = present.filter((p) => p !== MANIFEST && p !== PACK_LIVE_MARKER && !listed.has(p))
  const changed: string[] = []
  const missing: string[] = []
  const have = new Set(present)
  const todo = m.files.filter((f) => {
    if (!have.has(f.path)) {
      missing.push(f.path)
      return false
    }
    return true
  })
  const total = m.files.length
  let done = missing.length
  let next = 0
  const lanes = Math.max(1, Math.min(8, o.concurrency ?? 4))
  let lastTick = 0
  const worker = async () => {
    while (next < todo.length) {
      const f = todo[next++]
      const abs = path.join(dir, ...f.path.split('/'))
      try {
        const st = await fs.promises.stat(abs)
        if (st.size !== f.bytes || (await hashFile(abs)) !== f.sha256) changed.push(f.path)
      } catch {
        missing.push(f.path)
      }
      done++
      const now = Date.now()
      if (o.onProgress && (now - lastTick > 100 || done === total)) {
        lastTick = now
        o.onProgress(done, total)
      }
    }
  }
  await Promise.all(Array.from({ length: lanes }, worker))
  changed.sort()
  missing.sort()
  const ok = !changed.length && !missing.length && !extra.length
  const reason = ok ? undefined : `${changed.length} changed, ${missing.length} missing and ${extra.length} extra file${changed.length + missing.length + extra.length === 1 ? '' : 's'}`
  return { ok, manifest: m, ...(reason ? { reason } : {}), changed, missing, extra, files: total }
}

// ---- What is installed ----

export interface InstalledPack {
  version: string
  dir: string
  cls: 'build' | 'keep'
  live: boolean
  protocol: string | null
  platform: string | null
}

// The packs in D/engines (folders named as the clean-up classes, with a manifest). The version is
// the manifest's (the engine reads it the same way). Newest first.
export function installedPacks(enginesDir: string, read: (file: string) => string | null = readHead): InstalledPack[] {
  let names: string[] = []
  try {
    names = fs.readdirSync(enginesDir)
  } catch {
    return []
  }
  const out: InstalledPack[] = []
  for (const name of names) {
    const tag = packFolderOf(name)
    if (!tag) continue
    const dir = path.join(enginesDir, name)
    const head = read(path.join(dir, MANIFEST))
    if (!head) continue
    const version = /"pack_version"\s*:\s*"([^"]+)"/.exec(head)?.[1]
    if (!version) continue
    out.push({ version, dir, cls: tag.cls, live: fs.existsSync(path.join(dir, PACK_LIVE_MARKER)), protocol: /"live_protocol"\s*:\s*"([^"]+)"/.exec(head)?.[1] ?? null, platform: /"platform"\s*:\s*"([^"]+)"/.exec(head)?.[1] ?? null })
  }
  return out.sort((a, b) => compare(b.version, a.version) || a.dir.localeCompare(b.dir))
}

const compare = (a: string, b: string) => {
  const x = a.split('.').map(Number)
  const y = b.split('.').map(Number)
  return (x[0] - y[0]) || (x[1] - y[1]) || (x[2] - y[2])
}

// The manifest (about 3 MB), only scanned with regexes for the few top keys needed (the file
// entries have no keys of those names). The main process keeps the answer per folder.
function readHead(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

// Move the live marker to `version`'s pack (one live pack).
export function markLive(enginesDir: string, version: string): void {
  for (const p of installedPacks(enginesDir)) {
    const marker = path.join(p.dir, PACK_LIVE_MARKER)
    if (p.version === version) fs.writeFileSync(marker, '')
    else fs.rmSync(marker, { force: true })
  }
}

// ---- The record of what was placed and checked (D/engine-packs.json) ----

export interface PackRecord {
  packs: Record<string, { manifestSha256: string; verifiedAt: number; how: 'installer' | 'download' }>
  damaged?: { version: string; at: number; reason: string } // the last placement's check failed (cleared when one passes)
}

export function readRecord(data: string): PackRecord {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(data, PACK_RECORD), 'utf8'))
    return r && typeof r.packs === 'object' ? r : { packs: {} }
  } catch {
    return { packs: {} }
  }
}

function writeRecord(data: string, r: PackRecord): void {
  const file = path.join(data, PACK_RECORD)
  fs.mkdirSync(data, { recursive: true })
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(r, null, 1))
  fs.renameSync(`${file}.tmp`, file)
}

// ---- Route A: the installer's pack, placed on first start ----

export interface PlaceDeps {
  rename?: (from: string, to: string) => Promise<void>
  copyFile?: (from: string, to: string) => Promise<void>
  freeBytes?: (dir: string) => number | null
  verify?: typeof verifyPack
  now?: () => number
}

export interface PlaceOptions {
  resources: string // the install's resources folder
  data: string // D
  version: string // the app's pinned pack
  platform: string
  onStatus?: (s: PackStatus) => void
  deps?: PlaceDeps
}

export type PlaceResult = { ok: true; placed: boolean; dir: string } | { ok: false; status: PackStatus }

const RENAME_FALLBACK = new Set(['EXDEV', 'EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'])

export function freeBytesOf(dir: string): number | null {
  try {
    let d = dir
    while (!fs.existsSync(d) && path.dirname(d) !== d) d = path.dirname(d)
    const s = fs.statfsSync(d)
    return Number(s.bavail) * Number(s.bsize)
  } catch {
    return null
  }
}

const driveOf = (p: string) => /^[a-z]:/i.exec(p)?.[0]?.toUpperCase() ?? path.parse(p).root

async function sizeOfTree(dir: string): Promise<number> {
  let n = 0
  for (const rel of await listFiles(dir)) n += (await fs.promises.stat(path.join(dir, ...rel.split('/')))).size
  return n
}

// Copy `from` into `to`, keeping files already there with the right size (a copy that was cut off
// goes on from where it got to; the check afterwards hashes everything anyway).
async function copyTree(from: string, to: string, copy: (a: string, b: string) => Promise<void>): Promise<void> {
  for (const rel of await listFiles(from)) {
    const src = path.join(from, ...rel.split('/'))
    const dst = path.join(to, ...rel.split('/'))
    const [a, b] = await Promise.all([fs.promises.stat(src), fs.promises.stat(dst).catch(() => null)])
    if (b && b.size === a.size) continue
    await fs.promises.mkdir(path.dirname(dst), { recursive: true })
    await copy(src, `${dst}.part`)
    await fs.promises.rename(`${dst}.part`, dst)
  }
}

export async function placeStaged(o: PlaceOptions): Promise<PlaceResult> {
  const d = o.deps ?? {}
  const rename = d.rename ?? ((a: string, b: string) => fs.promises.rename(a, b))
  const copy = d.copyFile ?? ((a: string, b: string) => fs.promises.copyFile(a, b))
  const verify = d.verify ?? verifyPack
  const status = (s: PackStatus) => o.onStatus?.({ version: o.version, ...s })
  const staged = path.join(o.resources, STAGED_DIR, o.version)
  const engines = path.join(o.data, ENGINES_DIR)
  const incoming = path.join(o.data, INCOMING_DIR, o.version)
  const final = path.join(engines, packFolderName(o.version))
  const already = installedPacks(engines).find((p) => p.version === o.version)
  const hasStaged = fs.existsSync(path.join(staged, MANIFEST))
  const hasIncoming = fs.existsSync(incoming)
  if (already) {
    // Installed before (a reinstall of the same version): the staging copy goes, nothing else changes.
    if (hasStaged) await fs.promises.rm(staged, { recursive: true, force: true }).catch(() => {})
    return { ok: true, placed: false, dir: already.dir }
  }
  if (!hasStaged && !hasIncoming) return { ok: true, placed: false, dir: '' }
  await fs.promises.mkdir(path.dirname(incoming), { recursive: true })
  status({ phase: 'placing' })
  let copied = false
  if (hasStaged && !hasIncoming) {
    try {
      await rename(staged, incoming)
    } catch (e) {
      if (!RENAME_FALLBACK.has((e as NodeJS.ErrnoException).code ?? '')) throw e
      copied = true
    }
  } else if (hasStaged) copied = true // a copy that was cut off: go on with it
  if (copied) {
    const need = await sizeOfTree(staged).catch(() => 0)
    const have = (await sizeOfTree(incoming).catch(() => 0)) || 0
    const free = (d.freeBytes ?? freeBytesOf)(o.data)
    if (free !== null && free < need - have + 64 * 1024 ** 2) {
      const t = noSpaceText(driveOf(o.data), need - have)
      const s: PackStatus = { phase: 'no-space', message: t.message, fix: t.fix }
      status(s)
      return { ok: false, status: { version: o.version, ...s } }
    }
    try {
      await fs.promises.mkdir(incoming, { recursive: true })
      await copyTree(staged, incoming, copy)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOSPC') {
        const t = noSpaceText(driveOf(o.data), need - have)
        const s: PackStatus = { phase: 'no-space', message: t.message, fix: t.fix }
        status(s)
        return { ok: false, status: { version: o.version, ...s } }
      }
      throw e
    }
  }
  status({ phase: 'checking', done: 0 })
  const v = await verify(incoming, { expect: { platform: o.platform, version: o.version }, onProgress: (done, total) => status({ phase: 'checking', done, total }) })
  if (!v.ok) {
    // Never usable: it goes, so a reinstall (a fresh staging copy) starts clean.
    await fs.promises.rm(incoming, { recursive: true, force: true }).catch(() => {})
    const s: PackStatus = { phase: 'damaged', message: `${ENGINE_DAMAGED}.`, fix: 'Reinstall Evani.App from evani.app.' }
    const rec = readRecord(o.data)
    rec.damaged = { version: o.version, at: (d.now ?? Date.now)(), reason: v.reason ?? 'the check failed' }
    writeRecord(o.data, rec)
    status(s)
    return { ok: false, status: { version: o.version, ...s } }
  }
  await fs.promises.mkdir(engines, { recursive: true })
  await rename(incoming, final)
  if (copied) await fs.promises.rm(staged, { recursive: true, force: true }).catch(() => {})
  // The staging folder's parent goes too when it is empty (resources/evani-engine).
  await fs.promises.rmdir(path.join(o.resources, STAGED_DIR)).catch(() => {})
  markLive(engines, o.version)
  const rec = readRecord(o.data)
  rec.packs[o.version] = { manifestSha256: await hashFile(path.join(final, MANIFEST)), verifiedAt: (d.now ?? Date.now)(), how: 'installer' }
  delete rec.damaged
  writeRecord(o.data, rec)
  status({ phase: 'ready' })
  return { ok: true, placed: true, dir: final }
}

// ---- Route B: a hosted pack (ENGINE_PACK.md 4.8) ----

export interface FetchOptions {
  feed: string // e.g. https://downloads.evani.app/releases
  version: string
  platform: string
  data: string
  pubkey?: string // the release key unless given (test builds)
  fetch?: typeof fetch
  onStatus?: (s: PackStatus) => void
  now?: () => number
  live?: boolean // mark it live once placed (the app's own pinned engine)
}

export type FetchResult = { ok: true; dir: string } | { ok: false; reason: string; status?: PackStatus }

async function getText(f: typeof fetch, url: string): Promise<string> {
  const r = await f(url, { cache: 'no-store', signal: AbortSignal.timeout(30_000) })
  if (!r.ok) throw new Error(`${url} answered ${r.status}`)
  return r.text()
}

// The archive into `file`, going on from what is already there (HTTP Range). Also the Evani Library's file download
// (evaniLibraryCore.ts): `onBytes` may throw to stop a body that runs past its expected size.
export async function download(f: typeof fetch, url: string, file: string, bytes: number, onBytes: (n: number) => void): Promise<void> {
  let have = 0
  try {
    have = fs.statSync(file).size
  } catch {
    have = 0
  }
  if (have > bytes) {
    fs.rmSync(file, { force: true })
    have = 0
  }
  if (have === bytes) return onBytes(have)
  const r = await f(url, { headers: have ? { Range: `bytes=${have}-` } : {}, cache: 'no-store' })
  if (!r.ok || !r.body) throw new Error(`${url} answered ${r.status}`)
  // A server that ignores Range sends the whole file: start again.
  if (have && r.status !== 206) {
    fs.rmSync(file, { force: true })
    have = 0
  }
  let n = have
  // Each piece is on disk before the next is read, so what arrived before a cut stays: the next
  // try asks for the rest. (The body's own reader: a Node stream would drop what it read ahead.)
  const fh = await fs.promises.open(file, have ? 'a' : 'w')
  const reader = r.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      await fh.write(value)
      n += value.length
      onBytes(n)
    }
  } finally {
    await fh.close()
  }
}

// A ustar .tar.gz (as the packer writes it: regular files, the long-name prefix field) into `dest`.
export async function extractTarGz(file: string, dest: string): Promise<number> {
  let buf: Buffer = Buffer.alloc(0)
  let left = 0 // bytes of the current file still to come
  let pad = 0
  let out: fs.WriteStream | null = null
  let files = 0
  let ended = false
  const root = path.resolve(dest)
  const field = (h: Buffer, at: number, len: number) => h.subarray(at, at + len).toString('utf8').replace(/\0.*$/s, '')
  const open = async (h: Buffer) => {
    const name = field(h, 0, 100)
    const prefix = field(h, 345, 155)
    const rel = prefix ? `${prefix}/${name}` : name
    const size = parseInt(field(h, 124, 12).trim() || '0', 8)
    const type = String.fromCharCode(h[156] || 48)
    if (!/^[0-7]*$/.test(field(h, 124, 12).trim())) throw new Error('the engine archive is damaged (a bad header)')
    left = size
    pad = (512 - (size % 512)) % 512
    if (type === '5') return // a folder: made as files need it
    if (type !== '0') throw new Error(`the engine archive holds something other than files (${rel})`)
    const abs = path.resolve(root, ...rel.split('/'))
    if (!abs.startsWith(root + path.sep) || rel.includes('..')) throw new Error(`the engine archive names a file outside its folder (${rel})`)
    await fs.promises.mkdir(path.dirname(abs), { recursive: true })
    out = fs.createWriteStream(abs)
    files++
    if (size === 0) {
      await new Promise<void>((r) => out!.end(r))
      out = null
    }
  }
  const sink = new Writable({
    async write(chunk: Buffer, _enc, cb) {
      try {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
        while (!ended) {
          if (left > 0) {
            if (!buf.length) break
            const take = Math.min(left, buf.length)
            const part = buf.subarray(0, take)
            buf = buf.subarray(take)
            left -= take
            await new Promise<void>((r, j) => out!.write(part, (e) => (e ? j(e) : r())))
            if (left === 0) {
              await new Promise<void>((r) => out!.end(r))
              out = null
            }
            continue
          }
          if (pad > 0) {
            if (buf.length < pad) break
            buf = buf.subarray(pad)
            pad = 0
            continue
          }
          if (buf.length < 512) break
          const h = buf.subarray(0, 512)
          buf = buf.subarray(512)
          if (h.every((b) => b === 0)) {
            ended = true
            break
          }
          await open(Buffer.from(h))
        }
        cb()
      } catch (e) {
        cb(e as Error)
      }
    }
  })
  await fs.promises.mkdir(root, { recursive: true })
  await pipeline(fs.createReadStream(file, { highWaterMark: 1 << 20 }), zlib.createGunzip(), sink)
  if (out) (out as fs.WriteStream).end()
  if (left > 0) throw new Error('the engine archive ended early')
  return files
}

export async function fetchHosted(o: FetchOptions): Promise<FetchResult> {
  const f = o.fetch ?? fetch
  const status = (s: PackStatus) => o.onStatus?.({ version: o.version, ...s })
  const names = hostedNames(o.version, o.platform)
  const base = `${o.feed.replace(/\/+$/, '')}/${names.dir}`
  const engines = path.join(o.data, ENGINES_DIR)
  if (installedPacks(engines).some((p) => p.version === o.version)) return { ok: true, dir: installedPacks(engines).find((p) => p.version === o.version)!.dir }
  const work = path.join(o.data, INCOMING_DIR, `download-${o.version}`)
  const incoming = path.join(o.data, INCOMING_DIR, o.version)
  await fs.promises.mkdir(work, { recursive: true })
  status({ phase: 'downloading', done: 0 })
  let text: string
  let sig: string
  try {
    ;[text, sig] = await Promise.all([getText(f, `${base}/${names.descriptor}`), getText(f, `${base}/${names.signature}`)])
  } catch (e) {
    return { ok: false, reason: `The new game engine couldn’t be downloaded (${(e as Error).message}).` }
  }
  const descFile = path.join(work, names.descriptor)
  await fs.promises.writeFile(descFile, text)
  const signed = await verifyRelease(descFile, sig, o.pubkey ? { pubkey: o.pubkey } : {})
  if (!signed.ok) return { ok: false, reason: `The engine download isn’t one Evani released: ${signed.why}.` }
  const parsed = parseDescriptor(text, { version: o.version, platform: o.platform })
  if (!parsed.ok) return { ok: false, reason: `The engine download can’t be used: ${parsed.reason}.` }
  const desc = parsed.descriptor
  const free = freeBytesOf(o.data)
  if (free !== null && free < desc.archive.bytes + desc.unpacked_bytes + 64 * 1024 ** 2) {
    const t = noSpaceText(driveOf(o.data), desc.archive.bytes + desc.unpacked_bytes)
    const s: PackStatus = { phase: 'no-space', message: t.message, fix: t.fix }
    status(s)
    return { ok: false, reason: t.message, status: { version: o.version, ...s } }
  }
  const archive = path.join(work, `${names.archive}.part`)
  try {
    await download(f, `${base}/${names.archive}`, archive, desc.archive.bytes, (n) => status({ phase: 'downloading', done: n, total: desc.archive.bytes }))
  } catch (e) {
    return { ok: false, reason: `The new game engine’s download stopped (${(e as Error).message}); it goes on from there next time.` }
  }
  const size = fs.statSync(archive).size
  if (size !== desc.archive.bytes || (await hashFile(archive)) !== desc.archive.sha256) {
    fs.rmSync(archive, { force: true })
    return { ok: false, reason: 'The downloaded engine didn’t match its checksum; it will be downloaded again.' }
  }
  status({ phase: 'placing' })
  await fs.promises.rm(incoming, { recursive: true, force: true })
  try {
    await extractTarGz(archive, incoming)
  } catch (e) {
    await fs.promises.rm(incoming, { recursive: true, force: true })
    return { ok: false, reason: `The downloaded engine couldn’t be unpacked (${(e as Error).message}).` }
  }
  if ((await hashFile(path.join(incoming, MANIFEST)).catch(() => '')) !== desc.manifest_sha256) {
    await fs.promises.rm(incoming, { recursive: true, force: true })
    return { ok: false, reason: 'The downloaded engine’s manifest isn’t the one its description names.' }
  }
  const v = await verifyPack(incoming, { expect: { platform: o.platform, version: o.version }, onProgress: (done, total) => status({ phase: 'checking', done, total }) })
  if (!v.ok) {
    await fs.promises.rm(incoming, { recursive: true, force: true })
    return { ok: false, reason: `The downloaded engine’s files don’t match its manifest (${v.reason}).` }
  }
  const final = path.join(engines, packFolderName(o.version))
  await fs.promises.mkdir(engines, { recursive: true })
  await fs.promises.rename(incoming, final)
  await fs.promises.rm(work, { recursive: true, force: true }).catch(() => {})
  if (o.live) markLive(engines, o.version)
  const rec = readRecord(o.data)
  rec.packs[o.version] = { manifestSha256: desc.manifest_sha256, verifiedAt: (o.now ?? Date.now)(), how: 'download' }
  if (rec.damaged?.version === o.version) delete rec.damaged
  writeRecord(o.data, rec)
  status({ phase: 'ready' })
  return { ok: true, dir: final }
}

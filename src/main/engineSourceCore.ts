// The Evani.Dev engine from its public source on GitHub (docs/evani-engine-from-github.md). No Electron:
// tested by tests/engineSource.test.mjs with a local fake release server.
//
//   - fetchEngineSource: GitHub's latest release of the engine (or the pinned tag), its commit, the commit's
//     full file list (git tree), the commit's archive from codeload.github.com, unpacked into
//     <data>/incoming-source/<commit>, every file checked against the file list (git's own blob hash, so the
//     copy is exactly that commit: nothing missing, changed or extra), then one rename into
//     <data>/source/evani-dev-<tag>-<commit8>. Downloaded files are untrusted until that check passes;
//     nothing in them is run here. Links and sub-projects are refused.
//   - createSourceRunner: when to fetch. Only when this PC has no engine of its own; once a copy is here, a
//     newer release is looked for at most once a day. A failure says why in plain words and tries again by
//     itself (sooner for network trouble); Try again forces a try.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { pipeline } from 'node:stream/promises'
import { Writable } from 'node:stream'
import type { PackStatus } from '../shared/enginePack'
import { SOURCE_CHECK_EVERY_MS, SOURCE_DIR, SOURCE_INCOMING, SOURCE_RECORD, sourceFailWords, sourceRetryDelay, type SourceFailKind } from '../shared/engineSource'
import { LIVE_SCRIPT } from './evaniDevCore'
import { freeBytesOf } from './enginePackCore'

export interface SourceCopy {
  tag: string
  commit: string
  dir: string
  installedAt: number
  apps?: string[] // the games the release itself has under apps/ (any other folder there is the user's own)
}

export interface SourceRecord {
  current?: SourceCopy
  previous?: SourceCopy[] // older copies, kept on disk (never deleted here)
  checkedAt?: number
  failures?: number
  lastError?: { kind: SourceFailKind; at: number; reason: string }
}

export type SourceResult =
  | { ok: true; dir: string; tag: string; commit: string; updated: boolean; kept?: 'own-games' }
  | { ok: false; kind: SourceFailKind; reason: string; resetAtMs?: number }

export interface SourceOptions {
  data: string // the engine data folder (<userData>/evani-dev)
  repo: string
  tag: string | null // the pinned fallback release
  api: string
  codeload: string
  allowLocal?: boolean // tests only: http://127.0.0.1 for both addresses
  fetch?: typeof fetch
  now?: () => number
  free?: (dir: string) => number | null
  onStatus?: (s: PackStatus) => void
}

const SHA = /^[0-9a-f]{40}$/
const TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/
const GITHUB_HOSTS = new Set(['api.github.com', 'codeload.github.com', 'github.com', 'objects.githubusercontent.com'])
const MAX_FILES = 60_000
const LAUNCHER = LIVE_SCRIPT.join('/')

class SourceError extends Error {
  readonly kind: SourceFailKind
  readonly resetAtMs?: number
  constructor(kind: SourceFailKind, message: string, resetAtMs?: number) {
    super(message)
    this.kind = kind
    if (resetAtMs) this.resetAtMs = resetAtMs
  }
}

// Only GitHub over HTTPS (with no sign-in in the address); a local address only for the tests.
export function sourceAddressAllowed(url: string, allowLocal = false): boolean {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (u.username || u.password) return false
  if (u.protocol === 'https:' && GITHUB_HOSTS.has(u.hostname)) return true
  return allowLocal && u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')
}

// ---- The record (<data>/engine-source.json) ----

export function readSourceRecord(data: string): SourceRecord {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(data, SOURCE_RECORD), 'utf8'))
    return r && typeof r === 'object' ? (r as SourceRecord) : {}
  } catch {
    return {}
  }
}

export function writeSourceRecord(data: string, rec: SourceRecord): void {
  fs.mkdirSync(data, { recursive: true })
  const file = path.join(data, SOURCE_RECORD)
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 2))
  fs.renameSync(tmp, file)
}

// A copy the tab can start: its folder is still there with the live launcher in it.
export const usableCopy = (c: SourceCopy | undefined | null): c is SourceCopy => !!c && typeof c.dir === 'string' && path.isAbsolute(c.dir) && fs.existsSync(path.join(c.dir, ...LIVE_SCRIPT))

// Games of the user's own inside a copy (folders under apps/ the release didn't have): such a copy is never
// swapped for a newer one, so nothing of theirs drops out of sight.
export function ownGamesIn(c: SourceCopy): string[] {
  if (!c.apps) return []
  try {
    return fs
      .readdirSync(path.join(c.dir, 'apps'), { withFileTypes: true })
      .filter((d) => d.isDirectory() && !c.apps!.includes(d.name))
      .map((d) => d.name)
  } catch {
    return []
  }
}

// ---- GitHub ----

const HEADERS = { Accept: 'application/vnd.github+json', 'User-Agent': 'Evani.App', 'X-GitHub-Api-Version': '2022-11-28' }

async function ask(f: typeof fetch, url: string, allowLocal: boolean, timeoutMs = 30_000): Promise<Response> {
  let r: Response
  try {
    r = await f(url, { headers: HEADERS, redirect: 'follow', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) })
  } catch (e) {
    throw new SourceError('offline', `GitHub didn’t answer (${(e as Error).message})`)
  }
  if (r.url && !sourceAddressAllowed(r.url, allowLocal)) throw new SourceError('unusable', 'GitHub sent the download somewhere else')
  if (r.status === 429 || (r.status === 403 && r.headers.get('x-ratelimit-remaining') === '0')) {
    const reset = Number(r.headers.get('x-ratelimit-reset'))
    throw new SourceError('rate-limit', `GitHub answered ${r.status}`, Number.isFinite(reset) && reset > 0 ? reset * 1000 : undefined)
  }
  if (r.status >= 500) throw new SourceError('offline', `GitHub answered ${r.status}`)
  return r
}

async function askJson(f: typeof fetch, url: string, allowLocal: boolean): Promise<Record<string, unknown> | null> {
  const r = await ask(f, url, allowLocal)
  if (r.status === 404) return null
  if (!r.ok) throw new SourceError('unusable', `GitHub answered ${r.status}`)
  try {
    const j = await r.json()
    return j && typeof j === 'object' ? (j as Record<string, unknown>) : null
  } catch {
    throw new SourceError('offline', 'GitHub’s answer was cut off')
  }
}

// ---- The archive: git's own tar (pax headers, one top folder), unpacked with each file's blob hash ----

interface Unpacked {
  files: Map<string, { sha: string; size: number }>
  commit: string | null // the archive's own note of its commit (pax global header "comment")
}

function paxRecords(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {}
  let at = 0
  while (at < buf.length) {
    const sp = buf.indexOf(0x20, at)
    if (sp < 0) break
    const len = parseInt(buf.subarray(at, sp).toString('ascii'), 10)
    if (!Number.isFinite(len) || len <= 0 || at + len > buf.length) break
    const rec = buf.subarray(sp + 1, at + len - 1).toString('utf8')
    const eq = rec.indexOf('=')
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1)
    at += len
  }
  return out
}

export async function unpackGitTarGz(file: string, dest: string, o: { maxBytes: number; onFile?: (n: number) => void }): Promise<Unpacked> {
  const root = path.resolve(dest)
  const files = new Map<string, { sha: string; size: number }>()
  let commit: string | null = null
  let buf: Buffer = Buffer.alloc(0)
  let left = 0
  let pad = 0
  let kind: 'file' | 'meta' | 'skip' = 'skip'
  let meta: Buffer[] = []
  let metaType = ''
  let nextName: string | null = null
  let out: fs.WriteStream | null = null
  let hash: crypto.Hash | null = null
  let rel = ''
  let size = 0
  let total = 0
  let ended = false
  const field = (h: Buffer, at: number, len: number) => h.subarray(at, at + len).toString('utf8').replace(/\0.*$/s, '')

  const finishFile = async () => {
    const w = out as fs.WriteStream | null
    if (w) await new Promise<void>((r) => w.end(() => r()))
    if (hash) files.set(rel, { sha: hash.digest('hex'), size })
    out = null
    hash = null
    o.onFile?.(files.size)
  }
  const finishMeta = () => {
    const b = Buffer.concat(meta)
    meta = []
    if (metaType === 'L') nextName = b.toString('utf8').replace(/\0+$/, '')
    else {
      const p = paxRecords(b)
      if (metaType === 'g' && p.comment && SHA.test(p.comment.trim())) commit = p.comment.trim()
      if (metaType === 'x' && p.path) nextName = p.path
    }
  }
  const header = async (h: Buffer) => {
    const sizeText = field(h, 124, 12).trim()
    if (!/^[0-7]*$/.test(sizeText)) throw new Error('a damaged header in the archive')
    size = parseInt(sizeText || '0', 8)
    left = size
    pad = (512 - (size % 512)) % 512
    const type = String.fromCharCode(h[156] || 48)
    if (type === 'g' || type === 'x' || type === 'L') {
      kind = 'meta'
      metaType = type
      if (size > 1024 * 1024) throw new Error('a damaged header in the archive')
      if (size === 0) finishMeta()
      return
    }
    const prefix = field(h, 345, 155)
    const name = nextName ?? (prefix ? `${prefix}/${field(h, 0, 100)}` : field(h, 0, 100))
    nextName = null
    // git's archive puts everything under one top folder (<repo>-<commit>/): it is dropped.
    const parts = name.split('/').filter(Boolean)
    parts.shift()
    rel = parts.join('/')
    if (type === '5' || !rel) {
      kind = 'skip'
      return
    }
    if (type !== '0') throw new Error(`the archive holds a link or something other than files (${rel.slice(0, 200)})`)
    if (parts.some((p) => p === '..' || p === '.' || p.includes('\\') || p.includes(':'))) throw new Error(`the archive names a file outside its folder (${rel.slice(0, 200)})`)
    const abs = path.resolve(root, ...parts)
    if (!abs.startsWith(root + path.sep)) throw new Error(`the archive names a file outside its folder (${rel.slice(0, 200)})`)
    if (files.has(rel)) throw new Error(`the archive holds ${rel.slice(0, 200)} twice`)
    if (files.size >= MAX_FILES) throw new Error('the archive holds far more files than the engine has')
    total += size
    if (total > o.maxBytes) throw new Error('the archive is bigger than the engine’s file list says')
    kind = 'file'
    await fs.promises.mkdir(path.dirname(abs), { recursive: true })
    out = fs.createWriteStream(abs)
    hash = crypto.createHash('sha1').update(`blob ${size}\0`)
    if (size === 0) await finishFile()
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
            if (kind === 'meta') meta.push(Buffer.from(part))
            else if (kind === 'file') {
              hash!.update(part)
              await new Promise<void>((r, j) => out!.write(part, (e) => (e ? j(e) : r())))
            }
            if (left === 0) {
              if (kind === 'meta') finishMeta()
              else if (kind === 'file') await finishFile()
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
          const h = Buffer.from(buf.subarray(0, 512))
          buf = buf.subarray(512)
          if (h.every((b) => b === 0)) {
            ended = true
            break
          }
          await header(h)
        }
        cb()
      } catch (e) {
        cb(e as Error)
      }
    }
  })
  await fs.promises.mkdir(root, { recursive: true })
  try {
    await pipeline(fs.createReadStream(file, { highWaterMark: 1 << 20 }), zlib.createGunzip(), sink)
  } finally {
    if (out) (out as fs.WriteStream).destroy()
  }
  if (left > 0) throw new Error('the archive ended early')
  return { files, commit }
}

// The archive into `file`, at most `maxBytes`, with the bytes so far.
async function downloadTo(f: typeof fetch, url: string, file: string, allowLocal: boolean, maxBytes: number, onBytes: (done: number, total?: number) => void): Promise<void> {
  const r = await ask(f, url, allowLocal, 30 * 60_000)
  if (r.status === 404) throw new SourceError('unusable', 'GitHub has no archive of that release')
  if (!r.ok || !r.body) throw new SourceError('offline', `GitHub answered ${r.status}`)
  const length = Number(r.headers.get('content-length'))
  const total = Number.isFinite(length) && length > 0 ? length : undefined
  let n = 0
  const fh = await fs.promises.open(file, 'w')
  const reader = r.body.getReader()
  try {
    for (;;) {
      let step: Awaited<ReturnType<typeof reader.read>>
      try {
        step = await reader.read()
      } catch (e) {
        throw new SourceError('offline', `the download stopped (${(e as Error).message})`)
      }
      if (step.done) break
      n += step.value.length
      if (n > maxBytes) throw new SourceError('damaged', 'the download is bigger than the engine’s file list says')
      await fh.write(step.value)
      onBytes(n, total)
    }
  } finally {
    await fh.close()
  }
}

// ---- Fetch one release, check it, place it ----

export async function fetchEngineSource(o: SourceOptions): Promise<SourceResult> {
  const f = o.fetch ?? fetch
  const now = o.now ?? Date.now
  const allowLocal = !!o.allowLocal
  const status = (s: PackStatus) => o.onStatus?.({ from: 'github', ...s })
  const api = o.api.replace(/\/+$/, '')
  const codeload = o.codeload.replace(/\/+$/, '')
  if (!REPO.test(o.repo) || !sourceAddressAllowed(api, allowLocal) || !sourceAddressAllowed(codeload, allowLocal)) return { ok: false, kind: 'unusable', reason: 'the engine’s address isn’t GitHub' }
  const work = path.join(o.data, SOURCE_INCOMING)
  let incoming = ''
  try {
    // 1. The release: GitHub's latest (never a draft or pre-release), else the pinned tag.
    const latest = await askJson(f, `${api}/repos/${o.repo}/releases/latest`, allowLocal)
    let tag = latest && latest.draft !== true && latest.prerelease !== true && typeof latest.tag_name === 'string' ? latest.tag_name : null
    if (!tag) tag = o.tag
    if (!tag) throw new SourceError('no-release', 'no release on GitHub')
    if (!TAG.test(tag)) throw new SourceError('unusable', 'its release has an odd name')
    // 2. Its commit.
    const c = await askJson(f, `${api}/repos/${o.repo}/commits/${encodeURIComponent(tag)}`, allowLocal)
    const commit = typeof c?.sha === 'string' ? c.sha.toLowerCase() : ''
    if (!SHA.test(commit)) throw new SourceError('unusable', `release ${tag} names no commit`)
    const rec = readSourceRecord(o.data)
    if (rec.current?.commit === commit && usableCopy(rec.current)) {
      writeSourceRecord(o.data, { ...rec, checkedAt: now(), failures: 0 })
      return { ok: true, dir: rec.current.dir, tag: rec.current.tag, commit, updated: false }
    }
    if (rec.current && usableCopy(rec.current) && ownGamesIn(rec.current).length) {
      writeSourceRecord(o.data, { ...rec, checkedAt: now(), failures: 0 })
      return { ok: true, dir: rec.current.dir, tag: rec.current.tag, commit: rec.current.commit, updated: false, kept: 'own-games' }
    }
    // 3. The commit's full file list: what the copy must be, file for file.
    const tree = await askJson(f, `${api}/repos/${o.repo}/git/trees/${commit}?recursive=1`, allowLocal)
    if (!tree || !Array.isArray(tree.tree)) throw new SourceError('unusable', 'GitHub didn’t list its files')
    if (tree.truncated === true) throw new SourceError('unusable', 'it has too many files to check')
    const want = new Map<string, { sha: string; size: number }>()
    const apps = new Set<string>()
    for (const raw of tree.tree as Record<string, unknown>[]) {
      const p = String(raw?.path ?? '')
      if (raw?.type === 'commit' || raw?.mode === '120000') throw new SourceError('unusable', 'it has links or sub-projects in it')
      if (raw?.type !== 'blob') continue
      if (!p || p.startsWith('/') || p.split('/').some((x) => x === '..' || x === '.')) throw new SourceError('unusable', 'its file list names a file outside its folder')
      if (typeof raw.sha !== 'string' || !/^[0-9a-f]{40}$/.test(raw.sha)) throw new SourceError('unusable', 'its file list is damaged')
      want.set(p, { sha: raw.sha, size: Number(raw.size) || 0 })
      const m = /^apps\/([^/]+)\//.exec(p)
      if (m) apps.add(m[1])
    }
    if (want.size > MAX_FILES) throw new SourceError('unusable', 'it has too many files to check')
    if (!want.has(LAUNCHER)) throw new SourceError('unusable', 'it has no live launcher')
    if (!want.has('LICENSE')) throw new SourceError('unusable', 'it has no licence file')
    // 4. Room for it (its files, the archive, and some to spare).
    const bytes = [...want.values()].reduce((a, w) => a + w.size, 0)
    const free = (o.free ?? freeBytesOf)(o.data)
    if (free !== null && free < bytes * 2 + 64 * 1024 ** 2) throw new SourceError('no-space', `it needs about ${Math.max(0.1, Math.round(((bytes * 2) / 1024 ** 3) * 10) / 10)} GB`)
    // 5. The commit's archive.
    await fs.promises.mkdir(work, { recursive: true })
    const archive = path.join(work, `${commit}.tar.gz`)
    status({ phase: 'downloading', version: tag, done: 0 })
    await downloadTo(f, `${codeload}/${o.repo}/tar.gz/${commit}`, archive, allowLocal, bytes + 64 * 1024 ** 2, (done, total) => status({ phase: 'downloading', version: tag, done, ...(total ? { total } : {}) }))
    // 6. Unpacked, each file hashed as git does; then checked against the list.
    incoming = path.join(work, commit)
    await fs.promises.rm(incoming, { recursive: true, force: true })
    status({ phase: 'checking', version: tag, done: 0, total: want.size })
    let got: Unpacked
    try {
      got = await unpackGitTarGz(archive, incoming, { maxBytes: bytes + 1024 * 1024, onFile: (n) => status({ phase: 'checking', version: tag, done: Math.min(n, want.size), total: want.size }) })
    } catch (e) {
      throw new SourceError('damaged', (e as Error).message)
    } finally {
      await fs.promises.rm(archive, { force: true }).catch(() => {})
    }
    if (got.commit && got.commit !== commit) throw new SourceError('damaged', 'the archive is of another commit')
    for (const [p, w] of want) {
      const g = got.files.get(p)
      if (!g) throw new SourceError('damaged', `${p.slice(0, 200)} is missing`)
      if (g.sha !== w.sha) throw new SourceError('damaged', `${p.slice(0, 200)} is different`)
    }
    for (const p of got.files.keys()) if (!want.has(p)) throw new SourceError('damaged', `${p.slice(0, 200)} isn’t in its file list`)
    // 7. Placed with one rename; older copies stay where they are.
    status({ phase: 'placing', version: tag })
    const home = path.join(o.data, SOURCE_DIR)
    await fs.promises.mkdir(home, { recursive: true })
    const final = path.join(home, `evani-dev-${tag}-${commit.slice(0, 8)}`)
    if (fs.existsSync(final)) await fs.promises.rm(incoming, { recursive: true, force: true })
    else await fs.promises.rename(incoming, final)
    incoming = ''
    const copy: SourceCopy = { tag, commit, dir: final, installedAt: now(), apps: [...apps].sort() }
    if (!usableCopy(copy)) throw new SourceError('damaged', 'the placed copy has no live launcher')
    const fresh = readSourceRecord(o.data)
    const previous = [...(fresh.previous ?? []), ...(fresh.current && fresh.current.dir !== final ? [fresh.current] : [])].slice(-10)
    writeSourceRecord(o.data, { current: copy, ...(previous.length ? { previous } : {}), checkedAt: now(), failures: 0 })
    return { ok: true, dir: final, tag, commit, updated: true }
  } catch (e) {
    if (incoming) await fs.promises.rm(incoming, { recursive: true, force: true }).catch(() => {})
    if (e instanceof SourceError) return { ok: false, kind: e.kind, reason: e.message, ...(e.resetAtMs ? { resetAtMs: e.resetAtMs } : {}) }
    return { ok: false, kind: 'damaged', reason: (e as Error).message }
  }
}

// ---- When to fetch ----

export interface SourceRunnerDeps extends Omit<SourceOptions, 'onStatus' | 'now'> {
  enabled: () => boolean // never in a smoke test or an ordinary test instance
  localEngine: () => boolean // this PC has an engine of its own (a checkout, the default folder, an installed pack)
  setStatus: (s: PackStatus) => void
  later: (fn: () => void, ms: number) => { cancel: () => void }
  now?: () => number
  log?: (line: string) => void
}

export type SourceOutcome = 'off' | 'local' | 'fresh' | 'installed' | 'updated' | 'up-to-date' | 'kept' | 'failed'

export function createSourceRunner(d: SourceRunnerDeps) {
  const now = d.now ?? Date.now
  const log = d.log ?? (() => {})
  let running: Promise<SourceOutcome> | null = null
  let timer: { cancel: () => void } | null = null
  let active: SourceCopy | null | undefined // the copy this run of Evani.App uses (a newer one waits for the next start)

  const schedule = (ms: number) => {
    timer?.cancel()
    timer = d.later(() => {
      timer = null
      void run()
    }, Math.max(60_000, ms))
  }

  function activeCopy(): SourceCopy | null {
    if (active === undefined || (active && !usableCopy(active))) {
      const c = readSourceRecord(d.data).current
      active = usableCopy(c) ? c : null
    }
    return active
  }

  async function once(force: boolean): Promise<SourceOutcome> {
    if (!d.enabled()) return 'off'
    if (d.localEngine()) {
      timer?.cancel()
      timer = null
      return 'local'
    }
    const rec = readSourceRecord(d.data)
    const have = activeCopy()
    if (have && !force && rec.checkedAt && now() - rec.checkedAt < SOURCE_CHECK_EVERY_MS) {
      schedule(rec.checkedAt + SOURCE_CHECK_EVERY_MS - now())
      return 'fresh'
    }
    if (!have) d.setStatus({ phase: 'downloading', from: 'github', done: 0 })
    const r = await fetchEngineSource({ ...d, now, onStatus: (s) => (!have ? d.setStatus(s) : undefined) })
    if (r.ok) {
      if (!have) {
        active = readSourceRecord(d.data).current ?? null
        d.setStatus({ phase: 'ready', from: 'github', version: r.tag })
        log(`[engine] downloaded engine ${r.tag} (${r.commit.slice(0, 8)}) from GitHub`)
      } else if (r.updated) log(`[engine] engine ${r.tag} downloaded from GitHub; used from the next start`)
      else if (r.kept) log('[engine] a newer engine is on GitHub; this copy holds games of your own, so it stays')
      schedule(SOURCE_CHECK_EVERY_MS)
      return !have ? 'installed' : r.updated ? 'updated' : r.kept ? 'kept' : 'up-to-date'
    }
    const failures = (rec.failures ?? 0) + 1
    const wait = sourceRetryDelay(r.kind, failures, r.resetAtMs ?? null, now())
    log(`[engine] the engine couldn’t be fetched from GitHub: ${r.reason}`)
    const latest = readSourceRecord(d.data)
    if (have) {
      // The copy here keeps working; the next look is tomorrow.
      writeSourceRecord(d.data, { ...latest, checkedAt: now(), lastError: { kind: r.kind, at: now(), reason: r.reason } })
      schedule(SOURCE_CHECK_EVERY_MS)
      return 'failed'
    }
    writeSourceRecord(d.data, { ...latest, failures, lastError: { kind: r.kind, at: now(), reason: r.reason } })
    const words = sourceFailWords(r.kind, wait, r.kind === 'offline' || r.kind === 'rate-limit' ? undefined : r.reason)
    d.setStatus({ phase: r.kind === 'no-space' ? 'no-space' : 'failed', from: 'github', message: words.message, fix: words.fix })
    schedule(wait)
    return 'failed'
  }

  function run(o: { force?: boolean } = {}): Promise<SourceOutcome> {
    if (running) return running
    running = once(!!o.force).finally(() => (running = null))
    return running
  }

  return {
    run,
    busy: () => !!running,
    active: activeCopy,
    stop: () => {
      timer?.cancel()
      timer = null
    }
  }
}

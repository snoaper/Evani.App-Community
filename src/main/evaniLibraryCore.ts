// The Evani Library on this PC, without Electron: the background download of the library from the website into one
// copy shared by every project (design: .evani/tmp/evani-library/design.md 2.6; the format and its checks:
// platform/protocol/library.ts; states and words: src/shared/evaniLibrary.ts; wiring: src/main/evaniLibrary.ts; tests:
// tests/evaniLibrary.test.mjs, temp folders only).
//
// The owner, 10 Nov 2026: "The library pulls from the website. Every time something is updated, it grabs it straight
// away. It doesn't have to wait for an update of the actual application." "Everything in the background after install
// (but in stages, so only so many at a time)". "remember this is a library shared across all projects".
//
//   check     GET <play>/library/<stage>/manifest.json with If-None-Match (304: nothing to do); the API route
//             /v1/public/library when the file host fails. The manifest is read strictly (readLibraryManifest), its
//             builder signature checked (verifyViewer) BEFORE anything downloads, then its min_app and its rev (never
//             lower than the one in use).
//   download  the files it names that aren't here yet, by SHA-256, from addresses made from the hash (blobKey), never
//             from the manifest: stage 1, then 2, then 3; in the background at most 2 at once, batches of at most
//             8 files or 4 MB with a 15 s pause between, waiting while the PC is busy; on Open or Refresh 4 at once, no
//             pauses. Files over 1 MB go on from where a cut stopped them (HTTP Range, enginePackCore's download). Each
//             file: its stored bytes' hash and size, then (gzip copies) unzipped with a size cap and the raw hash and
//             size. A mismatch is never used: the part is deleted and the file fetched again; the same file twice and
//             that manifest is left alone until evani.app publishes a new one.
//   switch    only when every file of the new manifest is here and checked: current -> previous, new -> current, each
//             written to a temp file and renamed. Then clean-up: blobs neither of them uses, and cut-off parts older
//             than 7 days, only inside this folder.
//
// On disk (<userData>/evani-library): blobs/<sha256> (checked raw bytes), partial/<sha256>[.gz].part (resume),
// current.json / previous.json / next.json ({ text: the manifest as served, etag, from, savedAt }: read and checked
// again every start), state.json (last check, failures per file, a manifest left alone). Paths in the manifest never
// touch the disk: files are stored by hash only, and fileFor() maps a library path to its blob through the manifest.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { appAtLeast, blobKey, manifestKey, readLibraryManifest, safeLibraryPath, SHA256_RE, storedOf, verifyViewer, LIBRARY_LIMITS, type LibraryFile, type LibraryKeys, type LibraryManifest } from '../../platform/protocol/library'
import { download, freeBytesOf, hashFile } from './enginePackCore'
import { LIBRARY_LIMITS_APP, arrivingWords, libraryWords, type LibraryProgress, type LibrarySource, type LibraryState, type LibraryView } from '../shared/evaniLibrary'

export interface LibraryDeps {
  dir: string // <userData>/evani-library (tests: a temp folder of their own)
  source(): LibrarySource | null // where this Evani server's library is (librarySourceOf)
  keys(source: LibrarySource): LibraryKeys // the builder keys a library must be signed by
  appVersion: string
  fetch: typeof fetch
  now(): number
  sleep?(ms: number): Promise<void> // the pauses between batches (tests: instant)
  busy?(): boolean // the computer queue says the PC is busy: background downloads wait
  freeBytes?(dir: string): number | null
  onChange?(view: LibraryView): void
  log?(line: string): void
  limits?: Partial<typeof LIBRARY_LIMITS_APP>
}

interface Saved {
  text: string // the manifest exactly as served
  etag: string | null
  from: 'host' | 'api'
  savedAt: number
}
interface Held {
  m: LibraryManifest
  saved: Saved
}
interface Problem {
  state: LibraryState
  cause: string
  httpStatus?: number
  twice?: boolean
  needBytes?: number
}
interface StateFile {
  checkedAt: number | null
  failures: Record<string, number> // stored name -> mismatches in a row
  blockedRev: number | null // a manifest whose file failed twice: left alone until a newer one
}

type Fetched = { kind: 'same'; from: 'host' | 'api' } | { kind: 'new'; text: string; etag: string | null; from: 'host' | 'api' } | { kind: 'none' } | { kind: 'net'; cause: string } | { kind: 'http'; status: number }
type FileResult = { ok: true } | { ok: false; kind: 'mismatch'; cause: string } | { ok: false; kind: 'net'; cause: string } | { ok: false; kind: 'http'; status: number }

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const sha256 = (b: Buffer): string => crypto.createHash('sha256').update(b).digest('hex')
const errText = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 200)

export function createLibrary(d: LibraryDeps) {
  if (!path.isAbsolute(d.dir)) throw new Error('evaniLibrary: the cache folder must be an absolute path')
  const L = { ...LIBRARY_LIMITS_APP, ...(d.limits ?? {}) }
  const dir = path.resolve(d.dir)
  const blobsDir = path.join(dir, 'blobs')
  const partDir = path.join(dir, 'partial')
  const fileOf = (name: 'current' | 'previous' | 'next' | 'state') => path.join(dir, `${name}.json`)
  const log = (line: string) => d.log?.(`[evani-library] ${line}`)
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => (setTimeout(r, ms) as { unref?: () => void }).unref?.()))
  const freeBytes = d.freeBytes ?? freeBytesOf

  // ---- What is kept on disk ----

  const writeAtomic = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`
    fs.writeFileSync(tmp, text)
    fs.renameSync(tmp, file)
  }
  const readJson = (file: string): unknown => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      return null
    }
  }

  // A saved manifest is checked again, as strictly as a new one: the format, the signature, the stage.
  function accept(text: string, src: LibrarySource): LibraryManifest | Problem {
    const m = readLibraryManifest(text)
    if (typeof m === 'string') return { state: 'server-error', cause: `the manifest was refused: ${m}` }
    if (m.stage !== src.stage) return { state: 'server-error', cause: `the manifest is for the ${m.stage} library, not ${src.stage}` }
    const bad = verifyViewer(m.viewer, d.keys(src))
    if (bad) return { state: 'unsigned', cause: `the library build was refused: ${bad}` }
    return m
  }
  function loadHeld(name: 'current' | 'previous' | 'next', src: LibrarySource | null): Held | null {
    const raw = readJson(fileOf(name))
    if (!src || !isObj(raw) || typeof raw.text !== 'string') return null
    const m = accept(raw.text, src)
    if ('state' in m) {
      log(`the saved ${name} library isn't used: ${m.cause}`)
      return null
    }
    return { m, saved: { text: raw.text, etag: typeof raw.etag === 'string' ? raw.etag : null, from: raw.from === 'api' ? 'api' : 'host', savedAt: Number(raw.savedAt) || 0 } }
  }
  const saveHeld = (name: 'current' | 'previous' | 'next', h: Held | null) => {
    if (h) writeAtomic(fileOf(name), JSON.stringify(h.saved))
    else fs.rmSync(fileOf(name), { force: true })
  }

  const st0 = readJson(fileOf('state'))
  const st: StateFile = {
    checkedAt: isObj(st0) && typeof st0.checkedAt === 'number' ? st0.checkedAt : null,
    failures: isObj(st0) && isObj(st0.failures) ? Object.fromEntries(Object.entries(st0.failures).filter(([k, v]) => /^[0-9a-f]{64}(\.gz)?$/.test(k) && Number.isInteger(v))) as Record<string, number> : {},
    blockedRev: isObj(st0) && Number.isInteger(st0.blockedRev) ? st0.blockedRev : null
  }
  const saveState = () => writeAtomic(fileOf('state'), JSON.stringify(st))

  const src0 = d.source()
  let current = loadHeld('current', src0)
  let previous = loadHeld('previous', src0)
  let next = loadHeld('next', src0)
  if (next && current && next.m.rev <= current.m.rev) next = null

  // ---- State and what the UI is told ----

  let problem: Problem | null = null
  let progress: LibraryProgress | null = null
  let running: Promise<void> | null = null
  let downloading = false
  let wantCheck = false
  let foreground = false
  let lastEmit = 0
  const verified = new Set<string>() // blobs hashed in this run of the app (raw sha256)
  const wakers = new Set<() => void>()

  const blobPath = (raw: string): string => {
    if (!SHA256_RE.test(raw)) throw new Error('not a hash')
    return path.join(blobsDir, raw)
  }
  // Is this file's checked copy here? Hashed once per run of the app; a copy that no longer matches is deleted.
  async function present(f: LibraryFile): Promise<boolean> {
    if (verified.has(f.sha256)) return true
    const p = blobPath(f.sha256)
    try {
      const s = fs.lstatSync(p)
      if (!s.isFile() || s.size !== f.size) return false
      if ((await hashFile(p)) !== f.sha256) {
        log(`a saved file no longer matched its check and was removed (${f.path})`)
        fs.rmSync(p, { force: true })
        return false
      }
      verified.add(f.sha256)
      return true
    } catch {
      return false
    }
  }
  const presentSync = (f: LibraryFile): boolean => verified.has(f.sha256)
  const uniqueFiles = (m: LibraryManifest): LibraryFile[] => {
    const seen = new Set<string>()
    return m.viewer.files.filter((f) => (seen.has(f.sha256) ? false : (seen.add(f.sha256), true)))
  }

  function stateNow(): LibraryState {
    const ready = !!current && uniqueFiles(current.m).every(presentSync)
    if (problem) {
      if ((problem.state === 'offline' || problem.state === 'server-error') && !ready) return problem.state === 'offline' ? 'offline-empty' : 'server-error'
      return problem.state
    }
    if (downloading && progress) return ready ? 'updating' : 'preparing'
    if (ready) return 'ready'
    if (!d.source()) return 'none'
    return 'preparing'
  }

  function view(): LibraryView {
    const state = stateNow()
    const ready = !!current && uniqueFiles(current.m).every(presentSync)
    const m = current?.m ?? null
    const savedAt = ready && m ? m.published_at : null
    const latest = next?.m ?? m
    const arriving = latest ? latest.assets.filter((a) => a.state === 'arriving').length : 0
    return {
      state,
      words: libraryWords({ state, assets: m?.assets.length ?? 0, checkedAt: st.checkedAt, now: d.now(), progress, savedAt, httpStatus: problem?.httpStatus ?? null, twice: problem?.twice, needBytes: problem?.needBytes }),
      arriving: arrivingWords(arriving),
      arrivingCount: arriving,
      ready,
      rev: ready && m ? m.rev : null,
      assets: ready && m ? m.assets.length : 0,
      savedAt,
      checkedAt: st.checkedAt,
      progress: progress ? { ...progress } : null,
      busy: !!running
    }
  }

  const emit = (force = true) => {
    const t = d.now()
    if (!force && t - lastEmit < 400) return
    lastEmit = t
    try {
      d.onChange?.(view())
    } catch {
      // A listener's trouble isn't the library's.
    }
  }
  function setProblem(p: Problem | null) {
    const was = problem
    problem = p
    if (p && (was?.state !== p.state || was?.cause !== p.cause)) log(`${p.state}: ${p.cause}`)
    if (!p && was) log(`${was.state} cleared`)
  }

  // ---- Pauses that an Open or Refresh cuts short ----

  function pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const w = () => resolve()
      wakers.add(w)
      void sleep(ms).then(() => {
        wakers.delete(w)
        resolve()
      })
    })
  }
  const wake = () => {
    for (const w of [...wakers]) w()
    wakers.clear()
  }

  // ---- Fetching ----

  async function timed(url: string, init: RequestInit, ms: number): Promise<Response> {
    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(new Error('timed out')), ms)
    ;(t as { unref?: () => void }).unref?.()
    try {
      return await d.fetch(url, { ...init, cache: 'no-store', signal: ac.signal })
    } finally {
      clearTimeout(t)
    }
  }
  async function readCapped(r: Response, max: number): Promise<Buffer | null> {
    if (Number(r.headers.get('content-length') ?? 0) > max) {
      await r.body?.cancel().catch(() => {})
      return null
    }
    if (!r.body) return Buffer.alloc(0)
    const reader = r.body.getReader()
    const parts: Uint8Array[] = []
    let n = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      n += value.length
      if (n > max) {
        await reader.cancel().catch(() => {})
        return null
      }
      parts.push(value)
    }
    return Buffer.concat(parts)
  }

  async function getManifest(src: LibrarySource): Promise<Fetched> {
    const latest = next ?? current
    const tryOne = async (from: 'host' | 'api'): Promise<Fetched> => {
      const url = from === 'host' ? `${src.play}/${manifestKey(src.stage)}` : `${src.api}/v1/public/library`
      const etag = latest && latest.saved.from === from ? latest.saved.etag : null
      let r: Response
      try {
        r = await timed(url, { headers: etag ? { 'if-none-match': etag } : {} }, L.timeoutMs)
      } catch (e) {
        return { kind: 'net', cause: `${from === 'host' ? 'the file host' : 'the server'} couldn't be reached (${errText(e)})` }
      }
      if (r.status === 304) {
        await r.body?.cancel().catch(() => {})
        return latest ? { kind: 'same', from } : { kind: 'http', status: 304 }
      }
      if (r.status === 404 && from === 'api') {
        await r.body?.cancel().catch(() => {})
        return { kind: 'none' }
      }
      if (r.status !== 200) {
        await r.body?.cancel().catch(() => {})
        return { kind: 'http', status: r.status }
      }
      let body: Buffer | null
      try {
        body = await readCapped(r, LIBRARY_LIMITS.manifestBytes)
      } catch (e) {
        return { kind: 'net', cause: `the manifest was cut off (${errText(e)})` }
      }
      if (!body) return { kind: 'http', status: 413 }
      return { kind: 'new', text: body.toString('utf8'), etag: r.headers.get('etag'), from }
    }
    const host = await tryOne('host')
    if (host.kind === 'same' || host.kind === 'new') return host
    const api = await tryOne('api')
    if (api.kind === 'same' || api.kind === 'new' || api.kind === 'none') return api
    // Neither answered: offline when nothing answered at all, else the error a server gave.
    if (host.kind === 'net' && api.kind === 'net') return host
    return host.kind === 'http' ? host : api
  }

  // One check: is there a newer library? Nothing downloads here, and nothing of a refused manifest is ever used.
  async function checkOnce(): Promise<void> {
    const src = d.source()
    if (!src) {
      setProblem(null)
      return
    }
    const r = await getManifest(src)
    if (r.kind === 'net') return setProblem({ state: 'offline', cause: r.cause })
    if (r.kind === 'http') return setProblem({ state: 'server-error', cause: `evani.app answered ${r.status}`, httpStatus: r.status })
    st.checkedAt = d.now()
    saveState()
    if (r.kind === 'none') {
      setProblem(current ? null : { state: 'none', cause: 'no library has been published yet' })
      return
    }
    if (r.kind === 'same') {
      if (problem && problem.state !== 'mismatch') setProblem(null)
      return
    }
    const m = accept(r.text, src)
    if ('state' in m) return setProblem(m)
    if (!appAtLeast(d.appVersion, m.min_app)) return setProblem({ state: 'too-new', cause: `it needs Evani.App ${m.min_app} (this is ${d.appVersion})` })
    const latest = next ?? current
    const held: Held = { m, saved: { text: r.text, etag: r.etag, from: r.from, savedAt: d.now() } }
    if (latest && m.rev < latest.m.rev) {
      // Never back to an older library (a stale copy on the way): keep what is here.
      log(`an older library (rev ${m.rev}) was offered than the one here (rev ${latest.m.rev}); kept rev ${latest.m.rev}`)
      if (problem?.state !== 'mismatch') setProblem(null)
      return
    }
    if (latest && m.rev === latest.m.rev) {
      latest.saved.etag = r.etag
      latest.saved.from = r.from
      saveHeld(latest === next ? 'next' : 'current', latest)
      if (problem?.state !== 'mismatch') setProblem(null)
      return
    }
    log(`library rev ${m.rev} found (build ${m.viewer.build}, ${m.viewer.files.length} files, ${m.assets.length} assets)${current ? `; rev ${current.m.rev} stays in use until it is all here` : ''}`)
    next = held
    saveHeld('next', next)
    if (st.blockedRev !== null && st.blockedRev !== m.rev) {
      st.blockedRev = null
      st.failures = {}
      saveState()
    }
    setProblem(null)
  }

  // One file: downloaded into partial/, checked, and only then moved into blobs/.
  async function fetchFile(src: LibrarySource, f: LibraryFile, onBytes: (n: number) => void): Promise<FileResult> {
    const stored = storedOf(f)
    const name = f.gz ? `${stored.sha256}.gz` : stored.sha256
    const part = path.join(partDir, `${name}.part`)
    fs.mkdirSync(partDir, { recursive: true })
    fs.mkdirSync(blobsDir, { recursive: true })
    if (stored.size <= L.resumeOverBytes) fs.rmSync(part, { force: true })
    const url = `${src.play}/${blobKey(f)}`
    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(new Error('timed out')), L.fileTimeoutMs)
    ;(t as { unref?: () => void }).unref?.()
    const f2 = ((u: string, init: RequestInit = {}) => d.fetch(u, { ...init, signal: ac.signal })) as typeof fetch
    try {
      await download(f2, url, part, stored.size, (n) => {
        if (n > stored.size) throw new Error('too-long')
        onBytes(n)
      })
    } catch (e) {
      const why = errText(e)
      if (why === 'too-long') {
        ac.abort()
        fs.rmSync(part, { force: true })
        return { ok: false, kind: 'mismatch', cause: `${f.path} was longer than the manifest says` }
      }
      const status = /answered (\d{3})/.exec(why)
      if (status) return { ok: false, kind: 'http', status: Number(status[1]) }
      return { ok: false, kind: 'net', cause: `${f.path}: ${why}` }
    } finally {
      clearTimeout(t)
    }
    const bad = (cause: string): FileResult => {
      fs.rmSync(part, { force: true })
      return { ok: false, kind: 'mismatch', cause }
    }
    let size = 0
    try {
      size = fs.statSync(part).size
    } catch {
      return bad(`${f.path} didn't arrive`)
    }
    if (size !== stored.size || (await hashFile(part)) !== stored.sha256) return bad(`${f.path} didn't match its check (${size} of ${stored.size} bytes)`)
    const dest = blobPath(f.sha256)
    if (f.gz) {
      let raw: Buffer
      try {
        raw = zlib.gunzipSync(fs.readFileSync(part), { maxOutputLength: f.size + 1 })
      } catch {
        return bad(`${f.path}'s compressed copy couldn't be unpacked within its size`)
      }
      if (raw.length !== f.size || sha256(raw) !== f.sha256) return bad(`${f.path} didn't match its check once unpacked`)
      const tmp = `${dest}.tmp-${crypto.randomBytes(4).toString('hex')}`
      fs.writeFileSync(tmp, raw)
      fs.renameSync(tmp, dest)
      fs.rmSync(part, { force: true })
    } else {
      fs.renameSync(part, dest)
    }
    verified.add(f.sha256)
    return { ok: true }
  }

  // Downloads what the newest library needs, then switches to it. A cut stops the run; the next check goes on.
  async function downloadTarget(): Promise<void> {
    const src = d.source()
    if (!src) return
    let target = next
    if (!target && current) {
      const files = uniqueFiles(current.m)
      const have = await Promise.all(files.map(present))
      if (have.every(Boolean)) return
      target = current // a saved library with a file missing: fetch it again
    }
    if (!target) return
    const m = target.m
    if (st.blockedRev === m.rev) {
      setProblem({ state: 'mismatch', cause: `rev ${m.rev} is left alone: a file didn't match twice`, twice: true })
      return
    }
    const files = uniqueFiles(m)
    const have = await Promise.all(files.map(present))
    const missing = files.filter((_, i) => !have[i]).sort((a, b) => a.stage - b.stage || (a.path < b.path ? -1 : 1))
    if (missing.length) {
      const needRaw = missing.reduce((s, f) => s + storedOf(f).size + (f.gz ? f.size : 0), 0)
      const need = needRaw * 2 + L.diskSpareBytes
      const free = freeBytes(dir)
      if (free !== null && free < need) return setProblem({ state: 'disk-full', cause: `${free} bytes free, ${need} needed`, needBytes: need })
      const totalBytes = files.reduce((s, f) => s + storedOf(f).size, 0)
      const doneBytes = files.filter((_, i) => have[i]).reduce((s, f) => s + storedOf(f).size, 0)
      progress = { files: files.length - missing.length, totalFiles: files.length, bytes: doneBytes, totalBytes, foreground }
      downloading = true
      emit()
      const ok = await fetchAll(src, m, missing)
      downloading = false
      progress = null
      if (!ok) return emit()
    }
    switchTo(target)
  }

  // The staged, limited download. False when it stopped (a cut, a refusal, a re-check asked for).
  async function fetchAll(src: LibrarySource, m: LibraryManifest, missing: LibraryFile[]): Promise<boolean> {
    const queue = [...missing]
    const retried = new Set<string>()
    let first = true
    while (queue.length) {
      if (wantCheck) return false // a check was asked for: it runs first, then this goes on
      if (!first && !foreground) await pause(L.batchPauseMs)
      first = false
      if (wantCheck) return false
      while (!foreground && d.busy?.()) {
        log('waiting: the computer is busy')
        await pause(L.busyRecheckMs)
        if (wantCheck) return false
      }
      // The next batch: one stage at a time; in the background at most 8 files or 4 MB.
      const stage = queue[0].stage
      const batch: LibraryFile[] = []
      let bytes = 0
      while (queue.length && queue[0].stage === stage) {
        const f = queue[0]
        const b = storedOf(f).size
        if (!foreground && batch.length && (batch.length >= L.batchFiles || bytes + b > L.batchBytes)) break
        batch.push(queue.shift()!)
        bytes += b
      }
      if (progress) progress.foreground = foreground
      const results = await pool(batch, foreground ? L.foregroundAtOnce : L.backgroundAtOnce, async (f) => {
        let last = 0
        const r = await fetchFile(src, f, (n) => {
          if (progress) progress.bytes += n - last
          last = n
          emit(false)
        })
        if (progress) {
          if (!r.ok) progress.bytes -= last
          else progress.files += 1
        }
        return r
      })
      for (let i = 0; i < batch.length; i++) {
        const f = batch[i]
        const r = results[i]
        const key = f.gz ? `${storedOf(f).sha256}.gz` : f.sha256
        if (r.ok) {
          if (st.failures[key]) delete st.failures[key]
          continue
        }
        if (r.kind === 'net') {
          saveState()
          setProblem({ state: 'offline', cause: r.cause })
          return false
        }
        if (r.kind === 'http') {
          saveState()
          setProblem({ state: 'server-error', cause: `${f.path}: the file host answered ${r.status}`, httpStatus: r.status })
          return false
        }
        st.failures[key] = (st.failures[key] ?? 0) + 1
        if (st.failures[key] >= 2) {
          st.blockedRev = m.rev
          saveState()
          setProblem({ state: 'mismatch', cause: `${r.cause}; twice in a row, so rev ${m.rev} is left alone`, twice: true })
          return false
        }
        setProblem({ state: 'mismatch', cause: `${r.cause}; it will be fetched again` })
        if (!retried.has(key)) {
          retried.add(key)
          queue.push(f) // once more, at the end
        }
      }
      saveState()
      emit()
    }
    return true
  }

  async function pool<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
    const out: R[] = new Array(items.length)
    let i = 0
    await Promise.all(
      Array.from({ length: Math.min(n, items.length) }, async () => {
        while (i < items.length) {
          const k = i++
          out[k] = await fn(items[k])
        }
      })
    )
    return out
  }

  function switchTo(target: Held) {
    if (target !== current) {
      if (current) {
        saveHeld('previous', current)
        previous = current
      }
      saveHeld('current', target)
      current = target
      next = null
      saveHeld('next', null)
      log(`now using library rev ${target.m.rev} (build ${target.m.viewer.build}, ${target.m.assets.length} assets)`)
    }
    if (problem?.state === 'mismatch' && !problem.twice) setProblem(null)
    if (problem?.state === 'none') setProblem(null)
    cleanUp()
  }

  // Blobs that neither the library in use nor the one before it (nor one arriving) uses, and cut-off parts older than
  // 7 days. Only plain files directly in blobs/ and partial/, named the way this code names them; nothing else is
  // touched, links are never followed.
  function cleanUp(): { removed: number; bytes: number } {
    const keep = new Set<string>()
    for (const h of [current, previous, next]) if (h) for (const f of h.m.viewer.files) keep.add(f.sha256)
    let removed = 0
    let bytes = 0
    const sweep = (folder: string, drop: (name: string, s: fs.Stats) => boolean) => {
      let names: string[] = []
      try {
        names = fs.readdirSync(folder)
      } catch {
        return
      }
      for (const name of names) {
        const p = path.join(folder, name)
        if (path.dirname(p) !== folder) continue
        try {
          const s = fs.lstatSync(p)
          if (!s.isFile() || !drop(name, s)) continue
          fs.rmSync(p, { force: true })
          removed += 1
          bytes += s.size
        } catch {
          // Gone already, or in use: next time.
        }
      }
    }
    sweep(blobsDir, (name) => (SHA256_RE.test(name) && !keep.has(name)) || /^[0-9a-f]{64}\.tmp-[0-9a-f]{8}$/.test(name))
    sweep(partDir, (name, s) => /^[0-9a-f]{64}(\.gz)?\.part$/.test(name) && d.now() - s.mtimeMs > L.partMaxAgeMs)
    for (const sha of [...verified]) if (!keep.has(sha)) verified.delete(sha)
    if (removed) log(`cleaned up ${removed} file${removed === 1 ? '' : 's'} no longer used (${bytes} bytes)`)
    return { removed, bytes }
  }

  async function run(): Promise<void> {
    do {
      wantCheck = false
      try {
        // The saved library is checked first, so it can be used offline.
        if (current) await Promise.all(uniqueFiles(current.m).map(present))
        await checkOnce()
        if (problem && problem.state !== 'mismatch' && problem.state !== 'none') {
          // Can't reach the website (or it refused): the saved library stays in use; still finish a saved one that
          // lost a file only when the website answers.
          emit()
          continue
        }
        await downloadTarget()
      } catch (e) {
        setProblem({ state: 'server-error', cause: `the library update stopped: ${errText(e)}` })
        downloading = false
        progress = null
      }
      emit()
    } while (wantCheck)
  }

  return {
    dir,
    // A check (and the download it leads to). foreground: someone is waiting (Open, Refresh): 4 at once, no pauses.
    // A check asked for while one runs makes that run check again; it never starts a second download.
    async check(o: { foreground?: boolean; reason?: string } = {}): Promise<LibraryView> {
      if (o.foreground) foreground = true
      wantCheck = true
      wake()
      if (!running) {
        if (o.reason) log(`checking (${o.reason})`)
        running = run().finally(() => {
          running = null
          foreground = false
          emit()
        })
      }
      await running
      return view()
    },
    view,
    // The library in use (part 4: the viewer's /evani-library.json), or null.
    manifest: (): LibraryManifest | null => (current && uniqueFiles(current.m).every(presentSync) ? current.m : null),
    // A path inside the library in use -> its checked file on disk (part 4's server). Null for anything else: a path
    // the manifest doesn't list, or one that isn't a plain library path.
    fileFor(p: string): { path: string; file: string; type: string; size: number } | null {
      if (!current || !safeLibraryPath(p)) return null
      const f = current.m.viewer.files.find((x) => x.path === p)
      if (!f || !verified.has(f.sha256)) return null
      return { path: f.path, file: blobPath(f.sha256), type: f.type, size: f.size }
    },
    // Make sure the saved library's files are all here and checked (the start of the app; Open).
    async verify(): Promise<boolean> {
      if (!current) return false
      const have = await Promise.all(uniqueFiles(current.m).map(present))
      emit()
      return have.every(Boolean)
    },
    cleanUp,
    // Disk use of the cache (bytes in blobs/ and partial/).
    diskUse(): number {
      let n = 0
      for (const folder of [blobsDir, partDir]) {
        try {
          for (const name of fs.readdirSync(folder)) {
            const s = fs.lstatSync(path.join(folder, name))
            if (s.isFile()) n += s.size
          }
        } catch {
          // None yet.
        }
      }
      return n
    }
  }
}

export type EvaniLibrary = ReturnType<typeof createLibrary>

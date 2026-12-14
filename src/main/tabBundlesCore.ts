// Signed over-the-air updates of Evani.App's built-in tabs (Evani.commons), without Electron (docs/tab-bundle-updates.md;
// the format: platform/protocol/tabBundle.ts; the rule: Bible REPO-19; wired in tabBundles.ts and customTabsCore.ts).
//
// Evani.Dev's fixes to the tab reach people without a full app release, and never at the cost of safety:
//   - the manifest's signature is checked by the Rust shell (shell/src/tab_sign.rs: the owner's keys, signed offline)
//     BEFORE anything else is read or downloaded; without the shell (the archived Electron copy) nothing is taken;
//   - every file is downloaded by its SHA-256 and checked; the bundle lives in Evani.App's data folder; the copy shipped
//     with the app is never touched and is always the fallback;
//   - versions only go up (above the shipped copy and the highest one this PC ever took), so an older bundle can't be
//     pushed back; a manifest for a newer Evani.App (min_host) waits;
//   - its permissions and abilities must be exactly the shipped tab's (reasons aside): anything new waits for a full app
//     update, so an update can never widen what the tab may do;
//   - the ready handshake: a new bundle must call window.evani.loaded() within 10 s of its page being served, or Evani.App
//     goes back to the last good or the shipped copy at once and never tries that bundle again;
//   - the server's switch ("use the shipped copy", Expo's rollBackToEmbedded) takes every PC back to the shipped copy at once.
// A bundle downloaded while the tab is already open in this session waits for the next start (nothing swaps under a tab
// in use); going back to the shipped copy always happens at once.
//
// On disk: <dataDir>/<tab>/state.json, and one folder per bundle, <dataDir>/<tab>/<version>-<manifest sha12>/ holding
// manifest.json, manifest.json.minisig and files/ (the tab's own files, which Evani.App serves).

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  abilitiesDifference,
  abilitiesKey,
  bundleApiPath,
  bundlePathProblem,
  compareVersions,
  hostVersionOf,
  MAX_MANIFEST_BYTES,
  MAX_SIGNATURE_BYTES,
  READY_TIMEOUT_MS,
  readBundleManifest,
  SHA256_RE,
  UPDATABLE_TABS,
  type TabBundleManifest
} from '../../platform/protocol/tabBundle'

export type Verifier = (data: Buffer, signature: string) => Promise<{ ok: true; key: string; key_id?: string; trusted?: string } | { ok: false; why: string }>

export interface TabBundlesDeps {
  dataDir: string // <userData>/tab-bundles
  now(): number
  hostVersion(): string // this Evani.App's version
  server(): string | null // the Evani server's origin
  fetch: typeof fetch
  // The Rust shell's signature check (tab_sign.rs); null: not the Rust shell, so no bundle is ever taken.
  verifier(): Verifier | null
  // The shipped copy's folder (resources/builtin-tabs/<tab>), or null.
  shippedDir(tab: string): string | null
  // The tab to load changed (the window reads the list again, so an open tab reloads).
  changed?(tab: string): void
  later?(fn: () => void, ms: number): { cancel(): void }
  log?(line: string): void
}

export interface BundleRecord {
  version: string
  folder: string // under <dataDir>/<tab>/
  manifestSha256: string
  key: string // which key signed it (main, spare, test)
  minHost: string
  at: number // when it was taken
  good?: number // when it first said it was ready
  bad?: { at: number; why: string } // never used again
}

export interface TabBundleState {
  highest: string | null // the highest version ever taken here: nothing at or below it is taken again
  bundles: Record<string, BundleRecord>
  directive?: { useShipped: true; why: string; at: number } // the server's switch
  lastCheck?: number
  lastResult?: string
  refusals: { at: number; version?: string; why: string }[] // the last few, newest last
}

export interface ActiveBundle {
  tab: string
  version: string
  id: string // the folder name: what the page reports back
  dir: string // its files
}

export type CheckResult =
  | { took: string; activeNow: boolean }
  | { none: true }
  | { useShipped: true; why: string }
  | { same: true; version: string }
  | { refused: string; version?: string }
  | { failed: string }

const MAX_REFUSALS = 20
const KEEP_FOLDERS = 3
const CHECK_TIMEOUT_MS = 20_000
const FILE_TIMEOUT_MS = 60_000

const sha256 = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex')
const plain = (e: unknown) => String((e as Error)?.message ?? e)

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
  fs.renameSync(tmp, file)
}

export function readBundleState(raw: unknown): TabBundleState {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, any>) : {}
  const bundles: Record<string, BundleRecord> = {}
  for (const [v, r] of Object.entries(o.bundles && typeof o.bundles === 'object' ? o.bundles : {})) {
    const x = r as Record<string, any>
    if (x && typeof x.folder === 'string' && typeof x.manifestSha256 === 'string' && typeof x.version === 'string') bundles[v] = x as BundleRecord
  }
  return {
    highest: typeof o.highest === 'string' ? o.highest : null,
    bundles,
    ...(o.directive?.useShipped === true ? { directive: { useShipped: true as const, why: String(o.directive.why ?? ''), at: Number(o.directive.at) || 0 } } : {}),
    ...(typeof o.lastCheck === 'number' ? { lastCheck: o.lastCheck } : {}),
    ...(typeof o.lastResult === 'string' ? { lastResult: o.lastResult } : {}),
    refusals: Array.isArray(o.refusals) ? o.refusals.slice(-MAX_REFUSALS) : []
  }
}

// The shipped copy's tab.json: what an update must match.
function shippedTab(dir: string | null): { version: string; apiVersion: number; key: string; manifest: Record<string, unknown> } | null {
  if (!dir) return null
  const m = readJson(path.join(dir, 'tab.json')) as Record<string, unknown> | null
  if (!m || typeof m.version !== 'string') return null
  return { version: m.version, apiVersion: Number(m.apiVersion), key: abilitiesKey(m), manifest: m }
}

// Every file of a bundle folder against its manifest: nothing missing, changed or added. Null when it is intact.
export function folderProblem(filesDir: string, m: TabBundleManifest): string | null {
  const want = new Map(m.files.map((f) => [f.path, f]))
  const seen = new Set<string>()
  const walk = (abs: string, rel: string): string | null => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true })
    } catch {
      return 'its folder is missing'
    }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name
      const full = path.join(abs, e.name)
      if (e.isSymbolicLink()) return `${r} is a link`
      if (e.isDirectory()) {
        const p = walk(full, r)
        if (p) return p
        continue
      }
      const f = want.get(r)
      if (!f) return `${r} isn't in its manifest`
      const body = fs.readFileSync(full)
      if (body.length !== f.size || sha256(body) !== f.sha256) return `${r} was changed`
      seen.add(r)
    }
    return null
  }
  const p = walk(filesDir, '')
  if (p) return p
  for (const f of m.files) if (!seen.has(f.path)) return `${f.path} is missing`
  return null
}

export function createTabBundles(deps: TabBundlesDeps) {
  const log = (line: string) => deps.log?.(`[tab-bundles] ${line}`)
  const later = deps.later ?? ((fn: () => void, ms: number) => {
    const t = setTimeout(fn, ms)
    t.unref?.()
    return { cancel: () => clearTimeout(t) }
  })
  const tabRoot = (tab: string) => path.join(deps.dataDir, tab)
  const stateFile = (tab: string) => path.join(tabRoot(tab), 'state.json')

  // This session: which bundle each tab runs, whether its page was served (then a new download waits for the next
  // start), and the ready handshake's timer.
  const active = new Map<string, ActiveBundle | null>()
  const served = new Set<string>()
  const pending = new Map<string, { id: string; timer: { cancel(): void } | null; sawInit: boolean }>()
  const checking = new Map<string, Promise<CheckResult>>()

  function load(tab: string): TabBundleState {
    return readBundleState(readJson(stateFile(tab)))
  }
  function save(tab: string, s: TabBundleState): void {
    try {
      writeJsonAtomic(stateFile(tab), s)
    } catch (e) {
      log(`couldn't save ${tab}'s state: ${plain(e)}`)
    }
  }
  function refuse(tab: string, s: TabBundleState, why: string, version?: string): CheckResult {
    s.refusals = [...s.refusals, { at: deps.now(), ...(version ? { version } : {}), why }].slice(-MAX_REFUSALS)
    s.lastResult = `refused${version ? ` ${version}` : ''}: ${why}`
    save(tab, s)
    log(`${tab}: refused${version ? ` ${version}` : ''}: ${why}`)
    return { refused: why, ...(version ? { version } : {}) }
  }

  const host = () => hostVersionOf(deps.hostVersion()) ?? '0.0.0'

  // Can this stored bundle run here now? Its signature is checked again (by the shell), and every file.
  async function usable(tab: string, r: BundleRecord, shipped: NonNullable<ReturnType<typeof shippedTab>>, verify: Verifier): Promise<{ ok: true; dir: string } | { ok: false; why: string }> {
    if (r.bad) return { ok: false, why: r.bad.why }
    if (compareVersions(r.version, shipped.version) <= 0) return { ok: false, why: `the shipped copy (${shipped.version}) is as new` }
    const dir = path.join(tabRoot(tab), r.folder)
    let text: string
    let sig: string
    try {
      text = fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')
      sig = fs.readFileSync(path.join(dir, 'manifest.json.minisig'), 'utf8')
    } catch {
      return { ok: false, why: 'its manifest is gone' }
    }
    if (sha256(text) !== r.manifestSha256) return { ok: false, why: 'its manifest was changed' }
    const v = await verify(Buffer.from(text), sig)
    if (!v.ok) return { ok: false, why: `its signature: ${v.why}` }
    const read = readBundleManifest(text)
    if (!read.ok) return { ok: false, why: read.why }
    const m = read.manifest
    if (m.tab !== tab || m.version !== r.version) return { ok: false, why: 'its manifest is for another tab or version' }
    if (compareVersions(m.min_host, host()) > 0) return { ok: false, why: `it needs Evani.App ${m.min_host} or newer` }
    if (abilitiesKey(m.declares) !== shipped.key) return { ok: false, why: `it asks for other abilities than this Evani.App's copy (${abilitiesDifference(shipped.manifest, m.declares).join('; ')}); it waits for a full app update` }
    const files = path.join(dir, 'files')
    const problem = folderProblem(files, m)
    if (problem) return { ok: false, why: `its files: ${problem}` }
    const tj = readJson(path.join(files, 'tab.json')) as Record<string, unknown> | null
    if (!tj || abilitiesKey(tj) !== shipped.key || tj.apiVersion !== shipped.apiVersion) return { ok: false, why: 'its tab.json asks for other abilities' }
    // Its real path (the tab host checks every served file is inside it, by real path).
    return { ok: true, dir: fs.realpathSync.native(files) }
  }

  // Which copy runs: the newest usable bundle (provenOnly: only one that has said it was ready before), else the shipped one.
  async function decide(tab: string, o: { provenOnly?: boolean } = {}): Promise<ActiveBundle | null> {
    const s = load(tab)
    if (s.directive) return null
    const verify = deps.verifier()
    const shipped = shippedTab(deps.shippedDir(tab))
    if (!verify || !shipped) return null
    const list = Object.values(s.bundles).filter((r) => !r.bad && (!o.provenOnly || r.good)).sort((a, b) => compareVersions(b.version, a.version))
    for (const r of list) {
      const u = await usable(tab, r, shipped, verify)
      if (u.ok) return { tab, version: r.version, id: r.folder, dir: u.dir }
      log(`${tab} ${r.version} isn't used: ${u.why}`)
    }
    return null
  }

  function setActive(tab: string, a: ActiveBundle | null, why: string): void {
    const before = active.get(tab) ?? null
    active.set(tab, a)
    const p = pending.get(tab)
    if (p && p.id !== a?.id) {
      p.timer?.cancel()
      pending.delete(tab)
    }
    if ((before?.id ?? null) !== (a?.id ?? null)) {
      log(`${tab}: runs ${a ? `the update ${a.version}` : 'the shipped copy'} (${why})`)
      deps.changed?.(tab)
    }
  }

  // At start: what each tab runs, before its page is first served.
  async function start(): Promise<void> {
    for (const tab of UPDATABLE_TABS) {
      try {
        setActive(tab, await decide(tab), 'at start')
      } catch (e) {
        log(`${tab}: couldn't decide (${plain(e)}); the shipped copy runs`)
        active.set(tab, null)
      }
    }
  }

  async function getText(url: string, max: number): Promise<{ status: number; text: string }> {
    const r = await deps.fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) } as RequestInit)
    const buf = Buffer.from(await r.arrayBuffer())
    if (buf.length > max) throw new Error(`${url} answered more than ${max} bytes`)
    return { status: r.status, text: buf.toString('utf8') }
  }
  async function getFile(url: string, size: number): Promise<Buffer | null> {
    try {
      const r = await deps.fetch(url, { signal: AbortSignal.timeout(FILE_TIMEOUT_MS) } as RequestInit)
      if (!r.ok) return null
      const buf = Buffer.from(await r.arrayBuffer())
      return buf.length === size ? buf : null
    } catch {
      return null
    }
  }

  // Asks the server for the newest bundle this Evani.App can run, and takes it if every check passes.
  function check(tab: string): Promise<CheckResult> {
    const running = checking.get(tab)
    if (running) return running
    // Anything unexpected is recorded and logged, never lost: the shipped copy (or the bundle running) stays.
    const p = checkNow(tab)
      .catch((e): CheckResult => {
        const s = load(tab)
        s.lastCheck = deps.now()
        s.lastResult = `the check failed: ${plain(e)}`
        save(tab, s)
        log(`${tab}: ${s.lastResult}`)
        return { failed: s.lastResult }
      })
      .finally(() => checking.delete(tab))
    checking.set(tab, p)
    return p
  }

  async function checkNow(tab: string): Promise<CheckResult> {
    if (!UPDATABLE_TABS.includes(tab)) return { failed: `${tab} isn't updated this way` }
    const server = deps.server()
    const verify = deps.verifier()
    if (!server || !verify) return { failed: verify ? 'no Evani server is set' : 'only the Rust shell checks tab bundle signatures' }
    const s = load(tab)
    s.lastCheck = deps.now()
    let answer: { status: number; text: string }
    try {
      answer = await getText(`${server}${bundleApiPath(tab)}?host=${encodeURIComponent(host())}`, MAX_MANIFEST_BYTES + MAX_SIGNATURE_BYTES + 8192)
    } catch (e) {
      s.lastResult = `couldn't reach the server: ${plain(e)}`
      save(tab, s)
      return { failed: s.lastResult }
    }
    if (answer.status === 404) {
      const had = !!s.directive
      delete s.directive
      s.lastResult = 'nothing published'
      save(tab, s)
      if (had) log(`${tab}: the server's "use the shipped copy" switch is off; an update can run again from the next start`)
      return { none: true }
    }
    if (answer.status !== 200) {
      s.lastResult = `the server answered ${answer.status}`
      save(tab, s)
      return { failed: s.lastResult }
    }
    let body: Record<string, unknown>
    try {
      body = JSON.parse(answer.text)
    } catch {
      return refuse(tab, s, 'the server’s answer isn’t JSON')
    }
    // The server's switch: back to the shipped copy at once, on every PC (it can only ever choose the shipped copy).
    if (body.directive === 'use-shipped') {
      const why = typeof body.why === 'string' ? body.why.slice(0, 300) : ''
      s.directive = { useShipped: true, why, at: deps.now() }
      s.lastResult = `the server says use the shipped copy${why ? `: ${why}` : ''}`
      save(tab, s)
      setActive(tab, null, 'the server’s switch')
      return { useShipped: true, why }
    }
    if (typeof body.manifest !== 'string' || typeof body.signature !== 'string') return refuse(tab, s, 'the server’s answer has no manifest and signature')
    if (s.directive) delete s.directive
    const text = body.manifest
    const mSha = sha256(text)
    const known = Object.values(s.bundles).find((r) => r.manifestSha256 === mSha)
    if (known) {
      s.lastResult = known.bad ? `${known.version} is the newest, and it isn't used (${known.bad.why})` : `${known.version} is already here`
      save(tab, s)
      return { same: true, version: known.version }
    }
    // The signature first, by the shell: nothing in the manifest is read, and nothing downloaded, before it passes.
    const v = await verify(Buffer.from(text, 'utf8'), body.signature)
    if (!v.ok) return refuse(tab, s, `its signature didn’t check: ${v.why}`)
    const read = readBundleManifest(text)
    if (!read.ok) return refuse(tab, s, read.why)
    const m = read.manifest
    if (m.tab !== tab) return refuse(tab, s, `it is for another tab (${m.tab})`, m.version)
    const shipped = shippedTab(deps.shippedDir(tab))
    if (!shipped) return refuse(tab, s, 'this Evani.App has no shipped copy of the tab to compare it with', m.version)
    if (compareVersions(m.version, shipped.version) <= 0) return refuse(tab, s, `it isn’t newer than the copy this Evani.App ships (${shipped.version})`, m.version)
    if (s.highest && compareVersions(m.version, s.highest) <= 0) return refuse(tab, s, `it isn’t newer than ${s.highest}, which this PC already took (an older bundle is never taken back)`, m.version)
    if (compareVersions(m.min_host, host()) > 0) return refuse(tab, s, `it needs Evani.App ${m.min_host} or newer (this is ${host()})`, m.version)
    if (abilitiesKey(m.declares) !== shipped.key) return refuse(tab, s, `it asks for other abilities than this Evani.App’s copy (${abilitiesDifference(shipped.manifest, m.declares).join('; ')}); it waits for a full app update`, m.version)

    // Every file by its SHA-256, checked, into a folder of its own; then swapped in with one rename.
    const folder = `${m.version}-${mSha.slice(0, 12)}`
    const final = path.join(tabRoot(tab), folder)
    const part = `${final}.part`
    fs.rmSync(part, { recursive: true, force: true })
    const base = typeof body.files_base === 'string' && /^https:\/\//.test(body.files_base) ? body.files_base.replace(/\/+$/, '') : null
    const route = typeof body.files_route === 'string' && body.files_route.startsWith('/v1/public/tab-bundles/') ? `${server}${body.files_route.replace(/\/+$/, '')}` : `${server}${bundleApiPath(tab)}/files`
    try {
      for (const f of m.files) {
        if (bundlePathProblem(f.path) || !SHA256_RE.test(f.sha256)) throw new Error(`${f.path}: not a plain path`)
        let bytes = base ? await getFile(`${base}/${f.sha256}`, f.size) : null
        if (!bytes || sha256(bytes) !== f.sha256) bytes = await getFile(`${route}/${f.sha256}`, f.size)
        if (!bytes || sha256(bytes) !== f.sha256) throw new Error(`${f.path} didn’t download, or didn’t match its SHA-256`)
        const out = path.join(part, 'files', ...f.path.split('/'))
        if (!out.startsWith(path.join(part, 'files') + path.sep)) throw new Error(`${f.path}: outside the bundle`)
        fs.mkdirSync(path.dirname(out), { recursive: true })
        fs.writeFileSync(out, bytes)
      }
      const tj = readJson(path.join(part, 'files', 'tab.json')) as Record<string, unknown> | null
      if (!tj || tj.id !== tab || tj.version !== m.version || tj.entry !== m.entry) throw new Error('its tab.json doesn’t match its manifest (id, version or entry)')
      if (abilitiesKey(tj) !== abilitiesKey(m.declares)) throw new Error('its tab.json asks for other abilities than its manifest declares')
      if (tj.apiVersion !== shipped.apiVersion) throw new Error(`it is for tab API v${String(tj.apiVersion)}, not v${shipped.apiVersion}`)
      fs.writeFileSync(path.join(part, 'manifest.json'), text)
      fs.writeFileSync(path.join(part, 'manifest.json.minisig'), body.signature)
      fs.rmSync(final, { recursive: true, force: true })
      fs.renameSync(part, final)
    } catch (e) {
      fs.rmSync(part, { recursive: true, force: true })
      return refuse(tab, s, plain(e), m.version)
    }
    s.bundles[m.version] = { version: m.version, folder, manifestSha256: mSha, key: v.key, minHost: m.min_host, at: deps.now() }
    s.highest = m.version
    s.lastResult = `took ${m.version} (signed with the ${v.key} key)`
    save(tab, s)
    log(`${tab}: took ${m.version}, signed with the ${v.key} key${v.trusted ? ` (${v.trusted})` : ''}`)
    tidy(tab, s)
    // Not yet shown in this session: it runs from the first load. Otherwise from the next start.
    let activeNow = false
    if (!served.has(tab)) {
      const a = await decide(tab)
      activeNow = a?.version === m.version
      setActive(tab, a, 'a new update arrived')
    } else log(`${tab}: ${m.version} runs from the next start (the tab is open)`)
    return { took: m.version, activeNow }
  }

  // Old bundle folders go (never the running one, the last good one or the newest); their records stay.
  function tidy(tab: string, s: TabBundleState): void {
    const keep = new Set<string>()
    const a = active.get(tab)
    if (a) keep.add(a.id)
    const list = Object.values(s.bundles).sort((x, y) => compareVersions(y.version, x.version))
    const good = list.find((r) => r.good && !r.bad)
    if (good) keep.add(good.folder)
    for (const r of list.slice(0, KEEP_FOLDERS)) if (!r.bad) keep.add(r.folder)
    for (const r of list) {
      if (keep.has(r.folder)) continue
      fs.rmSync(path.join(tabRoot(tab), r.folder), { recursive: true, force: true })
    }
  }

  // ---- The ready handshake (customTabsCore.ts tells these) ----

  // The tab's page was served from `id` (its entry page): the 10 s start once per session for a bundle not yet proven.
  function pageServed(tab: string, id: string | null): void {
    served.add(tab)
    const a = active.get(tab)
    if (!a || a.id !== id) return
    const s = load(tab)
    if (s.bundles[a.version]?.good) return
    const p = pending.get(tab)
    if (p && p.timer) return
    const entry = { id, timer: null as { cancel(): void } | null, sawInit: p?.sawInit ?? false }
    entry.timer = later(() => void timedOut(tab, id), READY_TIMEOUT_MS)
    pending.set(tab, entry)
  }

  // The page's bridge said hello (evani/initialize): its scripts started.
  function pageInitialized(tab: string, id: string | null): void {
    const p = pending.get(tab)
    if (p && p.id === id) p.sawInit = true
  }

  // window.evani.loaded(): the page of bundle `id` loaded.
  function pageReady(tab: string, id: string | null): { ok: boolean } {
    const a = active.get(tab)
    if (!a || a.id !== id) return { ok: false }
    const p = pending.get(tab)
    p?.timer?.cancel()
    pending.delete(tab)
    const s = load(tab)
    const r = s.bundles[a.version]
    if (r && !r.good) {
      r.good = deps.now()
      s.lastResult = `${a.version} loaded and said it was ready`
      save(tab, s)
      log(`${tab}: ${a.version} said it was ready`)
    }
    return { ok: true }
  }

  async function timedOut(tab: string, id: string): Promise<void> {
    const p = pending.get(tab)
    if (!p || p.id !== id) return
    pending.delete(tab)
    const a = active.get(tab)
    if (!a || a.id !== id) return
    // The page never even started its scripts (it was closed or never shown): not a failure; the next load tries again.
    if (!p.sawInit) {
      log(`${tab}: ${a.version}'s page didn't start in ${READY_TIMEOUT_MS / 1000} s; not counted, it tries again on its next load`)
      return
    }
    const s = load(tab)
    const r = s.bundles[a.version]
    if (r) r.bad = { at: deps.now(), why: `it didn’t say it was ready within ${READY_TIMEOUT_MS / 1000} s of loading` }
    s.lastResult = `${a.version} failed its ready check and isn't used again`
    save(tab, s)
    log(`${tab}: ${a.version} failed its ready check; going back`)
    let next: ActiveBundle | null = null
    try {
      next = await decide(tab, { provenOnly: true })
    } catch {
      next = null
    }
    setActive(tab, next, `${a.version} failed its ready check`)
  }

  return {
    start,
    check,
    // What a built-in tab loads from now: a bundle's folder, or null for the shipped copy.
    activeFor: (tab: string): ActiveBundle | null => active.get(tab) ?? null,
    pageServed,
    pageInitialized,
    pageReady,
    status: (tab: string) => {
      const s = load(tab)
      const a = active.get(tab) ?? null
      return { running: a ? a.version : 'shipped', shipped: shippedTab(deps.shippedDir(tab))?.version ?? null, highest: s.highest, directive: s.directive ?? null, lastCheck: s.lastCheck ?? null, lastResult: s.lastResult ?? null, refusals: s.refusals.slice(-5) }
    }
  }
}

export type TabBundles = ReturnType<typeof createTabBundles>

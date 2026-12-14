// The Evani.Dev engine inside every Evani.App install (docs/evani-engine-in-app.md; the contract
// is Evani.Dev's docs/ENGINE_PACK.md, section 4). Pure helpers, no fs and no Electron, shared by
// the main process (src/main/enginePack*.ts), the window and package.mjs:
//   - the names of the per-user folders and the pack folders (the disk clean-up classes),
//   - the manifest and the hosted descriptor, checked,
//   - a game's `[engine] version` pin,
//   - the child environment every engine process gets (4.2),
//   - what the requirements card, the first-start progress and the upgrade offer say.

export const PACK_SCHEMA = 'evani-engine-pack/1'
export const DOWNLOAD_SCHEMA = 'evani-engine-download/1'
export const REQUIREMENTS_SCHEMA = 'evani-requirements/1'
export const ENGINES_SCHEMA = 'evani-engines/1'
export const UPGRADE_SCHEMA = 'evani-upgrade/1'
export const PACK_LIVE_PROTOCOLS: readonly string[] = ['evani-live/1']
export const WINDOWS_PLATFORM = 'windows-x64'

// The folders under Evani.App's data folder (D = <userData>/evani-dev, 4.2).
export const ENGINE_DATA_DIR = 'evani-dev'
export const ENGINES_DIR = 'engines'
export const INCOMING_DIR = 'incoming' // a placement or download in progress: never inside engines/
export const STATE_DIR = 'state'
export const TARGETS_DIR = 'targets'
export const CARGO_HOME_DIR = 'cargo-home'
export const REQCHECK_DIR = 'reqcheck'
export const PACK_RECORD = 'engine-packs.json'
// Where the installer stages the pack (resources/evani-engine/<v>/).
export const STAGED_DIR = 'evani-engine'

// The pack folder names, as Evani.Dev's `engines` command and Disk clean-up know them
// (src/shared/diskRetention.ts: build = .evani-build-, keep = .evani-keep-, live = .evani-live).
export const BUILD_PREFIX = '.evani-build-evani-dev-engine-'
export const KEEP_PREFIX = '.evani-keep-evani-dev-engine-'
export const PACK_LIVE_MARKER = '.evani-live'
export const MAX_KEPT = 3

export const VERSION_RE = /^\d+\.\d+\.\d+$/

export const packFolderName = (version: string, cls: 'build' | 'keep' = 'build'): string => `${cls === 'keep' ? KEEP_PREFIX : BUILD_PREFIX}${version}`

// The class and version a folder name in engines/ says, or null for any other name.
export function packFolderOf(name: string): { cls: 'build' | 'keep'; version: string } | null {
  const n = String(name ?? '')
  for (const [prefix, cls] of [
    [BUILD_PREFIX, 'build'],
    [KEEP_PREFIX, 'keep']
  ] as const) {
    if (n.startsWith(prefix) && VERSION_RE.test(n.slice(prefix.length))) return { cls, version: n.slice(prefix.length) }
  }
  return null
}

// Newest first, by number (0.10.0 after 0.9.0).
export function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number)
  const y = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0)
  return 0
}

// ---- The manifest (ENGINE_PACK.md section 1) ----

export interface PackFile {
  path: string // relative, with / between parts
  sha256: string
  bytes: number
  program?: boolean
  signed_by?: string
}

export interface PackManifest {
  schema: string
  pack_version: string
  engine_commit: string
  platform: string
  live_protocol: string
  complete: boolean
  release_ready: boolean
  signing: { status: 'unsigned' | 'signed'; signer?: string; programs?: number; unchanged?: string[] }
  layout: Record<string, string>
  totals: { bytes: number; files: number }
  files: PackFile[]
}

const SAFE_REL = /^(?!\/)(?!.*(^|\/)\.\.?(\/|$))[^\\:*?"<>|\0]+$/

// A relative path inside the pack that can't reach out of it.
export const safeRel = (p: unknown): p is string => typeof p === 'string' && p.length > 0 && p.length <= 400 && SAFE_REL.test(p) && !p.includes('//')

// The manifest, checked for what Evani.App relies on. `expect` narrows it to this machine and pin.
export function parseManifest(text: unknown, expect: { platform?: string; version?: string; commit?: string } = {}): { ok: true; manifest: PackManifest } | { ok: false; reason: string } {
  if (typeof text !== 'string' || !text.trim()) return { ok: false, reason: 'the pack has no manifest' }
  let m: Record<string, unknown>
  try {
    m = JSON.parse(text.replace(/^﻿/, ''))
  } catch {
    return { ok: false, reason: 'the pack’s manifest isn’t valid JSON' }
  }
  if (!m || typeof m !== 'object') return { ok: false, reason: 'the pack’s manifest is empty' }
  if (m.schema !== PACK_SCHEMA) return { ok: false, reason: `the pack’s manifest is ${String(m.schema ?? 'of an unknown kind')}, not ${PACK_SCHEMA}` }
  if (typeof m.pack_version !== 'string' || !VERSION_RE.test(m.pack_version)) return { ok: false, reason: 'the pack’s manifest names no engine version' }
  if (typeof m.platform !== 'string') return { ok: false, reason: 'the pack’s manifest names no platform' }
  if (expect.platform && m.platform !== expect.platform) return { ok: false, reason: `the pack is for ${m.platform}, not ${expect.platform}` }
  if (expect.version && m.pack_version !== expect.version) return { ok: false, reason: `the pack is engine ${m.pack_version}, not ${expect.version}` }
  if (expect.commit && m.engine_commit !== expect.commit) return { ok: false, reason: `the pack was made from engine commit ${String(m.engine_commit).slice(0, 12)}, not ${expect.commit.slice(0, 12)}` }
  if (typeof m.live_protocol !== 'string' || !PACK_LIVE_PROTOCOLS.includes(m.live_protocol)) return { ok: false, reason: `the pack speaks ${String(m.live_protocol ?? 'no live protocol')}, which this Evani.App doesn’t` }
  if (m.complete !== true) return { ok: false, reason: 'the pack isn’t complete (its maker left parts out)' }
  if (!Array.isArray(m.files) || !m.files.length) return { ok: false, reason: 'the pack’s manifest lists no files' }
  const seen = new Set<string>()
  for (const f of m.files as unknown[]) {
    const x = f as Record<string, unknown>
    if (!x || !safeRel(x.path) || typeof x.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(x.sha256) || typeof x.bytes !== 'number' || !Number.isInteger(x.bytes) || x.bytes < 0) return { ok: false, reason: `the pack’s manifest has a bad file entry (${String(x?.path ?? '?').slice(0, 120)})` }
    const key = x.path.toLowerCase()
    if (seen.has(key)) return { ok: false, reason: `the pack’s manifest lists ${x.path} twice` }
    seen.add(key)
  }
  const signing = (m.signing && typeof m.signing === 'object' ? m.signing : { status: 'unsigned' }) as PackManifest['signing']
  if (signing.status !== 'signed' && signing.status !== 'unsigned') return { ok: false, reason: 'the pack’s manifest has an unknown signing status' }
  return { ok: true, manifest: { ...(m as unknown as PackManifest), signing, layout: (m.layout && typeof m.layout === 'object' ? m.layout : {}) as Record<string, string> } }
}

// A signed pack: every program the manifest lists carries the signer (4.10).
export function unsignedPrograms(m: PackManifest): string[] {
  if (m.signing.status !== 'signed') return m.files.filter((f) => f.program).map((f) => f.path)
  return m.files.filter((f) => f.program && !f.signed_by).map((f) => f.path)
}

// ---- The pin the app carries (package.json evaniBuild.engine, from rust-shell/engine-pack.json) ----

export interface EnginePin {
  version: string
  platform: string
  manifestSha256?: string // the unsigned pack's (a signed pack's differs: signatures carry a time)
  feed?: string // route B's base (…/releases): <feed>/evani-engine/<v>/<platform>/
  pubkey?: string // test builds only: their throwaway key (releases use the built-in release key)
}

export function pinOf(raw: unknown): EnginePin | null {
  const e = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
  if (!e || typeof e.version !== 'string' || !VERSION_RE.test(e.version) || typeof e.platform !== 'string') return null
  const feed = typeof e.feed === 'string' && /^https?:\/\/[^\s]+$/.test(e.feed) ? e.feed.replace(/\/+$/, '') : undefined
  return {
    version: e.version,
    platform: e.platform,
    ...(typeof e.manifestSha256 === 'string' ? { manifestSha256: e.manifestSha256 } : {}),
    ...(feed ? { feed } : {}),
    ...(typeof e.pubkey === 'string' && e.pubkey ? { pubkey: e.pubkey } : {})
  }
}

// Route B's files for a version (ENGINE_PACK.md 4.8).
export function hostedNames(version: string, platform: string): { dir: string; descriptor: string; signature: string; archive: string } {
  const stem = `evani-engine-${version}-${platform}`
  return { dir: `evani-engine/${version}/${platform}`, descriptor: `${stem}.json`, signature: `${stem}.json.sig`, archive: `${stem}.tar.gz` }
}

export interface Descriptor {
  pack_version: string
  platform: string
  live_protocol: string
  archive: { file: string; sha256: string; bytes: number }
  manifest_sha256: string
  unpacked_bytes: number
}

export function parseDescriptor(text: unknown, expect: { version: string; platform: string }): { ok: true; descriptor: Descriptor } | { ok: false; reason: string } {
  let d: Record<string, unknown>
  try {
    d = JSON.parse(String(text ?? ''))
  } catch {
    return { ok: false, reason: 'the engine download’s description isn’t valid JSON' }
  }
  if (!d || d.schema !== DOWNLOAD_SCHEMA) return { ok: false, reason: 'the engine download’s description is of an unknown kind' }
  if (d.pack_version !== expect.version || d.platform !== expect.platform) return { ok: false, reason: `the download is engine ${String(d.pack_version)} for ${String(d.platform)}, not ${expect.version} for ${expect.platform}` }
  const a = (d.archive ?? {}) as Record<string, unknown>
  const names = hostedNames(expect.version, expect.platform)
  if (a.file !== names.archive || typeof a.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(a.sha256) || typeof a.bytes !== 'number' || a.bytes <= 0) return { ok: false, reason: 'the engine download’s description names no archive' }
  if (typeof d.manifest_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(d.manifest_sha256)) return { ok: false, reason: 'the engine download’s description has no manifest checksum' }
  if (typeof d.live_protocol !== 'string' || !PACK_LIVE_PROTOCOLS.includes(d.live_protocol)) return { ok: false, reason: `the downloaded engine speaks ${String(d.live_protocol)}, which this Evani.App doesn’t` }
  if (d.complete !== true) return { ok: false, reason: 'the downloadable engine isn’t complete' }
  return { ok: true, descriptor: { pack_version: expect.version, platform: expect.platform, live_protocol: d.live_protocol, archive: { file: a.file, sha256: a.sha256, bytes: a.bytes }, manifest_sha256: d.manifest_sha256, unpacked_bytes: typeof d.unpacked_bytes === 'number' ? d.unpacked_bytes : 0 } }
}

// ---- A game's engine pin (its evani.toml: [engine] version = "0.1.0") ----

export function enginePinOf(toml: unknown): string | null {
  if (typeof toml !== 'string' || toml.length > 200_000) return null
  let inEngine = false
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim()
    if (!line) continue
    const section = /^\[\s*([^\]]+?)\s*\]$/.exec(line)
    if (section) {
      inEngine = section[1] === 'engine'
      continue
    }
    if (!inEngine) continue
    const kv = /^version\s*=\s*["']([^"']+)["']$/.exec(line)
    if (kv) return VERSION_RE.test(kv[1]) ? kv[1] : null
  }
  return null
}

// ---- The child environment (4.2) ----

export interface PackPaths {
  pack: string // the pack folder
  data: string // D: <userData>/evani-dev
  sep: '\\' | '/'
}

const join = (sep: string, ...parts: string[]) => parts.map((p, i) => (i === 0 ? p.replace(/[\\/]+$/, '') : p.replace(/^[\\/]+|[\\/]+$/g, ''))).join(sep)

// A game's id for its target folder: letters, digits, dashes.
export const gameTargetId = (game: string | null | undefined): string =>
  String(game ?? 'sandbox')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .split('/')
    .pop()!
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .slice(0, 64) || 'sandbox'

// Every engine process's environment: the inherited one plus 4.2's variables, PATH once (Windows
// keeps one "Path" in any case), RUSTUP_TOOLCHAIN gone. `node`: Evani.App's own Node (EVANI_NODE).
export function engineEnv(base: Record<string, string | undefined>, o: PackPaths & { game?: string | null; node?: string; windows?: boolean }): Record<string, string> {
  const s = o.sep
  const env: Record<string, string> = {}
  let inherited = ''
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue
    if (k.toLowerCase() === 'path') {
      if (!inherited) inherited = v
      continue
    }
    if (k.toUpperCase() === 'RUSTUP_TOOLCHAIN' || k.toUpperCase() === 'RUSTC' || k.toUpperCase() === 'CARGO_HOME' || k.toUpperCase() === 'CARGO_TARGET_DIR') continue
    env[k] = v
  }
  const delim = o.windows === false ? ':' : ';'
  const exe = o.windows === false ? '' : '.exe'
  env[o.windows === false ? 'PATH' : 'Path'] = [join(s, o.pack, 'tools', 'bin'), join(s, o.pack, 'toolchain', 'bin'), inherited].filter(Boolean).join(delim)
  env.RUSTC = join(s, o.pack, 'toolchain', 'bin', `rustc${exe}`)
  env.CARGO_HOME = join(s, o.data, CARGO_HOME_DIR)
  env.CARGO_NET_OFFLINE = 'true'
  env.CARGO_TARGET_DIR = join(s, o.data, TARGETS_DIR, gameTargetId(o.game))
  env.EVANI_ENGINE_ROOT = join(s, o.pack, 'engine')
  env.EVANI_TOOLS_DIR = join(s, o.pack, 'tools', 'convert')
  env.EVANI_STATE_DIR = join(s, o.data, STATE_DIR)
  env.EVANI_ENGINES_DIR = join(s, o.data, ENGINES_DIR)
  if (o.node) env.EVANI_NODE = o.node
  return env
}

// CARGO_HOME/config.toml from the pack's template: {PACK} = the pack folder, forward slashes.
export const cargoConfigFrom = (template: string, pack: string): string => template.split('{PACK}').join(pack.replace(/\\/g, '/'))

// ---- First start: what the tab says while the engine is placed (src/main/enginePack.ts) ----

export type PackPhase = 'none' | 'placing' | 'checking' | 'downloading' | 'ready' | 'no-space' | 'damaged' | 'failed'

export interface PackStatus {
  phase: PackPhase
  version?: string
  done?: number // files checked, or bytes downloaded
  total?: number
  message?: string // plain words for no-space, damaged and failed
  fix?: string
  from?: 'github' // fetched from the engine's public source (src/shared/engineSource.ts), not the installer's pack
}

export const ENGINE_DAMAGED = 'Evani’s engine files are damaged; reinstall Evani.App'

export function packProgressText(s: PackStatus): string | null {
  const pct = s.total ? Math.min(100, Math.floor(((s.done ?? 0) * 100) / s.total)) : null
  if (s.phase === 'placing') return 'Getting Evani’s game engine ready…'
  if (s.phase === 'checking') return `Checking Evani’s game engine…${pct !== null ? ` ${pct}%` : ''}`
  if (s.phase === 'downloading' && s.from === 'github') {
    const mb = !s.total && s.done ? ` ${Math.max(1, Math.round(s.done / 1024 ** 2))} MB` : ''
    return `Downloading Evani’s game engine from GitHub…${pct !== null ? ` ${pct}%` : mb}`
  }
  if (s.phase === 'downloading') return `Downloading the new game engine…${pct !== null ? ` ${pct}%` : ''}`
  if (s.phase === 'no-space' || s.phase === 'damaged' || s.phase === 'failed') return s.message ?? ENGINE_DAMAGED
  return null
}

export function noSpaceText(drive: string, needBytes: number): { message: string; fix: string } {
  const gb = Math.max(0.1, Math.round((needBytes / 1024 ** 3) * 10) / 10)
  return { message: `There isn’t enough free space on ${drive || 'this drive'} for Evani’s game engine (it needs about ${gb} GB).`, fix: 'Free some space, then press Try again.' }
}

// ---- The requirements card (4.6; evani-reqcheck --json, schema evani-requirements/1) ----

export interface Requirement {
  id: string
  name: string
  status: 'found' | 'missing'
  message: string
  install_url: string
  install_hint: string
}

// What the PC can do (evani-reqcheck's capabilities[], contract 4.12): "Building games", "Importing models".
export interface Capability {
  id: string
  label: string
  ready: boolean
  status: string // "ready" or "needs …", in the checker's words
}

export interface RequirementsView {
  state: 'checking' | 'ready' | 'missing' | 'probe-failed' | 'error'
  missing: Requirement[] // building games' missing tools, then (when it is missing) the Visual C++ runtime for model import
  capabilities?: Capability[]
  probeDetail?: string
  error?: string
  lowDisk?: string // under 3 GB free on the data folder's drive (Evani.App's own check)
}

export const LOW_DISK_BYTES = 3 * 1024 ** 3
const OFFICIAL = /^https:\/\/(([a-z0-9-]+\.)*(microsoft\.com|apple\.com|visualstudio\.com)(\/|$)|aka\.ms\/vs\/)/i

// Every requirement is shown only when the checker says something is missing; the card stays while
// either capability needs something (building games, or importing models).
export const requirementsNeedCard = (v: RequirementsView | null | undefined): boolean => !!v && (v.state !== 'ready' || (v.capabilities ?? []).some((c) => !c.ready))

// The checker's answer as the card shows it. Ready only when it says ready (its test build passed).
export function requirementsView(raw: unknown, freeBytes?: number | null): RequirementsView {
  const lowDisk = typeof freeBytes === 'number' && freeBytes < LOW_DISK_BYTES ? `Only ${Math.max(0, Math.round((freeBytes / 1024 ** 3) * 10) / 10)} GB is free on the drive Evani keeps games on; building games needs about 3 GB.` : undefined
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
  if (!r || r.schema !== REQUIREMENTS_SCHEMA) return { state: 'error', missing: [], error: 'The build tools check didn’t answer.', ...(lowDisk ? { lowDisk } : {}) }
  const missing: Requirement[] = (Array.isArray(r.requirements) ? r.requirements : [])
    .map((x) => x as Record<string, unknown>)
    .filter((x) => x && x.status === 'missing' && typeof x.id === 'string')
    .map((x) => ({
      id: String(x.id).slice(0, 60),
      name: String(x.name ?? x.id).slice(0, 120),
      status: 'missing' as const,
      message: String(x.message ?? '').slice(0, 600),
      install_url: typeof x.install_url === 'string' && OFFICIAL.test(x.install_url) ? x.install_url : '',
      install_hint: String(x.install_hint ?? '').slice(0, 400)
    }))
  // Contract 4.12: what the PC can do, and the Visual C++ runtime model import needs (it never changes `ready`).
  const capabilities: Capability[] = (Array.isArray(r.capabilities) ? r.capabilities : [])
    .map((c) => c as Record<string, unknown>)
    .filter((c) => c && typeof c.id === 'string' && typeof c.label === 'string')
    .map((c) => ({ id: String(c.id).slice(0, 40), label: String(c.label).slice(0, 80), ready: c.ready === true, status: String(c.status ?? (c.ready ? 'ready' : 'needs something')).slice(0, 160) }))
    .slice(0, 6)
  const rt = r.runtime && typeof r.runtime === 'object' ? (r.runtime as Record<string, unknown>) : null
  const runtime: Requirement[] =
    rt && rt.status === 'missing'
      ? [
          {
            id: 'vc-runtime',
            name: String(rt.name ?? 'Microsoft Visual C++ runtime').slice(0, 120),
            status: 'missing',
            message: String(rt.message ?? '').slice(0, 600),
            install_url: [rt.install_url, rt.redist_url].find((u) => typeof u === 'string' && OFFICIAL.test(u)) as string | undefined ?? '',
            install_hint: String(rt.install_hint ?? '').slice(0, 400)
          }
        ]
      : []
  const extra = { ...(capabilities.length ? { capabilities } : {}), ...(lowDisk ? { lowDisk } : {}) }
  if (r.ready === true && !missing.length) return { state: 'ready', missing: runtime, ...extra }
  if (missing.length) return { state: 'missing', missing: [...missing, ...runtime], ...extra }
  const probe = (r.probe && typeof r.probe === 'object' ? r.probe : {}) as Record<string, unknown>
  if (probe.status === 'failed') return { state: 'probe-failed', missing: runtime, probeDetail: String(probe.detail ?? '').slice(0, 2000), ...extra }
  return { state: 'error', missing: runtime, error: 'The build tools check didn’t say it was ready.', ...extra }
}

export const PROBE_FAILED_TEXT = 'Evani tried a tiny test build and it did not work.'

// A program that can't start because Windows has no Microsoft C++ runtime (STATUS_DLL_NOT_FOUND,
// 0xC0000135: a fresh Windows has no VCRUNTIME140.dll until the C++ Build Tools or the runtime are
// installed). The engine's own tools need it, the checker included, so then the card says it itself.
export const isRuntimeMissing = (code: number | null | undefined): boolean => code === 3221225781 || code === -1073741515
export const BUILD_TOOLS_URL = 'https://visualstudio.microsoft.com/visual-cpp-build-tools/'
export function runtimeMissingView(freeBytes?: number | null): RequirementsView {
  const base = requirementsView({ schema: REQUIREMENTS_SCHEMA, ready: true, requirements: [] }, freeBytes)
  return {
    state: 'missing',
    capabilities: [
      { id: 'build-games', label: 'Building games', ready: false, status: 'needs Microsoft C++ Build Tools (+ Windows SDK)' },
      { id: 'import-models', label: 'Importing models', ready: false, status: 'needs the Microsoft Visual C++ runtime (the Build Tools include it)' }
    ],
    missing: [
      {
        id: 'msvc-linker',
        name: 'Microsoft C++ Build Tools',
        status: 'missing',
        message: 'To build and play games you need Microsoft’s free C++ Build Tools: Evani’s engine programs run on the Microsoft C++ runtime they bring, and Evani uses their linker to put together the small helper programs every game build runs on this PC first. Microsoft doesn’t allow us to include the Build Tools in Evani.App.',
        install_url: BUILD_TOOLS_URL,
        install_hint: 'In Microsoft’s installer, tick “Desktop development with C++”, then Install. Come back here when it has finished.'
      }
    ],
    ...(base.lowDisk ? { lowDisk: base.lowDisk } : {})
  }
}
export const RUNTIME_MISSING_LAUNCH = {
  reason: 'The game engine’s programs need Microsoft’s free C++ runtime, which this PC doesn’t have yet.',
  fix: 'Install Microsoft’s C++ Build Tools (the card above has the link; they bring the runtime), then press Try again.'
}

// ---- The upgrade offer (4.4) ----

export interface UpgradeOffer {
  game: string // its id
  appDir: string
  from: string // the pin
  to: string // the live pack
}

export const upgradeQuestion = (u: Pick<UpgradeOffer, 'from' | 'to'>): string => `This game was made with engine ${u.from}. Upgrade it to engine ${u.to}?`

export interface UpgradeReport {
  result: 'upgraded' | 'dry-run' | 'failed'
  summary: string
  from: string
  to: string
  pictures: { taken: boolean; before?: string; after?: string; diff?: string; changedPercent?: number; flagged: boolean; notes: string[] }
}

// upgrade-report.json (schema evani-upgrade/1), with the picture files' names (inside its folder).
export function parseUpgradeReport(text: unknown): UpgradeReport | null {
  let r: Record<string, unknown>
  try {
    r = JSON.parse(String(text ?? ''))
  } catch {
    return null
  }
  if (!r || r.schema !== UPGRADE_SCHEMA || !['upgraded', 'dry-run', 'failed'].includes(String(r.result))) return null
  const p = (r.pictures && typeof r.pictures === 'object' ? r.pictures : {}) as Record<string, unknown>
  const file = (x: unknown) => {
    const f = x && typeof x === 'object' ? (x as { file?: unknown }).file : null
    return typeof f === 'string' && /^[\w.-]+\.png$/i.test(f.split(/[\\/]/).pop() ?? '') ? (f.split(/[\\/]/).pop() as string) : undefined
  }
  const diff = (p.diff && typeof p.diff === 'object' ? p.diff : {}) as Record<string, unknown>
  return {
    result: r.result as UpgradeReport['result'],
    summary: String(r.summary ?? '').slice(0, 800),
    from: String(r.from ?? ''),
    to: String(r.to ?? ''),
    pictures: {
      taken: p.taken === true,
      ...(file(p.before) ? { before: file(p.before) } : {}),
      ...(file(p.after) ? { after: file(p.after) } : {}),
      ...(file(p.diff) ? { diff: file(p.diff) } : {}),
      ...(typeof diff.changed_percent === 'number' ? { changedPercent: diff.changed_percent } : {}),
      flagged: diff.flagged === true,
      notes: Array.isArray(p.notes) ? p.notes.map((n) => String(n).slice(0, 300)).slice(0, 8) : []
    }
  }
}

// An upgrade run as the tab sees it (src/main/enginePack.ts runUpgrade).
export interface UpgradeRunView {
  appDir: string
  from: string
  to: string
  dry: boolean
  state: 'running' | 'done' | 'failed'
  report?: UpgradeReport
  pictures?: { before?: string; after?: string; diff?: string } // data: URLs
  error?: string
}

// The tab's engine buttons (evaniDev:engine).
export type EngineAction = 'reqcheck' | 'reqopen' | 'reqdismiss' | 'upgrade-dry' | 'upgrade' | 'upgrade-dismiss' | 'retention-check' | 'pack-retry'

export const changedText = (pct: number | undefined, flagged: boolean): string =>
  typeof pct !== 'number' ? 'No pictures could be taken.' : flagged ? `${pct.toFixed(1)}% of the start view changed. That is a lot: look at the red parts before you upgrade.` : `${pct.toFixed(1)}% of the start view changed: it looks the same.`

// ---- Retention (4.5; `evani engines --json`, schema evani-engines/1) ----

export interface EnginesPlan {
  live: string | null
  packs: { version: string; dir: string; cls: 'build' | 'keep' | 'other'; live: boolean; bytes: number; games: string[] }[]
  steps: number
  overCap: boolean
  missing: { version: string; games: string[] }[]
}

export function parseEnginesPlan(text: unknown): EnginesPlan | null {
  let r: Record<string, unknown>
  try {
    r = JSON.parse(String(text ?? ''))
  } catch {
    return null
  }
  if (!r || r.schema !== ENGINES_SCHEMA) return null
  const strs = (x: unknown) => (Array.isArray(x) ? x.map(String) : [])
  return {
    live: typeof r.live === 'string' ? r.live : null,
    packs: (Array.isArray(r.packs) ? r.packs : []).map((p: Record<string, unknown>) => ({ version: String(p.version), dir: String(p.dir), cls: p.class === 'build' || p.class === 'keep' ? p.class : 'other', live: p.live === true, bytes: Number(p.bytes) || 0, games: strs(p.games) })),
    steps: Array.isArray(r.steps) ? r.steps.length : 0,
    overCap: r.over_cap === true,
    missing: (Array.isArray(r.missing) ? r.missing : []).map((m: Record<string, unknown>) => ({ version: String(m.version), games: strs(m.games) }))
  }
}

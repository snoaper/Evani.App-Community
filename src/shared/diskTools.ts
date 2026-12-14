// Disk clean-up's tool and system clean-ups (pure: no fs, no Electron, no child processes). What a developer's
// tools keep on this computer outside every project (npm's, pnpm's and Yarn's download caches, Docker's build cache,
// dangling images, stopped containers and volumes, Homebrew's old downloads, Xcode's build folders and simulators,
// the Mac's own caches and Time Machine's local snapshots): what each is, how big, how risky, and how it can be
// cleaned. The look and the runs are in src/main/diskToolsCore.ts; decisions in docs/disk-cleanup.md, "Tools and
// the Mac (14 Nov 2026)".
//
// The owner (14 Nov 2026): "well Evani is for Mac users as well / so incorporate what you feel is smart"; on Time
// Machine's local snapshots: "Show them only, with advice". So:
//   - each tool cleans its own things with its own command (`npm cache clean --force`, `brew cleanup`, `docker image
//     prune -f` …), never Evani.App deleting the tool's folders behind its back, and only after the owner has seen a
//     preview of what that command would remove and confirmed it;
//   - a tool that isn't on this computer is said so, never assumed; only then may its folder go the ordinary way, and
//     only when the folder is inside the folders Disk clean-up may already clean (in practice: almost never);
//   - Docker volumes may hold an app's database: always Keep, never ticked, no way to remove them here;
//   - Time Machine's local snapshots, Xcode's archives and the Mac's caches are shown with advice only;
//   - after a clean-up, the free space of that drive is measured before and after, next to the estimate.

import { FIRM_LABEL } from './diskVerdict'

export type ToolId = 'npm' | 'pnpm' | 'yarn' | 'docker' | 'brew' | 'xcrun' | 'tmutil'

export type ToolTaskId =
  | 'npm-cache'
  | 'pnpm-store'
  | 'yarn-cache'
  | 'docker-build-cache'
  | 'docker-dangling-images'
  | 'docker-stopped-containers'
  | 'docker-volumes'
  | 'brew-cleanup'
  | 'xcode-unavailable-simulators'
  | 'xcode-derived-data'
  | 'xcode-archives'
  | 'xcode-simulator-caches'
  | 'mac-user-caches'
  | 'time-machine-snapshots'

// How risky it is to remove: safe (its tool or app makes it again when needed) or keep (it can hold something that
// can't be made again: a database, a signed build, a backup). The words follow the firm verdicts' (shared/diskVerdict
// .ts FIRM_LABEL: "Safe to delete", "Keep").
export type ToolRisk = 'safe' | 'keep'

// How it can be cleaned here:
//   tool    its own tool's command, after a preview and the owner's confirm
//   path    its tool is missing and its folder is inside the folders Disk clean-up may clean: the ordinary delete
//   advice  shown with what to do, never removed by Evani.App (Time Machine, Xcode's folders, the Mac's caches)
//   none    nothing can clean it here (a missing tool's folder outside those folders; Docker volumes)
export type ToolHow = 'tool' | 'path' | 'advice' | 'none'

// Whether the tool was found: found and runnable; missing (not on this computer); unrunnable (there, but only as a
// script Evani.App can't run without a shell); stopped (Docker's program is there but its engine isn't running).
export type ToolState = 'found' | 'missing' | 'unrunnable' | 'stopped'

export interface ToolTask {
  id: ToolTaskId
  label: string
  hint: string // what it is, in a few plain words
  tool?: ToolId // the tool whose command cleans it (absent: shown with advice only)
  toolState?: ToolState
  bytes: number // its size now, or the estimate of what the command frees (0 with sizeKnown false: not known)
  sizeKnown: boolean
  partial?: boolean // sized only in part: at least this much
  count?: number // how many things it stands for (images, containers, simulators, snapshots)
  path?: string // the folder it is in, when it has one
  risk: ToolRisk
  how: ToolHow
  why: string // why it has its verdict, and for advice what to do, in plain words
  command?: string[] // the command a clean-up runs, as shown ("npm cache clean --force")
  platform: 'any' | 'darwin'
  details?: string[] // what it holds, for what is shown only (Time Machine's snapshot dates)
}

export interface ToolLook {
  at: number
  platform: string
  tasks: ToolTask[] // ranked (rankTools)
  // Every tool asked about, with what was found: "Not on this computer: pnpm, Yarn".
  tools: { id: ToolId; state: ToolState; version?: string }[]
  ms: number
}

// What a preview shows: what the tool's command would remove, before anything runs.
export interface ToolPreview {
  id: string // the preview a run must name
  taskId: ToolTaskId
  at: number
  command: string[] // the command that will run
  how: 'tool' | 'path'
  lines: string[] // what would go, one thing a line (the first PREVIEW_LINES)
  more: number // how many more there are
  bytes: number // what it would free, as far as the tool says (0 with sizeKnown false)
  sizeKnown: boolean
  note?: string // anything the owner should know first ("Docker keeps its disk file at the same size …")
}

// Measured free space on one drive, before and after a clean-up (statfs; on Windows the same call reads the drive).
export interface SpaceDelta {
  volume: string // "C:", "/", "/Volumes/Work"
  before: number
  after: number
}

export type ToolRunAnswer =
  | { ok: true; taskId: ToolTaskId; estimated: number; sizeKnown: boolean; space: SpaceDelta | null; output: string; note?: string }
  | { ok: false; reason: string }

export const TOOL_NAMES: Record<ToolId, string> = { npm: 'npm', pnpm: 'pnpm', yarn: 'Yarn', docker: 'Docker', brew: 'Homebrew', xcrun: 'Xcode', tmutil: 'Time Machine' }

// A preview may be run for this long; after that, preview again (the tool's state may have changed).
export const TOOL_PREVIEW_FRESH_MS = 10 * 60_000
export const PREVIEW_LINES = 40

// (The firm verdicts' own words: Docker volumes and the rest of what stays read “Keep”, never “Safe to delete”.)
export const TOOL_RISK_LABEL: Record<ToolRisk, string> = { safe: FIRM_LABEL.safe, keep: FIRM_LABEL.keep }

// Why Docker volumes are kept (the owner's orchestrator, 14 Nov 2026: treat them as possibly holding a database).
export const DOCKER_VOLUME_WHY = 'May hold an app’s database: Evani.App never removes Docker volumes. If you are sure one is no longer needed, remove it by name in Docker Desktop.'
export const TIME_MACHINE_WHY =
  'Recent backups Time Machine keeps on this Mac until it can copy them to your backup drive. macOS removes them by itself when the space is needed, and they let you get back files from the last day. Evani.App never removes them; to free the space at once, back up to your Time Machine drive.'

// The words of each kind: label, what it is, its risk and (for advice) what to do. One place.
export const TOOL_TASKS: Record<ToolTaskId, { label: string; hint: string; risk: ToolRisk; tool?: ToolId; platform: 'any' | 'darwin'; why: string; command?: string[] }> = {
  'npm-cache': { label: 'npm download cache', hint: 'Packages npm downloaded before; it downloads them again when needed.', risk: 'safe', tool: 'npm', platform: 'any', why: 'npm downloads what it needs again, so nothing breaks; the next install is a little slower.', command: ['npm', 'cache', 'clean', '--force'] },
  'pnpm-store': { label: 'pnpm package store', hint: 'Packages pnpm keeps for every project on this computer.', risk: 'safe', tool: 'pnpm', platform: 'any', why: 'pnpm removes only packages no project uses any more.', command: ['pnpm', 'store', 'prune'] },
  'yarn-cache': { label: 'Yarn download cache', hint: 'Packages Yarn downloaded before; it downloads them again when needed.', risk: 'safe', tool: 'yarn', platform: 'any', why: 'Yarn downloads what it needs again, so nothing breaks; the next install is a little slower.', command: ['yarn', 'cache', 'clean'] },
  'docker-build-cache': { label: 'Docker build cache', hint: 'Layers Docker kept from earlier image builds.', risk: 'safe', tool: 'docker', platform: 'any', why: 'Docker rebuilds what it needs; the next build of an image is slower.', command: ['docker', 'builder', 'prune', '-f'] },
  'docker-dangling-images': { label: 'Docker unused image layers', hint: 'Old image versions with no name left (“dangling” images).', risk: 'safe', tool: 'docker', platform: 'any', why: 'No container and no name uses them any more.', command: ['docker', 'image', 'prune', '-f'] },
  'docker-stopped-containers': { label: 'Docker stopped containers', hint: 'Containers that have stopped; each keeps the files it changed.', risk: 'keep', tool: 'docker', platform: 'any', why: 'A stopped container keeps the files it changed inside it, and they go with it. Look at the preview first: only clean up if none of them matters.', command: ['docker', 'container', 'prune', '-f'] },
  'docker-volumes': { label: 'Docker volumes', hint: 'Data folders Docker keeps for containers.', risk: 'keep', tool: 'docker', platform: 'any', why: DOCKER_VOLUME_WHY },
  'brew-cleanup': { label: 'Homebrew old downloads and versions', hint: 'Downloads and older versions of what Homebrew installed.', risk: 'safe', tool: 'brew', platform: 'darwin', why: 'Homebrew keeps the versions in use and downloads again what it needs.', command: ['brew', 'cleanup'] },
  'xcode-unavailable-simulators': { label: 'Xcode simulators no longer available', hint: 'Simulators for iOS versions this Xcode can no longer run.', risk: 'safe', tool: 'xcrun', platform: 'darwin', why: 'This Xcode can’t start them any more.', command: ['xcrun', 'simctl', 'delete', 'unavailable'] },
  'xcode-derived-data': { label: 'Xcode build folders (DerivedData)', hint: 'What Xcode built and indexed; it builds it again when needed.', risk: 'safe', platform: 'darwin', why: 'Xcode makes it again on the next build. To clear it: quit Xcode, then delete the folders inside DerivedData in Finder (Xcode > Settings > Locations shows where).' },
  'xcode-archives': { label: 'Xcode archives', hint: 'Signed builds of your apps, made for the App Store or testers.', risk: 'keep', platform: 'darwin', why: 'Keep the archives of versions people use: you need them to read their crash reports. Delete old ones in Xcode > Window > Organizer.' },
  'xcode-simulator-caches': { label: 'Xcode simulator caches', hint: 'Caches the iOS simulators make; they are made again.', risk: 'safe', platform: 'darwin', why: 'The simulators make them again. To clear them: quit Xcode and the Simulator, then delete the folders inside in Finder.' },
  'mac-user-caches': { label: 'Your apps’ caches (Library/Caches)', hint: 'Caches your Mac’s apps keep; they make them again.', risk: 'keep', platform: 'darwin', why: 'Apps make their caches again, but some keep offline files or downloads there. Quit an app first, then clear its own folder in Finder; never the whole folder at once. Evani.App never removes them.' },
  'time-machine-snapshots': { label: 'Time Machine local snapshots', hint: 'Recent backups kept on this Mac.', risk: 'keep', tool: 'tmutil', platform: 'darwin', why: TIME_MACHINE_WHY }
}

export const commandText = (c: readonly string[] | undefined): string => (c ?? []).join(' ')

// ---- The ranked list (owner-confirmed default, 14 Nov 2026): the risk group first (Safe to delete, then Keep), then
// the size within each group, biggest first. What Evani.App can clean comes before advice within the same risk and
// size. ----

export const RISK_RANK: Record<ToolRisk, number> = { safe: 0, keep: 1 }

export function rankTools<T extends Pick<ToolTask, 'risk' | 'bytes' | 'label'>>(tasks: readonly T[]): T[] {
  return [...tasks].sort((a, b) => RISK_RANK[a.risk] - RISK_RANK[b.risk] || b.bytes - a.bytes || a.label.localeCompare(b.label))
}

// ---- Parsing what the tools print (fed captured output in the tests: tests/diskTools.test.mjs) ----

// "1.2GB", "512MB", "0B", "1.5 kB", "2.31GiB" -> bytes (Docker and Homebrew round to these). NaN-safe: 0.
export function parseSize(s: string): number {
  const m = /([\d.]+)\s*([kmgtp]?i?)b?/i.exec(String(s ?? '').trim())
  if (!m) return 0
  const n = Number(m[1])
  if (!Number.isFinite(n)) return 0
  const unit = m[2].toLowerCase().replace('i', '')
  const pow = { '': 0, k: 1, m: 2, g: 3, t: 4, p: 5 }[unit] ?? 0
  // Docker and Homebrew print decimal units (1 GB = 1000³ bytes); a binary unit says "GiB".
  const base = /i/i.test(m[2]) ? 1024 : 1000
  return Math.round(n * base ** pow)
}

export interface DockerDf {
  type: 'images' | 'containers' | 'volumes' | 'build-cache'
  total: number
  active: number
  size: number
  reclaimable: number
}

// `docker system df --format "{{json .}}"`: one JSON object a line, with Type, TotalCount, Active, Size, Reclaimable
// ("1.2GB (40%)").
export function parseDockerDf(out: string): DockerDf[] {
  const rows: DockerDf[] = []
  for (const line of String(out ?? '').split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue
    let j: Record<string, unknown>
    try {
      j = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    const t = String(j.Type ?? '').toLowerCase()
    const type = t.startsWith('image') ? 'images' : t.startsWith('container') ? 'containers' : t.includes('volume') ? 'volumes' : t.includes('build') ? 'build-cache' : null
    if (!type) continue
    rows.push({ type, total: Number(j.TotalCount) || 0, active: Number(j.Active) || 0, size: parseSize(String(j.Size ?? '')), reclaimable: parseSize(String(j.Reclaimable ?? '')) })
  }
  return rows
}

// `docker images --filter dangling=true --format "{{json .}}"` and `docker ps -a … --format "{{json .}}"`: one JSON
// object a line. Each as a line for the preview, with its size where the tool gives one.
export function parseDockerLines(out: string, kind: 'image' | 'container'): { line: string; bytes: number }[] {
  const rows: { line: string; bytes: number }[] = []
  for (const raw of String(out ?? '').split(/\r?\n/)) {
    if (!raw.trim().startsWith('{')) continue
    let j: Record<string, unknown>
    try {
      j = JSON.parse(raw) as Record<string, unknown>
    } catch {
      continue
    }
    if (kind === 'image') {
      const bytes = parseSize(String(j.Size ?? ''))
      rows.push({ line: `Image ${String(j.ID ?? '').slice(0, 12)}${j.CreatedSince ? `, made ${j.CreatedSince}` : ''}${j.Size ? `, ${j.Size}` : ''}`, bytes })
    } else {
      // (Size reads "12MB (virtual 1.2GB)" with -s: the first figure is what the container itself holds.)
      const bytes = parseSize(String(j.Size ?? '').split('(')[0])
      rows.push({ line: `${String(j.Names ?? j.ID ?? 'a container')} (from ${String(j.Image ?? '?')}), ${String(j.Status ?? 'stopped')}${j.Size ? `, holds ${String(j.Size).split('(')[0].trim()}` : ''}`, bytes })
    }
  }
  return rows
}

// `brew cleanup -n` (a dry run: removes nothing): "Would remove: /path (12 files, 34.5MB)" lines, and at the end
// "==> This operation would free approximately 1.2GB of disk space."
export function parseBrewDryRun(out: string): { lines: string[]; bytes: number; sizeKnown: boolean } {
  const lines: string[] = []
  let sum = 0
  let total: number | null = null
  for (const raw of String(out ?? '').split(/\r?\n/)) {
    const would = /^Would remove:\s*(.+?)\s*(?:\(([^)]*)\))?\s*$/.exec(raw.trim())
    if (would) {
      lines.push(would[2] ? `${would[1]} (${would[2]})` : would[1])
      const size = /([\d.]+\s*[kmgt]?i?b)\s*$/i.exec(would[2] ?? '')
      if (size) sum += parseSize(size[1])
      continue
    }
    const free = /would free approximately\s+([\d.]+\s*[kmgt]?i?b)/i.exec(raw)
    if (free) total = parseSize(free[1])
  }
  return { lines, bytes: total ?? sum, sizeKnown: total !== null || sum > 0 }
}

export interface SimDevice {
  name: string
  udid: string
  runtime: string
  dataPath?: string
}

// `xcrun simctl list devices unavailable -j`: { devices: { "<runtime id>": [{ name, udid, isAvailable, dataPath? }] } }.
export function parseSimctlUnavailable(out: string): SimDevice[] | null {
  let j: { devices?: Record<string, { name?: string; udid?: string; isAvailable?: boolean; dataPath?: string }[]> }
  try {
    j = JSON.parse(String(out ?? ''))
  } catch {
    return null
  }
  if (!j || typeof j !== 'object' || !j.devices || typeof j.devices !== 'object') return null
  const out2: SimDevice[] = []
  for (const [runtime, list] of Object.entries(j.devices)) {
    if (!Array.isArray(list)) continue
    for (const d of list) {
      if (!d || d.isAvailable === true || !d.udid) continue
      const rt = runtime.replace(/^com\.apple\.CoreSimulator\.SimRuntime\./, '').replace(/-/g, ' ')
      out2.push({ name: String(d.name ?? 'Simulator'), udid: String(d.udid), runtime: rt, ...(d.dataPath ? { dataPath: String(d.dataPath) } : {}) })
    }
  }
  return out2
}

// `tmutil listlocalsnapshots /`: "com.apple.TimeMachine.2026-11-14-101010.local" lines (older macOS adds a heading
// line "Snapshots for disk /:"). Each as its date, newest first.
export function parseTmSnapshots(out: string): string[] {
  const dates: string[] = []
  for (const raw of String(out ?? '').split(/\r?\n/)) {
    const m = /com\.apple\.TimeMachine\.(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(raw)
    if (m) dates.push(`${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}`)
  }
  return dates.sort().reverse()
}

// `yarn --version`: "1.22.22" is Yarn 1 (one shared cache); 2 and later keep a cache per project.
export const yarnClassic = (version: string): boolean => /^1\./.test(String(version ?? '').trim())

// The first line a tool printed that names a full path (`npm config get cache`, `pnpm store path`, `yarn cache dir`,
// `brew --cache`).
export function firstPath(out: string): string | null {
  for (const raw of String(out ?? '').split(/\r?\n/)) {
    const s = raw.trim()
    if (/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(s)) return s
  }
  return null
}

// ---- Free space, before and after ----

export const spaceFreed = (s: SpaceDelta): number => s.after - s.before

// "Free space on C: went from 68 GB to 70 GB (2.2 GB more, measured)". `bytesText` passed in (shared/diskRetention.ts).
export function spaceText(s: SpaceDelta, bytesText: (n: number) => string): string {
  const d = spaceFreed(s)
  const change = d > 0 ? `${bytesText(d)} more, measured` : d < 0 ? `${bytesText(-d)} less, measured: something else wrote to it meanwhile` : 'no change measured'
  return `Free space on ${s.volume} went from ${bytesText(s.before)} to ${bytesText(s.after)} (${change})`
}

// The result of a tool's clean-up in one line: what it was estimated to free and what was measured.
export function toolResultText(label: string, estimated: number, sizeKnown: boolean, space: SpaceDelta | null, bytesText: (n: number) => string): string {
  const est = sizeKnown && estimated > 0 ? `estimated ${bytesText(estimated)}` : 'estimate not known beforehand'
  return `${label} cleaned (${est}). ${space ? `${spaceText(space, bytesText)}.` : 'Free space couldn’t be measured on that drive.'}`
}

// Why a task has no clean-up here, for a tool that isn't on this computer.
export function missingWhy(tool: ToolId, state: ToolState, fallback: 'path' | 'none'): string {
  const name = TOOL_NAMES[tool]
  const what = state === 'unrunnable' ? `${name} is on this computer, but only as a script Evani.App can’t run safely` : state === 'stopped' ? `${name} isn’t running` : `${name} isn’t on this computer`
  if (state === 'stopped') return `${what}: start it to see and clean what it keeps.`
  return fallback === 'path' ? `${what}, so its folder can go the ordinary way: it is inside the folders Disk clean-up may clean.` : `${what}, and its folder is outside the folders Disk clean-up may clean: listed only.`
}

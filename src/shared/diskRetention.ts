// Disk clean-up: the retention classes, the folder-name tag that marks what
// Evani.App and its agents make, the settings, the rules that decide what has
// expired and what must never be offered.
// Pure (no fs, no Electron): src/main/diskScanCore.ts walks the folders and
// deletes, src/main/diskClean.ts wires it into the app, DiskAllProjectsPanel.tsx (EVANI AI's)
// shows it. scripts/retentionTag.mjs is the same tag for the check scripts.
// Decisions: docs/disk-cleanup.md. Tests: tests/diskClean.test.mjs.
//
// Where things live: `<project>/.evani/tmp/<name>` and `<project>/.evani/shots/<name>`
// (src/shared/evaniDir.ts). `.evani/` holds one `.gitignore` of `*`, so nothing in it is ever
// committed and the project's own .gitignore is never edited. Each name folder is a container:
// what's inside expires item by item (a screenshot, a test copy), so a producer can keep reusing
// the same folder.
//
// Older folders are still found and cleaned until src/main/evaniDirCore.ts has moved them in: a
// class prefix in a folder's name at the project's top level (`.evani-shot-<label>`,
// `.evani-tmp-<label>`). Build and keep folders (`.evani-build-*`, `.evani-keep-*`) stay that way.

import { EVANI_SHOTS_PATTERN, EVANI_TMP_PATTERN, isProjectShotsPath } from './evaniDir'
import { isProgressPath, progressLifetimeDays } from './progressShots'
import type { DiskFootprint } from './diskAll'
import type { ArchiveMode } from './diskVersions'
import { VERDICTS, categoryInfo, groupOf, groupTotals, type DiskGroups, type DiskOrigin, type DiskVerdict, type FileCategoryId, type Firm, type Hold } from './diskCategories'
import { EXTERNAL_LABEL } from './diskExternal'

export type RetentionClass = 'shot' | 'tmp' | 'cache' | 'build' | 'archive' | 'copy' | 'external' | 'keep'

export interface ClassInfo {
  id: RetentionClass
  label: string // plain name for the tab
  hint: string // one line: what it holds and how long it stays
  prefix?: string // the folder tag (cache has none: caches are only found, never made)
}

export const TAG_ROOT = '.evani-'

export const RETENTION_CLASSES: readonly ClassInfo[] = [
  { id: 'shot', label: 'Screenshots and recordings', hint: 'Pictures and clips made while checking work. Those in a project’s .evani/shots stay until you remove them.', prefix: '.evani-shot-' },
  { id: 'tmp', label: 'Test copies, temp files and logs', hint: 'Test copies, temporary profiles, probe kits and old Monitor reports: kept for 3 days (a big test copy, over 250 MB, for a day) and while a job still needs them. A job’s notes, logs and results are kept for 30 days after their last change.', prefix: '.evani-tmp-' },
  { id: 'cache', label: 'Caches', hint: 'Files tools rebuild by themselves when needed. Kept for a week after last use.' },
  { id: 'build', label: 'Old builds', hint: 'Installers and build copies. The live one and the newest few are always kept.', prefix: '.evani-build-' },
  // Older versions of the same thing, in the project and in the places its jobs write to on any drive (shared/diskVersions.ts).
  { id: 'archive', label: 'Archived Versions', hint: 'Older versions of the same model, build or copy that a newer one replaced, here and on other drives. The newest two of each always stay.' },
  // A task's own copy of the project (a git worktree), wherever git lists one (src/main/diskCopiesCore.ts).
  { id: 'copy', label: 'Working copies', hint: 'A task’s own copy of the project. It can go once all its work is in the main version, nothing in it is unsaved and it has been idle for a day; its branch stays.' },
  // What Evani.App and its helpers made for the project outside its folder, its working copies and Evani.App's own
  // work and data folders: on another drive, next to the project, in the system temp folder (shared/diskExternal.ts,
  // src/main/diskExternalCore.ts). Sorted like everything else; removable only where Evani.App can show it is its own.
  { id: 'external', label: EXTERNAL_LABEL, hint: 'What Evani.App and its helpers made for this project outside its folder: build, temp, render and download folders on another drive or next to the project. Sorted like everything else. Only what is in one of Evani.App’s own folders, or on its record as something it made, can be removed.' },
  { id: 'keep', label: 'Kept for good', hint: 'Marked to keep. Never offered for deletion.', prefix: '.evani-keep-' }
]

export const classInfo = (id: RetentionClass): ClassInfo => RETENTION_CLASSES.find((c) => c.id === id)!

// The kinds a producer can make a folder for (the others are only ever found).
export type TaggedClass = Exclude<RetentionClass, 'cache' | 'archive' | 'copy' | 'external'>

// The marker file that names a build folder as the live one (the newest is assumed otherwise).
export const LIVE_MARKER = '.evani-live'

export const DAY_MS = 86_400_000
export const TMP_DAYS = 3 // (a week until the owner's "be more aggressive", 20 Nov 2026: small leftovers with no job on record)
export const CACHE_DAYS = 7
// Outside Evani.App's own folders, something on record that can't be made again keeps the week it had (the aggressive
// plan of 20 Nov 2026 covers Evani.App's own leftovers only: TMP_DAYS above).
export const EXTERNAL_TMP_DAYS = 7

// ---- Naming ----

// A label made safe for a folder name on every system: lower case, letters, digits and dashes.
export function tagLabel(label: string): string {
  const s = String(label ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '')
  return s || 'out'
}

export function taggedName(cls: TaggedClass, label: string): string {
  return `${classInfo(cls).prefix}${tagLabel(label)}`
}

// The class a folder's name is tagged with, or null.
export function tagOf(name: string): RetentionClass | null {
  const n = String(name ?? '').toLowerCase()
  if (!n.startsWith(TAG_ROOT)) return null
  for (const c of RETENTION_CLASSES) if (c.prefix && n.startsWith(c.prefix) && n.length > c.prefix.length) return c.id
  return null
}

// The text of the .gitignore every tagged folder holds: ignore everything, itself included.
export const TAG_GITIGNORE = '# Made by Evani.App (Disk clean-up): nothing in this folder is ever committed.\n*\n'

// ---- Settings (Settings > Computer & browser > Disk clean-up) ----

export interface DiskSettings {
  shotAutoDelete: boolean // tagged screenshots are deleted by themselves once expired
  shotDays: number // 1-30
  keepBuilds: number // besides the live one: 0-20
  archiveMode: ArchiveMode // Archived Versions: 'manual' (listed for a tick) or 'auto' (removed by themselves)
  // "Remove what can go by itself" (the owner's choice, 11 Nov 2026: on). What a check sorts as "can go" is removed
  // without ticking each item: on Evani.App's own timer only what is on record (autoRemovable below); when the owner
  // presses "Check all and remove what can go" himself, everything the check marks Safe to delete (ownerCheckRemovable,
  // the owner's word of 7 Dec 2026). Keep, Not Evani's and what he marked Keep are never removed, whatever this says.
  autoRemove: boolean
  tipSeen: boolean // the one-time "this can be automatic" note in the Disk clean-up tab was closed
  autoNoteSeen: boolean // the one-time "now tidies by itself" note (AUTO_ON_NOTE) was closed
}

export const DISK_DEFAULTS: DiskSettings = { shotAutoDelete: true, shotDays: 1, keepBuilds: 2, archiveMode: 'auto', autoRemove: true, tipSeen: false, autoNoteSeen: false }

// The one-time plain note when removing by itself is first on (21 Nov 2026): shown in the Disk Clean Up tab and the
// all-projects view while "Remove what can go by itself" is on and until it is closed (DiskAutoOnNote.tsx).
export const AUTO_ON_NOTE = 'Disk Clean Up now tidies Evani.App’s own leftovers by itself. Your files are never touched. Saved work is under Rescued work.'
export const autoOnNoteShown = (s: DiskSettings | null | undefined): boolean => !!s && s.autoRemove && !s.autoNoteSeen

// The one switch for the new removal ("Remove what can go by itself": the timer, after a job, and the owner's "Check
// and remove what can go" press). ON since 21 Nov 2026 (below). It was held off from the first merge until the safety check of the
// keep-or-remove rules was merged (branch fix/disk-safety-check, 11 Nov 2026: docs/disk-cleanup.md, "What is still
// needed"), which set it to true; the same day an independent second check found, on fixture folders, three removals
// without the owner's tick that the rules forbid (a working copy with uncommitted work inside a temp or work folder;
// a paused job's files in a folder a later, finished job also noted; a merged copy holding a finished film in
// `out/`), so it is false again until those fixes are merged and their tests pass. While false, those three paths
// remove nothing; ticking items then confirming works as before, and checks only read and list.
//
// While false it also holds still the two older paths that second check found still reaching such files with the
// switch off, so that nothing at all is removed without the owner's own tick:
//   - the screenshot clear-out (diskCleanCore.ts sweepShots): "Clear old screenshots by themselves" reads as off
//     (effectiveDiskSettings below), so old pictures are only listed; old loose folders are still moved into `.evani/`;
//   - the tidying of Evani.App's own task copies (fileDeskCopiesCore.ts sweep): a finished copy whose work is all in
//     the main version is kept, and says so (COPY_TIDY_OFF_WHY).
//
// ON since 21 Nov 2026, at the owner's word (see SAFE-25). The third independent safety review of feat/disk-switch-ready ended "VERDICT: SAFE to merge AND
// switch on"; its one Should-fix (task copies' last look, S1) was fixed and tested first. Which installs: see SAFE-25.
// (How: the saved choice `autoRemove` defaults to true in DISK_DEFAULTS, as it has since it was added on 11 Nov 2026,
// and only the Settings toggle ever saves false, so a saved false is the owner's and diskSettingsOf keeps it.) The outside-folders switch below stays OFF. The ages and caps it runs with are the shipped
// ones (TMP_DAYS, BIG_TMP_DAYS, shotDays, the progress days, the copies' idle times, Cargo's, keepBuilds, Archived
// Versions' newest two, the keepsake caps), and the first time the tab sees it on it says so once (AUTO_ON_NOTE).
export const DISK_NEW_REMOVAL_READY = true

// A second switch, for removing by itself OUTSIDE Evani.App's own folders ("External Project Files":
// src/main/diskExternalCore.ts). OFF. Such a removal needs BOTH switches: turning the one above on never turns this
// path on. Asked for by the independent second safety check (11 Nov 2026): its verdict covers only the removal paths
// it looked at, and this one was written after it. While false, nothing outside a project folder, its working copies
// and Evani.App's work and data folders is removed by the timer, by the owner's press on "Check and remove what can
// go" or by Archived Versions' Automatic: such things are sorted and listed, and go only by the owner's own tick and
// confirm, through the outside guard. It is turned on only after an independent check of that path.
export const DISK_EXTERNAL_REMOVAL_READY = false

// Separate review for the much smaller build-only path. The general
// external remover, archived versions and arbitrary files stay off.
// 12 Dec 2026 independent safety review passed for profile moves only.
export const DISK_EXTERNAL_COMPILER_READY = true

// Why a finished task copy stays while the switch is off (it reads after "Kept: " in the Files tab).
export const COPY_TIDY_OFF_WHY = 'tidying finished copies by itself is paused until a coming update'

// The settings every by-itself path reads: "Remove what can go by itself" and "Clear old screenshots by themselves"
// count as on only when the saved choice is on AND the new removal is ready. `ready` is a test hook (default: the
// constant above).
export function effectiveDiskSettings(s: DiskSettings, ready: boolean = DISK_NEW_REMOVAL_READY): DiskSettings {
  return ready || (!s.autoRemove && !s.shotAutoDelete) ? s : { ...s, autoRemove: false, shotAutoDelete: false }
}

const whole = (v: unknown, min: number, max: number, dflt: number): number => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  if (typeof n !== 'number' || !Number.isFinite(n)) return dflt
  return Math.min(max, Math.max(min, Math.round(n)))
}

export function diskSettingsOf(settings: { diskClean?: Partial<DiskSettings> | null } | null | undefined): DiskSettings {
  const d = (settings?.diskClean ?? {}) as Partial<DiskSettings>
  return {
    shotAutoDelete: typeof d.shotAutoDelete === 'boolean' ? d.shotAutoDelete : DISK_DEFAULTS.shotAutoDelete,
    shotDays: whole(d.shotDays, 1, 30, DISK_DEFAULTS.shotDays),
    keepBuilds: whole(d.keepBuilds, 0, 20, DISK_DEFAULTS.keepBuilds),
    archiveMode: d.archiveMode === 'manual' ? 'manual' : d.archiveMode === 'auto' ? 'auto' : DISK_DEFAULTS.archiveMode,
    autoRemove: typeof d.autoRemove === 'boolean' ? d.autoRemove : DISK_DEFAULTS.autoRemove,
    tipSeen: d.tipSeen === true,
    autoNoteSeen: d.autoNoteSeen === true
  }
}

// A big test copy (a cloned repo with its node_modules or cargo target, a staged build) is the
// kind of thing that fills the drive, and nobody comes back to it after a day: it is offered
// once it has not changed for a day instead of a week. Small leftovers keep the full week.
export const BIG_TMP_BYTES = 256 * 1024 ** 2
export const BIG_TMP_DAYS = 1

// How long an item of a class lives before it's offered (Infinity: never by age). `bytes` is the
// item's size; only a test copy's lifetime depends on it.
// `rel`: the item's path from the project folder; progress screenshots
// (`.evani/shots/progress/<task>`, shared/progressShots.ts) stay a few days after their newest picture. Ones kept
// from a removed copy (`.evani/shots/copy-<name>/progress/…`, `.evani/shots/from-copies/<name>/progress/…`:
// diskCopyRescueCore.ts rescueNotes) keep the same days, each by its own date (the third safety review, 21 Nov 2026,
// N4: they had the one-day screenshot rule).
export const RESCUED_PROGRESS_RE = /^\.evani\/shots\/(?:copy-[^/]+|from-copies\/[^/]+)\/progress\//i
export function lifetimeMs(cls: RetentionClass, s: DiskSettings, bytes = 0, rel = ''): number {
  if (cls === 'shot') return (isProgressPath(rel) || RESCUED_PROGRESS_RE.test(rel.replace(/\\/g, '/')) ? progressLifetimeDays(s.shotDays) : s.shotDays) * DAY_MS
  if (cls === 'tmp') return (bytes >= BIG_TMP_BYTES ? BIG_TMP_DAYS : TMP_DAYS) * DAY_MS
  if (cls === 'cache') return CACHE_DAYS * DAY_MS
  return Infinity // build and archive: by count; keep: never
}

// ---- Never deletable ----

// Folders that are never offered, wherever they are in the path.
export const PROTECTED_DIRS: ReadonlySet<string> = new Set(['.git', '.claude', '.vibedeck', 'node_modules'])
// Top-level folders that are never offered.
export const PROTECTED_TOP: ReadonlySet<string> = new Set(['docs', 'src'])
// Files that are never offered (lower case), and config-looking names.
const PROTECTED_FILES = new Set(['claude.md', 'agents.md', 'readme.md', 'package.json', 'package-lock.json', '.gitignore', '.gitattributes', '.npmrc', '.editorconfig'])
const CONFIG_FILE = /^(license|licence|copying|notice)(\..*)?$|\.config\.[cm]?[jt]s$|^tsconfig.*\.json$|^\.env(\..*)?$|\.(toml|ya?ml|ini|cfg|conf|lock)$/i

// ---- Reference pictures: never offered, never removed (the owner, 3 Dec 2026, SAFE-49) ----
//
// See SAFE-49 (his words are there): permanent, every project and the shared Evani.commons catalogue, never even a tick
// box. Rounds are built and judged against these pictures; a locked one is named by its SHA-256, so a lost one can't be
// made again byte for byte. Told by
// where it lives or by its name, whatever its age, size or what refers to it:
//   - in a reference place (REFERENCE_PLACES): a block's own reference (Evani.commons, `.evani/commons/own/<block>/`), the
//     old tab's stores (`.evani/refs/`, `.evani/tabs/asset-studio/refs/`), the copies of the Evani style pictures
//     (`.evani/tmp/style-refs/` and any `style-refs` folder under `.evani`, styleRefsCore.ts), and the shared store outside
//     every project (`commons-global/pictures/`, the ledger's `artefacts/`). The catalogue's own (`catalog/styles/refs/`,
//     `proc-refs/`, the shipped `asset-studio/style-refs/`) are saved in git, which Disk clean-up never offers in their
//     project; a throwaway test copy's checkout of them is a copy of git, so it doesn't hold that copy back;
//   - by its name, anywhere: a picture (or raw pixel dump) named reference…, …-reference…, ref-<hash>, style-ref…, or a
//     round's `reference.png` (`.evani/commons/rounds/<round>/`). A template (…template…) is not a reference.
// (Its decision record: docs/disk-cleanup.md "Reference pictures are never removed".)
// Disk clean-up's scan never lists one, nor a folder holding one (diskScanCore.ts finishProject), and its remover refuses one
// and keeps one found inside a folder it removes, writing each to the log (diskScanCore.ts removeNoFollow). The one
// exception (the owner's card answer, 7 Dec 2026: "Let duplicates go"): inside a working copy being removed, a picture
// proven a spare copy (tracked and unchanged there, identical to the one saved in the main version) goes with it
// (diskRefSpareCore.ts). Tests: tests/diskReferenceKeep.test.mjs, tests/diskRefKept.test.mjs.
export const REFERENCE_WHY = 'A reference picture: Evani.App never removes reference pictures'
// The folder a working copy's removal leaves its kept reference pictures in, beside where the copy was
// (`<copy>.evani-kept-references`, diskCopiesCore.ts keepReferencesAside): listed at every check as Keep for good,
// never removed by itself. The hold's own words make the row read "Keep for good: reference picture".
export const REFERENCES_KEPT_WHY = 'Reference pictures kept from a working copy that was removed: Evani.App never removes reference pictures'
export const REFERENCES_KEPT_HOLD = 'Reference picture'
const REFERENCE_PLACES: readonly string[] = [
  '.evani/commons/own',
  '.evani/refs',
  '.evani/tabs/asset-studio/refs',
  '.evani/tmp/style-refs',
  'commons-global/pictures',
  'commons-ledger/artefacts'
]
// A copy of the style pictures kept anywhere under a project's `.evani` (a job's own folder, notes kept from a copy).
const STYLE_COPY_PLACE = /\/\.evani\/(?:[^/]+\/)*style[-_]refs\//
const REFERENCE_EXT = /\.(png|jpe?g|webp|gif|bmp|tiff?|avif|heic|exr|rgb|rgba|raw)$/i
const REFERENCE_NAME = /^(reference|references|ref)(?:[-_. ]|$)|[-_. ]references?(?:[-_. ]|$)|^ref-[0-9a-f]{6,}|^style[-_]?refs?(?:[-_. ]|$)/i
const slashed = (p: string): string => `/${String(p ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase()}/`
// Is this one name a reference picture's (a file name, not a folder)?
export const isReferenceName = (name: string): boolean => {
  const base = String(name ?? '')
  return REFERENCE_EXT.test(base) && REFERENCE_NAME.test(base.replace(REFERENCE_EXT, '')) && !/template/i.test(base)
}
// Is this path (relative or full, either slash) a reference picture, or in or one of the reference places? `isDir`: the
// path is a folder (a folder is never one by its own name, only by its place).
export function isReferencePath(p: string, isDir = false): boolean {
  const s = slashed(p)
  if (REFERENCE_PLACES.some((place) => s.includes(`/${place}/`)) || STYLE_COPY_PLACE.test(s)) return true
  if (isDir) return false
  const base = s.split('/').filter(Boolean).pop() ?? ''
  return isReferenceName(base)
}
// Does this folder path lie ABOVE a reference place (so removing it would take the place with it)? E.g. `.evani/commons`.
export function holdsReferencePlace(p: string): boolean {
  const s = slashed(p)
  return REFERENCE_PLACES.some((place) => place.startsWith('.evani/') && `/${place}/`.startsWith(s) && s.length < place.length + 2)
}

// Why a path (relative to the project, with / between parts) may never be deleted, or null.
export function protectedReason(rel: string): string | null {
  const parts = String(rel ?? '').split('/').filter(Boolean)
  if (!parts.length || parts.some((p) => p === '..' || p === '.')) return 'Outside the places Evani.App may clean'
  // A reference picture, its place or a folder its place is in: never, whatever else is true of it (SAFE-49).
  if (isReferencePath(parts.join('/')) || holdsReferencePlace(parts.join('/'))) return REFERENCE_WHY
  if (appAreaClassOf(parts.join('/'))) return null // one of Evani.App's own picture or report places (an explicit allowlist)
  if (parts.some((p) => PROTECTED_DIRS.has(p.toLowerCase()))) return 'Part of git, Claude or Evani.App’s own project files'
  if (PROTECTED_TOP.has(parts[0].toLowerCase())) return 'Part of the project’s documents or source'
  const base = parts[parts.length - 1]
  if (PROTECTED_FILES.has(base.toLowerCase()) || CONFIG_FILE.test(base)) return 'A project or settings file'
  return null
}

// ---- Evani.App's own pictures and reports inside .vibedeck (an explicit allowlist) ----
//
// Everything else in .vibedeck (research, reports, PROJECT_MAP, preview.json, media...) stays
// protected. These are the only paths in it a scan may ever list:
//   .vibedeck/screenshots/**/<picture>            screenshots (Evani.dev captures and the like)
//   .vibedeck/qqloop/<builder>/round-<n>/<picture> pictures a QQloop review was given
//   .vibedeck/monitor/<packet>/                    Monitor reports, a week old (confirm only;
//                                                  never the newest, named in monitor/latest)
export const APP_SHOT_DIRS = ['screenshots', 'qqloop'] as const
export const MONITOR_PACKET = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(-\d+)?$/
const PICTURE = /\.(png|jpe?g|webp|gif|bmp)$/i

export function appAreaClassOf(rel: string): RetentionClass | null {
  const parts = String(rel ?? '').replace(/\/+$/, '').split('/').filter(Boolean)
  if (parts.length < 3 || parts[0].toLowerCase() !== '.vibedeck') return null
  if (parts.some((p) => p === '..' || p === '.')) return null
  if (parts.slice(1).some((p) => PROTECTED_DIRS.has(p.toLowerCase()) || p.toLowerCase() === '.gitignore')) return null
  const area = parts[1].toLowerCase()
  const base = parts[parts.length - 1]
  if (area === 'screenshots' && parts.length <= 6 && MEDIA.test(base)) return 'shot'
  if (area === 'qqloop' && parts.length === 5 && /^round-\d+$/i.test(parts[3]) && PICTURE.test(base)) return 'shot'
  if (area === 'monitor' && parts.length === 3 && MONITOR_PACKET.test(base)) return 'tmp'
  return null
}

// ---- Untagged leftovers (only ever suggested, never removed on their own) ----

// Tool folders a project needs to build, sign or update itself, even though they look like temp
// folders (Evani.App's own: Restart & update builds in .tmp-self, uses .tmp-node and .tmp-tools,
// releases are staged in .tmp-release), and anything that may hold keys.
const LEGACY_NEVER = /sign|secret|cred|token|cert|vault|key|^\.tmp-(self|node|tools|cargo|release)/i
// A name that may hold keys or the tools an update is built with: never listed, wherever it is found by its name.
export const neverByName = (name: string): boolean => LEGACY_NEVER.test(String(name ?? ''))

const VERSION_DIR = /^v?\d+\.\d+\.\d+([.\-+][\w.\-+]*)?$/i
const INSTALLER = /\.(msi|msix|appx|appxbundle|dmg|pkg|apk|aab)$|(setup|install(er)?).*\.exe$/i
const MEDIA = /\.(png|jpe?g|webp|gif|bmp|mp4|webm|mov|mkv)$/i
const SHOT_NAME = /^(screen[\s_-]?shot|screenshot|capture|shot|frame|recording|clip)/i

// The class an untagged, git-ignored file or folder looks like, or null when it isn't one we know.
export function legacyClassOf(rel: string, isDir: boolean): RetentionClass | null {
  const parts = String(rel ?? '').replace(/\/+$/, '').split('/').filter(Boolean)
  const base = parts[parts.length - 1] ?? ''
  if (!base || LEGACY_NEVER.test(base)) return null
  if (isDir) {
    if (/^\.tmp(-|$)|^tmp$|^temp$/i.test(base)) return 'tmp'
    if (/^(screenshots?|captures?|shots|recordings?|frames)$/i.test(base)) return 'shot'
    if (/^(\.cache|\.parcel-cache|\.turbo|\.vite|\.nyc_output|coverage|\.pytest_cache|__pycache__)$/i.test(base)) return 'cache'
    if (VERSION_DIR.test(base) && parts.length >= 2) return 'build'
    return null
  }
  if (/^\.tmp-/i.test(base) || /\.log$/i.test(base)) return 'tmp'
  if (/^\.eslintcache$/i.test(base)) return 'cache'
  if (INSTALLER.test(base)) return 'build'
  if (MEDIA.test(base) && SHOT_NAME.test(base)) return 'shot'
  return null
}

// Builds that belong together (the newest few of each family are kept): the folder that holds
// them, or for an installer inside a version folder (release/1.2.3/App-Setup.exe), the one above.
export function buildFamily(rel: string): string {
  const parts = String(rel ?? '').replace(/\/+$/, '').split('/').filter(Boolean)
  parts.pop()
  if (parts.length && VERSION_DIR.test(parts[parts.length - 1])) parts.pop()
  return parts.join('/')
}

// Which builds of one family stay: the live one (marked, else the newest) and the next `keep` newest.
export function buildKeepers<T extends { id: string; newest: number; live?: boolean }>(builds: readonly T[], keep: number): Set<string> {
  const byNew = [...builds].sort((a, b) => b.newest - a.newest)
  const live = byNew.find((b) => b.live) ?? byNew[0]
  const out = new Set<string>()
  if (live) out.add(live.id)
  for (const b of byNew) {
    if (out.size >= 1 + Math.max(0, keep)) break
    out.add(b.id)
  }
  return out
}

// ---- What a scan shows ----

// tagged: in a .evani-<class>- folder; app: Evani.App's own pictures and reports in .vibedeck;
// legacy: an untagged leftover git ignores (only ever a suggestion).
// version: an older version found by its lineage (Archived Versions, shared/diskVersions.ts).
// copy: a working copy git lists for the project (src/main/diskCopiesCore.ts).
// work: a folder in Evani.App's own work folder outside the projects (scripts/devWork.mjs).
// external: something made for the project outside its folder, its working copies and Evani.App's own folders
// ("External Project Files": src/main/diskExternalCore.ts).
export type DiskSource = 'tagged' | 'app' | 'legacy' | 'version' | 'copy' | 'work' | 'external'

export interface DiskItem {
  hadGit?: boolean // the preview saw Git metadata, so its independent clone check was required
  id: string // its path from the project folder, with / between parts
  path: string // full path
  cls: RetentionClass
  source: DiskSource
  kind: 'dir' | 'file'
  bytes: number
  files: number
  newest: number // the newest change inside it, or when it arrived here if that is later (ms)
  // When it was made here (its folder's or file's creation time): nothing in it can have arrived before. 0 or
  // absent: not known. A note of its folder vouches for it only inside the time the folder was being noted, and the
  // question "was a job on hold working then?" is asked from this moment to `newest` (diskScanCore.ts sortItems).
  made?: number
  expired: boolean // old enough to go (or a build beyond the newest few)
  deletable: boolean // and nothing protects it
  why: string // plain words: why it can go, or why it stays
  partial?: boolean // too big to measure in this scan
  // Archived Versions only:
  outside?: boolean // not in the project folder: `id` is its full path
  place?: string // the folder it was found in: the project's, a copy next to it, or a place its jobs write to
  lineage?: string // which versions it is one of (the newest of them always stay)
  // What it is and whether it is still needed (shared/diskCategories.ts), set by every check:
  category?: FileCategoryId
  origin?: DiskOrigin // how Evani.App knows what it is: the record, one of its own places, git, or nothing
  verdict?: DiskVerdict // can go, still needed or unknown origin (absent on something only listed: listOnly)
  creator?: string // who made it, from the record
  purpose?: string // what it was made for, from the record
  job?: string // the job that made it, from the record (while that job is unfinished or on hold it is still needed)
  jobs?: string[] // every job that wrote there, when more than one did (it is needed while any of them is unsettled)
  jobsMore?: boolean // more jobs wrote there than the record names: it can't be placed, so it needs a tick
  // The record says every job it names had finished (its end stamp, written when the last of them ended; a job writing
  // there again takes the stamp off). Such a job still reads as finished after its thread has left the list of
  // threads; one that is unfinished or on hold now always counts as that (diskScanCore.ts jobsStateOf).
  jobsEnded?: boolean
  listOnly?: boolean // not Evani.App's to remove (nothing shows it made it, or it is in a place it never cleans): listed with its size, never removed
  // External Project Files (shared/diskExternal.ts):
  external?: boolean // it is outside the project folder and Evani.App's own work and data folders: shown under External Project Files
  byGuard?: boolean // outside every folder with a check of its own: removed only through the outside guard (diskExternalCore.ts externalRefusal)
  again?: boolean // the record says it can be made again (build output, temp files); a render, download, export or clone can't
  entries?: number // how many entries it stands for (the system temp folder's own-named leftovers, as one row)
  // Needs a tick: Evani.App can't decide by a rule that nothing needs it any more (job notes; something whose job it
  // can't place, or whose thread left the list before it was settled; something made while an unfinished or held job
  // was working, or before what Evani.App knows of the project's jobs, with no note of whose it is; a working copy
  // holding notes, pictures or other files git ignores that can't be rebuilt). Listed
  // with a tick box that is never ticked for the owner; never removed on the timer, by a clear-out or by his press on
  // "Check and remove what can go". Its `why` says what is missing.
  tickOnly?: boolean
  // You pressed Keep on it in the list (DiskRecord.kept, by its id): it stays listed with no tick box, and a delete
  // leaves it (diskCleanCore.ts remove). Set by the tab from the record, never by a check.
  keptByYou?: boolean
  // The firm verdict (shared/diskVerdict.ts; set by every check: src/main/diskFirmCore.ts firmUp). Safe to delete,
  // Keep (`hold` says what keeps it and when that ends: a date or a condition) or Not Evani's, left alone. A check
  // kept from before there were firm verdicts has none: firmOf below reads the older fields then.
  firm?: Firm
  hold?: Hold
  // Safe to delete because its hold ran out (the job that made it can no longer be found and it has not changed for
  // its wait: diskFirmCore.ts tickHold, SAFE-30). The press asks such an item what the sweep asks ('waited'), so the
  // check and the delete give the same answer (diskFirmCore.ts pressRefusal).
  waited?: boolean
  // Why it is Safe to delete, in the verdict's own words, where the check's older words (`why`) still speak of a
  // tick: something whose hold has run out. `why` itself is left as the rules wrote it.
  firmWhy?: string
  // A working copy's status tags (shared/copyStatus.ts): merged, clean, unsaved, unmerged, stashed, in-use …
  status?: string[]
  // A working copy: how long it must be idle before it may go (six hours when every job on it is finished, else a
  // day: diskCopiesCore.ts copyIdleMs). Its "changed lately" hold ends that long after its newest change.
  idleMs?: number
  // A rebuildable build folder Cargo made (its standard CACHEDIR.TAG; diskBuildCore.ts cargoBuildFacts): 'cargo' when
  // nothing but Cargo's own entries is in it, 'mixed' when something else is too (then it waits for a tick).
  rebuild?: 'cargo' | 'mixed'
  // The deliverable-only retention policy (docs/disk-clean-up-retention.md, src/main/diskPolicyCore.ts), given after the
  // firm verdict: why the policy kept the item or lets it go. An item that is Safe to delete only by the policy
  // (`policyPick`) is always `tickOnly` and never pre-ticked, and never removed by a rule, the sweep or the timer: only
  // by the owner himself, with his tick and confirm, "Delete all safe", or his press of "Check and remove what can go"
  // (the owner, 7 Dec 2026: the button removes what the screen calls Safe to delete).
  policy?: ItemPolicy
  // The two verdicts (shared/diskDecide.ts, 9 Dec 2026): every item a check lists ends Keep or Remove with a reason.
  decision?: import('./diskDecide').Decision
  // Decided Remove by age or by its job's record where nothing proved which job made it: at delete time only what uses
  // it NOW keeps it (its job open or on hold now, a job working in it now), as for the owner's own tick.
  aged?: boolean
}

// What the retention policy decided for an item.
//   keep-deliverable  one of the newest KEEP_VERSIONS of a kind of output the project ships: Keep, until newer ones replace it
//   keep-source       a source that can't be made again (unsaved work, a recorded source): Keep, never Safe to delete
//   older-version     an older version of a deliverable than the ones kept: Safe to delete, by the owner's tick
//   rebuildable       can be made again from what is kept or by a tool (builds, caches, intermediates): by the owner's tick
//   test-docs         tests' logs, notes and pictures that are not the output: by the owner's tick
//   branch-saved      a working copy whose work is saved on a branch and has nothing unsaved: the folder goes, the branch stays
//   needs-look        Evani.App can't tell a finished result from something that can be rebuilt: Keep, never Safe to delete
export type PolicyTier = 'keep-deliverable' | 'keep-source' | 'older-version' | 'rebuildable' | 'test-docs' | 'branch-saved' | 'needs-look'
export interface ItemPolicy {
  tier: PolicyTier
  why: string // plain words, the row's reason
  kind?: string // the kind of output (shared/diskDeliverables.ts)
  stream?: string
  rank?: number // 1 is the newest version
  of?: number // how many versions the stream has
  was?: 'safe' | 'review' | 'keep' | 'not-ours' // the verdict the older rules gave before the policy read it
  head?: string // a working copy: the commit the check found it on (the remover asks again that it has not moved)
}
export const POLICY_PICK_TIERS: ReadonlySet<PolicyTier> = new Set<PolicyTier>(['older-version', 'rebuildable', 'test-docs', 'branch-saved'])
// Safe to delete only because of the policy: the owner's alone (his tick, "Delete all safe" or his press), never a rule's.
export const policyPick = (i: Pick<DiskItem, 'policy'>): boolean => !!i.policy && POLICY_PICK_TIERS.has(i.policy.tier)

// The system temp folder's own-named entries, as one line of the all-projects view when no work folder carries them
// (counted and sized; where there is a work folder, its own list has the rows that can be ticked:
// diskExternalCore.ts tempRows).
export interface OutsideEntry {
  path: string
  bytes: number // 0 when it wasn't sized
  count?: number // how many entries it stands for (the system temp folder's own-named ones)
  by?: string // who made it, when on record
  how: string // how Evani.App knows of it, in plain words
  partial?: boolean // sized only in part
}

export interface ClassTotal {
  bytes: number
  count: number
  reclaimBytes: number
  reclaimCount: number
}

export interface DiskScan {
  id: string // the preview a delete must name
  projectId: string
  root: string
  at: number
  ms: number
  git: boolean // the project is a git repository (untagged leftovers are only found then)
  truncated: boolean // stopped early (time or size cap): scan again for the rest
  items: DiskItem[]
  classes: Record<RetentionClass, ClassTotal>
  reclaimBytes: number
  reclaimCount: number
  footprint?: DiskFootprint // the whole folder and the folders next to it (diskAll.ts footprintOf), when this check sized them
  lineages?: Record<string, string[]> // Archived Versions: each lineage's versions that stay (full paths), looked at again before a delete
  groups?: DiskGroups // the three groups with their sizes: can go, still needed, unknown origin
  external?: ExternalTotals // External Project Files: the three groups and what is only listed, with their sizes
  removedByItself?: RemovedByItself // a check the owner started, with "Remove what can go by itself" on: what went
}

// External Project Files in one preview or one project's row: its three groups, and what is only listed.
export interface ExternalTotals {
  groups: DiskGroups
  listed: { bytes: number; count: number }
}

export const reclaimable = (i: DiskItem): boolean => i.expired && i.deletable && !i.partial

// Proof that Evani.App made something: its record names it, it is in one of Evani.App's own marked folders, or git
// lists it as a working copy of the project. A job's own list of the files it wrote in ('jobs') only ever holds
// more; it is not proof. A name alone ('none') proves nothing.
export const provenOrigin = (o: DiskOrigin | undefined): boolean => o === 'record' || o === 'place' || o === 'git'

// An item's firm verdict: the one a check gave it, else read from the older fields (a list kept from before firm
// verdicts: what needed a tick reads as kept until the next check gives it its hold).
export function firmOf(i: DiskItem): Firm {
  if (i.firm) return i.firm
  if (i.listOnly || !provenOrigin(i.origin)) return 'not-ours'
  return reclaimable(i) && !i.tickOnly ? 'safe' : 'keep'
}

// May it be removed now, by a tick or by a rule: its kind's rule lets it go and its firm verdict is Safe to delete.
// What is kept and what is not Evani.App's are never removed, whoever asks.
export const removableNow = (i: DiskItem): boolean => reclaimable(i) && !i.listOnly && firmOf(i) === 'safe'
// "Needs your OK" (8 Dec 2026), gone since 9 Dec 2026 (SAFE-52): a check decides every such item Keep or Remove
// (shared/diskDecide.ts decideAll), so after a check nothing reads 'review'. This only answers for a list kept from
// before then, which nothing removes by itself.
export const needsOk = (i: DiskItem): boolean => !i.listOnly && !i.partial && !i.keptByYou && firmOf(i) === 'review'

// External Project Files in a list of items: the three groups of what Evani.App may remove there, and what is only
// listed. Null: nothing was made for it outside its folder.
export function externalTotals(items: readonly DiskItem[]): ExternalTotals | null {
  const ext = items.filter((i) => i.external)
  if (!ext.length) return null
  const listed = ext.filter((i) => i.listOnly)
  return { groups: groupTotals(ext.filter((i) => !i.listOnly)), listed: { bytes: listed.reduce((n, i) => n + i.bytes, 0), count: listed.length } }
}

// What may be removed without a tick, at three moments (SAFE-25, SAFE-52; the owner's choice of 11 Nov 2026, widened by
// him on 7 and 9 Dec 2026):
//
//   1. On Evani.App's own timer, every few hours (autoRemovable): only what has a written record of who made it and
//      whose category allows it.
//   2. When the owner presses "Clean up now" himself (ownerCheckRemovable): everything the check decides Remove, in
//      every kind (shared/diskDecide.ts decideAll writes Remove as Safe to delete), older versions, rebuildable builds,
//      test notes, saved working copies and old screenshots included. It is his word for all of them at once. Each
//      still goes through its kind's delete-time checks (in use, changed since the check, work not in the main
//      version, a job that is unfinished or on hold now, or was working when it was made, links, written down first):
//      one that fails them stays, and the result names it with why (diskCleanCore.ts removeFound).
//   3. The weekly run, with "Remove what can go by itself" on (src/main/diskWeeklyCore.ts): the same as his press,
//      minus what only his own press may take (shared/diskDecide.ts weeklySkip; the list is SAFE-52's).
//
// Always: never Keep, never Not Evani's (unknown origin), never something outside the folders Evani.App may clean
// (listOnly), never what the owner marked Keep. The timer never takes a screenshot (old screenshots keep their own
// clear-out and setting: autoExpires below). A "Suggestion" (isSuggestion: a leftover found by its name, an old Monitor
// report) is one the timer never takes; a check decides it Keep or Remove like everything else.
export const isSuggestion = (i: Pick<DiskItem, 'source' | 'cls'> & Pick<Partial<DiskItem>, 'tickOnly'>): boolean =>
  i.source === 'legacy' || (i.source === 'app' && i.cls !== 'shot') || i.tickOnly === true
// (An item Safe to delete only by the retention policy is a tick for the owner and never goes by a rule: !i.policy.)
const goesByRule = (i: DiskItem): boolean =>
  reclaimable(i) && !i.listOnly && !isSuggestion(i) && !i.policy && i.verdict === 'disposable' && i.cls !== 'shot' && !!i.category && categoryInfo(i.category).auto
export const autoRemovable = (i: DiskItem): boolean => goesByRule(i) && i.origin === 'record'
export const ownerCheckRemovable = (i: DiskItem): boolean => removableNow(i) && !i.keptByYou

// What a check the owner started removed by itself, kept on the preview so the tab can say so.
export interface RemovedByItself {
  at: number
  count: number
  freed: number
  left: number // items it meant to remove that a delete-time check kept (each says why in the list)
  leftBytes?: number // their size
  // The commonest reasons they stayed, biggest first (leftReasons), so the line says why without opening the list.
  leftWhy?: LeftReason[]
  projects?: number // how many projects something was removed from
  // The owner's check of every project (7 Dec 2026): the projects it left out, each with why (a project taken out of
  // Evani.App, one that couldn't be checked, a list too old to remove from).
  skippedProjects?: { name: string; why: string }[]
  // Of what this run removed, how much is held for 2 days on a drive with room (the 2-day hold, SAFE-52), not yet gone.
  heldBytes?: number
}
export interface LeftReason {
  why: string
  count: number
  bytes: number
}

// What a press left of what it meant to remove, by reason: each reason once, with its items and size, biggest first.
// `skipped`: each item's id and why (a delete-time check's words); `bytes`: each id's size. Every reason, so the counts
// add up to what was left (until 8 Dec 2026 only the three biggest were kept, and the line's counts did not add up).
// `freed`: what went of a thing that stayed in part is not counted as left.
export function leftReasons(skipped: readonly { id: string; why: string; freed?: number }[], bytes: (id: string) => number, max = Infinity): LeftReason[] {
  const by = new Map<string, LeftReason>()
  for (const x of skipped) {
    if (x.why === 'Already gone') continue
    // (Grouped by the reason, not by the files a put-back copy names: "… stays (changes that are not committed: a.ts)".)
    const why = x.why.replace(/[.\s]+$/, '').replace(/ \(([^():]+): [^()]*\)$/, ' ($1)')
    const r = by.get(why) ?? { why, count: 0, bytes: 0 }
    r.count++
    r.bytes += Math.max(0, bytes(x.id) - (x.freed ?? 0))
    by.set(why, r)
  }
  return [...by.values()].sort((a, b) => b.bytes - a.bytes || b.count - a.count || a.why.localeCompare(b.why)).slice(0, max)
}

// Why something outside Evani.App's folders is not removed, in the words every check and delete uses: nothing shows
// that Evani.App made it (it is not in one of its own folders and not on its record as something it made).
export const OUTSIDE_WHY = 'Outside the folders Evani.App may clean: listed only'

// Ticked in the tab to start with: what Evani.App made for throwaway use. Leftovers, Monitor reports and anything
// that needs a tick (tickOnly) are suggestions the user ticks himself.
export const preTicked = (i: DiskItem): boolean => reclaimable(i) && !i.tickOnly && !i.listOnly && !i.policy && (i.source === 'tagged' || (i.source === 'app' && i.cls === 'shot'))

// The screenshot clear-out may remove these on its own (when the setting is on): never a picture a job still needs
// (the check says so and it is not reclaimable), nor one that needs a tick. And never anything in a project's
// `.evani/shots` (isProjectShotsPath, the owner's rule of 22 Nov 2026): those are listed when old and go only by his
// own tick and confirm. What is left for the clear-out are the older places (`.vibedeck/screenshots`, `qqloop`, a
// loose `.evani-shot-*` folder not yet moved in).
export const autoExpires = (i: DiskItem): boolean =>
  reclaimable(i) && !i.tickOnly && !i.listOnly && !i.policy && i.cls === 'shot' && (i.source === 'tagged' || i.source === 'app') && !isProjectShotsPath(i.id)

// Archived Versions' Automatic setting may remove these on its own: rebuildable build output only (a folder its
// build tool marked CACHEDIR.TAG). An older version of a model, an export, a save or any other file can be a source
// asset or something the project's own files refer to, which no rule can tell: those always wait for a tick.
export const archiveAutoRemovable = (i: DiskItem): boolean => reclaimable(i) && !i.tickOnly && !i.listOnly && !i.policy && i.cls === 'archive' && i.category === 'build-cache'

// ---- Job notes (in `.evani/tmp/<name>/`): never removed by themselves ----
//
// A job leaves notes that later work reads: design notes, hand-overs, logs, results files, patches, ready-to-run
// steps. They are small. In a job's folder anything small that is not plainly bulk (a picture, a video, a sound, an
// archive, a program, a cache folder, a clone) counts as its notes; only bulk (test copies, profiles, builds) follows
// the temp-file rule. Notes stay while the job that wrote them, or any job on the same topic or request, is
// unfinished or on hold, and for NOTE_KEEP_DAYS after their last change; after that they are listed for a tick.
export const NOTE_MAX_BYTES = 16 * 1024 ** 2
export const NOTE_MAX_FILES = 200
export const NOTE_KEEP_DAYS = 30
const BULK_FILE =
  /\.(png|jpe?g|webp|gif|bmp|tiff?|ico|mp4|webm|mov|mkv|avi|wav|mp3|ogg|flac|m4a|zip|7z|rar|tar|gz|tgz|bz2|xz|zst|exe|dll|msi|msix|appx|dmg|pkg|apk|aab|iso|img|bin|pdb|lib|obj|o|a|so|dylib|node|wasm|pak|asar|glb|gltf|fbx|blend|ttf|otf|woff2?|pyc|class|jar|tmp|lock|pid|sock)$/i
const BULK_DIR = /^(node_modules|__pycache__|\.cache|caches?|\.pytest_cache|\.parcel-cache|\.vite|\.turbo|\.nyc_output|coverage)$/i

export function looksLikeNotes(i: { kind: 'dir' | 'file'; name: string; bytes: number; files: number; hasGit?: boolean; partial?: boolean }): boolean {
  if (i.partial || i.hasGit || i.bytes >= NOTE_MAX_BYTES) return false
  if (i.kind === 'file') return !BULK_FILE.test(i.name)
  return i.files > 0 && i.files <= NOTE_MAX_FILES && !BULK_DIR.test(i.name)
}

// The file a test run leaves in its own `.evani/tmp/<label>-<pid>` folder (scripts/testScratch.mjs scratchDir): what
// marks the folder as a test run's, so it is never told by its name alone (a job's `commons-503` looks the same).
export const TEST_RUN_MARKER = '.evani-test-run'

export function totals(items: readonly DiskItem[]): { classes: Record<RetentionClass, ClassTotal>; reclaimBytes: number; reclaimCount: number } {
  const classes = Object.fromEntries(RETENTION_CLASSES.map((c) => [c.id, { bytes: 0, count: 0, reclaimBytes: 0, reclaimCount: 0 }])) as Record<RetentionClass, ClassTotal>
  let reclaimBytes = 0
  let reclaimCount = 0
  for (const i of items) {
    const t = classes[i.cls]
    t.bytes += i.bytes
    t.count++
    // (What could be freed is what can be removed now: Safe to delete. Something its rule lets go but a hold still
    // keeps, and what is not Evani.App's, are not counted: nothing in the tab can remove them.)
    if (removableNow(i)) {
      t.reclaimBytes += i.bytes
      t.reclaimCount++
      reclaimBytes += i.bytes
      reclaimCount++
    }
  }
  return { classes, reclaimBytes, reclaimCount }
}

// The ids a delete may touch: picked from this preview, and still reclaimable in it.
export function confirmedIds(scan: DiskScan | null | undefined, scanId: string, ids: readonly string[]): string[] | null {
  if (!scan || !scanId || scan.id !== scanId) return null
  const ok = new Set(scan.items.filter((i) => removableNow(i) || needsOk(i)).map((i) => i.id)) // (the owner's own tick and confirm)
  return [...new Set(ids.map(String))].filter((id) => ok.has(id))
}

// ---- Words ----

export function bytesText(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 MB'
  if (n >= 1024 ** 4) return `${(n / 1024 ** 4).toFixed(n >= 10 * 1024 ** 4 ? 1 : 2)} TB` // a whole drive: "1.81 TB"
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(n >= 10 * 1024 ** 3 ? 0 : 1)} GB`
  if (n >= 1024 ** 2) return `${Math.max(1, Math.round(n / 1024 ** 2))} MB`
  return `${Math.max(1, Math.round(n / 1024))} KB`
}

export function ageText(ms: number): string {
  const days = Math.floor(ms / DAY_MS)
  if (days >= 2) return `${days} days old`
  if (days === 1) return '1 day old'
  const hours = Math.floor(ms / 3_600_000)
  return hours >= 1 ? `${hours} hour${hours === 1 ? '' : 's'} old` : 'new'
}

export function sinceText(at: number | undefined, now: number): string {
  if (!at) return 'Not checked yet'
  const days = Math.floor((now - at) / DAY_MS)
  if (days <= 0) return 'Last checked today'
  return `Last checked ${days === 1 ? 'yesterday' : `${days} days ago`}`
}

// A delete's outcome, and the tab's view of a project.
export interface DeleteResult {
  deleted: { id: string; bytes: number }[]
  // `freed`: what went of a thing that stayed in part (a folder whose reference pictures were kept), counted in `freed`.
  skipped: { id: string; why: string; freed?: number }[]
  freed: number // the estimate: the sizes of what went, as the check measured them
  // The project's drive's free space, measured before and after (shared/diskTools.ts spaceText), when it could be read.
  space?: { volume: string; before: number; after: number }
}

export type DeleteAnswer = { ok: true; result: DeleteResult } | { ok: false; reason: string }

export interface DiskStatus {
  projectId: string
  now: number
  settings: DiskSettings
  record: DiskRecord
  scan: DiskScan | null // the last check this session
  busy: boolean // a check or delete is running
  // The check Evani.App is running for this project, whoever started it (shared/diskLive.ts DiskRun): the tab shows it
  // from here whenever it is opened, so leaving the tab or the project never loses it. Null: none is going.
  run?: import('./diskLive').DiskRun | null
  // The last check that failed, until the next one starts: the tab shows it with Retry (never a silent reset).
  failed?: import('./diskLive').DiskRunFailure | null
  // The main process's count of changes to this project's check that this status includes (shared/diskLive.ts
  // DiskLiveMark): the tab keeps whichever of a status and a progress message is newer by it.
  seq?: number
}

// What disk_scan tells an agent: plain lines, totals per class, nothing deleted.
export function scanSummaryText(scan: DiskScan): string {
  const lines = [`Disk check of ${scan.root} done: nothing was deleted.`]
  if (!scan.items.length) lines.push('Nothing to clean: no screenshots, test copies, old builds or caches were found.')
  else {
    lines.push(`Could be freed: ${bytesText(scan.reclaimBytes)} in ${scan.reclaimCount} item${scan.reclaimCount === 1 ? '' : 's'}.`)
    for (const c of RETENTION_CLASSES) {
      const t = scan.classes[c.id]
      if (!t?.count) continue // (a check kept from before a kind existed has no line for it)
      lines.push(`- ${c.label}: ${bytesText(t.bytes)} in ${t.count} item${t.count === 1 ? '' : 's'}; ${t.reclaimCount ? `${bytesText(t.reclaimBytes)} could go` : 'none due yet'}.`)
    }
  }
  if (scan.groups) {
    const g = scan.groups
    const part = (id: DiskVerdict): string => `${groupWord(id)} ${bytesText(groupOf(g, id).bytes)} in ${groupOf(g, id).count}`
    lines.push(`Each item has a firm verdict: ${part('disposable')}; ${part('needed')} (each says why, and until when); ${part('unknown')} (nothing proves Evani.App made them: left alone, never removed here).`)
  }
  if (scan.external) lines.push(externalSummaryText(scan.external))
  if (!scan.git) lines.push('This folder has no git history, so only Evani.App’s own tagged folders were looked at.')
  if (scan.truncated) lines.push('The folder is big, so the check stopped early: check again for the rest.')
  lines.push('To free space, tell the user to press “Clean up now” in EVANI AI’s Disk clean-up tab: it removes everything marked Remove, with no questions. Never delete these yourself.')
  return lines.join('\n')
}

// A group's name inside a sentence: "safe to delete", "keep", "not Evani’s" (the name keeps its capital).
const groupWord = (id: DiskVerdict): string => {
  const label = VERDICTS.find((v) => v.id === id)!.label
  return label[0].toLowerCase() + label.slice(1)
}

// "External Project Files (made for the project outside its folder): safe to delete 12 GB in 4; keep 80 GB in 31;
// not Evani’s 3 GB in 25; 6 only listed (2 GB): nothing shows Evani.App made them."
export function externalSummaryText(x: ExternalTotals): string {
  const part = (id: DiskVerdict): string => `${groupWord(id)} ${bytesText(groupOf(x.groups, id).bytes)} in ${groupOf(x.groups, id).count}`
  const listed = x.listed.count ? `; ${x.listed.count} only listed${x.listed.bytes ? ` (${bytesText(x.listed.bytes)})` : ''}: nothing shows Evani.App made ${x.listed.count === 1 ? 'it' : 'them'}` : ''
  return `${EXTERNAL_LABEL} (made for the project outside its folder): ${part('disposable')}; ${part('needed')}; ${part('unknown')}${listed}.`
}

// ---- "Remove what can go by itself" in the tab: the words on its buttons and lines ----

// With the setting on, the Check button says what a press does; "Check only" beside it looks and removes nothing.
export const CHECK_REMOVE_LABEL = 'Check and remove what can go'
export const CHECK_ALL_REMOVE_LABEL = 'Check all and remove what can go'
export const CHECK_ONLY_LABEL = 'Check only'
// The two verdicts' main button (SAFE-52): check every project, decide Keep or Remove, remove what is marked Remove.
export const CLEAN_UP_LABEL = 'Clean up now'

// The line by those buttons: what a press removes without ticking, and what it never removes.
export const autoRemoveNote = (button: string): string =>
  `“${button}” removes everything marked Safe to delete, in every project, straight away, without ticking each one. Each item is looked at again as it goes: one that is in use, has changed or has work not yet in the main version stays, and the result says why. Keep and Not Evani’s are never touched. “${CHECK_ONLY_LABEL}” removes nothing.`

// What a run of "Check all and remove what can go" did, as the top of the tab shows it (the owner, 8 Dec 2026: "X amount
// of gigabytes were freed in this run"): one short line, how much went in this run and how much of what was Safe to
// delete is left, and underneath every reason it was left, each with its count and size, adding up to what is left.
export interface RemovedSummary {
  line: string
  reasons: LeftReason[]
}
const reasonWords = (why: string): string => why.replace(/[,:;]? ?(so it never goes by itself|tick (it|them) yourself to remove (it|them))\.?$/i, '').replace(/[.\s]+$/, '')
export function removedSummary(r: Pick<RemovedByItself, 'count' | 'freed' | 'left'> & Partial<Pick<RemovedByItself, 'skippedProjects' | 'leftBytes' | 'leftWhy' | 'projects'>>): RemovedSummary {
  const items = (n: number): string => `${n.toLocaleString('en-GB')} item${n === 1 ? '' : 's'}`
  const inProjects = r.projects ? ` in ${r.projects.toLocaleString('en-GB')} project${r.projects === 1 ? '' : 's'}` : ''
  const freed = r.count ? `Freed ${bytesText(r.freed)} in this run (${items(r.count)}${inProjects})` : 'Nothing was freed in this run'
  const reasons = (r.leftWhy ?? []).map((x) => ({ ...x, why: reasonWords(x.why) }))
  const leftBytes = r.leftBytes ?? reasons.reduce((n, x) => n + x.bytes, 0)
  const left = r.left ? `${bytesText(leftBytes)} (${items(r.left)}) of what was Safe to delete was kept when looked at again, for these reasons:` : r.count ? 'Everything that was Safe to delete went.' : 'Nothing was marked Safe to delete.'
  const skipped = r.skippedProjects?.length ? ` Left out: ${r.skippedProjects.map((p) => `${p.name} (${p.why})`).join('; ')}.` : ''
  return { line: `${freed}. ${left}${r.left ? '' : skipped}`, reasons: r.left ? reasons : [] }
}

// The same in one paragraph, for agents and the phone. `where`: where what stayed says why.
export function removedByItselfText(r: Pick<RemovedByItself, 'count' | 'freed' | 'left'> & Partial<Pick<RemovedByItself, 'skippedProjects' | 'leftBytes' | 'leftWhy' | 'projects'>>, where = 'the list'): string {
  const items = (n: number): string => `${n.toLocaleString('en-GB')} item${n === 1 ? '' : 's'}`
  // What stayed: how much, and the commonest reasons with their counts.
  const reasons = r.leftWhy?.length ? `: ${r.leftWhy.map((x) => `${reasonWords(x.why).charAt(0).toLowerCase()}${reasonWords(x.why).slice(1)} (${x.count.toLocaleString('en-GB')})`).join('; ')}` : ''
  const stayed = r.left ? ` ${items(r.left)}${r.leftBytes ? ` (${bytesText(r.leftBytes)})` : ''} stayed when looked at again${reasons}. Each says why in ${where}.` : ''
  // (The owner's check of every project: the projects it left out.)
  const skipped = r.skippedProjects?.length ? ` Left out: ${r.skippedProjects.map((p) => `${p.name} (${p.why})`).join('; ')}.` : ''
  const inProjects = r.projects ? ` in ${r.projects.toLocaleString('en-GB')} project${r.projects === 1 ? '' : 's'}` : ''
  if (r.count) return `Removed ${bytesText(r.freed)}: ${items(r.count)}${inProjects}.${stayed}${skipped}`
  return r.left ? `Nothing was removed.${stayed}${skipped}` : `Nothing was removed: nothing was marked Safe to delete.${skipped}`
}

// ---- The reminder in the orchestrator's chat (no model call) ----

export interface DiskRecord {
  firstSeen: number // when Evani.App first kept a record for the project
  checkedAt?: number // the last scan
  remindedAt?: number // the last reminder card shown
  snoozedUntil?: number // Later
  lastAutoAt?: number // the last screenshot clear-out
  lastAutoFreed?: number
  cardId?: string // the reminder card showing now, to mark it done
  // Archived Versions (shared/diskVersions.ts): what the last look found waiting (Manual review),
  // when the weekly card last asked, and what Automatic last removed.
  archive?: { count: number; bytes: number; at: number }
  archiveRemindedAt?: number
  archiveAutoAt?: number
  archiveAutoFreed?: number
  // "Remove what can go by itself" (diskCleanCore.ts autoRemove): when it last removed something, and how much.
  autoRemovedAt?: number
  autoRemovedFreed?: number
  autoRemovedCount?: number
  // Items you marked Keep in the list (their ids): never offered for ticking and never deleted, until you press Undo.
  kept?: string[]
}

// An old "time to check" card, still saved in a project's chat from before 2 Dec 2026. No card is made any more (Disk
// clean-up lives in EVANI AI only) and a saved one draws nothing (ChatMessages.tsx); the type stays so old chats load.
export interface DiskReminderCard {
  projectId: string
  at: number // when it was shown
  text: string
  done?: 'later' | 'checked' // Later pressed (snoozed), or a check ran since
  laterDays?: number // how long Later snoozes it
}

// ---- Agents ----

export const DISK_SCAN_TOOL_NAME = 'disk_scan'
export const DISK_SCAN_TOOL_FULL_NAME = `mcp__vibedeck__${DISK_SCAN_TOOL_NAME}`

// One sentence every orchestrator and worker gets.
import { DISK_PROMPT_NOTE } from './bible/safety' // words: the Evani Bible
export { DISK_PROMPT_NOTE }

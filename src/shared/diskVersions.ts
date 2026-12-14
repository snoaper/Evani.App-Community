// Disk clean-up's "Archived Versions": older versions of the same thing (a model export, a build,
// a copy) that a newer one replaced, and the other places a project's jobs write to (another
// drive, a build folder outside the project). Pure: no fs, no Electron. The finding and deleting
// are in src/main/diskPlacesCore.ts; the rules for everything else stay in diskRetention.ts.
// Decisions and the root cause that led here: docs/disk-cleanup.md ("Other drives and Archived
// Versions"). Tests: tests/diskVersions.test.mjs.
//
// A lineage is one thing in its versions:
//   - versioned names next to each other: `horse-v2.glb`, `horse-v3.glb`; `dist-furskin`,
//     `dist-furskin-v2`; `out-2026-10-30`; `model (2).fbx`; `target`, `target-base`, `target-after`;
//   - a project's build caches outside its own folder (a folder holding CACHEDIR.TAG, the standard
//     "rebuildable cache" mark Cargo and others write): one per task copy or task folder on another
//     drive, all versions of the same build.
// The newest ARCHIVE_KEEP of each lineage always stay (by version number and by last change: both
// sets are kept), so does anything changed in the last ARCHIVE_GRACE_MS, and anything a running
// program names. Only the rest is offered (Manual review) or removed (Automatic).

export const ARCHIVE_KEEP = 2
export const ARCHIVE_GRACE_MS = 86_400_000 // a day: work still going on is never an old version
export const ARCHIVE_LOOK_MS = 3_600_000 // a project's older versions are looked at again at most hourly (after a job ends, every few hours)
export const CACHE_TAG = 'CACHEDIR.TAG'

export type ArchiveMode = 'manual' | 'auto'
export const ARCHIVE_MODES: readonly { id: ArchiveMode; label: string; hint: string }[] = [
  { id: 'manual', label: 'Manual review', hint: 'Older versions are listed under Archived Versions, and once a week a card asks you to review them. Nothing goes until you confirm.' },
  { id: 'auto', label: 'Automatic', hint: 'Older build output (what a build tool makes again) is deleted by itself after a job ends and every few hours. Older versions of anything else (a model, an export, a save) stay listed for you to tick.' }
]
// The risks, in plain words, shown next to Automatic. (Since the safety check of 11 Nov 2026 Automatic removes build
// output only: shared/diskRetention.ts archiveAutoRemovable.)
export const ARCHIVE_AUTO_RISKS =
  'Deleted builds don’t go to the Recycle Bin and can’t be brought back. The newest two of each always stay, so does anything changed in the last day or used by a running program. A deleted build is made again the next time it’s needed, which can take several minutes. An older version of a model, an export or a save is never deleted by Automatic: it waits for your tick.'

// ---- Versioned names ----

export interface VersionOf {
  stem: string // the name without its version mark (lower case), and without its extension
  ext: string // the file extension (lower case, with the dot), '' for a folder
  nums: number[] | null // the version number(s), when the mark is a number or a date
  mark: string // the mark as written ('' when the name has none)
}

const SEP = '[-_. ]'
const V_NUM = new RegExp(`^(.+?)${SEP}v(\\d{1,6}(?:[._]\\d{1,6}){0,3})$`, 'i')
const DATE = new RegExp(`^(.+?)${SEP}(\\d{4})-?(\\d{2})-?(\\d{2})(?:[-_T ]?(\\d{2})-?(\\d{2})(?:-?(\\d{2}))?)?$`)
// A copy's number, "model (2)", or a dotted version, "release-1.2.3". A plain trailing number
// ("frame-0001") is a sequence, not a version, and is never one.
const PLAIN_NUM = new RegExp(`^(.+?)(?: ?\\((\\d{1,3})\\)|${SEP}(\\d{1,4}(?:\\.\\d{1,4}){1,3}))$`)
const WORD = new RegExp(`^(.+?)${SEP}(old|older|prev|previous|before|after|base|backup|bak|copy|orig|original|new|newer|latest|final)(?:${SEP}?(\\d{1,3}))?$`, 'i')

const nums = (s: string): number[] => s.split(/[._]/).map((n) => Number(n))

export function splitExt(name: string, isDir: boolean): { base: string; ext: string } {
  if (isDir) return { base: name, ext: '' }
  const i = name.lastIndexOf('.')
  if (i <= 0 || name.length - i > 9 || /^\.\d+$/.test(name.slice(i))) return { base: name, ext: '' }
  return { base: name.slice(0, i), ext: name.slice(i).toLowerCase() }
}

// The version mark in a file or folder name, or a version of no mark (the name itself is the stem).
export function versionOf(name: string, isDir: boolean): VersionOf {
  const { base, ext } = splitExt(String(name ?? ''), isDir)
  let m = V_NUM.exec(base)
  if (m) return { stem: m[1].toLowerCase(), ext, nums: nums(m[2]), mark: base.slice(m[1].length) }
  m = DATE.exec(base)
  if (m) return { stem: m[1].toLowerCase(), ext, nums: [Number(`${m[2]}${m[3]}${m[4]}`), Number(`${m[5] ?? '00'}${m[6] ?? '00'}${m[7] ?? '00'}`)], mark: base.slice(m[1].length) }
  m = WORD.exec(base)
  if (m) return { stem: m[1].toLowerCase(), ext, nums: null, mark: base.slice(m[1].length) }
  m = PLAIN_NUM.exec(base)
  // A plain number needs a stem with a letter in it ("2026-10" is a date part, not "2026" version 10).
  if (m && /[a-z]/i.test(m[1])) return { stem: m[1].toLowerCase(), ext, nums: nums(m[2] ?? m[3]), mark: base.slice(m[1].length) }
  return { stem: base.toLowerCase(), ext, nums: null, mark: '' }
}

export interface LineageEntry {
  id: string
  name: string
  isDir: boolean
}

// Names in one folder grouped into lineages: only groups with more versions than are kept, and
// only where at least one name carries a version mark (a lone `horse.glb` is no lineage). Next to
// numbered versions the unmarked name is the first one (`dist-furskin` next to `dist-furskin-v2`);
// next to words only (`data`, `data-backup`, `data-old`) it is the current one: `base`, always kept.
export function lineagesOf<T extends LineageEntry>(entries: readonly T[], keep = ARCHIVE_KEEP): { key: string; members: (T & { nums: number[] | null; base: boolean })[] }[] {
  const groups = new Map<string, (T & { nums: number[] | null; marked: boolean })[]>()
  for (const e of entries) {
    const v = versionOf(e.name, e.isDir)
    const key = `${v.stem}|${v.ext}|${e.isDir ? 'd' : 'f'}`
    groups.set(key, [...(groups.get(key) ?? []), { ...e, nums: v.nums, marked: !!v.mark }])
  }
  const out: { key: string; members: (T & { nums: number[] | null; base: boolean })[] }[] = []
  for (const [key, list] of groups) {
    if (list.length <= Math.max(1, keep) || !list.some((x) => x.marked)) continue
    // The unmarked one is version 1 when the others are numbered, else the current one.
    const numbered = list.some((x) => x.nums)
    out.push({ key, members: list.map(({ marked, ...x }) => ({ ...(x as unknown as T), nums: x.nums ?? (numbered && !marked ? [1] : null), base: !marked && !numbered })) })
  }
  return out
}

// ---- Which versions stay ----

export interface VersionMember {
  id: string
  newest: number // the newest change in it (ms)
  nums?: number[] | null
}

const cmpNums = (a: number[], b: number[]): number => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0)
    if (d) return d
  }
  return 0
}

// The versions that stay: the newest `keep` by last change and the newest `keep` by version number
// (when two or more carry one), with ties at the edge kept as well, and anything changed within
// `graceMs` of `now`. Never fewer than `keep` (or all, when there are fewer).
export function archiveKeepers(members: readonly VersionMember[], keep = ARCHIVE_KEEP, now = 0, graceMs = ARCHIVE_GRACE_MS): Set<string> {
  const k = Math.max(1, Math.floor(keep))
  const out = new Set<string>()
  if (members.length <= k) return new Set(members.map((m) => m.id))
  const byTime = [...members].sort((a, b) => b.newest - a.newest)
  const edgeTime = byTime[k - 1].newest
  for (const m of byTime) if (m.newest >= edgeTime) out.add(m.id)
  const withNums = members.filter((m) => m.nums && m.nums.length)
  if (withNums.length >= 2) {
    const byNum = [...withNums].sort((a, b) => cmpNums(b.nums!, a.nums!) || b.newest - a.newest)
    const edge = byNum[Math.min(k, byNum.length) - 1].nums!
    for (const m of byNum) if (cmpNums(m.nums!, edge) >= 0) out.add(m.id)
  }
  if (now > 0) for (const m of members) if (now - m.newest < graceMs) out.add(m.id)
  return out
}

// ---- Drives and places ----

// The drive a path is on, for showing next to its size: "E:", a network share "\\server\share",
// or '' (one drive, as on macOS and Linux).
export function driveOf(p: string): string {
  const s = String(p ?? '')
  const d = /^([A-Za-z]):/.exec(s)
  if (d) return `${d[1].toUpperCase()}:`
  const unc = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)/.exec(s)
  return unc ? `\\\\${unc[1]}\\${unc[2]}` : ''
}

// A path's last `n` parts, so the name shows even in a narrow row ("…\evani-b5-region\target");
// its drive is shown beside it and the full path goes in the tooltip.
export function tailPath(p: string, n = 2): string {
  const s = String(p ?? '')
  const sep = s.includes('\\') ? '\\' : '/'
  const parts = s.split(/[\\/]+/).filter(Boolean)
  if (parts.length <= n + 1) return s
  return `…${sep}${parts.slice(-n).join(sep)}`
}

// "E:" or "C: and E:" for a list of paths.
export function drivesText(paths: readonly string[]): string {
  const ds = [...new Set(paths.map(driveOf).filter(Boolean))].sort()
  if (ds.length <= 1) return ds[0] ?? ''
  return `${ds.slice(0, -1).join(', ')} and ${ds[ds.length - 1]}`
}

// Folders at the top of a drive that are never a project's place (the system's and shared ones),
// and names that may hold keys.
const SYSTEM_TOP = /^(windows|program files( \(x86\))?|programdata|users|documents and settings|\$recycle\.bin|system volume information|recovery|perflogs|msocache|config\.msi|boot|efi|intel|amd|nvidia|onedrive.*|temp|tmp|\$.*)$/i
export const NEVER_PLACE = /sign|secret|cred|token|cert|vault|key|passw/i

// The place a written path belongs to: the folder at the top of its drive (E:\evani-b5-p1 for
// E:\evani-b5-p1\target\debug), or null for a drive's root, the system's folders, a name that may
// hold keys, or a path that isn't absolute. `blocked` (lower case, \ on Windows) are folders that are
// never a place: ones holding projects (C:\VibeArea), and the projects and their copies themselves.
export function placeRootOf(p: string, blocked: (key: string) => boolean = () => false): string | null {
  const s = String(p ?? '').replace(/\//g, '\\')
  const m = /^([A-Za-z]:)\\+([^\\]+)/.exec(s)
  if (!m) return null
  const top = m[2].replace(/[. ]+$/, '')
  if (!top || top === '.' || top === '..' || SYSTEM_TOP.test(top) || NEVER_PLACE.test(top) || /[*?"<>|]/.test(top)) return null
  const root = `${m[1].toUpperCase()}\\${top}`
  return blocked(root.toLowerCase()) ? null : root
}

// ---- Paths a job wrote to (from its tool calls) ----

const PATH = String.raw`[A-Za-z]:[\\/][^\s"'\`;&|<>()*?]*`
const QPATH = String.raw`"([A-Za-z]:[\\/][^"\n]*)"|'([A-Za-z]:[\\/][^'\n]*)'|(${PATH})`
const WRITE_SIGNALS: RegExp[] = [
  // A build or temp folder set for the command: CARGO_TARGET_DIR=E:\x, $env:TEMP = 'E:\x', set TMP=E:\x
  new RegExp(String.raw`(?:\$env:)?\b(?:CARGO_TARGET_DIR|TEMP|TMP|TMPDIR|npm_config_cache|PIP_CACHE_DIR|HF_HOME|TORCH_HOME)\s*=\s*(?:${QPATH})`, 'gi'),
  // An output, target or data folder flag.
  new RegExp(String.raw`--(?:target-dir|out-dir|outdir|output-dir|output|out|dest|destination|cache-dir|data-dir|user-data-dir|work-dir|workdir|build-dir)(?:=|\s+)(?:${QPATH})`, 'gi'),
  new RegExp(String.raw`(?:^|\s)-(?:o|Destination|OutFile|OutputPath)\s+(?:${QPATH})`, 'gi'),
  // A new folder, a worktree, a copy's destination, a redirect into a file.
  new RegExp(String.raw`\b(?:mkdir|md)\s+(?:-p\s+)?(?:${QPATH})`, 'gi'),
  new RegExp(String.raw`\bNew-Item\b[^\n]*?-(?:Path|LiteralPath)\s+(?:${QPATH})`, 'gi'),
  new RegExp(String.raw`\bworktree\s+add\s+(?:-{1,2}[\w-]+(?:\s+[\w./-]+)?\s+)*(?:${QPATH})`, 'gi'),
  new RegExp(String.raw`\b(?:robocopy|xcopy)\s+(?:${QPATH})\s+(?:${QPATH})`, 'gi'),
  new RegExp(String.raw`>{1,2}\s*(?:${QPATH})`, 'g')
]

// Git Bash writes a drive as /e/...: read it as E:/... where a path starts (after a space, a quote,
// = or >), never inside a word (s/e/x/, http://h/e/x) or for a drive's root alone.
const GIT_BASH_DRIVE = /(^|[\s"'=>])\/([A-Za-z])(?=\/)/g
export const fromGitBashText = (cmd: string): string => cmd.replace(GIT_BASH_DRIVE, (_, before: string, d: string) => `${before}${d.toUpperCase()}:`)

const DRIVE_PATH = /^[A-Za-z]:[\\/]/
const CLONE_VALUE_OPTS = new Set(['-b', '--branch', '--depth', '-o', '--origin', '-c', '--config', '--reference', '--separate-git-dir', '--template', '-j', '--jobs', '--filter', '-u', '--upload-pack', '--shallow-since', '--shallow-exclude'])

// One command's words, quotes taken off (a simple reading: enough to find its folder arguments).
function words(segment: string): string[] {
  const out: string[] = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(segment))) out.push(m[1] ?? m[2] ?? m[3])
  return out
}

// Where a clone, copy or move puts things: git clone's folder (only when one is given; the source is
// read, not written), and the last folder of cp, mv, rsync, Copy-Item or Move-Item (or cp -t's).
function copyDestinations(cmd: string): string[] {
  const out: string[] = []
  for (const segment of cmd.split(/&&|\|\||[;|\n]/)) {
    const w = words(segment.trim())
    while (w.length && /^[A-Za-z_][\w]*=/.test(w[0])) w.shift() // FOO=bar before the command
    if (!w.length) continue
    const name = w[0].toLowerCase()
    const args: string[] = []
    if (name === 'git' && w[1]?.toLowerCase() === 'clone') {
      for (let i = 2; i < w.length; i++) {
        if (CLONE_VALUE_OPTS.has(w[i])) i++
        else if (!w[i].startsWith('-')) args.push(w[i])
      }
      if (args.length >= 2 && DRIVE_PATH.test(args[args.length - 1])) out.push(args[args.length - 1])
      continue
    }
    if (!/^(cp|mv|rsync|copy-item|move-item|cpi|mi|copy|move)$/.test(name)) continue
    for (let i = 1; i < w.length; i++) {
      const t = /^(?:-t|--target-directory)(?:=(.+))?$/.exec(w[i])
      if (t) {
        const dest = t[1] ?? w[++i]
        if (dest && DRIVE_PATH.test(dest)) out.push(dest)
        args.length = 0
        break
      }
      if (/^-(?:Destination|Path|LiteralPath)$/i.test(w[i])) {
        // Copy-Item -Path src -Destination dest: -Destination is read by the flag rules above.
        i++
        continue
      }
      if (!w[i].startsWith('-')) args.push(w[i])
    }
    if (args.length >= 2 && DRIVE_PATH.test(args[args.length - 1])) out.push(args[args.length - 1])
  }
  return out
}

// The absolute paths one tool call wrote to: Write/Edit's file, and the folders a shell command
// sets as its build, temp or output folder, makes, clones, or copies or moves into. Reading a path
// is not writing. Git Bash's /e/... is read as E:/... in Bash commands.
export function writtenPaths(tool: string, input: unknown): string[] {
  const out: string[] = []
  const inp = (input ?? {}) as Record<string, unknown>
  if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(tool)) {
    const f = inp.file_path ?? inp.notebook_path
    if (typeof f === 'string' && DRIVE_PATH.test(f)) out.push(f)
    return out
  }
  const raw = typeof inp.command === 'string' ? inp.command : ''
  const cmd = tool === 'Bash' ? fromGitBashText(raw) : raw
  if (!cmd || !/[A-Za-z]:[\\/]/.test(cmd)) return out
  for (const dest of copyDestinations(cmd)) out.push(dest)
  for (const re of WRITE_SIGNALS) {
    re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(cmd))) {
      // robocopy/xcopy: only the destination (the second path).
      const groups = m.slice(1).filter((g) => typeof g === 'string' && g)
      const pick = /robocopy|xcopy/i.test(m[0]) ? groups.slice(-1) : groups.slice(0, 1)
      for (const g of pick) out.push(g.trim())
    }
  }
  return [...new Set(out)]
}

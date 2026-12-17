// What a working copy holds that git does not count as work, but that nothing can make again (no Electron): a job's
// notes and pictures in the copy's own `.evani`, and other files git ignores (an export, a package, a local setting).
// Removing the copy would take them along. So Disk clean-up's working copies (diskCopiesCore.ts) wait for the owner's
// tick when a copy holds any, and Evani.App's own task copies (fileDeskCopiesCore.ts) move the notes and pictures to
// the main folder first and keep a copy that holds anything else.
//
// Found by the safety check of the clean-up rules (11 Nov 2026; docs/disk-cleanup.md, "What is still needed").
// Tests: tests/diskMustKeep.test.mjs, tests/fileCopies.test.mjs (temp folders only).

import fs from 'node:fs'
import path from 'node:path'
import { DISK_DEFAULTS, NOTE_MAX_BYTES, NOTE_MAX_FILES, TEST_RUN_MARKER, lifetimeMs, looksLikeNotes } from '../shared/diskRetention'
import { bareShape } from './diskFastScanCore'
import { runNow, type Paced } from './pacedCore'

const list = (dir: string): fs.Dirent[] => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.name !== '.gitignore')
  } catch {
    return []
  }
}

// A job's notes or pictures kept in the copy's own `.evani` folder (git ignores them, so they are not "work", and
// they would go with the copy): anything in `.evani/tmp` that is not an empty folder or a test run's own folder (the
// file it left marks it), and anything in `.evani/shots`.
export function holdsNotes(copy: string): boolean {
  const tmp = path.join(copy, '.evani', 'tmp')
  for (const e of list(tmp)) {
    if (!e.isDirectory()) return true
    const inside = list(path.join(tmp, e.name))
    if (inside.length && !inside.some((x) => x.name === TEST_RUN_MARKER)) return true
  }
  const shots = path.join(copy, '.evani', 'shots')
  return list(shots).some((e) => !e.isDirectory() || list(path.join(shots, e.name)).length > 0)
}

// ---- What git ignores in a copy ----

// `git ls-files` for what git ignores in a folder, folders collapsed (the same listing a check uses for a project).
export const IGNORED_ARGS = ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'] as const
export const ignoredFrom = (out: string): string[] => String(out).split('\0').filter(Boolean).map((p) => p.replace(/\\/g, '/'))

// ---- Files git was told not to watch ----

// `git status` never shows a change in a tracked file that git was told not to watch (`git update-index
// --assume-unchanged <file>`, or `--skip-worktree <file>`): a working copy or a clone holding such a change read as
// "nothing in it is uncommitted" and went, with that change (the final look, 12 Nov 2026, F3). So a copy that holds
// such a file is never called clean: what changed in it can't be told from what git says.
// `git ls-files -v -z` names every tracked file with a letter before it: a lower-case letter is "assume unchanged",
// `S` is "skip worktree" (`s`: both). One that is not on disk (a sparse checkout leaves files out that way) holds
// nothing to lose.
export const UNWATCHED_ARGS = ['ls-files', '-v', '-z'] as const
export function unwatchedFrom(copy: string, out: string): string[] {
  const rels: string[] = []
  for (const line of String(out).split('\0')) {
    if (line.length < 3 || line[1] !== ' ') continue
    const tag = line[0]
    if (tag !== 'S' && !(tag >= 'a' && tag <= 'z')) continue
    const rel = line.slice(2)
    try {
      fs.lstatSync(path.join(copy, rel))
      rels.push(rel.replace(/\\/g, '/'))
    } catch {
      // Not on disk.
    }
  }
  return rels
}
export const UNWATCHED_WHAT = 'files git was told not to watch'

// Shared between the scanner, the policy and the final eligibility check.
export const COPY_IDLE_MS = 86_400_000 // a day: a copy touched since then is still being worked in (no finished job on it)
export const COPY_WHY = {
  unmerged: 'Holds work that is not in the main version yet',
  changed: 'Has changes that are not committed',
  merging: 'A merge is in progress in it',
  locked: 'Locked in git',
  job: 'A job that is not finished, or is on hold, works in it',
  jobOpen: 'The job that made it is not finished',
  jobHeld: 'The job that made it is paused, on hold or was stopped: it stays until you archive or resolve its thread',
  notes: 'Holds a job’s notes or pictures in its own .evani folder, which would go with it: tick it yourself to remove it',
  goneNotes: 'All its work is in the main version and nothing in it is unsaved; its job’s notes, pictures and results are kept in the main folder first; its branch stays',
  submodules: 'Holds a git submodule, whose own history is kept with this copy and may be in no other place: tick it yourself to remove it',
  stashed: 'Work was put aside (stashed) from its branch: it stays until that stash is applied or dropped',
  recent: 'Changed in the last day, so still in use',
  kept: 'Holds pictures or files you asked for',
  own: 'One of Evani.App’s own task copies: it clears those itself',
  unchecked: 'Not looked at this time (many copies): check again',
  unread: 'Git couldn’t read it, so it stays',
  gone: 'All its work is in the main version and nothing in it is unsaved; its branch stays',
  orphan: 'An empty folder left by a working copy that is gone: only the empty folder goes',
  orphanFull: 'It is not empty any more, so it stays',
  orphanBack: 'It is a working copy again, so it stays'
} as const
// A copy holding files git ignores that nothing can make again (an export, a package, a setting): it waits for a tick.
// A copy holding a tracked file git was told not to watch: a change in it is never shown, so it stays (F3).
export const COPY_UNWATCHED_WHY = `Holds ${UNWATCHED_WHAT}`
export const copyUnwatchedWhy = (rels: readonly string[]): string => `${COPY_UNWATCHED_WHY} (${namesOf(rels)}), so a change in them can’t be seen: it stays`
export const COPY_IGNORED_WHY = 'Holds files git ignores that can’t be made again'
export const copyIgnoredWhy = (rels: readonly string[]): string => `${COPY_IGNORED_WHY} (${namesOf(rels)}), which would go with it: tick it yourself to remove it`

// What a working copy holds among the files git ignores that its older rule calls "can't be made again" but that are a job's
// own temp files, pictures or logs by name: not a finished result, so not a reason to keep the copy.
const INTERMEDIATE = /(^|\/)(\.evani-(tmp|shot|shots|cache)-[^/]*|\.tmp(-[^/]*)?|tmp|temp|test-tmp|test-results|playwright-report|\.playwright[^/]*|\.evani\/(tmp|shots))\/?$/i
export const intermediateName = (rel: string): boolean => INTERMEDIATE.test(rel.replace(/\/+$/, '') + '/')

// Folders a tool makes again by itself, told by a name only that tool uses (its packages, its own cache): never
// looked into. Files a tool makes again by itself, told by their name. Anything else git ignores may be a result.
const TOOL_DIR = /^(node_modules|__pycache__|\.vite|\.cache|\.turbo|\.next|\.nuxt|\.parcel-cache|\.nyc_output|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.gradle|\.angular|\.svelte-kit)$/i
const REBUILT_FILE = /\.(log|tsbuildinfo|pyc|pyo|tmp|pid|lock)$|^(\.eslintcache|\.ds_store|thumbs\.db|desktop\.ini|settings\.local\.json|npm-debug\.log.*)$/i
// `.evani`'s own files and the two places looked at on their own (holdsNotes, notesIn).
const EVANI_OWN = /^(\.gitignore|cachedir\.tag|files\.jsonl(\..*)?|tmp|shots)$/i

// Does a copy's `.evani` folder hold only Evani.App's own entries (EVANI_OWN: its temp files, its pictures, its
// self-ignore file, its backup tag and its record of what was made)? Then `.evani/` showing as untracked in `git
// status` is not unsaved work: helpers made `.evani/tmp` with a plain mkdir, without the self-ignore file, so 217
// merged copies read "has changes that are not committed" for good (the audit of 20 Nov 2026, R3). The temp files and
// pictures in it have their own looks (holdsNotes, notesIn, freshScratch, linkedScratch) before such a copy goes.
// Anything else in it (a tab's files, `commons`, `refs`, an unknown file), a link at its top, or a folder that can't
// be read: false, so the copy still counts as holding unsaved work.
export function evaniOwnOnly(copy: string): boolean {
  const dir = path.join(copy, '.evani')
  let entries: fs.Dirent[]
  try {
    const st = fs.lstatSync(dir)
    if (st.isSymbolicLink() || !st.isDirectory()) return false
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return false
  }
  for (const e of entries) {
    if (!EVANI_OWN.test(e.name)) return false
    if (e.isSymbolicLink()) return false
    // (tmp and shots must be folders; the others files.)
    const folder = /^(tmp|shots)$/i.test(e.name)
    if (folder !== e.isDirectory()) return false
  }
  return true
}

// Folders a build usually writes, by a name anything can have. Their name alone proves nothing: a job's finished film
// in `out/`, a packed release in `dist/`, a save in `build/` went with a merged copy as "rebuildable" (the second
// safety check, 11 Nov 2026). So one of these is looked into before it counts as build output (holdsResult below;
// the rule is SAFE-26); one its build tool marked a cache (CACHEDIR.TAG) is that tool's.
const BUILD_DIR = /^(out|dist|build|target|coverage)$/i
// What reads as a result, by its type: a film, a sound, a 3D model, an art or design source, a document, a save, a
// database or trained model, a packed archive, an installer.
const RESULT_FILE = new RegExp(
  '\\.(' +
    [
      'mp4|m4v|mov|webm|mkv|avi|wmv|mpe?g|mxf|flv',
      'wav|mp3|flac|og[ga]|opus|m4a|aac|aiff?|wma|midi?',
      'glb|gltf|fbx|blend\\d*|usd[azc]?|stl|ply|dae|3ds|abc|vdb|c4d|max|m[ab]|ztl|spp|sbsar',
      'psd|psb|kra|xcf|ai|indd|afdesign|afphoto|sketch|fig|aep|prproj|drp|exr|hdr|tiff?|dng|cr2|nef|raw',
      'pdf|docx?|pptx?|xlsx?|od[tsp]|rtf|epub|pages|numbers|key',
      'sav|save|db|sqlite3?|mdb|parquet|feather|npy|npz|h5|hdf5|safetensors|ckpt|pth?|onnx|gguf|pkl|pickle',
      'zip|7z|rar|tar|tgz|tbz2?|txz|tar\\.(gz|bz2|xz|zst)',
      'msi|msix|appx|appxbundle|dmg|pkg|apk|aab|deb|rpm|appimage|iso'
    ].join('|') +
    ')$|(setup|install(er)?).*\\.exe$',
  'i'
)
// What a build writes: programs, pages, their maps and the build tool's own files.
const BUILD_FILE = /\.(m?js|cjs|jsx|tsx?|css|html?|map|wasm|node|exe|dll|so|dylib|o|obj|a|lib|rlib|rmeta|pdb|ilk|exp|class|jar|pyc|pyd|py|d|ninja|cmake|info|asar|pak)$|^(makefile|cmakecache\.txt)$/i
// How many entries of one such folder are looked at. Past it the folder can't be told, so it counts as a result.
export const BUILD_LOOK_MAX = 10_000

// Does a build-named folder hold a result, or can't it be told? (true: it is not plain build output.) `needBuild`:
// it must also hold at least one build file (a folder of pictures or data alone is nobody's build).
// A git project anywhere in it is a result too: a clone or a working copy (a `.git` entry) or a bare repository
// (HEAD, objects and refs at a folder's top) may hold commits, or changes, that are in no other place, and its source
// files read as "what a build writes" (the final look, 12 Nov 2026, F1e: a merged copy went with a clone in `build/`).
function holdsResult(dir: string, max: number, needBuild: boolean): boolean {
  let left = max
  let built = false
  const stack = [dir]
  while (stack.length) {
    const at = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(at, { withFileTypes: true })
    } catch {
      return true // it can't be read, so it can't be told
    }
    if (entries.some((e) => e.name === '.git') || bareShape(entries.map((e) => e.name))) return true
    for (const e of entries) {
      if (--left < 0) return true // too big to look through
      if (e.isSymbolicLink()) continue
      if (e.isDirectory()) {
        if (!TOOL_DIR.test(e.name)) stack.push(path.join(at, e.name))
      } else if (REBUILT_FILE.test(e.name)) continue
      else if (RESULT_FILE.test(e.name)) return true
      else if (BUILD_FILE.test(e.name)) built = true
    }
  }
  return needBuild && !built
}

// What a copy holds, among the files git ignores, that can't be rebuilt: each as its path from the copy (a folder
// ends in /). `ignored`: git's own list for the copy (IGNORED_ARGS). Links are never counted (the project's packages
// that Evani.App links into a copy), nor a folder its tool marked as a cache, nor an empty folder. A folder named
// like build output (out, dist, build, target, coverage) is looked into (holdsResult). The copy's own `.evani` is
// looked into: everything in it but its temp files and pictures (those have their own look) counts.
export function ignoredResults(copy: string, ignored: readonly string[], o: { lookMax?: number } = {}): string[] {
  const out: string[] = []
  const max = o.lookMax ?? BUILD_LOOK_MAX
  for (const raw of ignored) {
    const rel = String(raw).replace(/\/+$/, '')
    const parts = rel.split('/').filter(Boolean)
    if (!parts.length || parts.some((p) => p === '..')) continue
    if (parts[0].toLowerCase() === '.evani') continue // looked into below
    const abs = path.join(copy, ...parts)
    let st: fs.Stats
    try {
      st = fs.lstatSync(abs)
    } catch {
      continue // gone meanwhile
    }
    if (st.isSymbolicLink()) continue
    const base = parts[parts.length - 1]
    const above = parts.slice(0, -1)
    if (above.some((p) => TOOL_DIR.test(p))) continue
    // Git lists it by itself inside a build-named folder: part of that folder (its build tool's, when marked so).
    const inBuild = above.some((p) => BUILD_DIR.test(p))
    if (inBuild && above.some((p, i) => BUILD_DIR.test(p) && fs.existsSync(path.join(copy, ...above.slice(0, i + 1), 'CACHEDIR.TAG')))) continue
    if (st.isDirectory()) {
      if (TOOL_DIR.test(base) || fs.existsSync(path.join(abs, 'CACHEDIR.TAG')) || !list(abs).length) continue
      if ((BUILD_DIR.test(base) || inBuild) && !holdsResult(abs, max, BUILD_DIR.test(base))) continue
      out.push(`${rel}/`)
    } else if (inBuild ? RESULT_FILE.test(base) && !REBUILT_FILE.test(base) : !REBUILT_FILE.test(base)) out.push(rel)
  }
  const evani = path.join(copy, '.evani')
  for (const e of list(evani)) {
    if (EVANI_OWN.test(e.name) || e.isSymbolicLink()) continue
    if (e.isDirectory() && !list(path.join(evani, e.name)).length) continue
    out.push(`.evani/${e.name}${e.isDirectory() ? '/' : ''}`)
  }
  return out
}

// A few of them, for the line that says why a copy stays.
export const namesOf = (rels: readonly string[], max = 3): string => `${rels.slice(0, max).join(', ')}${rels.length > max ? ` and ${rels.length - max} more` : ''}`

// ---- A job's notes in a copy's `.evani/tmp` (the ones to keep when the copy goes) ----

// Small enough to be notes? Stops counting as soon as it is not.
function* measureSmall(abs: string): Paced<{ bytes: number; files: number; hasGit: boolean; partial: boolean }> {
  const m = { bytes: 0, files: 0, hasGit: false, partial: false }
  const stack = [abs]
  while (stack.length) {
    const dir = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      m.partial = true
      return m
    }
    for (const e of entries) {
      yield
      if (e.name === '.git') m.hasGit = true
      if (e.isSymbolicLink()) continue
      const p = path.join(dir, e.name)
      if (e.isDirectory()) stack.push(p)
      else {
        m.files++
        try {
          m.bytes += fs.statSync(p).size
        } catch {
          // Gone meanwhile.
        }
      }
      if (m.hasGit || m.files > NOTE_MAX_FILES || m.bytes >= NOTE_MAX_BYTES) {
        m.partial = true
        return m
      }
    }
  }
  return m
}

export interface NoteIn {
  abs: string
  rel: string[] // its path from the copy's `.evani/tmp`
}

// The job notes in a copy's `.evani/tmp`, by the same reading as a check of a project (diskRetention.ts
// looksLikeNotes): each small thing in a job's folder that is not plainly bulk, and each small loose file. A test
// run's own folder (it holds the run's marker) has none.
export const notesIn = (copy: string): NoteIn[] => runNow(notesInSteps(copy))

// The same, a step at a time (pacedCore.ts): Disk clean-up's checks run it without holding the main process.
export function* notesInSteps(copy: string): Paced<NoteIn[]> {
  const out: NoteIn[] = []
  const tmp = path.join(copy, '.evani', 'tmp')
  function* isNote(abs: string, e: fs.Dirent): Paced<boolean> {
    yield
    if (e.isSymbolicLink()) return false
    if (!e.isDirectory()) {
      let bytes = 0
      try {
        bytes = fs.statSync(abs).size
      } catch {
        return false
      }
      return looksLikeNotes({ kind: 'file', name: e.name, bytes, files: 1 })
    }
    return looksLikeNotes({ kind: 'dir', name: e.name, ...(yield* measureSmall(abs)) })
  }
  for (const e of list(tmp)) {
    const abs = path.join(tmp, e.name)
    if (!e.isDirectory()) {
      if (yield* isNote(abs, e)) out.push({ abs, rel: [e.name] })
      continue
    }
    if (e.isSymbolicLink()) continue
    const inside = list(abs)
    if (inside.some((x) => x.name === TEST_RUN_MARKER)) continue
    for (const c of inside) if (yield* isNote(path.join(abs, c.name), c)) out.push({ abs: path.join(abs, c.name), rel: [e.name, c.name] })
  }
  return out
}

// ---- Temp files in a copy's `.evani/tmp` that are still new ----

// How many entries of a copy's temp files are looked at. Past it their age can't be told, so they count as new.
export const SCRATCH_LOOK_MAX = 20_000

// How big something is and when it last changed or arrived, never entering a link. `partial`: not looked through whole.
function* measureAge(abs: string, budget: { left: number }): Paced<{ bytes: number; files: number; newest: number; partial: boolean }> {
  const m = { bytes: 0, files: 0, newest: 0, partial: false }
  // A file copied in keeps its source's date, so the moment it arrived here counts too (its creation time).
  const stamp = (st: fs.Stats): void => {
    m.newest = Math.max(m.newest, st.mtimeMs || 0, st.birthtimeMs || 0)
  }
  try {
    const top = fs.lstatSync(abs)
    if (top.isSymbolicLink()) return m
    stamp(top)
    m.newest = Math.max(m.newest, top.ctimeMs || 0) // moved in on the same drive: only its change time says so
    if (!top.isDirectory()) {
      m.files = 1
      m.bytes = top.size
      return m
    }
  } catch {
    m.partial = true
    return m
  }
  const stack = [abs]
  while (stack.length) {
    const dir = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      m.partial = true
      return m
    }
    for (const e of entries) {
      yield
      if (--budget.left < 0) {
        m.partial = true
        return m
      }
      if (e.isSymbolicLink()) continue
      const p = path.join(dir, e.name)
      try {
        const st = fs.lstatSync(p)
        stamp(st)
        if (e.isDirectory()) stack.push(p)
        else {
          m.files++
          m.bytes += st.size
        }
      } catch {
        m.partial = true
        return m
      }
    }
  }
  return m
}

// The temp files in a copy's `.evani/tmp` that the temp-file rule would still keep if they were in the main folder
// (the second safety check, 11 Nov 2026, L9: a finished task's copy went the minute its task ended, and a film a job
// had just rendered into its copy's temp folder went with it). Each loose file, and each thing in a job's folder,
// that is not a note (notesIn above: those are kept in the main folder when the copy goes), holds at least one file,
// is not a test run's own folder, and changed or arrived less than the temp-file rule's time ago (diskRetention.ts
// lifetimeMs: a week; a day when it is big). One too big to look through, or that can't be read, counts as new.
// Each as its path from the copy (a folder ends in /). Links are never entered or counted.
export const freshScratch = (copy: string, now: number, o: { lookMax?: number } = {}): string[] => runNow(freshScratchSteps(copy, now, o))

export function* freshScratchSteps(copy: string, now: number, o: { lookMax?: number } = {}): Paced<string[]> {
  const out: string[] = []
  const tmp = path.join(copy, '.evani', 'tmp')
  const budget = { left: o.lookMax ?? SCRATCH_LOOK_MAX }
  const notes = new Set((yield* notesInSteps(copy)).map((n) => n.rel.join('/')))
  function* look(abs: string, e: fs.Dirent, rel: string[]): Paced<void> {
    if (e.isSymbolicLink() || notes.has(rel.join('/'))) return
    const m = yield* measureAge(abs, budget)
    if (!m.partial && !m.files) return // nothing in it
    if (m.partial || !(now - m.newest >= lifetimeMs('tmp', DISK_DEFAULTS, m.bytes))) out.push(`.evani/tmp/${rel.join('/')}${e.isDirectory() ? '/' : ''}`)
  }
  for (const e of list(tmp)) {
    const abs = path.join(tmp, e.name)
    if (e.isSymbolicLink()) continue
    if (!e.isDirectory()) {
      yield* look(abs, e, [e.name])
      continue
    }
    const inside = list(abs)
    if (inside.some((x) => x.name === TEST_RUN_MARKER)) continue
    for (const c of inside) yield* look(path.join(abs, c.name), c, [e.name, c.name])
  }
  return out
}

// ---- A working copy of a git project inside a copy's `.evani/tmp` ----

// A folder whose `.git` is a file is a working copy linked to a git project somewhere (git's own mark, whoever's
// project it is). It may hold work that is not committed, which would go with the copy it sits in. In the main folder
// such a folder never goes as a temp file (diskScanCore.ts isLinkedCopy); a finished task's copy only asked whether
// its temp files were still new, so one a job had made inside its copy's temp folder went with the copy once it was
// old enough (the second safety check's last look, 12 Nov 2026). Each as its path from the copy (it ends in /), at
// any depth of the copy's temp files. Never looked for through a link, inside a clone's own `.git` folder, a tool's
// own folder or a test run's own folder; a plain clone (its `.git` is a folder) is bulk, by the temp-file rule.
// `unsure`: more than `lookMax` entries, or a folder that can't be read, so it can't be told.
export const linkedScratch = (copy: string, o: { lookMax?: number } = {}): { linked: string[]; unsure: boolean } => runNow(linkedScratchSteps(copy, o))

export function* linkedScratchSteps(copy: string, o: { lookMax?: number } = {}): Paced<{ linked: string[]; unsure: boolean }> {
  const tmp = path.join(copy, '.evani', 'tmp')
  const linked: string[] = []
  let unsure = false
  let left = o.lookMax ?? SCRATCH_LOOK_MAX
  const stack: string[][] = [[]]
  while (stack.length) {
    const rel = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(path.join(tmp, ...rel), { withFileTypes: true })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') unsure = true
      continue
    }
    if (rel.length && entries.some((e) => e.name === '.git' && !e.isDirectory() && !e.isSymbolicLink())) {
      linked.push(`.evani/tmp/${rel.join('/')}/`)
      continue
    }
    if (rel.length === 1 && entries.some((e) => e.name === TEST_RUN_MARKER)) continue
    for (const e of entries) {
      yield
      if (--left < 0) return { linked: linked.sort(), unsure: true }
      if (e.isSymbolicLink() || !e.isDirectory() || e.name === '.git' || TOOL_DIR.test(e.name)) continue
      stack.push([...rel, e.name])
    }
  }
  return { linked: linked.sort(), unsure }
}

// ---- Keeping a file or folder somewhere else, without ever losing a version ----

const sameBytes = (a: string, b: string): boolean => {
  try {
    const sa = fs.statSync(a)
    const sb = fs.statSync(b)
    return sa.isFile() && sb.isFile() && sa.size === sb.size && fs.readFileSync(a).equals(fs.readFileSync(b))
  } catch {
    return false
  }
}

// Copy `src` to `dest`, never over something else: a file already there with the same bytes is left (so doing it
// twice changes nothing), one with other bytes keeps its place and the new one is written beside it ("name.2.ext").
// Links are never followed or copied. Times are kept. Throws when something can't be copied.
export function copyKeeping(src: string, dest: string): void {
  const st = fs.lstatSync(src)
  if (st.isSymbolicLink()) return
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true })
    for (const name of fs.readdirSync(src)) copyKeeping(path.join(src, name), path.join(dest, name))
    return
  }
  const ext = path.extname(dest)
  const stem = dest.slice(0, dest.length - ext.length)
  let to = dest
  for (let i = 2; fs.existsSync(to); i++) {
    if (sameBytes(src, to)) return
    if (i > 999) throw new Error(`too many versions of ${path.basename(dest)}`)
    to = `${stem}.${i}${ext}`
  }
  fs.mkdirSync(path.dirname(to), { recursive: true })
  fs.copyFileSync(src, to, fs.constants.COPYFILE_EXCL)
  try {
    fs.utimesSync(to, st.atime, st.mtime)
  } catch {
    // Its time is only for show.
  }
}

// Disk clean-up: keeping a working copy's own notes and pictures before the copy goes (no Electron).
//
// Why (the audit of 20 Nov 2026, R2/R3, and Fable's aggressive plan, the owner's yes the same day): 260 merged,
// idle copies held a job's notes or pictures in their own `.evani` folder, which made each one wait for the owner's
// tick (or 30 days), though nothing in them was unsaved work. Evani.App's own task copies already keep those in the
// main folder first (fileDeskCopiesCore.ts removeCopy); Disk clean-up's working copies now do the same:
//
//   1. What would go with the copy and can't be told safe keeps the copy whole (scratchHold): a working copy of a
//      git project anywhere in its temp files, a clone there that holds work of its own (something uncommitted, a
//      stash, a commit no other place has), temp files that are too many to look through, and temp files that are
//      still new by the temp-file rule (they would still be kept in the main folder).
//   2. Its job's notes (copyKeepCore.ts notesIn: small files that are not plainly bulk) and its pictures
//      (`.evani/shots`) are copied into the main folder, `.evani/tmp/from-copies/<copy name>/` and
//      `.evani/shots/from-copies/<copy name>/`, never over a file already there (copyKeeping), and each copy is read
//      back and compared byte for byte (size and SHA-256) with what it came from. They are written on the project's
//      record as the job's notes (its 30 days) and pictures (the screenshot rule), with the job that made them.
//   2b. Its keepsakes too (the safety review of 21 Nov 2026, S2: a film, a picture and a 17 MB result in a copy's
//      temp folder went with it): every picture, film, sound, 3D model, document or archive in its temp files, and
//      every other file of NOTE_MAX_BYTES or more that is not a program or a build's own file (keepsakesIn), at any
//      depth outside a test run's own folder, a tool's folder (node_modules, caches) and a clone. They go to the same
//      `.evani/tmp/from-copies/<copy name>/`, read back and compared the same way. More than KEEPSAKE_MAX_FILES or
//      KEEPSAKE_MAX_BYTES of them: the copy waits for the owner's tick (scratchHold, kind 'keepsakes').
//   3. Only when every one of them is there and the same may the copy go. Anything that fails keeps the copy.
// Links are never followed or copied. Tests: tests/diskCopyRescue.test.mjs (temp folders only).

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { SCRATCH_LOOK_MAX, freshScratchSteps, linkedScratchSteps, namesOf, notesIn, notesInSteps } from './copyKeepCore'
import { runNow, runPaced, type Paced } from './pacedCore'
import { gitWorkIn } from './cloneKeepCore'
import { ensureEvaniRoot } from './evaniDirCore'
import { recordMade } from '../../scripts/fileRecord.mjs'
import { NOTE_MAX_BYTES, TEST_RUN_MARKER } from '../shared/diskRetention'

export const RESCUE_DIR = 'from-copies'

export const RESCUE_WHY = {
  linked: 'Holds a working copy of a git project in its temp files, which may hold work that is not committed',
  clone: 'Holds a git project in its temp files with work of its own, which would go with it',
  unsure: 'Its temp files are too many to look through for work that would go with it',
  fresh: 'Holds temp files that are still new, so they would still be kept in the main folder',
  failed: 'Its job’s notes or pictures couldn’t be kept in the main folder first, so it stays',
  keepsakes: 'Holds more pictures, films or results in its temp files than are copied into the main folder first'
} as const

export interface ScratchHold {
  kind: 'linked' | 'clone' | 'unsure' | 'fresh' | 'keepsakes'
  why: string // the reason with a few of the names
}

// What in a copy's temp files keeps the whole copy (null: nothing does). `others`: folders whose own git projects
// are not "work of its own" (the main project folder: its commits are there anyway). Its looks through the temp files
// hand the main process back as they go (pacedCore.ts; the owner's health log, 28 Nov 2026: one copy held it 20 s).
export async function scratchHold(copy: string, now: number, others: readonly string[] = []): Promise<ScratchHold | null> {
  const wc = await runPaced(linkedScratchSteps(copy))
  if (wc.linked.length) return { kind: 'linked', why: `${RESCUE_WHY.linked} (${namesOf(wc.linked)})` }
  if (wc.unsure) return { kind: 'unsure', why: RESCUE_WHY.unsure }
  const tmp = path.join(copy, '.evani', 'tmp')
  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(tmp, { withFileTypes: true })
  } catch {
    // No temp files.
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.isSymbolicLink()) continue
    const dir = path.join(tmp, e.name)
    if (fs.existsSync(path.join(dir, TEST_RUN_MARKER))) continue
    const held = await gitWorkIn(dir, { others: [...others] })
    if (!held) continue
    const rel = `.evani/tmp/${path.relative(tmp, held.at ?? dir).split(path.sep).join('/')}/`
    if (held.linked) return { kind: 'linked', why: `${RESCUE_WHY.linked} (${rel})` }
    return held.what ? { kind: 'clone', why: `${RESCUE_WHY.clone} (${rel}: ${held.what})` } : { kind: 'unsure', why: RESCUE_WHY.unsure }
  }
  const fresh = await runPaced(freshScratchSteps(copy, now))
  if (fresh.length) return { kind: 'fresh', why: `${RESCUE_WHY.fresh} (${namesOf(fresh)})` }
  const ks = await runPaced(keepsakesSteps(copy))
  if (ks.over) {
    const names = ks.files.slice(0, 3).map((k) => `.evani/tmp/${k.rel.join('/')}`)
    return { kind: 'keepsakes', why: `${RESCUE_WHY.keepsakes} (${ks.files.length} files or more, such as ${namesOf(names)})` }
  }
  return null
}

// Does the copy hold notes, pictures or keepsakes that would be kept first? (What a check shows; the removal asks again.)
export const hasRescue = (copy: string): boolean => runNow(hasRescueSteps(copy))
// The same answer, handing the main process back as it looks (Disk clean-up's checks: diskCopiesCore.ts decideCopies).
export const hasRescueLater = (copy: string): Promise<boolean> => runPaced(hasRescueSteps(copy))

function* hasRescueSteps(copy: string): Paced<boolean> {
  if ((yield* notesInSteps(copy)).length) return true
  if (picturesIn(copy).length > 0) return true
  return (yield* keepsakesSteps(copy)).files.length > 0
}

// ---- Keepsakes: pictures, films and results in a copy's temp files (step 2b) ----

export const KEEPSAKE_MAX_FILES = 2_000
export const KEEPSAKE_MAX_BYTES = 2 * 1024 ** 3
// What a person keeps: pictures, films, sounds, 3D models, documents, archives. (A model's weights, `.safetensors`,
// `.onnx`, `.pt` and the like, are results files: kept as notes when small, copyKeepCore.ts, and by their size here.)
const KEEPSAKE_EXT = /\.(png|jpe?g|webp|gif|bmp|tiff?|heic|avif|svg|psd|exr|hdr|mp4|webm|mov|mkv|avi|m4v|wav|mp3|ogg|flac|m4a|aac|opus|glb|gltf|fbx|obj|stl|ply|usdz?|blend|3mf|pdf|docx?|xlsx?|pptx?|odt|ods|csv|zip|7z|rar|tar|gz|tgz)$/i
// A program or a build's own file (made again by the next build): never a keepsake by its size alone. (Not `.bin`:
// model weights are often `pytorch_model.bin`, so a big one is kept by its size: the third safety review, 21 Nov 2026,
// N3, where a 17 MB `model.bin` went with its copy.)
const PROGRAM_EXT = /\.(exe|dll|msi|msix|appx|pdb|lib|o|a|so|dylib|node|wasm|pak|asar|pyc|class|jar|tmp|lock|pid|sock|rlib|rmeta|d|ilk|exp|map)$/i
// A tool's own folder: never looked into.
const TOOL_DIR = /^(node_modules|__pycache__|\.cache|caches?|\.pytest_cache|\.parcel-cache|\.vite|\.turbo|\.nyc_output|coverage|\.git)$/i

export interface Keepsake {
  abs: string
  rel: string[] // its path from the copy's `.evani/tmp`
  bytes: number
}

// The keepsakes in a copy's `.evani/tmp` (never its notes: those are kept as notes). `over`: more than the caps, or
// more to look through than SCRATCH_LOOK_MAX (then not all are known: the copy waits for a tick).
export const keepsakesIn = (copy: string): { files: Keepsake[]; bytes: number; over: boolean } => runNow(keepsakesSteps(copy))

function* keepsakesSteps(copy: string): Paced<{ files: Keepsake[]; bytes: number; over: boolean }> {
  const tmp = path.join(copy, '.evani', 'tmp')
  const notes = new Set((yield* notesInSteps(copy)).map((n) => n.rel.join('/')))
  const out: Keepsake[] = []
  let bytes = 0
  let left = SCRATCH_LOOK_MAX
  let over = false
  const read = (dir: string): fs.Dirent[] => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return []
    }
  }
  function* visit(abs: string, rel: string[]): Paced<void> {
    yield
    if (over) return
    if (--left < 0) {
      over = true
      return
    }
    let st: fs.Stats
    try {
      st = fs.lstatSync(abs)
    } catch {
      return
    }
    if (st.isSymbolicLink()) return
    const name = rel[rel.length - 1] ?? ''
    if (st.isDirectory()) {
      if (TOOL_DIR.test(name)) return
      const inside = read(abs)
      if (inside.some((e) => e.name === '.git')) return // a clone: its own rules (scratchHold)
      for (const e of inside) yield* visit(path.join(abs, e.name), [...rel, e.name])
      return
    }
    if (!st.isFile()) return
    if (!(KEEPSAKE_EXT.test(name) || (st.size >= NOTE_MAX_BYTES && !PROGRAM_EXT.test(name)))) return
    out.push({ abs, rel, bytes: st.size })
    bytes += st.size
    if (out.length > KEEPSAKE_MAX_FILES || bytes > KEEPSAKE_MAX_BYTES) over = true
  }
  for (const e of read(tmp)) {
    const abs = path.join(tmp, e.name)
    if (e.isSymbolicLink()) continue
    if (!e.isDirectory()) {
      if (!notes.has(e.name)) yield* visit(abs, [e.name])
      continue
    }
    if (TOOL_DIR.test(e.name)) continue
    const inside = read(abs)
    if (inside.some((x) => x.name === TEST_RUN_MARKER)) continue
    if (inside.some((x) => x.name === '.git')) continue
    for (const c of inside) if (!notes.has(`${e.name}/${c.name}`)) yield* visit(path.join(abs, c.name), [e.name, c.name])
  }
  return { files: out, bytes, over }
}

const picturesIn = (copy: string): string[] => {
  const shots = path.join(copy, '.evani', 'shots')
  try {
    return fs
      .readdirSync(shots, { withFileTypes: true })
      .filter((e) => e.name !== '.gitignore' && !e.isSymbolicLink())
      .map((e) => e.name)
  } catch {
    return []
  }
}

// (Read in parts: a film can be bigger than memory allows in one piece.)
const sha = (file: string): string => {
  const h = crypto.createHash('sha256')
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.allocUnsafe(4 * 1024 * 1024)
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null)
      if (n <= 0) break
      h.update(buf.subarray(0, n))
    }
  } finally {
    fs.closeSync(fd)
  }
  return h.digest('hex')
}

// Copy one file or folder to `dest` and read each copy back: the path of every file now kept. Never over a file
// already there with other bytes (that one keeps its place, the new one goes beside it as "name.2.ext"); a file
// already there with the same bytes counts as kept. Links are never followed or copied. Throws on any failure or
// mismatch.
export function copyVerified(src: string, dest: string, kept: string[] = []): string[] {
  const st = fs.lstatSync(src)
  if (st.isSymbolicLink()) return kept
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true })
    for (const name of fs.readdirSync(src)) copyVerified(path.join(src, name), path.join(dest, name), kept)
    return kept
  }
  if (!st.isFile()) return kept
  const want = sha(src)
  const ext = path.extname(dest)
  const stem = dest.slice(0, dest.length - ext.length)
  let to = dest
  for (let i = 2; fs.existsSync(to); i++) {
    try {
      const o = fs.statSync(to)
      if (o.isFile() && o.size === st.size && sha(to) === want) {
        kept.push(to)
        return kept
      }
    } catch {
      // Not readable: try the next name.
    }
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
  const back = fs.statSync(to)
  if (back.size !== st.size || sha(to) !== want) throw new Error(`the copy of ${path.basename(src)} is not the same`)
  kept.push(to)
  return kept
}

export interface RescueOpts {
  by?: string // who made the copy (for the record)
  job?: string // the job that worked in it
  env?: Record<string, string | undefined>
  // (Test hook: what copies one file; default copyVerified.)
  copy?: (src: string, dest: string, kept: string[]) => string[]
  // The folder names to keep them under in the main folder's `.evani/tmp` and `.evani/shots` (default
  // `from-copies/<copy name>`; Evani.App's own task copies use `copy-<copy name>`: fileDeskCopiesCore.ts removeCopy).
  under?: string
  // Who the record says they are kept from (default "the working copy <name>").
  from?: string
}

export type RescueResult = { ok: true; kept: string[] } | { ok: false; why: string }

// Keep a copy's notes, keepsakes and pictures in the main project folder (steps 2, 2b and 3 above). Ok with nothing
// to keep. Keepsakes over the caps (only ever with the owner's own tick: scratchHold keeps such a copy otherwise) are
// not copied: his tick said they may go.
export function rescueNotes(copy: string, mainRoot: string, o: RescueOpts = {}): RescueResult {
  const name = path.basename(copy)
  const copyOne = o.copy ?? copyVerified
  const kept: string[] = []
  try {
    const notes = notesIn(copy)
    const pictures = picturesIn(copy)
    const ks = keepsakesIn(copy)
    const keepsakes = ks.over ? [] : ks.files
    if (!notes.length && !pictures.length && !keepsakes.length) return { ok: true, kept }
    const root = ensureEvaniRoot(mainRoot)
    const under = o.under ? o.under.split(/[\\/]+/).filter(Boolean) : [RESCUE_DIR, name]
    const from = o.from ?? `the working copy ${name}`
    if (notes.length || keepsakes.length) {
      const dest = path.join(root, 'tmp', ...under)
      for (const n of notes) copyOne(n.abs, path.join(dest, ...n.rel), kept)
      for (const k of keepsakes) copyOne(k.abs, path.join(dest, ...k.rel), kept)
      if (!recordMade(mainRoot, { path: dest, category: 'job-notes', by: o.by ?? 'A helper', purpose: `notes kept from ${from}`, ...(o.job ? { job: o.job } : {}) }, { env: o.env }))
        throw new Error('the record of what was made could not be written')
    }
    if (pictures.length) {
      const dest = path.join(root, 'shots', ...under)
      const shots = path.join(copy, '.evani', 'shots')
      for (const p of pictures) copyOne(path.join(shots, p), path.join(dest, p), kept)
      if (!recordMade(mainRoot, { path: dest, category: 'screenshot', by: o.by ?? 'A helper', purpose: `pictures kept from ${from}`, ...(o.job ? { job: o.job } : {}) }, { env: o.env }))
        throw new Error('the record of what was made could not be written')
    }
    return { ok: true, kept }
  } catch (e) {
    return { ok: false, why: `${RESCUE_WHY.failed} (${String((e as Error)?.message ?? e).slice(0, 120)})` }
  }
}

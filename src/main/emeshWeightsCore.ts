// Which E.Mesh copy on this PC a new E.Mesh install in Evani.App's own place may take its model files from (the Evani Bible's
// TOOL-47; docs/emesh-download.md, "Model files from the copy already on this PC"). E.Mesh's own setup does the taking: given
// EMESH_REUSE_MODELS_FROM, it hashes every file of that folder against its own list (backend/emesh/weights_manifest.json) and
// copies only matching files into its own folder, hashing them again as they are copied (EMESH_REUSE_LINK=0: nothing is
// hard-linked); one mismatch, missing file or extra code file and it takes nothing from it and downloads as usual. This file
// decides whether Evani.App names a folder at all, and which, before E.Mesh ever sees it:
//
//   - only the E.Mesh copy Evani.App already proved is the owner's own checkout (emeshAdoptCore.ts adoptableFolder: the same
//     proof and refusals as using that copy, synced, shared, temporary and downloads folders refused), its own "models" folder:
//     a real folder inside it, reached through no link or junction, never a path from a page, a tab, a project file, the
//     download or that copy's own settings (no emesh.local.json is read: the folder named is the weights folder itself);
//   - only with the pinned list (src/shared/emeshSourcePin.ts weights, EMESH_WEIGHTS_PIN: written by the pin tool only for a
//     whole list that covers every model source), and, for the install itself, only while the list in the install's folder
//     hashes to the pin (installListProblem);
//   - only when every listed file is there as a plain file of its size, reached through no link or junction, the small ones
//     (code, settings, anything up to SMALL_HASH_MAX) hash to their pinned SHA-256 now, and no model folder holds a link or an
//     unlisted code file (as E.Mesh refuses one): so the words before the click say what will happen, and a folder E.Mesh would
//     refuse is never named. The big files are hashed by E.Mesh before any byte of them is kept.
//
// Nothing in the donor is written, moved or deleted here (read only). Electron-free: tests/emeshWeights.test.mjs.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { WEIGHTS_MANIFEST_REL, modelFoldersOf, riskyName, safeRel, type WeightsEntry } from '../shared/emeshWeights'

/** Files up to this size (and every .py and .json) are hashed by Evani.App before it names the folder. */
export const SMALL_HASH_MAX = 8 * 1024 * 1024
const MANIFEST_MAX = 1024 * 1024
const WALK_MAX = 5000

export type ReuseAnswer = { donor: string; bytes: number; files: number } | { donor: null; why: string }

/** The pinned list as src/shared/emeshSourcePin.ts carries it (EMESH_SOURCE_PIN.weights and EMESH_WEIGHTS_PIN). */
export interface WeightsPin {
  weights: string // the list's SHA-256 ('' : none)
  files: readonly (readonly [string, number, string])[]
}

/** The pin's list as entries, or null when the pin has none or it is out of form (then nothing is taken up). */
export function pinnedEntries(pin: WeightsPin | null | undefined): WeightsEntry[] | null {
  if (!pin || typeof pin.weights !== 'string' || !/^[0-9a-f]{64}$/.test(pin.weights) || !Array.isArray(pin.files) || !pin.files.length) return null
  const out: WeightsEntry[] = []
  for (const f of pin.files) {
    if (!Array.isArray(f) || f.length !== 3) return null
    const [rel, size, sha256] = f
    if (!safeRel(rel) || !Number.isInteger(size) || size <= 0 || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return null
    out.push({ rel, size, sha256 })
  }
  return out
}

const same = (a: string, b: string): boolean => a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase()
const sha256File = (file: string): string => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

/** A folder that is there as itself: a real folder (not a link or junction) whose real path is the path. */
function realFolder(dir: string): boolean {
  try {
    const st = fs.lstatSync(dir)
    return !st.isSymbolicLink() && st.isDirectory() && same(fs.realpathSync.native(dir), dir)
  } catch {
    return false
  }
}

/** A path the env var can carry: a full path on a drive, no ';' (E.Mesh splits the list on it), no quote or control character. */
const carriable = (p: string): boolean => /^[A-Za-z]:\\[^;"\u0000-\u001f]+$/.test(p) && p.length <= 240

/** Why the install's own copy of E.Mesh's list isn't the pinned one (null: it is): a plain file, its SHA-256 the pin's. */
export function installListProblem(install: string, pin: WeightsPin): string | null {
  const file = path.join(install, ...WEIGHTS_MANIFEST_REL.split('/'))
  try {
    const st = fs.lstatSync(file)
    if (st.isSymbolicLink() || !st.isFile() || st.size > MANIFEST_MAX) return 'E.Mesh’s list of its model files isn’t a plain file'
    if (!same(fs.realpathSync.native(file), file)) return 'E.Mesh’s list of its model files is reached through a link'
    return sha256File(file) === pin.weights ? null : 'E.Mesh’s list of its model files isn’t the pinned one'
  } catch {
    return 'E.Mesh has no list of its model files'
  }
}

/**
 * The folder Evani.App names to E.Mesh's setup as the place to take its model files from (EMESH_REUSE_MODELS_FROM), or why
 * none. `known`: the E.Mesh copy Evani.App proved is the owner's own (adoptableFolder), never anything else. `install`: the
 * install's own folder, when it is there (its copy of the list must be the pinned one); left out before the download (the words
 * of the first Install click), when the download itself is checked file for file against the same pin.
 */
export function reuseDonor(o: { known: { dir: string } | null; pin: WeightsPin | null; install?: string | null }): ReuseAnswer {
  const no = (why: string): ReuseAnswer => ({ donor: null, why })
  const entries = pinnedEntries(o.pin)
  if (!entries || !o.pin) return no('this version has no list of E.Mesh’s model files')
  if (!o.known || typeof o.known.dir !== 'string') return no('there is no E.Mesh copy of yours on this PC')
  if (o.install) {
    if (same(path.resolve(o.install), path.resolve(o.known.dir))) return no('it is the same folder')
    const bad = installListProblem(o.install, o.pin)
    if (bad) return no(bad)
  }
  const copy = path.resolve(o.known.dir)
  const donor = path.join(copy, 'models')
  if (!carriable(donor)) return no('its folder’s path can’t be passed on')
  if (!realFolder(copy) || !realFolder(donor)) return no('its models folder isn’t a real folder inside it')
  // The weights folder itself, never an E.Mesh install whose own settings could point E.Mesh somewhere else.
  for (const name of ['emesh.cmd', 'emesh.local.json']) if (fs.existsSync(path.join(donor, name))) return no('its models folder looks like an E.Mesh install of its own')
  let bytes = 0
  for (const e of entries) {
    const file = path.join(donor, ...e.rel.split('/'))
    let st: fs.Stats
    try {
      st = fs.lstatSync(file)
    } catch {
      return no(`${e.rel} is missing`)
    }
    if (st.isSymbolicLink() || !st.isFile()) return no(`${e.rel} isn’t a plain file`)
    if (st.size !== e.size) return no(`${e.rel} has the wrong size`)
    try {
      if (!same(fs.realpathSync.native(file), file)) return no(`${e.rel} is reached through a link or junction`)
      if ((st.size <= SMALL_HASH_MAX || /\.(py|json)$/i.test(e.rel)) && sha256File(file) !== e.sha256) return no(`${e.rel} isn’t the pinned file`)
    } catch {
      return no(`${e.rel} can’t be read`)
    }
    bytes += e.size
  }
  // No link and no code file the list doesn't name inside a model folder (E.Mesh's own rule: such a donor is refused).
  const listed = new Set(entries.map((e) => e.rel.toLowerCase()))
  let seen = 0
  for (const folder of modelFoldersOf(entries)) {
    const stack = [folder]
    while (stack.length) {
      const rel = stack.pop() as string
      let names: fs.Dirent[]
      try {
        names = fs.readdirSync(path.join(donor, ...rel.split('/')), { withFileTypes: true })
      } catch {
        return no(`${rel} can’t be read`)
      }
      for (const d of names) {
        if (++seen > WALK_MAX) return no('its model folders hold too many files')
        const child = `${rel}/${d.name}`
        // Each one looked at itself (lstat: a junction is a link here, whatever the folder listing calls it).
        let st: fs.Stats
        try {
          st = fs.lstatSync(path.join(donor, ...child.split('/')))
        } catch {
          return no(`${child} can’t be read`)
        }
        if (st.isSymbolicLink() || d.isSymbolicLink()) return no(`${child} is a link or junction`)
        if (st.isDirectory()) stack.push(child)
        else if (riskyName(d.name) && !listed.has(child.toLowerCase())) return no(`${child} is a code file E.Mesh doesn’t ship`)
      }
    }
  }
  return { donor, bytes, files: entries.length }
}

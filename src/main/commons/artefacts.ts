// Evani.commons: the artefact store and the bundle writer (the clean rebuild's step A-2; the plan's DESIGN 2.1).
//
//   artefacts/<sha256>.<ext>     pictures, stats, set-up records, reference pictures, prompts, packages: each kept once,
//                                under the SHA-256 of its bytes, in a folder the caller hands in (in the app: inside
//                                the ledger's folder, outside every project, where no clean-up or sweep reaches)
//
// Before the rebuild a round's picture lived only in the project (.evani/shots/asset-studio/col<N>/round<R>.png): a
// sweep removed about 89 of them (the fault F-47), and one that was lost was re-shot on the wrong set and went in as
// the round's picture (F-48). Here a file is named by what it is:
//
// - `put` keeps bytes under their hash and answers the hash. Bytes handed in as a named file (`expect`) that are not
//   that file are refused (`picture-hash-mismatch`), and a file already kept is never written over: the same bytes
//   are "already", other bytes found under the same name are refused and left as they are for someone to look at.
// - `get` hashes what it reads: a kept file that is no longer the file its name says is never handed out.
// - `materialise` writes a round's working copy into the PROJECT'S MAIN FOLDER, `.evani/commons/rounds/<round id>/`:
//   the round's picture and views (the files its record names by hash), its reference, the files its plan names, and
//   `bundle.json`, which the engine's `commons pack --round` and `commons fold --round` read (Evani.Dev
//   docs/EVANI_COMMONS.md "Pack a round": the round's record, the plain names of its files, and a few fields only the
//   pack needs). The working copy is scratch: it is made again from the store whenever a command needs it, a file
//   in it that differs is put back, and nothing in it is ever read back into the store. Everything is found first
//   and written after, so a round with a missing file writes nothing; never a stand-in.
//   It is never written into a column's worktree: the engine's tidy refuses a worktree that holds files under
//   `.evani/commons` (the rebuild's step E-1).
//   A packed or sent round's `bundle.json` is only ever its record as the ledger holds it (3 Dec 2026, Evani.Dev column
//   172: a merge again's dry run wrote Flower beds' bundle.json as unpacked and unsent while that round was live on
//   Evani.app, and Evani.Dev's engine reads every round's bundle.json for the ids it has had). A copy of such a round
//   made for one engine command or one brief (a dry run of a merge again or a re-shoot, a review's files, the fold of its
//   merge) is written as `bundle.step.json` beside it (`step: true`), and its bundle.json is left as it was.
//
// No Electron and no clock here; tests load this file directly.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { writeFileAtomic } from '../atomicWriteCore.ts'
import { roundProblem } from '../../shared/commonsRecords.ts'
import type { RoundRecord } from '../../shared/commonsRecords.ts'

export const BUNDLE_FILE = 'bundle.json'
// A bundle written for one step that is not the round's record as it stands (see above): never `bundle.json`.
export const STEP_BUNDLE_FILE = 'bundle.step.json'
// Where a round's working copy is, under a project's main folder.
export const ROUNDS_FOLDER = ['.evani', 'commons', 'rounds'] as const
const MAX_BYTES = 256 * 1024 * 1024

export const ARTEFACT_CODES = ['picture-hash-mismatch', 'artefact-missing', 'bad-file', 'bad-round', 'bad-plan', 'not-main-checkout', 'no-project', 'original-not-locked', 'original-changed', 'original-not-png', 'gone', 'error'] as const
export type ArtefactCode = (typeof ARTEFACT_CODES)[number]

// Why the store would not do something: a short code and one plain line.
export class ArtefactRefusal extends Error {
  code: ArtefactCode
  constructor(code: ArtefactCode, words: string) {
    super(words.replace(/\s+/g, ' ').slice(0, 380))
    this.name = 'ArtefactRefusal'
    this.code = code
  }
}

// The files of a round its record does not name by hash: each by the SHA-256 it is kept under. `reference` is for a
// round not reviewed yet (the locked reference the online check stored); a reviewed round's reference is the one its
// review names, and a plan that names another is refused.
export const PLAN_FILES = ['stats', 'reference', 'prompt', 'params', 'setup', 'item', 'reference_original'] as const
export type PlanFile = (typeof PLAN_FILES)[number]
// What the engine's pack reads beside the record (Evani.Dev docs/EVANI_COMMONS.md "Pack a round").
// `closeup_required` (TOOL-45): the round's brief stated the close-up rule, so the pack refuses it without its evidence.
export const PLAN_EXTRA = ['prompt_sha256', 'render', 'reference', 'budget', 'judged_as', 'leave_out', 'area', 'author', 'closeup_required'] as const
export type PlanExtra = (typeof PLAN_EXTRA)[number]
export interface BundlePlan {
  files?: Partial<Record<PlanFile, string>>
  extra?: Partial<Record<PlanExtra, unknown>>
  // The round's close-up evidence (TOOL-45): the file, written as closeup.json, and each crop under the name the evidence
  // gives it (the bundle's paths.closeup and paths.crops). Never part of the package: the pack only checks it.
  closeup?: { sha256: string; crops: { file: string; sha256: string }[] }
}
export interface Kept {
  sha256: string
  ext: string
}
export interface PutAnswer extends Kept {
  bytes: number
  already: boolean
}
export interface Materialised {
  dir: string
  bundle: string
  // The files written this time, and the ones that were already exactly right (plain names, sorted).
  written: string[]
  kept: string[]
}
export interface ArtefactStore {
  readonly dir: string
  put(bytes: Uint8Array, ext: string, options?: { expect?: string }): Promise<PutAnswer>
  has(sha256: string): Kept | null
  get(sha256: string): Promise<Buffer>
  // `still` (a brief's, index.ts BriefLane): asked right before each file is written; once it says no, nothing more is written
  // and the call is refused (`gone`). `step`: the round given is not its record as it stands, so the bundle is written as
  // `bundle.step.json` and the record's `bundle.json` is left alone.
  materialise(round: RoundRecord, projectDir: string, plan?: BundlePlan, options?: { still?: () => boolean; step?: boolean }): Promise<Materialised>
}

const SHA_RE = /^[0-9a-f]{64}$/
const EXT_RE = /^[a-z0-9]{1,8}$/
const NAME_RE = /^([0-9a-f]{64})\.([a-z0-9]{1,8})$/
// The close-up evidence's name beside the bundle, and a crop's: a plain PNG name (commonsCloseup.ts).
const CLOSEUP_NAME = 'closeup.json'
const CROP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.png$/
// A plan file's name beside the bundle when the kept file's own extension is not used.
const FIXED_NAME: Partial<Record<PlanFile, string>> = { stats: 'stats.json', prompt: 'prompt.txt', params: 'params.json', setup: 'setup.json', item: 'item.json' }
type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

export const sha256Of = (bytes: Uint8Array): string => crypto.createHash('sha256').update(bytes).digest('hex')

export async function openArtefacts(dir: string): Promise<ArtefactStore> {
  await fs.promises.mkdir(dir, { recursive: true })
  const index = new Map<string, string>()
  const scan = async (): Promise<void> => {
    for (const name of await fs.promises.readdir(dir)) {
      const m = NAME_RE.exec(name)
      if (m && !index.has(m[1])) index.set(m[1], m[2])
    }
  }
  await scan()
  const fileOf = (sha: string, ext: string): string => path.join(dir, `${sha}.${ext}`)

  // The bytes kept under a hash, checked against it; `what` says in the refusal which file was asked for.
  const read = async (sha: string, what: string): Promise<{ bytes: Buffer; ext: string }> => {
    if (!SHA_RE.test(sha)) throw new ArtefactRefusal('bad-file', `${what} must be named by a SHA-256 (64 hex digits)`)
    if (!index.has(sha)) await scan()
    const ext = index.get(sha)
    if (ext === undefined) throw new ArtefactRefusal('artefact-missing', `${what} is not in the store (${sha.slice(0, 12)}…): it is missing, and nothing stands in for it`)
    let bytes: Buffer
    try {
      bytes = await fs.promises.readFile(fileOf(sha, ext))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        index.delete(sha)
        throw new ArtefactRefusal('artefact-missing', `${what} is not in the store any more (${sha.slice(0, 12)}…): it is missing, and nothing stands in for it`)
      }
      throw new ArtefactRefusal('error', `${what} could not be read from the store (${(error as Error).message})`)
    }
    if (sha256Of(bytes) !== sha) throw new ArtefactRefusal('picture-hash-mismatch', `The file kept as ${sha.slice(0, 12)}… (${what}) is not that file any more: it is not handed out`)
    return { bytes, ext }
  }

  const put: ArtefactStore['put'] = async (bytes, ext, options = {}) => {
    if (!(bytes instanceof Uint8Array)) throw new ArtefactRefusal('bad-file', 'Only bytes can be kept (a Buffer or a Uint8Array)')
    if (bytes.length === 0) throw new ArtefactRefusal('bad-file', 'An empty file is not kept')
    if (bytes.length > MAX_BYTES) throw new ArtefactRefusal('bad-file', 'The file is too big to keep (over 256 MB)')
    if (typeof ext !== 'string' || !EXT_RE.test(ext)) throw new ArtefactRefusal('bad-file', 'The ext must be the file’s kind in lower case (png, json, txt, zip…)')
    const sha = sha256Of(bytes)
    if (options.expect !== undefined && options.expect !== sha) {
      throw new ArtefactRefusal('picture-hash-mismatch', `This is not the file that was recorded (${String(options.expect).slice(0, 12)}…): its bytes are ${sha.slice(0, 12)}…, so it is another file`)
    }
    if (!index.has(sha)) await scan()
    const have = index.get(sha)
    if (have !== undefined) {
      let old: Buffer | null = null
      try {
        old = await fs.promises.readFile(fileOf(sha, have))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new ArtefactRefusal('error', `The store could not be read (${(error as Error).message})`)
      }
      if (old !== null) {
        if (!old.equals(bytes)) throw new ArtefactRefusal('picture-hash-mismatch', `Another file is kept under ${sha.slice(0, 12)}…: it is left as it is and nothing is written over it`)
        return { sha256: sha, ext: have, bytes: bytes.length, already: true }
      }
      index.delete(sha)
    }
    try {
      await writeFileAtomic(fileOf(sha, ext), bytes)
    } catch (error) {
      throw new ArtefactRefusal('error', `The file could not be kept (${(error as Error).message})`)
    }
    index.set(sha, ext)
    return { sha256: sha, ext, bytes: bytes.length, already: false }
  }

  const materialise: ArtefactStore['materialise'] = async (round, projectDir, plan = {}, options = {}) => {
    // 1. The round, strictly.
    const bad = roundProblem(round)
    if (bad) throw new ArtefactRefusal('bad-round', `The round cannot be read: ${bad}`)
    const build = round.build
    if (build === null) throw new ArtefactRefusal('bad-round', `Round ${round.round} has no build yet: there are no files to write out`)
    // 2. The plan: only the files and fields it may name.
    if (!isObj(plan)) throw new ArtefactRefusal('bad-plan', 'The plan must be an object (files, extra)')
    for (const k of Object.keys(plan)) if (k !== 'files' && k !== 'extra' && k !== 'closeup') throw new ArtefactRefusal('bad-plan', `${k} is not a part of a plan (files, extra, closeup)`)
    const closeup = plan.closeup
    if (closeup !== undefined && (!isObj(closeup) || typeof closeup.sha256 !== 'string' || !SHA_RE.test(closeup.sha256) || !Array.isArray(closeup.crops) || closeup.crops.some((c) => !isObj(c) || typeof c.file !== 'string' || !CROP_NAME_RE.test(c.file) || c.file === CLOSEUP_NAME || typeof c.sha256 !== 'string' || !SHA_RE.test(c.sha256)))) throw new ArtefactRefusal('bad-plan', 'The plan’s close-up evidence names its file and each crop by a plain PNG name and SHA-256')
    const files = plan.files ?? {}
    const extra = plan.extra ?? {}
    if (!isObj(files) || !isObj(extra)) throw new ArtefactRefusal('bad-plan', 'A plan’s files and extra must be objects')
    for (const [k, v] of Object.entries(files)) {
      if (!(PLAN_FILES as readonly string[]).includes(k)) throw new ArtefactRefusal('bad-plan', `${k} is not a file a plan can name (${PLAN_FILES.join(', ')}): the round’s picture and views are the ones its record names`)
      if (typeof v !== 'string' || !SHA_RE.test(v)) throw new ArtefactRefusal('bad-plan', `The plan’s ${k} must be the SHA-256 the file is kept under`)
    }
    for (const k of Object.keys(extra)) if (!(PLAN_EXTRA as readonly string[]).includes(k)) throw new ArtefactRefusal('bad-plan', `${k} is not a field the bundle takes beside the round’s record (${PLAN_EXTRA.join(', ')})`)
    if (extra.prompt_sha256 !== undefined && (typeof extra.prompt_sha256 !== 'string' || !SHA_RE.test(extra.prompt_sha256))) throw new ArtefactRefusal('bad-plan', 'The plan’s prompt_sha256 must be a SHA-256 (64 hex digits)')
    // 3. The project's main folder: there, a folder, and not a side worktree.
    if (typeof projectDir !== 'string' || !path.isAbsolute(projectDir)) throw new ArtefactRefusal('no-project', 'The project folder must be a full path')
    let isDir = false
    try {
      isDir = (await fs.promises.stat(projectDir)).isDirectory()
    } catch {
      isDir = false
    }
    if (!isDir) throw new ArtefactRefusal('no-project', 'The project folder is not there: a round’s files are never written into a folder made for them')
    let gitIsFile = false
    try {
      gitIsFile = (await fs.promises.stat(path.join(projectDir, '.git'))).isFile()
    } catch {
      gitIsFile = false
    }
    if (gitIsFile) throw new ArtefactRefusal('not-main-checkout', 'This folder is a side worktree, not the project’s main folder: a round’s files are only written into the main folder')

    // 4. Find every file first. Nothing is written until all of them are there and are the files they are named as.
    const named = files as Partial<Record<PlanFile, string>> // every value was checked above: a SHA-256
    const reference = round.review ? round.review.against.reference_sha256 : named.reference
    if (round.review && named.reference !== undefined && named.reference !== reference) {
      throw new ArtefactRefusal('picture-hash-mismatch', `The plan names another reference (${named.reference.slice(0, 12)}…) than the one this round was scored against (${String(reference).slice(0, 12)}…)`)
    }
    const out = new Map<string, Buffer>()
    const paths: Obj = {}
    const picture = await read(build.picture_sha256, 'the round’s picture')
    paths.picture = `picture.${picture.ext}`
    out.set(paths.picture as string, picture.bytes)
    const views: string[] = []
    for (const [i, sha] of build.views_sha256.entries()) {
      const view = await read(sha, `the round’s view ${i + 1}`)
      views.push(`view${i + 1}.${view.ext}`)
      out.set(views[i], view.bytes)
    }
    paths.views = views
    for (const name of PLAN_FILES) {
      const sha = name === 'reference' ? reference : named[name]
      if (sha === undefined) continue
      const kept = await read(sha, name === 'reference' ? 'the locked reference' : `the round’s ${name} file`)
      // The original reference picture is the image generator's untouched file, the very one the round was scored against:
      // the file kept under the locked reference's own SHA-256, byte for byte. Never another file, never a converted copy
      // (a JPEG copy was handed to the engine as a PNG original, column 84, 25 Nov 2026).
      if (name === 'reference_original') {
        if (round.review && sha !== reference) throw new ArtefactRefusal('original-not-locked', `The original reference picture (${sha.slice(0, 12)}…) is not the one this round was scored against (${String(reference).slice(0, 12)}…), so it is not written out`)
        if (sha256Of(kept.bytes) !== sha) throw new ArtefactRefusal('original-changed', `The kept original reference picture (${sha.slice(0, 12)}…) is not the file it was kept as, so it is not written out`)
        if (!/^png$/i.test(kept.ext) && !/^webp$/i.test(kept.ext)) throw new ArtefactRefusal('original-not-png', `The locked reference picture is a ${kept.ext.toUpperCase()} file, not the image generator’s untouched PNG that a new Community item needs, so it is not written out as the original`)
      }
      paths[name] = FIXED_NAME[name] ?? `${name}.${kept.ext}`
      out.set(paths[name] as string, kept.bytes)
    }

    if (closeup !== undefined) {
      const cu = closeup as NonNullable<BundlePlan['closeup']> // every field was checked above
      const ev = await read(cu.sha256, 'the round’s close-up evidence')
      paths.closeup = CLOSEUP_NAME
      out.set(CLOSEUP_NAME, ev.bytes)
      const crops: string[] = []
      for (const [i, c] of cu.crops.entries()) {
        if (out.has(c.file)) throw new ArtefactRefusal('bad-plan', `The close-up crop ${c.file} has the name of another file of the round`)
        out.set(c.file, (await read(c.sha256, `the round’s close-up crop ${i + 1}`)).bytes)
        crops.push(c.file)
      }
      paths.crops = crops
    }

    // 5. The bundle: the round's record, what the pack reads beside it, and the plain names of the files.
    const bundle: Obj = { ...(structuredClone(round) as unknown as Obj) }
    const promptSha = (extra.prompt_sha256 as string | undefined) ?? named.prompt
    if (round.review && promptSha !== undefined) ((bundle.review as Obj).against as Obj).prompt_sha256 = promptSha
    for (const k of PLAN_EXTRA) if (k !== 'prompt_sha256' && extra[k] !== undefined) bundle[k] = structuredClone(extra[k])
    bundle.paths = paths
    const bundleName = options.step === true ? STEP_BUNDLE_FILE : BUNDLE_FILE
    out.set(bundleName, Buffer.from(`${JSON.stringify(bundle, null, 2)}\n`, 'utf8'))

    // 6. Write what differs; leave what is already exactly right, and anything else in the folder, alone.
    const dir = path.join(projectDir, ...ROUNDS_FOLDER, round.round)
    const written: string[] = []
    const kept: string[] = []
    try {
      for (const name of [...out.keys()].sort()) {
        const bytes = out.get(name) as Buffer
        let same = false
        try {
          same = (await fs.promises.readFile(path.join(dir, name))).equals(bytes)
        } catch {
          same = false
        }
        if (same) kept.push(name)
        else {
          if (options.still !== undefined && !options.still()) throw new ArtefactRefusal('gone', 'The brief this was written for is no longer asked for: nothing more was written')
          await writeFileAtomic(path.join(dir, name), bytes)
          written.push(name)
        }
      }
    } catch (error) {
      if (error instanceof ArtefactRefusal) throw error
      throw new ArtefactRefusal('error', `The round’s files could not be written (${(error as Error).message})`)
    }
    return { dir, bundle: path.join(dir, bundleName), written, kept }
  }

  return {
    dir,
    put,
    has: (sha256) => (index.has(sha256) ? { sha256, ext: index.get(sha256) as string } : null),
    get: async (sha256) => (await read(sha256, 'The file')).bytes,
    materialise
  }
}

// Evani.commons: what belongs to an asset is global, one store on this PC for every project (the owner's words, 2026-11-07:
// "The assets in here are global assets. They are for all projects to use and all projects to update."). Each project
// keeps its own board (commonsBoardsCore.ts: columns, helpers, the Threads parent, run settings); finished output lands here:
//
//   <userData>/commons-global/            outside every project and repo
//     refs.<look>.json                    each look's reference store, in the tab's own format (as1.js "the reference store"):
//                                         { v: 1, look, items: { <asset_key>: entry }, backups: { <asset_key>: [older, newest first] } }
//     pictures/<sha256>.<ext>             the reference pictures and round captures, by content
//     rounds.json                         scored rounds and reviews sent back, from every project's board:
//                                         { v: 1, rounds: { "<board>|<column>|<round>": GlobalRound } }
//     absorbed.json                       which board values were already taken in (so a kept original is read once)
//
// The built-in tab's storage keys "refs.*" read and write here instead of the project's board (customTabsCore.ts); a write is
// merged item by item, never written over: two projects saving at once lose nothing. When two pictures compete for the same
// asset and look without the owner's "Make new reference" (which moves the old one to backups first), the one whose rounds
// scored higher wins and the other goes to backups. Rounds: the last write wins per round; an asset's rating is its best score.
// A reference picture a project doesn't have in its own folder is read from pictures/ (tabAbilitiesCore.ts, the files ability).
// The originals (Evani.Dev's files and the boards) are only read, never moved or changed.
// Electron-free; tests: tests/commonsGlobal.test.mjs.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { atomicRenameSync } from './atomicRenameCore'
import { mimeOf, relPathProblem, type FileReadResult } from './tabFilesCore'
import { FILE_READ_MAX_BYTES, FILE_TEXT_MAX_BYTES } from '../shared/tabAbilities'

export const COMMONS_GLOBAL_DIR = 'commons-global'
export const GLOBAL_PICTURES_DIR = 'pictures'
export const GLOBAL_ROUNDS_FILE = 'rounds.json'
const ABSORBED_FILE = 'absorbed.json'
const REFS_KEY_RE = /^refs\.[A-Za-z0-9._-]{1,59}$/
const PICTURE_EXTS = ['.png', '.jpg', '.jpeg', '.webp']
const FILL_EVERY_MS = 60_000 // looking for missing pictures in one project's folder: at most this often
const MAX_ROUNDS = 5000
const NOTE_MAX = 4000

// The storage keys that are the asset's, not the project's: each look's reference store.
export const isGlobalKey = (key: unknown): boolean => typeof key === 'string' && REFS_KEY_RE.test(key)

type Obj = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown, max = 400): string => (typeof v === 'string' ? v.slice(0, max) : '')
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

// The tab's own names (as1.js: slug, canonStyle).
export const slug = (s: unknown): string =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
const STYLE_ALIAS: Record<string, string> = { photoreal: 'photoreal', realism: 'photoreal', realistic: 'photoreal', cinematicrealism: 'photoreal', wk24: 'photoreal' }
export const canonStyle = (s: unknown): string => {
  const raw = String(s ?? '')
  return STYLE_ALIAS[raw.toLowerCase().replace(/[^a-z0-9]+/g, '')] ?? raw
}
// Is a reference store key (the tab's asset_key) the one of this block's asset? The tab's keys: a material
// "material.<category>.<sub>.<item>", a planned mix "planned:<id>", a procedure "<category>-<item>"; the block's asset is
// the same words with "-" (commons/migrate.ts keysFromCatalogue): material-land-soil-soil-dark-loam, mix-turf.
export const refKeyIsBlock = (ak: string, asset: string): boolean => {
  if (typeof ak !== 'string' || ak === '' || typeof asset !== 'string' || asset === '') return false
  return slug(ak.startsWith('planned:') ? `mix-${ak.slice(8)}` : ak) === asset
}
// One asset in one look, as the tab names its columns: type, category, item name (a material's subcategory isn't needed).
export const assetId = (t: unknown, c: unknown, n: unknown, style: unknown): string => `${String(t ?? '')}|${String(c ?? '')}|${slug(n)}|${canonStyle(style)}`

export interface GlobalRound {
  id: string // <board>|<column>|<round>
  board: string // whose board it came from: "shared" (the board saved before per-project boards) or the project's folder id
  project: string // that project's name, when known
  col: number
  round: number
  t: string
  c: string
  n: string
  style: string
  asset: string // assetId(t, c, n, style)
  score: number
  note?: string // the review sent back (the feed's words, else the round's summary)
  wrong?: string[]
  fixes?: string[]
  model?: string
  account?: string
  reviewedAt?: number
  postedAt?: number
  at: number // when this store first had it
  pic?: string // the round's capture in pictures/, by content
  ref?: string // the reference it was scored against (its SHA-256, else its path)
  demo?: true
  reviews?: GlobalReview[] // every review sent back for this round (a restarted run reviews a round again), newest first
}

export interface GlobalReview {
  score: number
  note?: string
  model?: string
  account?: string
  at: number // when this store first had it
  demo?: true
}
const MAX_REVIEWS = 20

export interface AssetRating {
  t: string
  c: string
  n: string
  style: string
  best: number | null
  count: number // its scored rounds
  reviews: number // the reviews sent back for them
  from: { project: string; col: number; round: number; model?: string; account?: string; at: number } | null
}

export interface CommonsGlobalDeps {
  dir: string // <userData>/commons-global
  now(): number
  log?(line: string): void
}

function readJson(file: string): Obj | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'))
    return isObj(v) ? v : null
  } catch {
    return null
  }
}

function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value))
  atomicRenameSync(tmp, file)
}

const hashOf = (v: unknown): string => crypto.createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v) ?? '').digest('hex')
const caseless = process.platform === 'win32' || process.platform === 'darwin'
const within = (base: string, full: string): boolean => {
  const b = caseless ? path.resolve(base).toLowerCase() : path.resolve(base)
  const f = caseless ? path.resolve(full).toLowerCase() : path.resolve(full)
  return f === b || f.startsWith(b.endsWith(path.sep) ? b : b + path.sep)
}
const picExt = (rel: string): string => {
  const e = path.extname(String(rel)).toLowerCase()
  return PICTURE_EXTS.includes(e) ? (e === '.jpeg' ? '.jpg' : e) : ''
}
const SHA_RE = /^[a-f0-9]{64}$/

// ---- The reference store's merge (one look) ----

const picId = (e: Obj): string => (typeof e.sha256 === 'string' && SHA_RE.test(e.sha256) ? e.sha256 : `path:${str(e.path)}`)
const samePic = (a: Obj, b: Obj): boolean => {
  if (typeof a.sha256 === 'string' && typeof b.sha256 === 'string' && a.sha256 && b.sha256) return a.sha256 === b.sha256
  return !!a.path && a.path === b.path
}
const listOf = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : [])

// stored + incoming -> one store; nothing an item or a backup held is dropped. scoreOf: the best score of the rounds scored
// against that picture (null: none), for two pictures that compete without the owner's replace.
// Start again (commons/startAgain.ts): the stored copy's own `retired` record is the only one (a tab never writes it), and
// a picture or prompt it holds never comes back by a merge, from a stale copy or an old board: only restoreRefs puts it back.
const stableJson = (v: unknown): string => JSON.stringify(v ?? null, (_k, x) => (isObj(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x))
// One asset key's item, backups and prompt as one hash: what a Start again retired (carried in the log), checked by a
// Put back that finds it back already.
const refSha = (item: unknown, backups: unknown, prompt: unknown): string => crypto.createHash('sha256').update(JSON.stringify([stableJson(item), stableJson(Array.isArray(backups) ? backups : null), stableJson(prompt)])).digest('hex')
function withoutRetired(st: Obj, retired: Obj): Obj {
  const out: Obj = { ...st }
  const items: Obj = isObj(st.items) ? { ...st.items } : {}
  const backups: Obj = isObj(st.backups) ? { ...st.backups } : {}
  const prompts: Obj | null = isObj(st.prompts) ? { ...st.prompts } : null
  for (const [ak, list] of Object.entries(retired)) {
    const pics: Obj[] = []
    const words: string[] = []
    for (const e of listOf(list)) {
      if (isObj(e.item)) pics.push(e.item)
      pics.push(...listOf(e.backups))
      if (e.prompt !== undefined && e.prompt !== null) words.push(stableJson(e.prompt))
    }
    const gone = (x: unknown): boolean => isObj(x) && pics.some((p) => samePic(p, x))
    if (gone(items[ak])) delete items[ak]
    if (Array.isArray(backups[ak])) {
      const kept = listOf(backups[ak]).filter((b) => !gone(b))
      if (kept.length) backups[ak] = kept
      else delete backups[ak]
    }
    if (prompts && prompts[ak] !== undefined && words.includes(stableJson(prompts[ak]))) delete prompts[ak]
  }
  out.items = items
  out.backups = backups
  if (prompts) out.prompts = prompts
  return out
}

export function mergeRefStore(stored: Obj | null, incoming0: Obj, scoreOf: (assetKey: string, entry: Obj) => number | null, now: number): Obj {
  const s0 = isObj(stored) ? stored : { v: 1, items: {}, backups: {} }
  const retired: Obj | null = isObj(s0.retired) && Object.keys(s0.retired).length > 0 ? s0.retired : null
  const s = retired ? withoutRetired(s0, retired) : s0
  const incoming = retired ? withoutRetired(incoming0, retired) : incoming0
  const out: Obj = { ...s, ...incoming, v: 1, items: {}, backups: {} }
  if (retired) out.retired = retired
  else delete out.retired
  const sItems: Obj = isObj(s.items) ? s.items : {}
  const iItems: Obj = isObj(incoming.items) ? incoming.items : {}
  const sBack: Obj = isObj(s.backups) ? s.backups : {}
  const iBack: Obj = isObj(incoming.backups) ? incoming.backups : {}
  const keys = new Set([...Object.keys(sItems), ...Object.keys(iItems), ...Object.keys(sBack), ...Object.keys(iBack)])
  for (const ak of keys) {
    const a = isObj(sItems[ak]) ? sItems[ak] : null
    const b = isObj(iItems[ak]) ? iItems[ak] : null
    const losers: Obj[] = []
    let item: Obj | null = null
    if (a && b) {
      if (samePic(a, b)) item = { ...a, ...b }
      else if (listOf(iBack[ak]).some((x) => samePic(x, a))) item = b // the owner's "Make new reference": the old one is in its backups
      else if (listOf(sBack[ak]).some((x) => samePic(x, b))) item = a // a stale copy still holding the picture that was replaced
      else {
        const sa = scoreOf(ak, a)
        const sb = scoreOf(ak, b)
        const bWins = sb !== null && (sa === null || sb > sa)
        item = bWins ? b : a
        losers.push({ ...(bWins ? a : b), replaced_at: new Date(now).toISOString() })
      }
    } else item = a ?? b
    if (item) out.items[ak] = item
    const seen = new Set<string>(item ? [picId(item)] : [])
    const backups: Obj[] = []
    for (const e of [...losers, ...listOf(iBack[ak]), ...listOf(sBack[ak])]) {
      const id = picId(e)
      if (seen.has(id)) continue
      seen.add(id)
      backups.push(e)
    }
    if (backups.length) out.backups[ak] = backups
  }
  return out
}

// ---- The board's scored rounds (the tab's "state": one value, or a pointer to its parts) ----

export function boardState(data: Obj): Obj | null {
  const p = data.state
  if (!isObj(p) || p.v !== 1) return null
  if (!(Number(p.parts) > 0)) return p
  let txt = ''
  for (let i = 0; i < Number(p.parts); i++) {
    const part = data[`state.p.${p.ver}.${i}`]
    if (typeof part !== 'string') return null
    txt += part
  }
  try {
    const s = JSON.parse(txt)
    return isObj(s) ? s : null
  } catch {
    return null
  }
}

const textList = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.map((x) => str(x, 1000)).filter(Boolean).slice(0, 30) : undefined)

export function createCommonsGlobal(d: CommonsGlobalDeps) {
  const picturesDir = path.join(d.dir, GLOBAL_PICTURES_DIR)
  const roundsFile = path.join(d.dir, GLOBAL_ROUNDS_FILE)
  const absorbedFile = path.join(d.dir, ABSORBED_FILE)
  const refsFile = (key: string) => path.join(d.dir, `${key}.json`)
  const log = (line: string) => d.log?.(`[commons-global] ${line}`)

  let rounds: Record<string, GlobalRound> | null = null
  let picIndex: Map<string, string> | null = null // a picture's project-relative path -> its SHA-256 (from every reference entry)
  const lastFill = new Map<string, number>() // project folder -> when its missing pictures were last looked for
  const harvested = new Map<string, string>() // board -> the signature of what was last taken from it

  // ---- pictures ----
  const pictureFile = (sha: string): string | null => {
    if (!SHA_RE.test(sha)) return null
    for (const e of PICTURE_EXTS) {
      const f = path.join(picturesDir, sha + e)
      if (fs.existsSync(f)) return f
    }
    return null
  }
  const hasPicture = (sha: string) => !!pictureFile(sha)

  // A buffer into pictures/ (by content; never over a file already there). Answers the file's name.
  function putPicture(body: Buffer, ext: string): string | null {
    const e = PICTURE_EXTS.includes(ext.toLowerCase()) ? (ext.toLowerCase() === '.jpeg' ? '.jpg' : ext.toLowerCase()) : ''
    if (!e || !body.length || body.length > FILE_READ_MAX_BYTES) return null
    const sha = crypto.createHash('sha256').update(body).digest('hex')
    const have = pictureFile(sha)
    if (have) return path.basename(have)
    fs.mkdirSync(picturesDir, { recursive: true })
    const file = path.join(picturesDir, sha + e)
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    fs.writeFileSync(tmp, body)
    atomicRenameSync(tmp, file)
    return sha + e
  }

  // A project's file (a plain relative path inside its folder, no link out of it) into pictures/. expect: its SHA-256 must match.
  function copyFromProject(root: string, rel: unknown, expect?: string): string | null {
    const r = String(rel ?? '')
    if (!root || relPathProblem(r) || !picExt(r)) return null
    try {
      const realRoot = fs.realpathSync.native(root)
      const full = path.resolve(root, ...r.split('/'))
      if (!within(root, full)) return null
      const real = fs.realpathSync.native(full)
      if (!within(realRoot, real)) return null
      const st = fs.statSync(real)
      if (!st.isFile() || st.size > FILE_READ_MAX_BYTES) return null
      const body = fs.readFileSync(real)
      if (expect && crypto.createHash('sha256').update(body).digest('hex') !== expect) return null
      return putPicture(body, picExt(r))
    } catch {
      return null
    }
  }

  // ---- references ----
  const refKeys = (): string[] => {
    try {
      return fs
        .readdirSync(d.dir)
        .filter((f) => f.startsWith('refs.') && f.endsWith('.json'))
        .map((f) => f.slice(0, -5))
        .filter(isGlobalKey)
        .sort()
    } catch {
      return []
    }
  }
  const refsGet = (key: string): Obj | null => (isGlobalKey(key) ? readJson(refsFile(key)) : null)

  // Every picture an entry names, with the SHA-256 it should have.
  function entryPictures(e: Obj): { rel: string; sha: string }[] {
    const out: { rel: string; sha: string }[] = []
    const sha = typeof e.sha256 === 'string' && SHA_RE.test(e.sha256) ? e.sha256 : ''
    const safe = typeof e.safe_sha256 === 'string' && SHA_RE.test(e.safe_sha256) ? e.safe_sha256 : sha
    for (const [rel, h] of [
      [e.path, sha],
      [e.source_path, sha],
      [e.safe_path, safe]
    ] as const)
      if (typeof rel === 'string' && rel && !out.some((x) => x.rel === rel)) out.push({ rel, sha: h })
    return out
  }
  function allEntries(): Obj[] {
    const out: Obj[] = []
    for (const key of refKeys()) {
      const st = refsGet(key)
      if (!st) continue
      for (const e of Object.values(isObj(st.items) ? st.items : {})) if (isObj(e)) out.push(e)
      for (const l of Object.values(isObj(st.backups) ? st.backups : {})) out.push(...listOf(l))
    }
    return out
  }
  function index(): Map<string, string> {
    if (picIndex) return picIndex
    const m = new Map<string, string>()
    for (const e of allEntries()) for (const p of entryPictures(e)) if (p.sha && !m.has(p.rel)) m.set(p.rel, p.sha)
    picIndex = m
    return m
  }

  // The pictures a store names, copied from this project's folder when it has them; an entry without a SHA-256 gets the
  // file's (as the tab's own picFacts would). Answers the store, maybe enriched.
  function takePictures(st: Obj, root: string | null): Obj {
    if (!root) return st
    for (const group of [isObj(st.items) ? Object.values(st.items) : [], ...Object.values(isObj(st.backups) ? st.backups : {})]) {
      for (const e of listOf(group)) {
        for (const p of entryPictures(e)) {
          if (p.sha && hasPicture(p.sha)) continue
          const name = copyFromProject(root, p.rel, p.sha || undefined)
          if (name && !p.sha && p.rel === e.path && typeof e.sha256 !== 'string') e.sha256 = name.slice(0, 64)
        }
      }
    }
    return st
  }

  // A round's score for a picture: the best of the rounds scored against it for that asset.
  function scoreOf(assetKey: string, entry: Obj): number | null {
    const ref = typeof entry.sha256 === 'string' && entry.sha256 ? entry.sha256 : str(entry.path)
    if (!ref) return null
    const look = canonStyle(entry.look)
    let best: number | null = null
    for (const r of Object.values(loadRounds())) {
      if (r.demo || r.ref !== ref || (look && r.style !== look)) continue
      if (assetKey && !matchesKey(r, assetKey, entry)) continue
      if (best === null || r.score > best) best = r.score
    }
    return best
  }
  const matchesKey = (r: GlobalRound, assetKey: string, entry: Obj): boolean =>
    r.t === 'Procedure' ? `${r.c}-${slug(r.n)}` === assetKey : slug(r.n) === slug(entry.asset) && r.c === String(entry.category ?? r.c)

  // A look's store, written by a tab in a project: merged into the global one (never written over), its pictures copied.
  function refsPut(key: string, value: unknown, from: { root: string | null }): Obj | null {
    if (!isGlobalKey(key) || !isObj(value)) return null
    const incoming = takePictures(JSON.parse(JSON.stringify(value)) as Obj, from.root)
    const merged = mergeRefStore(refsGet(key), incoming, scoreOf, d.now())
    writeJsonAtomic(refsFile(key), merged)
    picIndex = null
    return merged
  }

  // ---- Start again (commons/startAgain.ts): one block's entries of its style, moved out of the store and back ----
  // Each entry goes into the store's own `retired` record, { <asset_key>: [{ id, at, why, block, item, backups, prompt },
  // newest first] }, in one write: nothing is deleted, and a stale copy can't merge it back (mergeRefStore). The ids are
  // the caller's (Start again's journal names them before anything is written), so its undo, and the recovery of a run
  // the app's closing cut short, find exactly the entries that run moved and no other.
  type RefMove = { key: string; ak: string; id: string; sha256: string }
  const RT_ID_RE = /^rt-[0-9a-f]{16}$/
  const SHA_HEX_RE = /^[0-9a-f]{64}$/
  const blockStore = (block: string): { asset: string; file: string } | null => {
    const m = /^([a-z0-9-]+)@([a-z0-9-]+)$/.exec(String(block ?? ''))
    return m ? { asset: m[1], file: `refs.${canonStyle(m[2])}` } : null
  }
  // What one asset key holds now (its item, backups and prompt), as the one hash a retirement carries.
  const liveSha = (st: Obj, ak: string): string => {
    const items: Obj = isObj(st.items) ? st.items : {}
    const backups: Obj = isObj(st.backups) ? st.backups : {}
    const prompts: Obj | null = isObj(st.prompts) ? st.prompts : null
    return refSha(isObj(items[ak]) ? items[ak] : null, Array.isArray(backups[ak]) ? backups[ak] : null, prompts && prompts[ak] !== undefined ? prompts[ak] : null)
  }
  const holdsKey = (st: Obj, ak: string): boolean => (isObj(st.items) && st.items[ak] !== undefined) || (isObj(st.backups) && st.backups[ak] !== undefined) || (isObj(st.prompts) && st.prompts[ak] !== undefined)
  // A move that names this block's own asset key in its style's store, with an id and a hash (a record edited by hand,
  // or one naming another item, is never acted on).
  const moveProblem = (block: string, mv: unknown): string | null => {
    const b = blockStore(block)
    if (b === null) return 'that is not a block id'
    if (!isObj(mv) || mv['key'] !== b.file || typeof mv.ak !== 'string' || !refKeyIsBlock(mv.ak, b.asset) || typeof mv.id !== 'string' || !RT_ID_RE.test(mv.id) || typeof mv.sha256 !== 'string' || !SHA_HEX_RE.test(mv.sha256)) return `an entry to move is not one of ${block}’s own in ${b.file}`
    return null
  }

  // What retiring the block would take out of the store now (nothing is written): one entry per asset key of the block in
  // its style, with what it holds as one hash.
  function planRetireRefs(block: string): { key: string; ak: string; sha256: string }[] {
    const b = blockStore(block)
    if (b === null) return []
    const st = refsGet(b.file)
    if (!st) return []
    const aks = [...new Set([...Object.keys(isObj(st.items) ? st.items : {}), ...Object.keys(isObj(st.backups) ? st.backups : {}), ...Object.keys(isObj(st.prompts) ? st.prompts : {})])].filter((ak) => refKeyIsBlock(ak, b.asset)).sort()
    return aks.map((ak) => ({ key: b.file, ak, sha256: liveSha(st, ak) }))
  }

  // Takes exactly the entries named out of the store, under their ids, in one write. Each only while its asset key holds
  // just what was planned (its `sha256`); one already in the retired record under its id is out already. Strict (a Start
  // again): any other state of a key throws, and nothing is written. Lenient (an undo, or the recovery of a run cut
  // short): that entry is left as it is and named in `left`. `meta`: the entry's own time and reason (a move's own `at`
  // and `why`, when it has them, are kept instead: an undo takes an entry out again exactly as it was).
  function retireRefs(block: string, meta: { at: string; why: string }, only: readonly (RefMove & { at?: string; why?: string })[], lenient = false): { moved: RefMove[]; left: string[] } {
    const b = blockStore(block)
    if (b === null) throw new Error('that is not a block id')
    for (const mv of only) {
      const bad = moveProblem(block, mv)
      if (bad) throw new Error(bad)
    }
    if (only.length === 0) return { moved: [], left: [] }
    const st = refsGet(b.file)
    if (!st) {
      if (lenient) return { moved: [], left: only.map((mv) => mv.ak) }
      throw new Error(`${b.file} has no stored references`)
    }
    const items: Obj = isObj(st.items) ? st.items : (st.items = {})
    const backups: Obj = isObj(st.backups) ? st.backups : (st.backups = {})
    const prompts: Obj | null = isObj(st.prompts) ? st.prompts : null
    const retired: Obj = isObj(st.retired) ? st.retired : {}
    const moved: RefMove[] = []
    const left: string[] = []
    for (const mv of only) {
      if (listOf(retired[mv.ak]).some((e) => e.id === mv.id)) continue
      if (!holdsKey(st, mv.ak) || liveSha(st, mv.ak) !== mv.sha256) {
        if (lenient) {
          left.push(mv.ak)
          continue
        }
        throw new Error(`${mv.ak} in ${b.file} changed since it was looked at, so nothing was moved`)
      }
      const entry = { id: mv.id, at: str(typeof mv.at === 'string' ? mv.at : meta.at, 40), why: str(typeof mv.why === 'string' ? mv.why : meta.why, 400), block, item: isObj(items[mv.ak]) ? items[mv.ak] : null, backups: Array.isArray(backups[mv.ak]) ? backups[mv.ak] : null, prompt: prompts && prompts[mv.ak] !== undefined ? prompts[mv.ak] : null }
      retired[mv.ak] = [entry, ...listOf(retired[mv.ak])]
      delete items[mv.ak]
      delete backups[mv.ak]
      if (prompts) delete prompts[mv.ak]
      moved.push({ key: b.file, ak: mv.ak, id: mv.id, sha256: mv.sha256 })
    }
    if (moved.length > 0) {
      st.retired = retired
      writeJsonAtomic(refsFile(b.file), st)
      picIndex = null
      log(`Start again: ${block}: ${moved.length} reference entr${moved.length === 1 ? 'y' : 'ies'} of ${b.file} moved to its retired record`)
    }
    return { moved, left }
  }

  // Puts the entries named back, from the retired record, into empty places only (a new reference stored since is never
  // replaced), in one write. 'strict' (a Put back): all or none; an entry no longer in the retired record whose asset key
  // holds exactly what it held (its `sha256`) counts as back already. 'check': the same answer, nothing written; it also
  // tells each entry's own time and reason (`metas`), so an undo can take it out again exactly as it was. 'lenient' (an
  // undo, or the recovery of a run cut short): each entry still in the retired record goes back if its places are empty;
  // one whose asset key holds something new stays where it is (named in `left`); one not in the record is not this run's.
  function restoreRefs(block: string, moves: readonly RefMove[], mode: 'strict' | 'check' | 'lenient' = 'strict'): { ok: true; left: string[]; metas: Record<string, { at: string; why: string }> } | { ok: false; why: string } {
    const b = blockStore(block)
    if (b === null) return { ok: false, why: 'that is not a block id' }
    for (const mv of moves) {
      const bad = moveProblem(block, mv)
      if (bad) return { ok: false, why: bad }
    }
    const metas: Record<string, { at: string; why: string }> = {}
    if (moves.length === 0) return { ok: true, left: [], metas }
    const st = refsGet(b.file)
    if (!st) return mode === 'lenient' ? { ok: true, left: [], metas } : { ok: false, why: `${b.file} has no stored references` }
    const retired: Obj = isObj(st.retired) ? st.retired : {}
    const items: Obj = isObj(st.items) ? st.items : (st.items = {})
    const backups: Obj = isObj(st.backups) ? st.backups : (st.backups = {})
    const left: string[] = []
    let changed = false
    for (const { ak, id, sha256 } of moves) {
      const at = listOf(retired[ak]).findIndex((e) => e.id === id && e.block === block)
      if (at < 0) {
        if (mode === 'lenient') continue
        if (holdsKey(st, ak) && sha256 === liveSha(st, ak)) continue // back already, exactly
        return { ok: false, why: `${b.file} has no retired entry ${id} for ${ak}` }
      }
      const e = listOf(retired[ak])[at]
      metas[id] = { at: str(e.at, 40), why: str(e.why, 400) }
      const busy = e.item !== null && items[ak] !== undefined ? `a new reference for ${ak} was stored since, so the old one is not put back over it` : e.backups !== null && backups[ak] !== undefined ? `${ak} has new backups since, so the old ones are not put back over them` : e.prompt !== null && isObj(st.prompts) && st.prompts[ak] !== undefined ? `${ak} has a new saved prompt since, so the old one is not put back over it` : null
      if (busy !== null) {
        if (mode !== 'lenient') return { ok: false, why: busy }
        left.push(ak)
        continue
      }
      if (e.item !== null) items[ak] = e.item
      if (e.backups !== null) backups[ak] = e.backups
      if (e.prompt !== null) st.prompts = { ...(isObj(st.prompts) ? st.prompts : {}), [ak]: e.prompt }
      const rest = listOf(retired[ak]).filter((_x, i) => i !== at)
      if (rest.length) retired[ak] = rest
      else delete retired[ak]
      changed = true
    }
    if (mode === 'check' || !changed) return { ok: true, left, metas }
    if (Object.keys(retired).length === 0) delete st.retired
    else st.retired = retired
    writeJsonAtomic(refsFile(b.file), st)
    picIndex = null
    log(`Put back: ${block}: ${moves.length - left.length} reference entr${moves.length - left.length === 1 ? 'y' : 'ies'} back in ${b.file}`)
    return { ok: true, left, metas }
  }

  // ---- rounds ----
  function loadRounds(): Record<string, GlobalRound> {
    if (rounds) return rounds
    const f = readJson(roundsFile)
    rounds = f && isObj(f.rounds) ? (f.rounds as Record<string, GlobalRound>) : {}
    return rounds
  }
  function saveRounds(): void {
    const all = loadRounds()
    const ids = Object.keys(all)
    if (ids.length > MAX_ROUNDS) {
      // the oldest leave first; an asset's best round always stays
      const best = new Map<string, GlobalRound>()
      for (const r of Object.values(all)) if (!r.demo && (!best.has(r.asset) || r.score > best.get(r.asset)!.score)) best.set(r.asset, r)
      const keep = new Set([...best.values()].map((r) => r.id))
      for (const id of ids.sort((a, b) => all[a].at - all[b].at)) {
        if (Object.keys(all).length <= MAX_ROUNDS) break
        if (!keep.has(id)) delete all[id]
      }
    }
    writeJsonAtomic(roundsFile, { v: 1, rounds: all })
  }

  // The last write wins per round: a newer review (reviewedAt) replaces the older; fields only the older had stay.
  function upsert(rec: GlobalRound): boolean {
    const all = loadRounds()
    const old = all[rec.id]
    if (old) {
      if ((rec.reviewedAt ?? 0) < (old.reviewedAt ?? 0)) return false
      const next = { ...old, ...rec, at: old.at }
      if (JSON.stringify(next) === JSON.stringify(old)) return false
      all[rec.id] = next
      return true
    }
    all[rec.id] = rec
    return true
  }

  // An asset's reference in the global store (for a round's "ref"): by type, category and item name.
  function refFor(t: string, c: string, n: string, style: string): Obj | null {
    const st = refsGet(`refs.${style}`)
    const items: Obj = st && isObj(st.items) ? st.items : {}
    if (t === 'Procedure' && isObj(items[`${c}-${slug(n)}`])) return items[`${c}-${slug(n)}`]
    for (const e of Object.values(items)) if (isObj(e) && String(e.type ?? '') === t && String(e.category ?? '') === c && slug(e.asset) === slug(n)) return e
    return null
  }

  // A board's scored rounds and its reviews sent back (the feed), into rounds.json. Skipped when nothing scored changed.
  function harvestBoard(board: string, project: string, data: Obj): number {
    const s = boardState(data)
    if (!s) return 0
    const cols = listOf(s.cols)
    const feed = listOf(s.feed)
    const scored = cols.map((k) => [k.id, k.t, k.c, k.n, k.style, listOf(k.rounds).filter((r) => num(r.score) !== null).map((r) => [r.n, r.score, r.reviewedAt, r.picKey])])
    const sig = hashOf([scored, feed])
    if (harvested.get(board) === sig) return 0
    // Names to (type, category) for feed entries whose column is gone: the board's columns, then the references.
    const byName = new Map<string, { t: string; c: string }>()
    for (const key of refKeys()) {
      const st = refsGet(key)
      for (const e of Object.values(st && isObj(st.items) ? st.items : {})) if (isObj(e) && e.asset && e.type && e.category && !byName.has(slug(e.asset))) byName.set(slug(e.asset), { t: String(e.type), c: String(e.category) })
    }
    for (const k of cols) if (k.n && k.t && k.c) byName.set(slug(k.n), { t: String(k.t), c: String(k.c) })
    const now = d.now()
    let n = 0
    const refCache = new Map<string, string>()
    const refOf = (t: string, c: string, nm: string, style: string) => {
      const k = assetId(t, c, nm, style)
      if (!refCache.has(k)) {
        const e = refFor(t, c, nm, style)
        refCache.set(k, e ? (typeof e.sha256 === 'string' && e.sha256 ? e.sha256 : str(e.path)) : '')
      }
      return refCache.get(k) || undefined
    }
    for (const k of cols) {
      const col = num(k.id)
      if (col === null) continue
      const t = str(k.t, 40)
      const c = str(k.c, 80)
      const nm = str(k.n, 160)
      const style = canonStyle(k.style)
      for (const r of listOf(k.rounds)) {
        const score = num(r.score)
        const round = num(r.n)
        if (score === null || round === null) continue
        let pic: string | undefined
        const raw = typeof r.picKey === 'string' ? data[r.picKey] : typeof r.pic === 'string' ? r.pic : null
        const m = typeof raw === 'string' ? /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(raw) : null
        if (m) pic = putPicture(Buffer.from(m[2], 'base64'), m[1] === 'jpeg' ? '.jpg' : `.${m[1]}`) ?? undefined
        const rv = isObj(r.reviewer) ? r.reviewer : {}
        const rec: GlobalRound = {
          id: `${board}|${col}|${round}`,
          board,
          project,
          col,
          round,
          t,
          c,
          n: nm,
          style,
          asset: assetId(t, c, nm, style),
          score,
          at: now,
          ...(str(r.summary, NOTE_MAX) ? { note: str(r.summary, NOTE_MAX) } : {}),
          ...(textList(r.wrong) ? { wrong: textList(r.wrong) } : {}),
          ...(textList(r.fixes) ? { fixes: textList(r.fixes) } : {}),
          ...(str(rv.model, 80) ? { model: str(rv.model, 80) } : {}),
          ...(str(rv.account, 80) ? { account: str(rv.account, 80) } : {}),
          ...(num(r.reviewedAt) !== null ? { reviewedAt: num(r.reviewedAt)! } : {}),
          ...(num(r.postedAt) !== null ? { postedAt: num(r.postedAt)! } : {}),
          ...(pic ? { pic } : {}),
          ...(refOf(t, c, nm, style) ? { ref: refOf(t, c, nm, style) } : {})
        }
        if (upsert(rec)) n++
      }
    }
    // The feed (the reviews sent back) is newest first: taken oldest first, so the newest review sets the round's score; every
    // review stays in the round's reviews.
    for (const f of [...feed].reverse()) {
      const col = num(f.col)
      const round = num(f.round)
      const score = num(f.score)
      if (col === null || round === null || score === null) continue
      const k = cols.find((x) => x.id === col)
      const nm = str(k?.n ?? f.asset, 160)
      const tc = k && k.t && k.c ? { t: String(k.t), c: String(k.c) } : byName.get(slug(nm))
      if (!tc) continue
      const style = canonStyle(f.style ?? k?.style)
      const id = `${board}|${col}|${round}`
      const old = loadRounds()[id]
      const rec: GlobalRound = {
        ...(old ?? {}),
        id,
        board,
        project,
        col,
        round,
        t: tc.t,
        c: tc.c,
        n: nm,
        style,
        asset: assetId(tc.t, tc.c, nm, style),
        score,
        at: old?.at ?? now,
        ...(str(f.note, NOTE_MAX) ? { note: str(f.note, NOTE_MAX) } : {}),
        ...(str(f.model, 80) ? { model: str(f.model, 80) } : {}),
        ...(str(f.account, 80) ? { account: str(f.account, 80) } : {}),
        ...(f.demo === true ? { demo: true as const } : {}),
        ...(!old?.ref && refOf(tc.t, tc.c, nm, style) ? { ref: refOf(tc.t, tc.c, nm, style) } : {})
      }
      const review: GlobalReview = {
        score,
        at: now,
        ...(str(f.note, NOTE_MAX) ? { note: str(f.note, NOTE_MAX) } : {}),
        ...(str(f.model, 80) ? { model: str(f.model, 80) } : {}),
        ...(str(f.account, 80) ? { account: str(f.account, 80) } : {}),
        ...(f.demo === true ? { demo: true as const } : {})
      }
      const same = (x: GlobalReview) => x.score === review.score && (x.note ?? '') === (review.note ?? '') && (x.model ?? '') === (review.model ?? '')
      const had = old?.reviews ?? []
      rec.reviews = had.some(same) ? had : [review, ...had].slice(0, MAX_REVIEWS)
      if (!old || JSON.stringify(old) !== JSON.stringify(rec)) {
        loadRounds()[id] = rec
        n++
      }
    }
    if (n) saveRounds()
    harvested.set(board, sig)
    if (n) log(`${n} scored round(s) from board "${board}" (${project || 'no name'})`)
    return n
  }

  // ---- what a board held before: its reference stores, taken in once per change ----
  function absorbed(): Obj {
    return readJson(absorbedFile) ?? { v: 1, keys: {} }
  }
  function absorbBoard(board: string, data: Obj, root: string | null): number {
    const rec = absorbed()
    const keys: Obj = isObj(rec.keys) ? rec.keys : {}
    let n = 0
    for (const key of Object.keys(data)) {
      if (!isGlobalKey(key) || !isObj(data[key])) continue
      const h = hashOf(data[key])
      if (keys[`${board}|${key}`] === h) continue
      refsPut(key, data[key], { root })
      keys[`${board}|${key}`] = h
      n++
    }
    if (n) {
      writeJsonAtomic(absorbedFile, { v: 1, keys })
      log(`took in ${n} reference store(s) from board "${board}"`)
    }
    return n
  }

  // Pictures the store names but doesn't have yet: looked for in this project's folder (each must match its SHA-256).
  function fillPictures(root: string | null, force = false): number {
    if (!root) return 0
    const last = lastFill.get(root) ?? -Infinity
    if (!force && d.now() - last < FILL_EVERY_MS) return 0
    lastFill.set(root, d.now())
    let n = 0
    for (const [rel, sha] of index()) {
      if (hasPicture(sha)) continue
      if (copyFromProject(root, rel, sha)) n++
    }
    if (n) log(`${n} reference picture(s) copied in from a project's folder`)
    return n
  }

  // A reference picture the project doesn't have, from pictures/: as the files ability answers a read.
  function readPicture(rel: unknown, as: unknown): FileReadResult | null {
    const r = String(rel ?? '')
    if (relPathProblem(r) || !picExt(r)) return null
    const sha = index().get(r)
    const file = sha ? pictureFile(sha) : null
    if (!file) return null
    const st = fs.statSync(file)
    const mime = mimeOf(r)
    const want = as === 'dataUrl' ? 'dataUrl' : as === 'text' ? 'text' : 'base64'
    if (st.size > (want === 'text' ? FILE_TEXT_MAX_BYTES : FILE_READ_MAX_BYTES)) return null
    const body = fs.readFileSync(file)
    const out = { ok: true as const, path: r, size: st.size, mime }
    if (want === 'text') return { ...out, text: body.toString('utf8') }
    if (want === 'dataUrl') return { ...out, dataUrl: `data:${mime};base64,${body.toString('base64')}` }
    return { ...out, base64: body.toString('base64') }
  }

  // A round capture by its name in pictures/ (the tab's evani.commons.assetPicture).
  function roundPicture(name: unknown): string | null {
    const m = /^([a-f0-9]{64})(\.(png|jpg|webp))$/.exec(String(name ?? ''))
    if (!m) return null
    const file = path.join(picturesDir, m[1] + m[2])
    try {
      const body = fs.readFileSync(file)
      return `data:${mimeOf(file)};base64,${body.toString('base64')}`
    } catch {
      return null
    }
  }

  // Ratings: each asset's best independent score from every project, and (for one asset) its rounds, newest first.
  function assets(filter: { t?: unknown; c?: unknown; n?: unknown; style?: unknown } = {}): { assets: AssetRating[]; rounds?: GlobalRound[] } {
    const by = new Map<string, AssetRating>()
    const all = Object.values(loadRounds())
    const want = (r: GlobalRound) =>
      (filter.t === undefined || r.t === String(filter.t)) &&
      (filter.c === undefined || r.c === String(filter.c)) &&
      (filter.n === undefined || slug(r.n) === slug(filter.n)) &&
      (filter.style === undefined || r.style === canonStyle(filter.style))
    for (const r of all) {
      if (!want(r)) continue
      let a = by.get(r.asset)
      if (!a) by.set(r.asset, (a = { t: r.t, c: r.c, n: r.n, style: r.style, best: null, count: 0, reviews: 0, from: null }))
      a.count++
      a.reviews += r.reviews?.length ?? 0
      if (r.demo) continue
      if (a.best === null || r.score > a.best || (r.score === a.best && (r.reviewedAt ?? r.at) > (a.from?.at ?? 0))) {
        a.best = r.score
        a.from = { project: r.project, col: r.col, round: r.round, ...(r.model ? { model: r.model } : {}), ...(r.account ? { account: r.account } : {}), at: r.reviewedAt ?? r.at }
      }
    }
    const out: { assets: AssetRating[]; rounds?: GlobalRound[] } = { assets: [...by.values()].sort((x, y) => (x.c + x.n).localeCompare(y.c + y.n)) }
    if (filter.n !== undefined)
      out.rounds = all
        .filter(want)
        .sort((x, y) => (y.reviewedAt ?? y.at) - (x.reviewedAt ?? x.at))
        .slice(0, 100)
    return out
  }

  return {
    dir: d.dir,
    picturesDir,
    roundsFile,
    refsFile,
    refKeys,
    refsGet,
    refsPut,
    planRetireRefs,
    retireRefs,
    restoreRefs,
    putPicture,
    copyFromProject,
    hasPicture,
    absorbBoard,
    harvestBoard,
    fillPictures,
    readPicture,
    roundPicture,
    assets,
    rounds: () => ({ ...loadRounds() }),
    // Forget what is cached in memory (another copy of the store wrote meanwhile; tests).
    reload(): void {
      rounds = null
      picIndex = null
      harvested.clear()
      lastFill.clear()
    }
  }
}

export type CommonsGlobal = ReturnType<typeof createCommonsGlobal>

// One store per folder in this process: the tab's storage (customTabsCore.ts) and the files ability (tabAbilitiesCore.ts)
// share it.
const stores = new Map<string, CommonsGlobal>()
export function commonsGlobalFor(dataDir: string, now: () => number = Date.now, log?: (line: string) => void): CommonsGlobal {
  const dir = path.join(dataDir, COMMONS_GLOBAL_DIR)
  const key = caseless ? path.resolve(dir).toLowerCase() : path.resolve(dir)
  let g = stores.get(key)
  if (!g) stores.set(key, (g = createCommonsGlobal({ dir, now, ...(log ? { log } : {}) })))
  return g
}

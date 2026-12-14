// A finished Evani.commons column's 3D model in the orchestrator chat (src/shared/finishedModels.ts says what and when): the
// store per project, the look at each saved board, and the making of the model. No Electron: tests/finishedModels.test.mjs
// runs it with a temp folder and a stand-in export; finishedModels.ts wires it to cargo, the chat's kept copies and the window.
//
//   1. takeBoard: after the built-in Evani.commons tab saved its board ("state"), the columns that reached their end since
//      the last look (newlyEnded). The first look at a board only learns what is there.
//   2. For each one, what its 3D model is (findModelSource): a model file the column made, or its code-built Evani.dev item
//      (My items: a crate with register and FEATURE in its worktree). Pictures only: nothing is shown.
//   3. A card at once (saved as "making", but left out of the chat until it is ready or failed: chatView), then, one at a time: the code is built into Evani.App's own work folder with
//      the item as a dependency (deps.exportParts; the column's folder, branch, scores and pictures are only read), its
//      parts become a .glb under the project's .evani/tmp/asset-models/, and the chat keeps its own copy (deps.keep).
//      Ready: the card shows it; failed: the card says why in plain words. The column itself is never changed.
//   4. reportFinishedJob: the same cards for any other job that finished with a 3D result (src/shared/finishedModels.ts
//      FinishedJobResult; the adapters are in finishedJobs.ts). Only its finished state counts; each model file once across
//      every adapter (its path, size and time: `shown`), so a column's file a helper also wrote is never shown twice.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomicSync } from './atomicWriteCore'
import { boardState } from './commonsGlobalCore'
import {
  boardColumns,
  cardIdOf,
  chatModelCards,
  isCodeBuilt,
  isModelFile,
  jobStateCounts,
  keepCards,
  MODEL_BUILD_TIMEOUT_MS,
  MODEL_WORDS,
  MODELS_PER_JOB,
  newlyEnded,
  nextModelDeadline,
  type BoardColumn,
  type FinishedJobKind,
  type FinishedJobState,
  type FinishedModelCard,
  type FinishedModelsView,
  type ModelEnd
} from '../shared/finishedModels'
import { partsToGlb, readParts } from '../shared/modelParts'

export const FINISHED_MODELS_DIR = 'finished-models'
export const MODELS_TMP = '.evani/tmp/asset-models'
const DEFAULT_WT = '.evani/worktrees'
const SKIP_DIRS = new Set(['node_modules', 'target', '.git', 'dist', 'pkg', '.cargo'])
// Looking for a built view: build output, browser profiles and git folders are never it.
const DEV_SKIP = /^(node_modules|\.git|\.cargo|target.*|.*profile.*|incremental|deps|build|wasm-bindgen|debug|release)$/i

type Obj = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)

export interface ModelProject {
  id: string
  name: string
  path: string
}

// One code-built item to export: its crate, the engine's procedural crate it builds with, and its lock file.
export interface CodeCrate {
  dir: string // the crate's folder (absolute)
  packageName: string // its Cargo package name (evani-mine-<item>)
  procedural: string // the evani-procedural crate's folder (absolute), as its workspace names it
  lock: string | null // the workspace's Cargo.lock, copied so the build uses the column's own versions
  worktree: string // the column's worktree (absolute)
}

export type ModelSource = { kind: 'file'; rel: string } | { kind: 'code'; crate: CodeCrate }

export interface ExportRequest {
  projectId: string
  crate: CodeCrate
  out: string // where the parts file goes (absolute)
  title: string
}

export interface FinishedModelsDeps {
  dataDir: string
  now(): number
  project(projectId: string): ModelProject | null
  // Build and run the export (finishedModels.ts: cargo in Evani.App's work folder, through the computer queue).
  exportParts(r: ExportRequest): Promise<{ ok: true } | { ok: false; why: string }>
  // The chat's own kept copy of the model (chatEmbedsCore.ts makeEmbed): rel is inside the project.
  keep(project: ModelProject, rel: string, title: string): Promise<{ ok: true; embedId: string } | { ok: false; why: string }>
  changed(projectId: string): void
  log?(line: string): void
  makeWaitMs?: number // how long the chat waits for a model being made (default MODEL_BUILD_TIMEOUT_MS)
}

// One finished job's result, as any adapter hands it to reportFinishedJob (src/shared/finishedModels.ts FinishedJobResult).
export interface JobResult {
  projectId: string
  jobId: string // the job's own id (a run id, a generator job id …): with kind, what makes its cards its own
  kind: FinishedJobKind
  state: FinishedJobState | string // only 'finished' shows anything
  title: string // the job's title in a few words (a worker's task)
  models?: readonly string[] // the model files it wrote: absolute, or from `root`
  crates?: readonly string[] // folders of code-built Evani.dev items it changed (absolute, or from `root`): a model is made
  root?: string // where its relative paths are (its own copy of the project); default the project's folder
}

interface StoredCard extends FinishedModelCard {
  devFolder?: string // the built Evani.dev view Load in Evani.dev shows (absolute; never sent to the window)
}
interface Store {
  v: 1
  seen: Record<string, string> | null
  cards: StoredCard[]
  shown?: Record<string, number> // every result a card was made for (fileKey, crateKey) and when: never a second card for it
}
export const SHOWN_KEEP = 500

// ---- Finding things in the project (read only) ----

const safeRel = (rel: string): boolean => !!rel && !path.isAbsolute(rel) && !/^[a-z]:/i.test(rel) && !rel.split(/[\\/]/).includes('..')
const inside = (root: string, full: string): boolean => {
  const r = path.resolve(root)
  const f = path.resolve(full)
  return f === r || f.startsWith(r + path.sep)
}
const isFile = (p: string): boolean => {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}
const isDir = (p: string): boolean => {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}
const mtime = (p: string): number => {
  try {
    return fs.statSync(p).mtimeMs
  } catch {
    return 0
  }
}
const list = (dir: string): fs.Dirent[] => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}
const read = (p: string): string => {
  try {
    return fs.readFileSync(p, 'utf8')
  } catch {
    return ''
  }
}

// The run id the tab keeps for a column's author (loop.cols[<id>].run): the end of its worktree's name.
export function runOf(loop: unknown, column: string): string {
  const cols = isObj(loop) && isObj(loop.cols) ? loop.cols : null
  const rec = cols && isObj(cols[column]) ? cols[column] : null
  const run = rec && typeof rec.run === 'string' ? rec.run : ''
  return /^[a-z0-9]{3,24}$/i.test(run) ? run : ''
}

// The column's worktree: as-col<id>-<item>-<run>, the one its loop record names, else the newest of its folders.
export function worktreeOf(root: string, col: BoardColumn, run: string): string | null {
  const base = path.join(root, safeRel(col.wt) ? col.wt : DEFAULT_WT)
  const prefix = `as-col${col.id}-`
  const dirs = list(base)
    .filter((d) => d.isDirectory() && d.name.startsWith(prefix))
    .map((d) => path.join(base, d.name))
  if (!dirs.length) return null
  const named = run ? dirs.find((d) => path.basename(d).endsWith(`-${run}`)) : undefined
  return named ?? dirs.sort((a, b) => mtime(b) - mtime(a))[0]
}

const packageNameOf = (toml: string): string => {
  const pkg = /\[package\]([\s\S]*?)(?:\n\[|$)/.exec(toml)
  const m = pkg ? /^\s*name\s*=\s*"([^"]+)"/m.exec(pkg[1]) : null
  return m ? m[1] : ''
}
// A crate the export can build: a Cargo package with register and FEATURE, as every My items crate has them.
function isRecipeCrate(dir: string, mine: string): string | null {
  const toml = read(path.join(dir, 'Cargo.toml'))
  const name = packageNameOf(toml)
  if (!name || !/^[a-z0-9][a-z0-9_-]{0,80}$/.test(name)) return null
  if (!name.endsWith(mine)) return null
  const lib = read(path.join(dir, 'src', 'lib.rs'))
  if (!/pub\s+fn\s+register\s*\(/.test(lib) || !/pub\s+const\s+FEATURE\s*:/.test(lib)) return null
  return name
}

// The item's crate in its worktree: the usual places first, then a short look (four levels, build folders left out).
export function crateIn(worktree: string, mine: string): { dir: string; packageName: string } | null {
  for (const rel of [`game/mine/${mine}`, `mine/${mine}`, `crates/mine/${mine}`, `crates/${mine}`, mine]) {
    const dir = path.join(worktree, rel)
    const name = isDir(dir) ? isRecipeCrate(dir, mine) : null
    if (name) return { dir, packageName: name }
  }
  let level = [worktree]
  for (let depth = 0; depth < 4 && level.length; depth++) {
    const next: string[] = []
    for (const d of level)
      for (const e of list(d)) {
        if (!e.isDirectory() || SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue
        const full = path.join(d, e.name)
        if (e.name === mine) {
          const name = isRecipeCrate(full, mine)
          if (name) return { dir: full, packageName: name }
        }
        next.push(full)
      }
    level = next.slice(0, 400)
  }
  return null
}

// The engine's evani-procedural crate the item builds with: named in its own Cargo.toml, or in its workspace's.
export function proceduralOf(crateDir: string, stopAt: string): { procedural: string; lock: string | null } | null {
  const pathIn = (toml: string): string | null => {
    const m = /^\s*evani-procedural\s*=\s*\{[^}\n]*\bpath\s*=\s*"([^"]+)"/m.exec(toml)
    return m ? m[1] : null
  }
  let dir = crateDir
  let lock: string | null = null
  for (let i = 0; i < 6; i++) {
    const toml = read(path.join(dir, 'Cargo.toml'))
    if (toml) {
      if (!lock && /^\s*\[workspace\]/m.test(toml) && isFile(path.join(dir, 'Cargo.lock'))) lock = path.join(dir, 'Cargo.lock')
      const p = pathIn(toml)
      if (p) {
        const full = path.resolve(dir, p)
        if (isFile(path.join(full, 'Cargo.toml'))) {
          if (!lock) {
            // The lock beside the workspace that holds this crate.
            for (let up = dir, j = 0; j < 6 && inside(stopAt, up); j++, up = path.dirname(up)) if (isFile(path.join(up, 'Cargo.lock'))) {
              lock = path.join(up, 'Cargo.lock')
              break
            }
          }
          return { procedural: full, lock }
        }
        return null
      }
    }
    if (path.resolve(dir) === path.resolve(stopAt)) break
    const up = path.dirname(dir)
    if (up === dir || !inside(stopAt, up)) break
    dir = up
  }
  return null
}

// What the column's 3D model is (null: pictures only).
export function findModelSource(root: string, col: BoardColumn, run: string): ModelSource | null {
  // A model file it made: named by a round (newest first), or in its pictures folder.
  const named = [...col.roundFiles].reverse().find((f) => isModelFile(f) && safeRel(f) && isFile(path.join(root, f)))
  if (named) return { kind: 'file', rel: named.replace(/\\/g, '/') }
  const shots = `.evani/shots/asset-studio/col${col.id}`
  const shot = list(path.join(root, shots))
    .filter((e) => e.isFile() && isModelFile(e.name))
    .map((e) => e.name)
    .sort((a, b) => mtime(path.join(root, shots, b)) - mtime(path.join(root, shots, a)))[0]
  if (shot) return { kind: 'file', rel: `${shots}/${shot}` }
  if (!isCodeBuilt(col)) return null
  const wt = worktreeOf(root, col, run)
  if (!wt) return null
  const crate = crateIn(wt, col.mine)
  if (!crate) return null
  const eng = proceduralOf(crate.dir, wt)
  if (!eng) return null
  return { kind: 'code', crate: { dir: crate.dir, packageName: crate.packageName, procedural: eng.procedural, lock: eng.lock, worktree: wt } }
}

// The item's built Evani.dev view (its studio page: <package>-studio-<hash>_bg.wasm beside an index.html), newest first,
// in the project's or its worktree's .evani/tmp. Null: none was built on this PC.
export function findDevView(root: string, packageName: string, worktree: string | null): string | null {
  const prefix = `${packageName}-studio-`
  let best: { dir: string; at: number } | null = null
  for (const start of [path.join(root, '.evani', 'tmp'), ...(worktree ? [path.join(worktree, '.evani', 'tmp')] : [])]) {
    let level = [start]
    for (let depth = 0; depth < 4 && level.length; depth++) {
      const next: string[] = []
      for (const d of level) {
        const entries = list(d)
        const wasm = entries.find((e) => e.isFile() && e.name.startsWith(prefix) && e.name.endsWith('_bg.wasm'))
        if (wasm && entries.some((e) => e.isFile() && e.name === 'index.html')) {
          const at = mtime(path.join(d, wasm.name))
          if (!best || at > best.at) best = { dir: d, at }
        }
        for (const e of entries) if (e.isDirectory() && !DEV_SKIP.test(e.name)) next.push(path.join(d, e.name))
      }
      level = next.slice(0, 600)
    }
  }
  return best?.dir ?? null
}

// ---- One result once ----

// A model file by its place, size and time (written again, it is a new result); a code-built item by its folder and its
// newest source file (changed again, it is a new result).
const foldPath = (p: string): string => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p))
export function fileKey(abs: string): string | null {
  try {
    const st = fs.statSync(abs)
    return st.isFile() ? `file|${foldPath(abs)}|${st.size}|${Math.round(st.mtimeMs)}` : null
  } catch {
    return null
  }
}
function newestIn(dir: string, depth = 3): number {
  let best = 0
  for (const e of list(dir)) {
    if (SKIP_DIRS.has(e.name)) continue
    const f = path.join(dir, e.name)
    if (e.isFile()) best = Math.max(best, mtime(f))
    else if (e.isDirectory() && depth > 0) best = Math.max(best, newestIn(f, depth - 1))
  }
  return best
}
export const crateKey = (dir: string): string => `code|${foldPath(dir)}|${Math.round(newestIn(path.join(dir, 'src')))}`

// A code-built Evani.dev item at this folder (in any project): a Cargo package named after its folder, with register and
// FEATURE, built with the engine's evani-procedural. `stopAt`: how far up its workspace may be looked for.
export function recipeCrateAt(dir: string, stopAt: string): CodeCrate | null {
  if (!isDir(dir)) return null
  const name = isRecipeCrate(dir, path.basename(dir))
  if (!name) return null
  const top = inside(stopAt, dir) ? stopAt : path.dirname(dir)
  const eng = proceduralOf(dir, top)
  return eng ? { dir, packageName: name, procedural: eng.procedural, lock: eng.lock, worktree: top } : null
}

// ---- The store ----

export function createFinishedModels(deps: FinishedModelsDeps) {
  const dir = path.join(deps.dataDir, FINISHED_MODELS_DIR)
  const fileOf = (projectId: string) => path.join(dir, `${/^[A-Za-z0-9_-]{1,80}$/.test(projectId) ? projectId : Buffer.from(projectId).toString('hex').slice(0, 80)}.json`)
  const stores = new Map<string, Store>()
  const log = (line: string) => deps.log?.(`[finished-models] ${line}`)
  let chain: Promise<void> = Promise.resolve()
  const running = new Set<string>()

  function load(projectId: string): Store {
    const had = stores.get(projectId)
    if (had) return had
    let s: Store = { v: 1, seen: null, cards: [] }
    try {
      const raw = JSON.parse(fs.readFileSync(fileOf(projectId), 'utf8'))
      if (isObj(raw) && raw.v === 1)
        s = {
          v: 1,
          seen: isObj(raw.seen) ? (raw.seen as Record<string, string>) : null,
          cards: Array.isArray(raw.cards) ? (raw.cards.filter((c: unknown) => isObj(c) && typeof c.id === 'string' && typeof c.at === 'number') as StoredCard[]) : [],
          ...(isObj(raw.shown) ? { shown: raw.shown as Record<string, number> } : {})
        }
    } catch {
      // None yet.
    }
    stores.set(projectId, s)
    // Being made when Evani.App last closed: that making is gone (it lives only in this run), so the card says so instead
    // of waiting for ever. Only a store read from disk can hold one: this run's own cards are made after this.
    const cut = s.cards.filter((c) => c.state === 'making')
    if (cut.length) {
      for (const c of cut) Object.assign(c, { state: 'failed', why: MODEL_WORDS.interrupted, doneAt: deps.now() })
      log(`${cut.length} model(s) were being made when Evani.App closed: shown as not made`)
      save(projectId)
    }
    return s
  }
  function save(projectId: string): void {
    const s = load(projectId)
    s.cards = keepCards(s.cards, deps.now())
    try {
      fs.mkdirSync(dir, { recursive: true })
      writeFileAtomicSync(fileOf(projectId), JSON.stringify(s))
    } catch (e) {
      log(`couldn't save: ${(e as Error).message}`)
    }
  }
  function update(projectId: string, id: string, patch: Partial<StoredCard>): void {
    const s = load(projectId)
    const c = s.cards.find((x) => x.id === id)
    if (!c) return
    Object.assign(c, patch, patch.state === 'ready' || patch.state === 'failed' ? { doneAt: deps.now() } : {})
    save(projectId)
    deps.changed(projectId)
  }

  // The model for one card, one at a time across the PC (a build shares one cargo target folder). `at`: where a code-built
  // model goes (under MODELS_TMP) and its file's name; `name`: the model's name inside its .glb.
  type MakeAs = { title: string; at: { folder: string; base: string }; name: string; what: string }
  async function make(projectId: string, card: StoredCard, source: ModelSource, o: MakeAs): Promise<void> {
    const project = deps.project(projectId)
    if (!project) return
    update(projectId, card.id, { startedAt: deps.now() })
    wake(projectId)
    const title = o.title
    let rel: string
    if (source.kind === 'file') rel = source.rel
    else {
      const folder = path.join(project.path, MODELS_TMP, o.at.folder)
      const base = o.at.base
      const partsFile = path.join(folder, `${base}.parts`)
      try {
        fs.mkdirSync(folder, { recursive: true })
      } catch (e) {
        return update(projectId, card.id, { state: 'failed', why: `Evani.App couldn't make a folder for the model (${(e as Error).message}).` })
      }
      const r = await deps.exportParts({ projectId, crate: source.crate, out: partsFile, title })
      if (!r.ok) return update(projectId, card.id, { state: 'failed', why: r.why })
      let bytes: Buffer
      try {
        bytes = fs.readFileSync(partsFile)
      } catch {
        return update(projectId, card.id, { state: 'failed', why: 'The model was made, but its file couldn’t be read.' })
      }
      const parts = readParts(bytes)
      if (!parts.ok) return update(projectId, card.id, { state: 'failed', why: `The model couldn’t be read: ${parts.why}.` })
      const glb = partsToGlb(parts.parts, o.name)
      if (!glb) return update(projectId, card.id, { state: 'failed', why: 'The item’s code made no shape to show.' })
      rel = `${MODELS_TMP}/${o.at.folder}/${base}.glb`
      try {
        fs.writeFileSync(path.join(project.path, rel), glb)
        fs.rmSync(partsFile, { force: true })
      } catch (e) {
        return update(projectId, card.id, { state: 'failed', why: `The model couldn’t be saved (${(e as Error).message}).` })
      }
    }
    const kept = await deps.keep(project, rel, title)
    if (!kept.ok) return update(projectId, card.id, { state: 'failed', why: kept.why })
    update(projectId, card.id, { state: 'ready', embedId: kept.embedId, why: undefined })
    log(`${o.what}: its 3D model is shown (${rel})`)
  }
  // The chat leaves a card out while its model is made, up to the wait: when that ends, the window looks again (chatView).
  const waitMs = deps.makeWaitMs ?? MODEL_BUILD_TIMEOUT_MS
  const wakers = new Map<string, ReturnType<typeof setTimeout>>()
  function wake(projectId: string): void {
    clearTimeout(wakers.get(projectId))
    wakers.delete(projectId)
    const due = nextModelDeadline(load(projectId).cards, deps.now(), waitMs)
    if (due === null) return
    const t = setTimeout(
      () => {
        wakers.delete(projectId)
        deps.changed(projectId)
        wake(projectId)
      },
      Math.max(1000, due - deps.now() + 1000)
    )
    ;(t as { unref?: () => void }).unref?.()
    wakers.set(projectId, t)
  }
  // A card's model is made in turn; a failure leaves the card saying why.
  function queue(projectId: string, card: StoredCard, source: ModelSource, o: MakeAs): void {
    const key = `${projectId}|${card.id}`
    running.add(key)
    chain = chain.then(() =>
      make(projectId, card, source, o)
        .catch((e) => update(projectId, card.id, { state: 'failed', why: `The model couldn’t be made (${(e as Error).message}).` }))
        .finally(() => running.delete(key))
    )
  }
  function markShown(s: Store, key: string | null): void {
    if (!key) return
    const shown = (s.shown ??= {})
    shown[key] = deps.now()
    const all = Object.keys(shown)
    if (all.length > SHOWN_KEEP) for (const k of all.sort((x, y) => shown[x] - shown[y]).slice(0, all.length - SHOWN_KEEP)) delete shown[k]
  }
  const sourceKey = (root: string, source: ModelSource): string | null => (source.kind === 'file' ? fileKey(path.resolve(root, source.rel)) : crateKey(source.crate.dir))

  // After a save of the board: the columns that ended since the last look get their card.
  function takeBoard(projectId: string, data: Record<string, unknown>): string[] {
    const state = boardState(data as Obj)
    if (!state) return []
    const project = deps.project(projectId)
    if (!project) return []
    const s = load(projectId)
    const { seen, ended } = newlyEnded(s.seen, boardColumns(state))
    const first = s.seen === null
    s.seen = seen
    const made: string[] = []
    for (const { col, end } of ended) {
      const id = cardIdOf(col, end)
      if (s.cards.some((c) => c.id === id) || running.has(`${projectId}|${id}`)) continue
      const run = runOf(data.loop, col.id)
      let source: ModelSource | null = null
      try {
        source = findModelSource(project.path, col, run)
      } catch (e) {
        log(`column ${col.id}: ${(e as Error).message}`)
      }
      if (!source) {
        log(`column ${col.id} (${col.name}) finished with pictures only: no 3D model to show`)
        continue
      }
      const devFolder = source.kind === 'code' ? findDevView(project.path, source.crate.packageName, source.crate.worktree) : null
      const card: StoredCard = {
        id,
        kind: 'asset-studio',
        column: col.id,
        asset: col.name,
        style: col.style,
        end: end as ModelEnd,
        rounds: col.rounds,
        best: col.best,
        at: deps.now(),
        state: 'making',
        source: source.kind,
        ...(devFolder ? { devView: true, devFolder } : {})
      }
      // Shown already for another job (a helper that wrote the same file): not again.
      const rkey = sourceKey(project.path, source)
      if (rkey && s.shown?.[rkey]) {
        log(`column ${col.id} (${col.name}): its 3D model was already shown`)
        continue
      }
      markShown(s, rkey)
      s.cards.push(card)
      made.push(id)
      queue(projectId, card, source, { title: `${col.name || `Column ${col.id}`}: 3D model`, at: { folder: `col${col.id}`, base: `${col.mine}-r${col.rounds}` }, name: col.name || col.mine, what: `column ${col.id} (${col.name})` })
    }
    if (first || made.length || ended.length) save(projectId)
    if (made.length) {
      deps.changed(projectId)
      wake(projectId)
    }
    return made
  }

  // Any other job's end (finishedJobs.ts and its adapters): each model file it wrote, or its code-built item, as a card.
  // Only its finished state counts; a result shown before (by any adapter) is not shown again; the job's files are only read.
  function reportFinishedJob(r: JobResult): string[] {
    if (!jobStateCounts(r.state)) return []
    const project = deps.project(r.projectId)
    if (!project) return []
    const root = r.root && path.isAbsolute(r.root) ? r.root : project.path
    const ownTmp = path.join(project.path, MODELS_TMP)
    type Found = { key: string; source: ModelSource; name: string; at: number }
    const found: Found[] = []
    const had = new Set<string>()
    for (const m of r.models ?? []) {
      if (typeof m !== 'string' || !m || !isModelFile(m)) continue
      const abs = path.resolve(root, m)
      if (had.has(foldPath(abs)) || inside(ownTmp, abs)) continue
      had.add(foldPath(abs))
      const key = fileKey(abs)
      if (!key) continue
      // Inside the project: kept by its project path (as show_in_chat would); elsewhere (its own copy): by its full path.
      const rel = inside(project.path, abs) ? path.relative(project.path, abs).replace(/\\/g, '/') : abs
      found.push({ key, source: { kind: 'file', rel }, name: path.basename(abs), at: mtime(abs) })
    }
    for (const c of r.crates ?? []) {
      if (typeof c !== 'string' || !c) continue
      const crate = recipeCrateAt(path.resolve(root, c), root)
      if (!crate || had.has(foldPath(crate.dir))) continue
      had.add(foldPath(crate.dir))
      found.push({ key: crateKey(crate.dir), source: { kind: 'code', crate }, name: path.basename(crate.dir), at: newestIn(path.join(crate.dir, 'src')) })
    }
    if (!found.length) return []
    const s = load(r.projectId)
    const made: string[] = []
    const job = r.title.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)
    const jobHash = crypto.createHash('sha256').update(`${r.kind}|${r.jobId}`).digest('hex')
    // The newest MODELS_PER_JOB, oldest first, so the newest is the stack's shown one.
    for (const f of found.filter((x) => !s.shown?.[x.key]).sort((a, b) => a.at - b.at).slice(-MODELS_PER_JOB)) {
      const id = `fj.${crypto.createHash('sha256').update(`${jobHash}|${f.key}`).digest('hex').slice(0, 20)}`
      if (s.cards.some((c) => c.id === id) || running.has(`${r.projectId}|${id}`)) continue
      const name = f.name.replace(/\.[a-z0-9]+$/i, '')
      const devFolder = f.source.kind === 'code' ? findDevView(project.path, f.source.crate.packageName, f.source.crate.worktree) : null
      const card: StoredCard = {
        id,
        kind: r.kind,
        ...(job ? { job } : {}),
        column: '',
        asset: name,
        style: '',
        end: 'goal',
        rounds: 0,
        best: null,
        at: deps.now(),
        state: 'making',
        source: f.source.kind,
        ...(devFolder ? { devView: true, devFolder } : {})
      }
      markShown(s, f.key)
      s.cards.push(card)
      made.push(id)
      queue(r.projectId, card, f.source, { title: `${name}: 3D model`, at: { folder: `job-${jobHash.slice(0, 10)}`, base: name }, name, what: `${r.kind} ${r.jobId} (${job || name})` })
    }
    if (made.length) {
      save(r.projectId)
      deps.changed(r.projectId)
      wake(r.projectId)
    }
    return made
  }

  function view(projectId: string): FinishedModelsView {
    const cards = keepCards(load(projectId).cards, deps.now()).map(({ devFolder: _devFolder, ...c }) => c)
    return { cards }
  }
  // What the orchestrator chat shows: only cards whose model is ready or failed, at the time they got there (chatModelCards).
  function chatView(projectId: string): FinishedModelsView {
    return { cards: chatModelCards(view(projectId).cards, deps.now(), waitMs) }
  }

  // Load in Evani.dev: the item's built view, looked for again now (a newer one may have been built since).
  function devFolderOf(projectId: string, cardId: string): string | null {
    const c = load(projectId).cards.find((x) => x.id === cardId)
    if (!c) return null
    if (c.devFolder && isFile(path.join(c.devFolder, 'index.html'))) return c.devFolder
    return null
  }

  return { takeBoard, reportFinishedJob, view, chatView, devFolderOf, idle: () => chain }
}

export type FinishedModels = ReturnType<typeof createFinishedModels>

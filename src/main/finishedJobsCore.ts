// Any finished job's 3D result (src/shared/finishedModels.ts FinishedJobResult): what a job's end says and which model
// files it made. No Electron: tests/finishedModels.test.mjs drives it with temp folders; finishedJobs.ts wires it to the
// jobs' ends and hands what it finds to finishedModelsCore.ts reportFinishedJob.
//
//   - jobStateOf: a helper's, worker's or Evani.App session's state from its Threads run. Only its own finished end is
//     'finished': still working, paused, waiting for its own background work, handed over to a fresh worker (that one's end
//     counts, with the whole chain's files), stopped or failed (its plan left open) are not.
//   - jobModels: the model files the job made, from three places:
//       1. the files its steps wrote or edited (Write, Edit: run.files), across every worker of its chain;
//       2. the files its final report names (a declared result: "saved models/car.glb");
//       3. model files written while it ran (a script, Blender, a download, an export: anything a shell made), found by a
//          short bounded look through its folders for model files changed between its start and its end. A file another job
//          still at work could have made waits for that job's end (it is never shown mid-work); build output, packages,
//          scratch (.evani/tmp), other jobs' copies and Evani.App's own model folder are never looked in.
//     plus the code-built Evani.dev items (a crate with register and FEATURE) whose source it changed.
//   Nothing here writes: the job's files are only read.

import fs from 'node:fs'
import path from 'node:path'
import { isModelFile, type FinishedJobState } from '../shared/finishedModels'

export interface JobRun {
  id: string
  task?: string
  startedAt: number
  endedAt?: number
  files?: string[]
  summary?: string
  paused?: boolean
  handedOver?: boolean
  now?: string
  copy?: { folder: string }
  tabHelper?: { tabId: string; settledAt?: number }
  end?: { kind: string; phase?: string }
  endedHow?: string
  archived?: unknown
  continues?: string
}

// Folders a model is never looked for in: build output, packages, git, caches; Evani.App's own model folder and the copies
// other jobs work in (each job's own copy is looked in on its own).
const SKIP_NAMES = new Set(['node_modules', '.git', 'target', 'dist', 'build', 'pkg', '.cargo', '.venv', 'venv', '__pycache__', '.next', '.turbo', '.cache', '.svelte-kit', 'Library', 'Temp'])
// .evani/tmp: test copies and scratch (fixtures a check copies there are no results); a model a job made there for the owner
// still counts when its steps wrote it or its report names it.
const SKIP_REL = ['.evani/tmp', '.evani/worktrees', '.evani/registry', '.evani/shots/asset-studio', '.claude/worktrees']
// An Evani.commons column's own places: its end is the column's (takeBoard), never a helper's turn.
const COLUMN_PLACE = /[\\/]\.evani[\\/](worktrees[\\/]as-col|shots[\\/]asset-studio[\\/]|tmp[\\/]asset-models[\\/])/i

export const SCAN_MAX_ENTRIES = 40_000
export const SCAN_MAX_DEPTH = 8
const SLACK_MS = 2_000

const fold = (p: string): string => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p))
const inside = (root: string, full: string): boolean => {
  const r = fold(root)
  const f = fold(full)
  return f === r || f.startsWith(r + path.sep)
}
const statOf = (p: string) => fs.promises.stat(p).catch(() => null)

// Several helpers often finish together. Share only reads in progress, never a
// stale directory listing from a previous job. Each scan keeps its own filters.
const reading = new Map<string, Promise<fs.Dirent[]>>()
function listFolder(dir: string): Promise<fs.Dirent[]> {
  const pending = reading.get(dir)
  if (pending) return pending
  const files = fs.promises.readdir(dir, { withFileTypes: true })
    .catch(() => [] as fs.Dirent[])
    .finally(() => reading.delete(dir))
  reading.set(dir, files)
  return files
}

// ---- The job's state ----

export function jobStateOf(run: JobRun): FinishedJobState {
  if (run.paused) return 'paused'
  if (run.handedOver) return 'handed-over'
  if (run.end?.kind === 'stopped' || run.endedHow === 'stopped') return 'stopped'
  if (run.end?.kind === 'failed' || run.endedHow === 'failed') return 'failed'
  // A tab's helper ends its turns by design: it is finished only once its tab settled it.
  if (run.tabHelper?.tabId) return run.tabHelper.settledAt ? 'finished' : 'waiting'
  if (!run.endedAt) return 'working'
  return 'finished'
}

// ---- The model files it made ----

// A bounded look for model files changed in [since, until] (each file's own time), newest first.
export async function scanModels(root: string, since: number, until: number, o: { maxEntries?: number; maxDepth?: number; skip?: readonly string[] } = {}): Promise<{ path: string; at: number }[]> {
  const out: { path: string; at: number }[] = []
  const skipAbs = new Set([...SKIP_REL.map((r) => path.join(root, r)), ...(o.skip ?? [])].map(fold))
  let budget = o.maxEntries ?? SCAN_MAX_ENTRIES
  let level = [root]
  for (let depth = 0; depth <= (o.maxDepth ?? SCAN_MAX_DEPTH) && level.length && budget > 0; depth++) {
    const next: string[] = []
    for (const dir of level) {
      const entries = await listFolder(dir)
      for (const e of entries) {
        if (budget <= 0) break
        if (--budget % 512 === 0) await new Promise<void>(resolve => setImmediate(resolve))
        if (e.isDirectory()) {
          const full = path.join(dir, e.name)
          if (!SKIP_NAMES.has(e.name) && !skipAbs.has(fold(full))) next.push(full)
        } else if (e.isFile() && isModelFile(e.name)) {
          const full = path.join(dir, e.name)
          const at = (await statOf(full))?.mtimeMs ?? 0
          if (at >= since - SLACK_MS && at <= until + SLACK_MS) out.push({ path: full, at })
        }
      }
      if (budget <= 0) break
    }
    level = next
  }
  return out.sort((a, b) => b.at - a.at)
}

// The model files a final report names that are there: "models/car.glb", "C:\…\car.fbx", `out/a b.obj` in quotes.
export async function declaredModels(text: string | undefined, roots: readonly string[]): Promise<string[]> {
  if (!text) return []
  const out = new Set<string>()
  const re = /(?:`([^`\n]+?\.(?:glb|gltf|fbx|obj|stl|ply))`|"([^"\n]+?\.(?:glb|gltf|fbx|obj|stl|ply))"|((?:[a-zA-Z]:)?[\\/]?(?:[\w.\-()~+@]+[\\/])*[\w.\-()~+@]+\.(?:glb|gltf|fbx|obj|stl|ply)))(?![\w])/gi
  for (const m of text.slice(0, 20_000).matchAll(re)) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? '').trim()
    if (!raw || raw.includes('..')) continue
    for (const root of roots) {
      const abs = path.isAbsolute(raw) ? raw : path.resolve(root, raw)
      if (roots.some((r) => inside(r, abs)) && (await statOf(abs))?.isFile()) {
        out.add(abs)
        break
      }
    }
  }
  return [...out]
}

// The code-built Evani.dev items whose source a job changed: the crate folder above each changed .rs or Cargo.toml file that
// has register and FEATURE (finishedModelsCore.ts recipeCrateAt decides for sure).
export async function changedCrates(files: readonly string[], roots: readonly string[]): Promise<string[]> {
  const out = new Set<string>()
  for (const f of files) {
    if (!/\.(rs|toml)$/i.test(f)) continue
    let dir = path.dirname(f)
    for (let i = 0; i < 5 && roots.some((r) => inside(r, dir)); i++) {
      if ((await statOf(path.join(dir, 'Cargo.toml')))?.isFile()) {
        const lib = await fs.promises.readFile(path.join(dir, 'src', 'lib.rs'), 'utf8').catch(() => '')
        if (/pub\s+fn\s+register\s*\(/.test(lib) && /pub\s+const\s+FEATURE\s*:/.test(lib)) out.add(dir)
        break
      }
      const up = path.dirname(dir)
      if (up === dir) break
      dir = up
    }
  }
  return [...out]
}

export interface JobModelsInput {
  projectRoot: string
  chain: readonly JobRun[] // every worker of the job, oldest first (its head last)
  others: readonly JobRun[] // every other run in the project
  now: number
  scan?: boolean // the look through its folders (default on)
}

// What the job made: its model files (absolute) and the code-built items it changed. Empty for an image-only job.
export async function jobModels(i: JobModelsInput): Promise<{ models: string[]; crates: string[]; root: string }> {
  const head = i.chain[i.chain.length - 1]
  let copy: string | undefined
  for (const r of [...i.chain].reverse()) {
    if (r.copy?.folder && (await statOf(r.copy.folder))?.isDirectory()) {
      copy = r.copy.folder
      break
    }
  }
  const roots = [i.projectRoot, ...(copy && !inside(i.projectRoot, copy) ? [copy] : [])]
  const ownCopy = copy && inside(i.projectRoot, copy) ? copy : null
  const since = Math.min(...i.chain.map((r) => r.startedAt))
  const until = head.endedAt ?? i.now
  const ownIds = new Set(i.chain.map((r) => r.id))
  const written = i.chain.flatMap((r) => r.files ?? [])
  const models = new Map<string, string>()
  const add = async (abs: string) => {
    if (!isModelFile(abs) || COLUMN_PLACE.test(abs) || models.has(fold(abs)) || !(await statOf(abs))?.isFile()) return
    models.set(fold(abs), abs)
  }
  for (const f of written) if (isModelFile(f)) await add(path.isAbsolute(f) ? f : path.resolve(i.projectRoot, f))
  for (const f of await declaredModels(head.summary, [...roots, ...(ownCopy ? [ownCopy] : [])])) await add(f)
  if (i.scan !== false) {
    // Another job at work now (its turn running, or paused mid-work) that started before a file was written could have made
    // it: that file waits for that job's own end, so nothing is shown mid-work. A tab's helper between rounds isn't at work.
    const live = i.others.filter((r) => !ownIds.has(r.id) && !r.archived && (!r.endedAt || r.paused))
    // A file another job's own steps wrote while this one ran is that job's (even when it finished a moment after this
    // one, before this look): its own end shows it, under its own name.
    const theirs = new Set(i.others.filter((r) => !ownIds.has(r.id) && (!r.endedAt || r.endedAt >= since - SLACK_MS)).flatMap((r) => (r.files ?? []).map(fold)))
    const otherCopies = i.others.flatMap((r) => (r.copy?.folder && !ownIds.has(r.id) ? [r.copy.folder] : []))
    const looks = [...roots, ...(ownCopy ? [ownCopy] : [])]
    for (const root of looks)
      for (const f of await scanModels(root, since, until, { skip: otherCopies })) {
        if (theirs.has(fold(f.path))) continue
        if (live.some((r) => r.startedAt <= f.at + SLACK_MS)) continue
        await add(f.path)
      }
  }
  const crates = await changedCrates(written.map((f) => (path.isAbsolute(f) ? f : path.resolve(i.projectRoot, f))).filter((f) => !COLUMN_PLACE.test(f)), roots)
  return { models: [...models.values()], crates, root: copy && !inside(i.projectRoot, copy) ? copy : i.projectRoot }
}

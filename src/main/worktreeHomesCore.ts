// Where a file a helper changed in its own git worktree lives once that worktree is gone (2026-11-14, "QQloop review call
// hangs silently"). Helpers work in their own worktree, merge into the project's main branch and remove the worktree
// (MERGE-01). Their changed files stay recorded at the worktree's paths, and a path outside the project folder was only
// accepted while its worktree still existed: after the removal every file lost its fingerprint, the request's shared
// review could neither be judged fresh nor started ("Parent QQ is stale." then "Actual source and artifact revisions are
// required."), for every request whose helper tidied up as it should.
//
// This keeps, per project, the worktrees git listed for it (workFolders.ts worktreesOf), so a file under one that is gone
// now maps to the same relative path in the project folder: its merged copy. Only a folder Evani.App itself saw git list as
// this project's worktree counts, or (for a worktree removed before this was kept) a removed folder directly inside the
// project's own dev work folder (scripts/devWork.mjs, where helpers' worktrees go). Never an arbitrary path: the copy read
// is always inside the project folder, and gets the project folder's own scope and permission checks.
//
// Kept between starts (userData/worktree-homes.json, written by promptStageFiles.ts), each worktree for HOMES_KEEP_MS after
// git last listed it. Electron-free: tests/worktreeHomes.test.mjs.

import fs from 'node:fs'
import path from 'node:path'
import { devWorkRoot } from '../../scripts/devWork.mjs'

export const HOMES_KEEP_MS = 60 * 24 * 3600_000
export const HOMES_PER_PROJECT = 300
// A worktree git still lists is noted again at most this often (each note is a save).
export const HOMES_RESEEN_MS = 24 * 3600_000
export const HOMES_SAVE_MS = 5000

export interface SavedHomes {
  version: 1
  projects: Record<string, { root: string; seen: number }[]>
}
export interface HomesStore {
  load(): unknown
  save(data: SavedHomes): void
}
export interface WorktreeHome {
  root: string // the worktree folder that held it
  home: string // the same relative path in the project folder (its merged copy)
  recorded: string // the file under the root as git spelled the root (what the run recorded, in one spelling)
  live: boolean // its worktree is still there (then the file is read where it is, not at `home`)
}

const win = process.platform === 'win32'
const fold = (p: string) => (win ? p.toLowerCase() : p)
const norm = (p: string) => fold(path.resolve(p))
const relIn = (root: string, file: string): string | undefined => {
  const rel = path.relative(path.resolve(root), path.resolve(file))
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : undefined
}

export function createWorktreeHomes(o: {
  store?: HomesStore
  now?: () => number
  exists?: (p: string) => boolean
  real?: (p: string) => string
  devRoot?: (projectPath: string) => string | undefined
  schedule?: (fn: () => void, ms: number) => void
} = {}) {
  const now = o.now ?? Date.now
  const exists = o.exists ?? ((p: string) => fs.existsSync(p))
  const real = o.real ?? ((p: string) => fs.realpathSync(p))
  const devRoot = o.devRoot ?? ((p: string) => { try { return devWorkRoot(p) } catch { return undefined } })
  const schedule = o.schedule ?? ((fn: () => void, ms: number) => { setTimeout(fn, ms).unref?.() })
  let store = o.store
  let loaded = false
  let saveDue = false
  let version = 0 // bumps whenever the remembered worktrees change, so a caller's kept answers can tell they are out of date
  const projects = new Map<string, Map<string, { root: string; seen: number }>>()
  // A project's dev work folder, worked out once (devWorkRoot hashes the path on each call; the sent-message list asks
  // homeOf once per edit-journal entry, up to 3,000 per view).
  const devRoots = new Map<string, string | undefined>()
  const devRootOf = (projectPath: string): string | undefined => {
    if (!devRoots.has(projectPath)) devRoots.set(projectPath, devRoot(projectPath))
    return devRoots.get(projectPath)
  }

  function prune(list: Map<string, { root: string; seen: number }>): void {
    const cut = now() - HOMES_KEEP_MS
    for (const [k, v] of list) if (v.seen < cut) list.delete(k)
    if (list.size > HOMES_PER_PROJECT) {
      const keep = [...list.entries()].sort((a, b) => b[1].seen - a[1].seen).slice(0, HOMES_PER_PROJECT)
      list.clear()
      for (const [k, v] of keep) list.set(k, v)
    }
  }
  function load(): void {
    if (loaded || !store) return
    loaded = true
    let saved: any
    try { saved = store.load() } catch { saved = undefined }
    if (saved?.version !== 1 || !saved.projects || typeof saved.projects !== 'object') return
    for (const [key, roots] of Object.entries(saved.projects as Record<string, unknown>)) {
      if (!Array.isArray(roots)) continue
      const list = projects.get(key) ?? new Map()
      for (const r of roots) {
        if (!r || typeof r.root !== 'string' || !path.isAbsolute(r.root) || typeof r.seen !== 'number') continue
        const had = list.get(norm(r.root))
        if (!had || had.seen < r.seen) list.set(norm(r.root), { root: r.root, seen: r.seen })
      }
      prune(list)
      if (list.size) projects.set(key, list)
    }
  }
  function saveSoon(): void {
    if (!store || saveDue) return
    saveDue = true
    schedule(() => {
      saveDue = false
      if (!store) return
      const data: SavedHomes = { version: 1, projects: {} }
      for (const [key, list] of projects) if (list.size) data.projects[key] = [...list.values()]
      try { store.save(data) } catch { /* noted again next time */ }
    }, HOMES_SAVE_MS)
  }

  return {
    // Where they are kept between starts (promptStageFiles.ts). What was noted before is kept too.
    get version(): number { return version },
    useStore(s: HomesStore): void {
      version++
      const before = [...projects.entries()]
      store = s
      loaded = false
      projects.clear()
      load()
      for (const [key, list] of before) {
        const into = projects.get(key) ?? new Map()
        for (const [k, v] of list) { const had = into.get(k); if (!had || had.seen < v.seen) into.set(k, v) }
        projects.set(key, into)
      }
      if (before.length) saveSoon()
    },
    // The project's worktrees as git lists them now (workFolders.ts worktreesOf).
    seen(projectPath: string, roots: readonly string[]): void {
      load()
      const key = norm(projectPath)
      const list = projects.get(key) ?? new Map<string, { root: string; seen: number }>()
      let changed = false
      const at = now()
      for (const listed of roots) {
        if (!listed || !path.isAbsolute(listed) || norm(listed) === key) continue
        let root = path.resolve(listed)
        try { root = real(root) } catch { /* already gone: kept as git named it */ }
        const k = norm(root)
        const had = list.get(k)
        if (!had || at - had.seen >= HOMES_RESEEN_MS) { list.set(k, { root: had?.root ?? root, seen: at }); changed = true }
      }
      if (!changed) return
      version++
      prune(list)
      projects.set(key, list)
      saveSoon()
    },
    // A file outside the project folder in one of its worktrees (`live`: the ones there now, as real paths), or in one
    // Evani.App saw git list for it before, or (removed before that was kept) directly inside the project's dev work
    // folder. Undefined for any other path: it belongs to no worktree of this project.
    homeOf(projectPath: string, file: string, live: readonly string[] = []): WorktreeHome | undefined {
      if (!file || !path.isAbsolute(file) || relIn(projectPath, file) !== undefined) return undefined
      load()
      const liveRoots = new Map<string, string>()
      for (const root of live) { const key = norm(root); if (!liveRoots.has(key)) liveRoots.set(key, root) }
      const known = projects.get(norm(projectPath))
      // Look up the file's ancestors, deepest first. Scanning every remembered worktree for
      // every journal file made history views spend seconds normalising unrelated paths.
      let hit: { root: string; live: boolean; rel: string } | undefined
      for (let parent = path.dirname(path.resolve(file));;) {
        const key = fold(parent)
        const active = liveRoots.get(key), remembered = known?.get(key)
        const root = active ?? remembered?.root
        const rel = root ? relIn(root, file) : undefined
        if (root && rel) { hit = { root, live: active !== undefined, rel }; break }
        const next = path.dirname(parent)
        if (next === parent) break
        parent = next
      }
      // Removed before the worktrees were kept: <dev work folder>/<name>/<file>, only when <name> is gone (its build and
      // test folders, which stay, are never taken for a worktree).
      const dev = devRootOf(projectPath)
      const inDev = dev ? relIn(dev, file) : undefined
      if (dev && inDev) {
        const first = inDev.split(/[\\/]/)[0]
        const root = path.join(dev, first)
        if (first && first !== inDev && !liveRoots.has(norm(root)) && (!hit || root.length > hit.root.length) && !exists(root)) {
          const rel = relIn(root, file)
          if (rel) hit = { root, live: false, rel }
        }
      }
      if (!hit) return undefined
      return { root: hit.root, home: path.join(path.resolve(projectPath), hit.rel), recorded: path.join(hit.root, hit.rel), live: hit.live }
    },
    // Tests.
    forget(): void { version++; projects.clear(); loaded = false }
  }
}
export type WorktreeHomes = ReturnType<typeof createWorktreeHomes>

// A visual review's listed pictures and visual-review.json files (qqReviewer.ts collectPacket), from a helper whose worktree
// was removed after its merge: each that isn't there is looked for as its copy in the project folder, and the folder
// relative names are read from (its worktree) becomes the project folder. Pictures under .evani are ignored by git, so they
// are seldom merged: one that is in neither place is named with where it was (`gone`, by full path), for plain words.
export function mergedSources(homes: Pick<WorktreeHomes, 'homeOf'>, projectPath: string, sources: readonly string[], root: string,
  exists: (p: string) => boolean = (p) => fs.existsSync(p)): { sources: string[]; root: string; gone: Map<string, string> } {
  const gone = new Map<string, string>()
  const base = exists(root) ? root : projectPath
  const out = sources.map((s) => {
    const file = path.isAbsolute(s) ? path.normalize(s) : path.resolve(root, s)
    if (exists(file)) return file
    const h = homes.homeOf(projectPath, file)
    // Only a worktree that is gone: a picture missing from a worktree still there is that worktree's to take again.
    if (!h || exists(path.join(h.root, '.git'))) return file
    if (exists(h.home)) return h.home
    gone.set(fold(file), h.root)
    return file
  })
  return { sources: out, root: base, gone }
}

/** Plain words for a listed file that was in a removed worktree and isn't in the project folder. */
export const goneFromWorktreeText = (file: string, root: string): string =>
  `the file ${path.basename(file)} listed under captures was saved in a helper's own worktree (${root}), which was removed after its work merged, and it isn't in the project folder (git doesn't keep pictures under .evani): take the pictures again in the project folder`

/** The same file in `gone` (mergedSources), if it is one. */
export const goneRoot = (gone: ReadonlyMap<string, string>, file: string): string | undefined => gone.get(fold(path.normalize(file)))

// The app's one record (promptStageFiles.ts gives it its store; workFolders.ts notes what git lists).
export const worktreeHomes = createWorktreeHomes()

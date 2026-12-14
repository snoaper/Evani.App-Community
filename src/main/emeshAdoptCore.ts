// An E.Mesh already on this PC, used on the owner's Install or Start click without a trip to Settings (the Evani Bible's
// TOOL-47; the owner, 2026-12-08: "Use the existing folder automatically ... it's one install for the whole of the
// application"). A folder found by its name is attacker-influenced (any project, clone or synced folder can hold an
// "emesh.cmd"), so it is used only when it proves to be the owner's own E.Mesh checkout; otherwise it stays a suggestion in
// Settings › Tabs › E.Mesh, as before. The proof, all of it, read from disk as data (nothing in the folder is run, git
// included):
//
//   1. it is one of Evani.App's own registered projects (the owner added it; never a page's, file's or agent's word), named
//      like E.Mesh's folder (EVANI.Mesh), and exactly one such project proves: two are a question only the owner answers;
//   2. it is that project's own folder, not a folder inside another project, and not a Collaborate shared project;
//   3. its place: a real folder on a local drive reached through no link or junction (emeshFolderProblem), not Evani.App's
//      own folders, not a temporary, downloads, synced, shared or recycled folder (riskyPlaceProblem);
//   4. it holds E.Mesh's own files as plain files (emesh.cmd, the launcher, setup, the tab, whose manifest says "emesh");
//   5. it is a git checkout of E.Mesh's own repository: a real .git folder (not a file pointing elsewhere, not a link) whose
//      remote "origin" is the repository pinned at build time (src/shared/emeshSourcePin.ts EMESH_SOURCE_REPO).
//
// Electron-free: tests/emeshService.test.mjs runs it on folders it makes.

import fs from 'node:fs'
import path from 'node:path'
import { EMESH_REQUIRED_FILES, insideAnother, originOf, riskyPlaceProblem, sameSource } from '../shared/emeshSource'
import { evaniOwnedProblem, looksLikeEmeshProject } from '../shared/emeshService'
import { emeshFolderProblem } from './emeshServiceCore'

export interface AdoptProject {
  id?: string
  path: string
}

export interface AdoptDeps {
  projects: readonly AdoptProject[] // Evani.App's own project list
  env: Record<string, string | undefined> // LOCALAPPDATA, APPDATA, TEMP, USERPROFILE, OneDrive… (Evani.App's own)
  repo: string // EMESH_SOURCE_REPO
  platform?: NodeJS.Platform
  shared?: (projectId: string) => boolean // a Collaborate shared project
  // Real paths (createRealPaths().lookup in the app: off the main thread, time-limited, cached). Left out: the disk on the spot.
  real?: RealPathLookup
}

const SMALL = 64 * 1024

/**
 * A folder's real, long path (short 8.3 names and letter case as the disk has them; links resolved), as a lookup answers it:
 *   real:    resolved;
 *   missing: the disk said it isn't there (or can't be read): its written path stands for it;
 *   slow:    no answer within REAL_PATH_TIMEOUT_MS (a network drive that is away): treated as possibly any folder, so nothing
 *            is used by itself while it doesn't answer.
 * undefined: not asked yet (the lookup asks in the background).
 */
export type RealPath = { state: 'real'; real: string } | { state: 'missing' } | { state: 'slow' }
export type RealPathLookup = (p: string) => RealPath | undefined

export const REAL_PATH_TIMEOUT_MS = 2000 // one folder's answer, at most
export const REAL_PATH_FRESH_MS = 60_000 // a real or missing answer is used this long, then asked again
export const REAL_PATH_RETRY_MS = 5 * 60_000 // a folder that didn't answer in time is asked again after this
export const REAL_PATH_ASKING_MAX = 2 // folders asked at once (never all of Node's file threads)

/**
 * Real paths of the projects' folders, looked up off the main thread (fs.promises.realpath, Node's file threads), each with a
 * time limit, and cached (the second review's minor note: a slow network drive among the projects must never freeze the app
 * while it looks for an E.Mesh folder). `lookup` never touches the disk itself: it answers from what is known and asks again
 * in the background; `changed` runs when an answer changes. A folder still asking after its time limit stays asked once (its
 * earlier ask is never repeated while it is still out).
 */
export function createRealPaths(o: { realpath?: (p: string) => Promise<string>; now?: () => number; timeoutMs?: number; changed?: () => void } = {}) {
  const realpath = o.realpath ?? ((p: string) => fs.promises.realpath(p))
  const now = o.now ?? (() => Date.now())
  const timeoutMs = o.timeoutMs ?? REAL_PATH_TIMEOUT_MS
  const known = new Map<string, { at: number; r: RealPath }>()
  const out = new Set<string>() // asked, the disk hasn't answered yet (even past the time limit)
  const queue: string[] = []
  let asking = 0
  const settledWaiters: Array<() => void> = []
  const keyOf = (p: string) => p.replace(/[\\/]+$/, '').toLowerCase()
  const same = (a: RealPath | undefined, b: RealPath) => !!a && a.state === b.state && (a.state !== 'real' || a.real === (b as { real: string }).real)
  const settle = () => {
    if (asking === 0 && queue.length === 0) for (const w of settledWaiters.splice(0)) w()
  }
  const set = (key: string, r: RealPath) => {
    const before = known.get(key)?.r
    known.set(key, { at: now(), r })
    if (!same(before, r))
      try {
        o.changed?.()
      } catch {
        // only a nudge
      }
  }
  const next = () => {
    while (asking < REAL_PATH_ASKING_MAX && queue.length) {
      const p = queue.shift() as string
      const key = keyOf(p)
      asking++
      let done = false
      const timer = setTimeout(() => {
        if (done) return
        done = true
        asking--
        set(key, { state: 'slow' })
        next()
        settle()
      }, timeoutMs)
      ;(timer as { unref?: () => void }).unref?.()
      Promise.resolve()
        .then(() => realpath(p))
        .then(
          (real): RealPath => (typeof real === 'string' && real ? { state: 'real', real } : { state: 'missing' }),
          (): RealPath => ({ state: 'missing' })
        )
        .then((r) => {
          out.delete(key)
          if (done) {
            // Answered after its time limit: kept for next time, but it stays counted as slow until asked again.
            return
          }
          done = true
          clearTimeout(timer)
          asking--
          set(key, r)
          next()
          settle()
        })
    }
  }
  function lookup(p: string): RealPath | undefined {
    if (typeof p !== 'string' || !p.trim()) return { state: 'missing' }
    const key = keyOf(p)
    const k = known.get(key)
    const stale = !k || now() - k.at > (k.r.state === 'slow' ? REAL_PATH_RETRY_MS : REAL_PATH_FRESH_MS)
    if (stale && !out.has(key)) {
      out.add(key)
      queue.push(p)
      next()
    }
    return k?.r
  }
  /** Tests: resolves once every folder asked so far has answered or run out of time. */
  function settled(): Promise<void> {
    return new Promise((resolve) => {
      settledWaiters.push(resolve)
      settle()
    })
  }
  return { lookup, settled }
}

// The sync lookup (tests and callers that give none): the disk, on the spot.
const syncLookup: RealPathLookup = (p) => {
  try {
    return typeof p === 'string' && p.trim() ? { state: 'real', real: fs.realpathSync.native(p) } : { state: 'missing' }
  } catch {
    return { state: 'missing' }
  }
}

// A plain file (not a link), at most `max` bytes: its text, or null.
function plainText(file: string, max = SMALL): string | null {
  try {
    const st = fs.lstatSync(file)
    if (st.isSymbolicLink() || !st.isFile() || st.size > max) return null
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

/** Why `dir` (one of the registered projects) isn't proven to be E.Mesh's own checkout (null: it is). Plain words. */
export function adoptProblem(project: AdoptProject, d: AdoptDeps): string | null {
  const dir = project.path
  const platform = d.platform ?? process.platform
  if (!looksLikeEmeshProject(path.win32.basename(dir.replace(/[\\/]+$/, '')))) return 'its name isn’t E.Mesh’s'
  if (d.shared && project.id && d.shared(project.id)) return 'it is shared through Collaborate'
  // Nothing on the disk is touched until every project's real path is known from the lookup (asked off the main thread, each
  // with a time limit): the folder itself must be a real folder on a drive of this PC, and a project folder that hasn't
  // answered could be any folder, so nothing is used by itself while one doesn't (the second review's minor note).
  const real = d.real ?? syncLookup
  const paths = d.projects.map((p) => p.path).filter((p) => typeof p === 'string' && !!p.trim())
  // Every folder is asked at once (a lookup asks the unknown ones in the background), then the answers are read.
  const own = real(dir)
  const answers = paths.map((p) => real(p))
  if (!own) return 'Evani.App is still looking at your project folders'
  if (own.state === 'slow') return 'its drive didn’t answer in time'
  if (own.state !== 'real') return 'it isn’t there'
  if (!/^[A-Za-z]:[\\/]/.test(own.real)) return 'it isn’t on a drive of this PC'
  const reals: string[] = []
  for (const [i, p] of paths.entries()) {
    const r = answers[i]
    if (!r) return 'Evani.App is still looking at your project folders'
    if (r.state === 'slow') return 'one of your project folders didn’t answer in time, so Evani.App can’t tell whether this one is inside it'
    reals.push(r.state === 'real' ? r.real : p)
  }
  // Compared as written and as real paths: a project registered by its short (8.3) name or another spelling of the same
  // folder can't hide the nesting (the review's M4).
  if (insideAnother(dir, paths) || insideAnother(own.real, reals)) return 'it is inside another project'
  const owned = evaniOwnedProblem(dir, [d.env.LOCALAPPDATA, d.env.APPDATA])
  if (owned) return 'it is inside Evani.App’s own folders'
  const risky = riskyPlaceProblem(dir, d.env)
  if (risky) return risky
  const f = emeshFolderProblem(dir, platform)
  if (f.problem) return f.problem
  for (const rel of EMESH_REQUIRED_FILES) {
    const file = path.join(dir, ...rel.split('/'))
    try {
      const st = fs.lstatSync(file)
      if (st.isSymbolicLink() || !st.isFile()) return `E.Mesh’s ${rel} isn’t a plain file`
    } catch {
      return `E.Mesh’s ${rel} is missing`
    }
  }
  let manifest: { id?: unknown } | null = null
  try {
    manifest = JSON.parse((plainText(path.join(dir, 'tab', 'manifest.json')) ?? '').replace(/^﻿/, '')) as { id?: unknown }
  } catch {
    manifest = null
  }
  if (!manifest || manifest.id !== 'emesh') return 'its tab isn’t E.Mesh’s'
  const git = path.join(dir, '.git')
  try {
    const st = fs.lstatSync(git)
    if (st.isSymbolicLink() || !st.isDirectory()) return 'it isn’t a git checkout of its own (its .git isn’t a folder)'
  } catch {
    return 'it isn’t a git checkout'
  }
  const origin = originOf(plainText(path.join(git, 'config')))
  if (!origin) return 'its git checkout has no single origin'
  if (!sameSource(origin, d.repo)) return 'its git checkout comes from another repository'
  return null
}

/**
 * The E.Mesh folder Install or Start may use on the owner's click: the one registered project that proves to be E.Mesh's own
 * checkout (adoptProblem). Null when none does, or more than one does.
 */
export function adoptableFolder(d: AdoptDeps): { dir: string; name: string } | null {
  const proven = d.projects.filter((p) => typeof p?.path === 'string' && !!p.path.trim() && adoptProblem(p, d) === null)
  // One folder registered twice (two spellings of it) is still one (a proven folder's real path is known: adoptProblem).
  const real = d.real ?? syncLookup
  const realOf = (p: string): string => {
    const r = real(p)
    return r?.state === 'real' ? r.real : p
  }
  const dirs = [...new Map(proven.map((p) => [realOf(p.path).replace(/[\\/]+$/, '').toLowerCase(), p.path.replace(/[\\/]+$/, '')])).values()]
  if (dirs.length !== 1) return null
  return { dir: dirs[0], name: path.win32.basename(dirs[0]) }
}

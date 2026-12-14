// Which changes in a project folder are worth telling the window about (.gitignore rules, hidden folders, depth),
// and the batching of a watch's changes. Electron-free: src/main/files.ts uses it on the main thread (listing a
// folder, the chokidar fallback), and src/main/filesWatchWorker.ts uses it on a thread of its own for the system's
// whole-tree watch (10 Dec 2026: a helper's build or install inside the open project sends the watch thousands of
// changes at once, and sorting them one by one on the main thread stalled it for up to 3 s, freezing the window).

import fs from 'node:fs'
import path from 'node:path'
import ignore, { type Ignore } from 'ignore'

const ALWAYS_HIDDEN = new Set(['.git', 'node_modules'])
export const WATCH_DEPTH = 20 // folder levels below the project the watcher goes into

export function toPosix(p: string): string {
  return p.split(path.sep).join('/')
}

// ---- .gitignore handling ----

const ignoreCache = new Map<string, { mtimeMs: number; rules: Ignore }>()
// Each folder's .gitignore is looked at (stat) at most once every 2 seconds:
// the watcher's first walk asks about every path, and would otherwise check
// the same files over and over. A changed .gitignore applies within 2 seconds.
const RECHECK_MS = 2000
const MAX_CHECKED = 20_000
const checked = new Map<string, { at: number; rules: Ignore | null }>()

function rulesFor(gitignoreFile: string): Ignore | null {
  const now = Date.now()
  const recent = checked.get(gitignoreFile)
  if (recent && now - recent.at < RECHECK_MS) return recent.rules
  if (checked.size >= MAX_CHECKED) checked.clear()
  const rules = readRules(gitignoreFile)
  checked.set(gitignoreFile, { at: now, rules })
  return rules
}

function readRules(gitignoreFile: string): Ignore | null {
  let stat: fs.Stats
  try {
    stat = fs.statSync(gitignoreFile)
  } catch {
    return null
  }
  const cached = ignoreCache.get(gitignoreFile)
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.rules
  let rules: Ignore
  try {
    rules = ignore().add(fs.readFileSync(gitignoreFile, 'utf8'))
  } catch {
    return null
  }
  ignoreCache.set(gitignoreFile, { mtimeMs: stat.mtimeMs, rules })
  return rules
}

// True if `rel` is hidden: node_modules, .git, or matched by a .gitignore in
// the project root or any folder above `rel`.
export function isIgnored(root: string, rel: string, isDir: boolean): boolean {
  const parts = rel.split('/')
  if (parts.some((p) => ALWAYS_HIDDEN.has(p))) return true

  for (let depth = 0; depth < parts.length; depth++) {
    const dir = parts.slice(0, depth).join('/')
    const rules = rulesFor(path.join(root, dir, '.gitignore'))
    if (!rules) continue
    const relToRules = parts.slice(depth).join('/') + (isDir ? '/' : '')
    if (rules.ignores(relToRules)) return true
  }
  return false
}

// Is a change at `rel` (a path inside the project, with /) worth telling the UI about?
// Inside .git only what changes on commit, stage or branch switch; nothing nested
// deeper than WATCH_DEPTH; nothing hidden (node_modules, .git, .gitignored).
// `isDir` is undefined when it isn't known (a change reported by the system).
export function watchesPath(root: string, rel: string, isDir?: boolean): boolean {
  if (!rel || rel === '.git') return false
  if (rel.startsWith('.git/')) return rel === '.git/index' || rel === '.git/HEAD' || rel.startsWith('.git/refs')
  const parts = rel.split('/')
  if (parts.length > WATCH_DEPTH + 1) return false
  if (isDir !== undefined) return !isIgnored(root, rel, isDir)
  // Folder by folder from the top, so a busy hidden folder is turned away at its
  // name (and the rules' own cache holds folder names, not every file seen in it).
  for (let i = 1; i < parts.length; i++) if (isIgnored(root, parts.slice(0, i).join('/'), true)) return false
  if (isIgnored(root, rel, false)) return false
  // Hidden only as a folder (a "/work/" rule): look whether it is one. Rare, so a stat is fine.
  if (!isIgnored(root, rel, true)) return true
  try {
    return !fs.statSync(path.join(root, rel)).isDirectory()
  } catch {
    return false // gone again: it was most likely the hidden folder
  }
}

// ---- Batching a watch's changes ----

// The system names the same file many times in a burst (each write, rename and attribute change). A batch keeps each
// path once and is sent every `everyMs`; past `max` different paths the rest of the burst is dropped and the batch
// says so (`overflow`), so a runaway build can never build up an unbounded list.
export interface WatchBatch {
  paths: string[]
  overflow: boolean
}

export function createBatcher(o: { everyMs: number; max: number; send: (b: WatchBatch) => void; setTimer?: (fn: () => void, ms: number) => unknown; clearTimer?: (t: unknown) => void }) {
  const setTimer = o.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const clearTimer = o.clearTimer ?? ((t: unknown) => clearTimeout(t as ReturnType<typeof setTimeout>))
  let pending = new Set<string>()
  let overflow = false
  let timer: unknown = null
  const flush = (): void => {
    timer = null
    if (!pending.size && !overflow) return
    const b = { paths: [...pending], overflow }
    pending = new Set()
    overflow = false
    o.send(b)
  }
  return {
    add(rel: string): void {
      if (pending.size >= o.max && !pending.has(rel)) overflow = true
      else pending.add(rel)
      if (timer === null) timer = setTimer(flush, o.everyMs)
    },
    flush,
    close(): void {
      if (timer !== null) clearTimer(timer)
      timer = null
      pending = new Set()
    }
  }
}

// A whole-tree watch's change, as the system names it (with the system's separator), to a batch: kept only when the
// window would show it. Hidden ones are turned away at their first hidden folder, the rules being cached.
export function watchFilter(root: string): (filename: string | null | undefined) => string | null {
  return (filename) => {
    if (!filename) return null // the system's change list overflowed: nothing to name
    const rel = toPosix(String(filename))
    return watchesPath(root, rel) ? rel : null
  }
}

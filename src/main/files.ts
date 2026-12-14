// The project file tree, reading/saving files, and watching for changes on disk.

import fs from 'node:fs'
import path from 'node:path'
import chokidar, { type FSWatcher } from 'chokidar'
import { Worker } from 'node:worker_threads'
import { isIgnored, toPosix, watchesPath, watchFilter, WATCH_DEPTH } from './filesWatchCore'
import type { WebContents } from 'electron'
import type { FileContent, FileEntry } from '../shared/types'

const MAX_FILE_SIZE = 5 * 1024 * 1024

// Resolve a relative path inside the project, refusing anything outside it.
function resolveInside(root: string, rel: string): string {
  const base = path.resolve(root)
  const full = path.resolve(base, rel)
  if (full !== base && !full.startsWith(base + path.sep)) throw new Error('Path is outside the project')
  return full
}

// The rules (which changes are worth showing) live in filesWatchCore.ts, shared with the watch's own thread.
export { isIgnored, watchesPath } from './filesWatchCore'

// ---- Tree and file contents ----

// Read without blocking the app (a big folder's file dates are many stats).
export async function listDir(root: string, rel: string): Promise<FileEntry[]> {
  const dir = resolveInside(root, rel)
  const entries: FileEntry[] = []
  const stats: Promise<void>[] = []
  for (const dirent of await fs.promises.readdir(dir, { withFileTypes: true })) {
    const childRel = rel ? `${rel}/${dirent.name}` : dirent.name
    const isDir = dirent.isDirectory()
    if (isIgnored(root, childRel, isDir)) continue
    const entry: FileEntry = { name: dirent.name, path: childRel, isDir }
    if (!isDir) {
      // Its date and size, for the tree's right-hand column.
      stats.push(
        fs.promises.stat(path.join(dir, dirent.name)).then(
          (st) => {
            entry.mtimeMs = st.mtimeMs
            entry.size = st.size
          },
          () => {} // Gone already, or locked.
        )
      )
    }
    entries.push(entry)
  }
  await Promise.all(stats)
  // Folders first, then alphabetical.
  return entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name))
}

export function readFile(root: string, rel: string): FileContent {
  const full = resolveInside(root, rel)
  if (fs.statSync(full).size > MAX_FILE_SIZE) return { content: '', binary: false, tooLarge: true }
  const buffer = fs.readFileSync(full)
  if (buffer.subarray(0, 8000).includes(0)) return { content: '', binary: true, tooLarge: false }
  return { content: buffer.toString('utf8'), binary: false, tooLarge: false }
}

export function writeFile(root: string, rel: string, content: string): void {
  fs.writeFileSync(resolveInside(root, rel), content, 'utf8')
}

// ---- Watching ----

// One watch on the whole folder tree, where the system offers it (Windows and macOS):
// starting it costs the same for 100 files or 100 000. chokidar (elsewhere) puts a
// watch on every folder and file it walks, which on a big project (tens of thousands
// of files) blocked the main process for seconds on every switch into it.
const NATIVE_RECURSIVE = process.platform === 'win32' || process.platform === 'darwin'

// That watch runs on a thread of its own (10 Dec 2026, the owner's window froze while helpers worked: a build or
// install in the open project sent thousands of changes at once, each sorted on the main thread, up to 3 s in one go).
// Its file sits next to index.js (electron.vite.config.ts filesWatchWorker); loaded from source (tests) there is
// none, and the watch runs on the main thread as before. setWatchWorker: tests.
const WORKER_BATCH_MS = 150
const WORKER_BATCH_MAX = 20_000
const bundledWorker = (): string | null => {
  const f = typeof __dirname === 'string' ? path.join(__dirname, 'filesWatchWorker.js') : null
  return f && fs.existsSync(f) ? f : null
}
const watchWorker: { file: () => string | null; execArgv?: string[] } = { file: bundledWorker }
export function setWatchWorker(file: string | null, execArgv?: string[]): void {
  watchWorker.file = file === null ? bundledWorker : () => file
  watchWorker.execArgv = execArgv
}

interface Watching {
  close(): void
}

// One watch per window (WebContents): each window watches the project it shows, so the main window and a
// pop-out (src/main/popoutWindows.ts) on another project both stay live; a window's new watch replaces only
// its own. The record stays while a move pauses it, so a move ("Change path…", src/main/projectMove.ts) can
// stop and restart it.
interface Watched {
  ui: WebContents
  projectId: string
  root: string
  native: boolean
  watcher: Watching | null
}
const watches = new Map<WebContents, Watched>()

// Others that want each batch of changes too (fileActivity.ts: a commit or an
// edit means git's picture may have changed).
type ChangeListener = (projectId: string, paths: string[]) => void
const changeListeners: ChangeListener[] = []
export function onWatchedFilesChanged(listener: ChangeListener): void {
  changeListeners.push(listener)
}

// Two windows on the same project each get their batch; the listeners hear it once (from the first watch).
function firstWatchOf(projectId: string): Watched | null {
  for (const w of watches.values()) if (w.projectId === projectId && w.watcher) return w
  return null
}

// Watch one project folder (the one this window shows) and tell the window what changed,
// in batches, so Claude's edits show up live in the tree, editor and Git panel.
export function watchProject(ui: WebContents, projectId: string, root: string, native = NATIVE_RECURSIVE): void {
  closeWatch(watches.get(ui))
  const record: Watched = { ui, projectId, root, native, watcher: null }
  if (!watches.has(ui) && typeof (ui as { once?: unknown }).once === 'function') {
    // The window closed: its watch goes with it.
    ;(ui as unknown as { once(e: string, f: () => void): void }).once('destroyed', () => {
      closeWatch(watches.get(ui))
      watches.delete(ui)
    })
  }
  watches.set(ui, record)

  let pending = new Set<string>()
  let timer: NodeJS.Timeout | null = null
  let closed = false
  const flush = () => {
    timer = null
    if (closed) return
    const paths = [...pending]
    if (!ui.isDestroyed()) ui.send('files:changed', projectId, paths)
    pending = new Set()
    if (firstWatchOf(projectId) !== record) return
    for (const listener of changeListeners) {
      try {
        listener(projectId, paths)
      } catch {
        // A listener's problem mustn't stop the watching.
      }
    }
  }
  const changed = (rel: string) => {
    pending.add(rel)
    if (!timer) timer = setTimeout(flush, 200)
  }

  // The system's whole-tree watch on this (the main) thread: where the watch's own thread can't run.
  const inThread = (): Watching | null => {
    let fsw: fs.FSWatcher
    try {
      fsw = fs.watch(root, { recursive: true, persistent: false })
    } catch {
      return null // The folder is gone or can't be read: nothing to watch.
    }
    // The system reports every change below the folder, hidden ones too (a busy
    // .gitignored work folder): those are dropped here, quickly (the rules are cached).
    const keep = watchFilter(root)
    fsw.on('change', (_event, filename) => {
      const rel = keep(filename as string | null)
      if (rel) changed(rel)
    })
    fsw.on('error', () => {
      // The folder went away or can't be read any more: stop quietly.
    })
    return {
      close: () => {
        closed = true
        if (timer) clearTimeout(timer)
        fsw.close()
      }
    }
  }

  // On the watch's own thread (filesWatchWorker.ts): every change the system reports is sorted there, so a burst of
  // thousands (a helper's build or install in the project) never holds the main thread; here each path comes once.
  const onThread = (file: string): Watching | null => {
    let w: Worker
    try {
      w = new Worker(file, { workerData: { root, everyMs: WORKER_BATCH_MS, max: WORKER_BATCH_MAX }, ...(watchWorker.execArgv ? { execArgv: watchWorker.execArgv } : {}) })
    } catch (e) {
      console.warn(`[files] the watch's own thread didn't start (${(e as Error).message}): watching on the main thread`)
      return null
    }
    w.unref()
    let gone = false
    const takeOver = (why: string): void => {
      if (closed || gone) return
      gone = true
      void w.terminate().catch(() => {})
      console.warn(`[files] the watch's own thread stopped (${why}): watching on the main thread`)
      if (watches.get(ui) === record) record.watcher = inThread()
    }
    w.on('message', (m: { paths?: string[]; error?: string }) => {
      if (closed || gone) return
      if (m?.error) return takeOver(m.error)
      for (const rel of m?.paths ?? []) changed(rel)
    })
    w.on('error', (e) => takeOver(String((e as Error)?.message ?? e)))
    w.on('exit', (code) => takeOver(`ended (${code})`))
    return {
      close: () => {
        closed = true
        if (timer) clearTimeout(timer)
        try {
          w.postMessage('close')
        } catch {}
        void w.terminate().catch(() => {})
      }
    }
  }

  if (native) {
    const file = watchWorker.file()
    record.watcher = (file ? onThread(file) : null) ?? inThread()
    return
  }

  const cw: FSWatcher = chokidar.watch(root, {
    ignoreInitial: true,
    // Folders nested deeper than this aren't watched (a runaway or looping tree
    // mustn't keep the walk going forever); real projects stay well inside it.
    depth: WATCH_DEPTH,
    ignored: (fullPath, stats) => {
      const rel = toPosix(path.relative(root, fullPath))
      if (!rel || rel === '.git') return false // the root, and .git to reach its index, HEAD and refs
      return !watchesPath(root, rel, stats?.isDirectory() ?? false)
    }
  })
  cw.on('all', (_event, fullPath) => changed(toPosix(path.relative(root, fullPath))))
  cw.on('error', () => {
    // Folders we can't read are skipped.
  })
  record.watcher = {
    close: () => {
      closed = true
      if (timer) clearTimeout(timer)
      // chokidar 4 can throw while closing a watcher that is still starting up.
      // We're throwing it away anyway, so ignore that.
      try {
        cw.close().catch(() => {})
      } catch {
        // Ignore.
      }
    }
  }
}

function closeWatch(w: Watched | undefined): void {
  const old = w?.watcher
  if (w) w.watcher = null
  try {
    old?.close()
  } catch {
    // Ignore.
  }
}

// Stop watching: one window's watch, or (no window given: quitting, tests) every window's.
export function stopWatching(ui?: WebContents): void {
  if (ui) {
    closeWatch(watches.get(ui))
    watches.delete(ui)
    return
  }
  for (const w of watches.values()) closeWatch(w)
  watches.clear()
}

// "Change path…": the folder of the project being watched (null: no window watches it).
export function watchedRoot(projectId: string): string | null {
  return firstWatchOf(projectId)?.root ?? null
}

// Stop watching a project's folder while it moves, in every window (other projects' watching is left as it is).
export function pauseWatching(projectId: string): void {
  for (const w of watches.values()) if (w.projectId === projectId) closeWatch(w)
}

// Watch that project again, at `root` (its new folder, or the old one after a failed move), in every window on it.
export function rewatchProject(projectId: string, root: string): void {
  for (const w of [...watches.values()]) {
    if (w.projectId !== projectId) continue
    if (w.ui.isDestroyed()) {
      watches.delete(w.ui)
      continue
    }
    watchProject(w.ui, projectId, root, w.native)
  }
}

// Updates without a pause: when only Evani.App's window changed (rules:
// src/shared/updateKind.ts), "Update (no pause needed)" rebuilds and reloads
// just the window. Chats, agents, the queue and every Claude Code session keep
// running in this process the whole time. The steps, the checks and the
// rollback are in liveUpdateCore.ts; this file runs them for real: the
// commands, the hidden test start, the window reload and the notices.
//
//   - Builds go to <app folder>/.tmp-live-update/<id>/out (gitignored; inside
//     the app folder so the build and the test start find node_modules),
//     never to out/. Replaced files are kept in <userData>/update/live-backups.
//   - The test start is the updater's smoke test (--smoke-test: hidden, a
//     throwaway profile, Claude cut off), run on the temp build.
//   - Before the reload the window saves what's on screen (drafts, pictures
//     being attached, where each chat was scrolled to; reloadMemory.ts) and the
//     pages drawn over it (Browser, X, App Studio) are hidden; the window shows
//     them again as it comes back.
//   - The outcome goes to update/last-result.json (the "Updated …" notice, or
//     the failure banner with its report in update-reports/) and update.log.
//   - Restart & update can't start while this runs, and this can't start
//     during a pause or a full update.
//   - Not in the Rust app (shellSelfBuild.ts): there every update uses Restart & update.

import { app, ipcMain, type BrowserWindow } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { killTree as killTreeAsync, killTreeSync } from './killTree'
import { gitText } from './boundedRunCore'
import { MANIFEST_FILE, MODULES_FILE } from '../../scripts/buildFingerprint.mjs'
import type { BuildInfo } from '../shared/types'
import type { LiveUpdateState } from '../shared/updateKind'
import { findOnPath } from './claude'
import { headless } from './health'
import { pausedWhy } from './pauseFlags'
import { restartConfirm } from './restartConfirmCore'
import { adoptRunningBuild, checkUpdatePending, liveCheck, markNotLive, restoreRunningBuild, runningBuild } from './updatePending'
import { appendUpdateLog, fullUpdateRunning, runBeforeUpdate, updateReportsDir, updateUnavailable, writeUpdateResult } from './update'
import { liveReport, runLiveUpdate, tailText, type CommandOutcome, type LiveOutcome, type Source } from './liveUpdateCore'
import { lowerPriority } from './workPriority'
import { SHELL_NOT_LIVE, inShell } from './shellSelfBuild'

const READY_TIMEOUT_MS = 45_000 // the reloaded window must say it's ready within this
const SETTLE_MS = 2500 // and then show no errors for this long
const SAVE_TIMEOUT_MS = 3000 // for the window to save what's on screen
const KEEP_BACKUPS = 3

let win: BrowserWindow | null = null
let state: LiveUpdateState = { phase: 'idle' }
const children = new Set<ChildProcess>()
const beforeReload: (() => void)[] = []

const appDir = () => app.getAppPath()
const outDir = () => path.join(__dirname, '..')
const workRoot = () => path.join(appDir(), '.tmp-live-update')
const backupsRoot = () => path.join(app.getPath('userData'), 'update', 'live-backups')

export function setLiveUpdateUi(window: BrowserWindow): void {
  win = window
}

// Pages drawn over the window (Browser tab, X tab, App Studio's frames) hide
// just before the reload; the reloaded window places them again.
export function onBeforeWindowReload(fn: () => void): void {
  beforeReload.push(fn)
}

export const liveUpdateState = (): LiveUpdateState => state
export const liveUpdateRunning = (): boolean => state.phase === 'running'

// Test instances only: how the window update is going, read from outside (scripts/live-update-check.mjs).
if (headless) (globalThis as Record<string, unknown>).__vibedeckLiveUpdate = { state: () => state }

function emit(next: LiveUpdateState): void {
  state = next
  if (win && !win.isDestroyed()) win.webContents.send('update:liveState', state)
}

const log = (line: string) => appendUpdateLog(`[window update] ${line}`)

// ---- Commands ----

// The environment for the build and the test start (as the updater's).
function baseEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'VIBEDECK_HEALTH_FILE', 'NODE_ENV_ELECTRON_VITE', 'ELECTRON_CLI_ARGS']) delete env[key]
  return { ...env, ...extra }
}

// Node for the JS tools: from PATH, else Electron as Node.
function nodeTool(script: string, args: string[]): { file: string; args: string[]; env: NodeJS.ProcessEnv } {
  const node = findOnPath('node')
  return node ? { file: node, args: [script, ...args], env: baseEnv() } : { file: process.execPath, args: [script, ...args], env: baseEnv({ ELECTRON_RUN_AS_NODE: '1' }) }
}

// A tool from node_modules: the app folder's, or a folder above it (as Node finds packages).
function binScript(pkg: string, name: string): string {
  for (let dir = appDir(); ; dir = path.dirname(dir)) {
    const pkgDir = path.join(dir, 'node_modules', pkg)
    try {
      const json = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as { bin?: string | Record<string, string> }
      const bin = typeof json.bin === 'string' ? json.bin : json.bin?.[name]
      if (bin) return path.join(pkgDir, bin)
    } catch {
      // Not here.
    }
    if (path.dirname(dir) === dir) throw new Error(`${pkg} isn't installed`)
  }
}

// The whole tree, never waiting on taskkill for long (killTree.ts). `wait`:
// Evani.App is quitting, so it's done before going on (at most 3 s).
function killTree(child: ChildProcess, wait = false): void {
  if (!child.pid) return
  if (process.platform !== 'win32') child.kill('SIGKILL')
  else if (wait) killTreeSync(child.pid, { timeoutMs: 3000 })
  else void killTreeAsync(child.pid)
}

function runCommand(tool: { file: string; args: string[]; env: NodeJS.ProcessEnv }, timeoutMs: number): Promise<CommandOutcome & { code: number | null }> {
  return new Promise((resolve) => {
    const started = Date.now()
    let output = ''
    let timedOut = false
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString('utf8')).slice(-400_000)
    }
    let child: ChildProcess
    try {
      child = spawn(tool.file, tool.args, { cwd: appDir(), env: tool.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      lowerPriority(child) // a background build: the window you're using comes first
    } catch (e) {
      resolve({ ok: false, code: null, summary: `couldn't start (${(e as Error).message})`, output: '' })
      return
    }
    children.add(child)
    child.stdout?.on('data', keep)
    child.stderr?.on('data', keep)
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, timeoutMs)
    let settled = false
    const finish = (code: number | null, error?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      children.delete(child)
      const secs = ((Date.now() - started) / 1000).toFixed(1)
      const summary = error ? `couldn't start (${error})` : timedOut ? `timed out after ${Math.round(timeoutMs / 1000)}s` : `exit code ${code} in ${secs}s`
      resolve({ ok: !error && !timedOut && code === 0, code, summary, output: tailText(output) })
    }
    child.on('error', (e) => finish(null, e.message))
    child.on('close', (code) => finish(code))
  })
}

// Read-only git, off the main thread: 30 seconds at most each, '' on any failure.
// GIT_OPTIONAL_LOCKS=0: `git status` doesn't rewrite the index meanwhile.
function git(args: string[]): Promise<string> {
  return gitText(appDir(), args, { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, timeoutMs: 30_000, maxBytes: 16 * 1024 * 1024 }).then(
    (out) => out.trimEnd(),
    () => ''
  )
}

async function source(): Promise<Source> {
  const [commit, status, subject, shallow, counted] = await Promise.all([
    git(['rev-parse', 'HEAD']),
    git(['status', '--porcelain']),
    git(['log', '-1', '--format=%s']),
    git(['rev-parse', '--is-shallow-repository']),
    git(['rev-list', '--count', 'HEAD'])
  ])
  const lines = status.split('\n').filter(Boolean)
  const n = Number.parseInt(counted, 10)
  // The window's version label (src/shared/buildLabel.ts): the same facts as rust-shell/scripts/buildStamp.mjs.
  const count = commit && shallow.trim() !== 'true' && Number.isInteger(n) && n > 0 ? n : null
  const shipped = /^\?\? (src|resources|rust-shell|package(-lock)?\.json|electron\.vite\.config\.ts|tsconfig\.json)(\/|$)/
  const unsaved = lines.some((l) => !l.startsWith('?? ') || shipped.test(l))
  return { commit, short: commit.slice(0, 7), dirty: lines.length > 0, changedFiles: lines.length, subject, count, unsaved }
}

async function smoke(newOut: string): Promise<CommandOutcome> {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vibedeck-window-update-'))
  try {
    const r = await runCommand(
      { file: process.execPath, args: [path.join(newOut, 'main', 'index.js'), '--smoke-test', `--user-data-dir=${profile}`], env: baseEnv({ VIBEDECK_PROFILE: profile }) },
      90_000
    )
    let smokeLog = ''
    try {
      smokeLog = fs.readFileSync(path.join(profile, 'smoke.log'), 'utf8')
    } catch {
      // Only the console output, then.
    }
    const text = `${r.output}\n${smokeLog}`
    const passed = r.ok && text.includes('[smoke] PASS')
    const why = text.split('\n').find((l) => l.includes('[smoke] FAIL'))?.replace(/^.*\[smoke\] FAIL:\s*/, '')
    return { ok: passed, summary: passed ? r.summary : why || r.summary, output: tailText(smokeLog || r.output) }
  } finally {
    setTimeout(() => fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }, () => {}), 1000)
  }
}

// ---- The window ----

// Ask the window to save what's on screen (reloadMemory.ts); it answers at once.
function askWindowToSave(): Promise<void> {
  const w = win
  if (!w || w.isDestroyed()) return Promise.resolve()
  const wc = w.webContents
  return new Promise((resolve) => {
    const onSaved = (event: Electron.IpcMainEvent) => {
      if (event.sender === wc) done()
    }
    const timer = setTimeout(() => done(), SAVE_TIMEOUT_MS)
    function done() {
      clearTimeout(timer)
      ipcMain.removeListener('app:liveReloadSaved', onSaved)
      resolve()
    }
    ipcMain.on('app:liveReloadSaved', onSaved)
    wc.send('app:liveReloadSave')
  })
}

// The error that failed the last reload: when the previous window is put back
// and reloaded, the failed page's last messages can still arrive; they don't count.
let lastReloadError = ''

// Reload the window and wait until it says it's ready, with no errors for a moment after.
function reloadWindow(): Promise<{ ok: boolean; why?: string }> {
  const w = win
  // No window: it loads the new files whenever it opens.
  if (!w || w.isDestroyed()) return Promise.resolve({ ok: true })
  const wc = w.webContents
  const stale = lastReloadError
  lastReloadError = ''
  return new Promise((resolve) => {
    let done = false
    let settle: NodeJS.Timeout | null = null
    // Messages count from the reloaded page only (once it has committed).
    let committed = false
    const onNavigate = () => {
      committed = true
    }
    const errorLine = (message: string) => String(message).replace(/^Uncaught\s+/, '').split('\n')[0]
    const counts = (line: string) => committed && !(stale && line === stale)
    const finish = (r: { ok: boolean; why?: string; error?: string }) => {
      if (done) return
      done = true
      if (!r.ok && r.error) lastReloadError = r.error
      wc.removeListener('did-navigate', onNavigate)
      clearTimeout(timeout)
      if (settle) clearTimeout(settle)
      ipcMain.removeListener('app:rendererReady', onReady)
      ipcMain.removeListener('app:rendererError', onError)
      wc.removeListener('render-process-gone', onGone)
      wc.removeListener('did-fail-load', onFail)
      wc.removeListener('preload-error', onPreload)
      wc.removeListener('console-message', onConsole)
      resolve(r)
    }
    const onReady = (event: Electron.IpcMainEvent) => {
      if (event.sender !== wc || settle || !committed) return
      settle = setTimeout(() => finish({ ok: true }), SETTLE_MS)
    }
    const onError = (event: Electron.IpcMainEvent, kind: string, message: string) => {
      const line = errorLine(message)
      if (event.sender === wc && kind === 'error' && counts(line)) finish({ ok: false, why: `the window reported an error: ${line}`, error: line })
    }
    const onGone = (_e: Electron.Event, details: Electron.RenderProcessGoneDetails) => finish({ ok: false, why: `the window's process stopped (${details.reason})` })
    const onFail = (_e: Electron.Event, _code: number, description: string, url: string, isMainFrame: boolean) => {
      if (isMainFrame) finish({ ok: false, why: `it couldn't load ${url}: ${description}` })
    }
    const onPreload = (_e: Electron.Event, _path: string, error: Error) => finish({ ok: false, why: `the bridge failed to load: ${error.message}` })
    const onConsole = (details: Electron.Event<Electron.WebContentsConsoleMessageEventParams>) => {
      const line = errorLine(details.message)
      if (details.level === 'error' && /^Uncaught\b/.test(details.message) && counts(line)) finish({ ok: false, why: line, error: line })
    }
    const timeout = setTimeout(() => finish({ ok: false, why: `it didn't say it was ready within ${READY_TIMEOUT_MS / 1000}s` }), READY_TIMEOUT_MS)
    wc.on('did-navigate', onNavigate)
    ipcMain.on('app:rendererReady', onReady)
    ipcMain.on('app:rendererError', onError)
    wc.on('render-process-gone', onGone)
    wc.on('did-fail-load', onFail)
    wc.on('preload-error', onPreload)
    wc.on('console-message', onConsole)
    wc.reloadIgnoringCache()
  })
}

// ---- Running it ----

function prune(): void {
  try {
    const dirs = fs.readdirSync(backupsRoot()).sort()
    for (const d of dirs.slice(0, -KEEP_BACKUPS)) fs.rmSync(path.join(backupsRoot(), d), { recursive: true, force: true })
  } catch {
    // None yet.
  }
}

const label = (b: BuildInfo | null) => (!b ? 'an unknown build' : b.dirty ? `${b.short} + ${b.changedFiles} uncommitted change${b.changedFiles === 1 ? '' : 's'}` : b.short)

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`
}

function record(id: string, outcome: LiveOutcome, previous: string): string | undefined {
  const time = new Date().toISOString()
  if (outcome.result === 'success') {
    writeUpdateResult({ id, result: 'success', time, build: outcome.build, previous, seen: false, live: true })
    return undefined
  }
  if (outcome.result !== 'failed') return undefined
  fs.mkdirSync(updateReportsDir(), { recursive: true })
  const report = path.join(updateReportsDir(), `${id}-window.md`)
  fs.writeFileSync(report, liveReport({ id, when: new Date().toLocaleString(), outcome, folder: appDir() }))
  writeUpdateResult({ id, result: 'failed', time, step: outcome.step, reason: outcome.reason, previous, changed: false, report, seen: false, live: true })
  return report
}

async function run(id: string): Promise<void> {
  const workDir = path.join(workRoot(), id)
  const previous = label(runningBuild())
  log(`=== window update ${id}: running ${previous} ===`)
  const outcome = await runLiveUpdate({
    outDir: outDir(),
    workDir,
    backupDir: path.join(backupsRoot(), id),
    manifestName: MANIFEST_FILE,
    listName: MODULES_FILE,
    log,
    progress: (step) => emit({ ...state, phase: 'running', step }),
    check: liveCheck,
    source,
    typecheck: () => runCommand(nodeTool(binScript('typescript', 'tsc'), ['--noEmit', '-p', 'tsconfig.json']), 5 * 60_000),
    build: (out) => runCommand(nodeTool(binScript('electron-vite', 'electron-vite'), ['build', '--outDir', out]), 10 * 60_000),
    smoke,
    beforeSwap: async (reload) => {
      await runBeforeUpdate() // "What's in this update" for the notice
      if (!reload) return
      await askWindowToSave()
      for (const fn of beforeReload) {
        try {
          fn()
        } catch (e) {
          log(`couldn't hide a page before the reload: ${(e as Error).message}`)
        }
      }
    },
    adopt: adoptRunningBuild,
    restoreAdopted: restoreRunningBuild,
    reload: reloadWindow,
    markNotLive,
    now: Date.now
  })
  let report: string | undefined
  try {
    report = record(id, outcome, previous)
  } catch (e) {
    log(`couldn't write the result: ${(e as Error).message}`)
  }
  log(`=== ${outcome.result}${outcome.step ? ` at "${outcome.step}"` : ''}: ${outcome.reason} ===`)
  emit({ phase: outcome.result === 'success' ? 'done' : outcome.result, message: outcome.reason, startedAt: state.startedAt, finishedAt: Date.now(), ...(report ? { report } : {}) })
  setTimeout(() => fs.rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 1000 }, () => {}), 3000)
  prune()
  void checkUpdatePending()
}

// "Update (no pause needed)": starts it and returns at once (progress arrives as 'update:liveState').
export function startLiveUpdate(): LiveUpdateState {
  if (state.phase === 'running') return state
  // The Rust app doesn't run from a folder's out/: every update is a full one.
  if (inShell()) throw new Error(SHELL_NOT_LIVE)
  const why = updateUnavailable()
  if (why) throw new Error(why)
  if (fullUpdateRunning()) throw new Error('Restart & update is already under way.')
  const paused = pausedWhy()
  if (paused) throw new Error(paused)
  const id = stamp()
  // Leftovers of earlier runs (e.g. Evani.App closed during one).
  try {
    fs.rmSync(workRoot(), { recursive: true, force: true, maxRetries: 3, retryDelay: 300 })
  } catch {
    // A new folder per run, so this doesn't matter.
  }
  emit({ phase: 'running', step: 'Checking what changed…', startedAt: Date.now() })
  // Started from the confirm window: the chat card for the same request closes (restartConfirmCore.ts).
  restartConfirm.started(false)
  run(id).catch((e) => {
    log(`stopped unexpectedly: ${(e as Error).stack || (e as Error).message}`)
    emit({ phase: 'failed', message: `The window update stopped unexpectedly: ${(e as Error).message}`, startedAt: state.startedAt, finishedAt: Date.now() })
  })
  return state
}

// Evani.App is quitting: stop the build or the test start.
export function stopLiveUpdate(): void {
  for (const child of children) killTree(child, true)
  children.clear()
}

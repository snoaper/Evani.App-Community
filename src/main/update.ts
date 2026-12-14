// Restart & update. Evani.App runs from this folder's build (out/), so after
// changing its own code it hands over to scripts/updater.mjs and quits. The
// updater waits for it to close, backs up the current build, installs the new
// one (dependencies if they changed, typecheck, build), checks it starts
// cleanly, and opens Evani.App again. If anything fails it restores the
// previous build and writes an error report, which the app shows on its next
// start. See "Updating Evani.App" in README.md.
//
// Closing Evani.App from outside: its window hides to the tray when closed
// (tray.ts), so an updater must not rely on closing the window. Write
// <userData>/update/quit-request ({"by", "pid", "time"}): Evani.App sees it
// within a second and quits properly (quitRequest.ts; requestQuitForUpdate
// does the same from inside the main process). A bare WM_CLOSE (taskkill /PID
// without /F) also quits, and app.quit() here always does.
//
// The Rust app (rust-shell/) built from this repo on this PC (shellSelfBuild.ts)
// updates the same way from that repo, with rust-shell/scripts/shell-updater.mjs
// instead: it builds and installs the Rust package. Its pid for Evani.App is the
// shell's (the main-process code runs as the shell's Node sidecar).

import { app, BrowserWindow, Notification, shell, type WebContents } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { createSdkMcpServer, tool, type McpServerConfig, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { BuildInfo, Project, RestartRequest, ResumePlan, UpdateResult, UpdateStatus } from '../shared/types'
import { composeBuildLabel, type BuildLabel } from '../shared/buildLabel'
import { findOnPath } from './claude'
import { headless } from './health'
import { restartNoticeText } from './waitingOnYouCore'
import { restartConfirm } from './restartConfirmCore'
import { redactSecrets } from './secretRedact'
import { checkUpdatePending } from './updatePending'
import { UP_TO_DATE } from '../shared/updatePending'
import { lenientDefinition } from '../shared/lenientToolInput'
import { rememberToolServer } from '../shared/localToolSet'
import { noteToolListing } from '../shared/toolsShadow'
import { interruptedReport, interruptedResult, interruptedUpdate, verifyPlanOutcome, type UpdateLock, type UpdateProgress } from './updateRecoveryCore'
import { appUpdateUnavailable, installDownloadedUpdate } from './appUpdate'
import { packagedPlanOutcome } from './appUpdateCore'
import { isSideBySide } from './sideBySide'
import { updateResultToShow } from '../shared/updateNotice'
import { passUpdateGate, retryHeldUpdate } from './updateGate'
import { SHELL_UPDATER, pickShellNode, sameFolder, selfBuilt, shellPid, shellStageArgs, shellUpdaterArgs, updateSourceDir } from './shellSelfBuild'
import { smokeUpdaterEnv } from './conformanceEngines'
import { ownerWordLine } from './ownerGrants'
import { KEEPS_RUNNING_FILE, type KeepsRunningFile } from '../shared/restartKeepsGoing'
import { reopenAfterRestart } from './chatIdleCore'

let ui: WebContents | null = null

export function setUpdateUi(webContents: WebContents): void {
  ui = webContents
}

// The folder this app is built from: its own, or in the Rust app built from
// this repo on this PC, that repo (shellSelfBuild.ts).
const appDir = () => updateSourceDir()
// An installed copy that updates by download (appUpdate.ts), not from a folder.
const downloadUpdates = () => app.isPackaged && !selfBuilt()
const updateDir = () => path.join(app.getPath('userData'), 'update')
const reportsDir = () => path.join(app.getPath('userData'), 'update-reports')
const resultFile = () => path.join(updateDir(), 'last-result.json')
// What to pick up again after the restart (written and carried out by pauseControl.ts).
export const resumePlanFile = () => path.join(updateDir(), 'resume-plan.json')
const lockFile = () => path.join(updateDir(), 'update.lock')
const progressFile = () => path.join(updateDir(), 'progress.json')
// Written as Evani.App starts closing; the updater stops an Evani.App that is
// stuck in its shutdown sooner (scripts/updater.mjs, stuckClosing).
const closingFile = () => path.join(updateDir(), 'app-closing.json')

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}

// The updater that last installed a working build is kept in userData, so a
// broken edit to scripts/updater.mjs can't stop the update that ships it.
function updaterScript(): string {
  const known = path.join(updateDir(), 'updater.mjs')
  return fs.existsSync(known) ? known : path.join(appDir(), 'scripts', 'updater.mjs')
}

// The Rust app's updater (rust-shell/scripts/shell-updater.mjs in its source folder).
const shellUpdaterScript = () => path.join(appDir(), SHELL_UPDATER)

// Why Restart & update can't run here, if it can't.
function unavailable(): string | undefined {
  return 'Community builds update from source. Follow the update steps in docs/development.md.'
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function updateRunning(): boolean {
  const lock = readJson<{ pid?: number }>(lockFile())
  return !!lock?.pid && isAlive(lock.pid)
}
export { updateRunning as fullUpdateRunning }

// The build that's running (written by the updater; absent for other builds).
export function buildInfo(): BuildInfo | null {
  return readJson<BuildInfo>(path.join(__dirname, 'vibedeck-build.json'))
}

// The label at the bottom of the window (src/shared/buildLabel.ts): this build's version and what it stamped into
// itself when it was made. Read from the file each time (a few hundred bytes), never kept from an earlier read, and
// never asked of Git.
export function buildLabel(): BuildLabel {
  return composeBuildLabel(app.getVersion(), buildInfo())
}

// ---- An update that stopped part-way (updateRecoveryCore.ts) ----
// Checked once per start: the update banner then says the update didn't
// finish (with a short report), its stale lock goes, and its progress file is
// marked done so this happens once.

let interrupted: UpdateResult | null | undefined

function logLinesFor(id: string): string[] {
  try {
    const text = fs.readFileSync(path.join(app.getPath('userData'), 'update.log'), 'utf8')
    return text.split(/\r?\n/).filter((l) => l.includes(`[${id}]`)).slice(-200)
  } catch {
    return []
  }
}

export function checkInterruptedUpdate(): UpdateResult | null {
  if (interrupted !== undefined) return interrupted
  interrupted = null
  try {
    const progress = readJson<UpdateProgress>(progressFile())
    const run = interruptedUpdate({ progress, lock: readJson<UpdateLock>(lockFile()), lastResult: readJson<UpdateResult>(resultFile()), isAlive })
    if (!run) return null
    fs.mkdirSync(reportsDir(), { recursive: true })
    const report = path.join(reportsDir(), `${run.id}.md`)
    const result = interruptedResult(run, buildInfo(), new Date(), report)
    fs.writeFileSync(report, interruptedReport(run, result, logLinesFor(run.id)))
    writeUpdateResult(result)
    appendUpdateLog(`[app] Update ${run.id} didn't finish: its updater${run.updaterPid ? ` (pid ${run.updaterPid})` : ''} stopped during "${run.step}" without a result. Running: ${result.previous}. Report: ${report}`)
    const lock = readJson<UpdateLock>(lockFile())
    if (lock?.pid && !isAlive(lock.pid)) fs.rmSync(lockFile(), { force: true })
    fs.writeFileSync(progressFile(), JSON.stringify({ ...progress, done: true, result: 'failed', text: "The update didn't finish." }))
    interrupted = result
  } catch (e) {
    console.error(`[update] couldn't check the last update: ${(e as Error).message}`)
  }
  return interrupted
}

// The resume plan after a restart, with an honest outcome: "success" only if
// the new build is the one running (updateRecoveryCore.ts verifyPlanOutcome).
export function verifyResumePlan(plan: ResumePlan): ResumePlan {
  // An installed copy: the new version is running if the version changed.
  // (The Rust app built from this repo checks fingerprints, like the source copy.)
  if (downloadUpdates()) {
    const checked = packagedPlanOutcome(plan, app.getVersion())
    if (checked.outcome?.reason && checked.outcome !== plan.outcome) appendUpdateLog(`[app] Resume plan: ${checked.outcome.reason}`)
    return checked
  }
  const report = checkInterruptedUpdate()?.report
  const checked = verifyPlanOutcome(plan, buildInfo(), readJson<UpdateResult>(resultFile()), report)
  if (checked.outcome?.reason && checked.outcome !== plan.outcome) appendUpdateLog(`[app] Resume plan: ${checked.outcome.reason}`)
  return checked
}

// The build running now, for the resume plan (`from`).
export function runningBuildRef(): ResumePlan['from'] {
  const b = buildInfo()
  if (downloadUpdates()) return { version: app.getVersion(), ...(b?.commit ? { commit: b.commit } : {}) }
  return b ? { fingerprint: b.fingerprint, commit: b.commit } : undefined
}

let closingSince: string | null = null
function markClosing(stage: string): void {
  try {
    closingSince ??= new Date().toISOString()
    fs.mkdirSync(updateDir(), { recursive: true })
    // The pid the updater knows Evani.App by: the shell's in the Rust app.
    fs.writeFileSync(closingFile(), JSON.stringify({ pid: shellPid(), time: closingSince, stage }))
  } catch {
    // Only lets the updater stop a stuck Evani.App sooner.
  }
}
app.on('before-quit', () => markClosing('before-quit'))
app.on('will-quit', () => markClosing('will-quit'))
// One left from an earlier Evani.App means nothing now.
app.whenReady().then(() => {
  try {
    if (readJson<{ pid?: number }>(closingFile())?.pid !== shellPid()) fs.rmSync(closingFile(), { force: true })
  } catch {
    // Ignore.
  }
})

export function getUpdateStatus(): UpdateStatus {
  checkInterruptedUpdate()
  const result = readJson<UpdateResult>(resultFile())
  // Orchestrators to start again after a restart: the projects in the resume plan.
  const plan = readJson<ResumePlan>(resumePlanFile())
  return {
    unavailable: unavailable(),
    build: buildInfo(),
    // Not in the old app opened as a fallback, nor an old one after going back (updateNotice.ts).
    lastResult: updateResultToShow(result, { sideBySide: isSideBySide(), now: Date.now() }),
    // Only those with something to carry on and the 2 idle ones used most recently start a session at once (SAFE-20);
    // the resume opens the others without one (pause.ts carryOut).
    reopenChats: reopenAfterRestart(plan?.projects ?? []),
    ...(plan?.shrink ? { shrink: plan.shrink } : {})
  }
}

// A line in the updater's log (<userData>/update.log), e.g. what shrinking
// long sessions saved just before the restart (pauseControl.ts).
export function appendUpdateLog(line: string): void {
  try {
    fs.appendFileSync(path.join(app.getPath('userData'), 'update.log'), `[${new Date().toISOString()}] ${redactSecrets(line)}
`)
  } catch {
    // Logging must never stop the update.
  }
}

export { unavailable as updateUnavailable }

// The outcome of a window update (liveUpdate.ts), shown after the reload like
// the updater's: "Updated …", or the failure banner with its report.
export function writeUpdateResult(result: UpdateResult): void {
  fs.mkdirSync(updateDir(), { recursive: true })
  fs.writeFileSync(resultFile(), JSON.stringify(result, null, 2))
}

export const updateReportsDir = reportsDir

// The last update's result (update/last-result.json), if any.
export const lastUpdateResult = (): UpdateResult | null => readJson<UpdateResult>(resultFile())

// The report of Restart & update's last check failing after the pause (pauseControl.ts),
// in update-reports/<id>.md. Returns its path.
export function writeHoldReport(id: string, text: string): string {
  fs.mkdirSync(reportsDir(), { recursive: true })
  const file = path.join(reportsDir(), `${id}.md`)
  fs.writeFileSync(file, redactSecrets(text))
  return file
}

export function dismissUpdateResult(id: string): void {
  const result = readJson<UpdateResult>(resultFile())
  if (result?.id === id) fs.writeFileSync(resultFile(), JSON.stringify({ ...result, seen: true }, null, 2))
}

// Only the report named in the last result, and only inside update-reports.
function reportPath(id: string): string {
  const result = readJson<UpdateResult>(resultFile())
  const file = result?.id === id ? result.report : undefined
  if (!file) throw new Error('No report for this update.')
  const rel = path.relative(reportsDir(), path.resolve(file))
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('The report is outside the reports folder.')
  return file
}

export function readUpdateReport(id: string): string {
  return fs.readFileSync(reportPath(id), 'utf8')
}

export async function openUpdateReport(id: string): Promise<void> {
  const error = await shell.openPath(reportPath(id))
  if (error) throw new Error(error)
}

// Run just before the updater starts (at most a few seconds), e.g. keeping
// "What's in this update" for the notice after the restart (updateSummary.ts).
const beforeUpdate: (() => Promise<void>)[] = []
export function onBeforeUpdate(fn: () => Promise<void>): void {
  beforeUpdate.push(fn)
}

// Also just before a window update swaps the window's files (liveUpdate.ts).
export async function runBeforeUpdate(): Promise<void> {
  await Promise.race([Promise.allSettled(beforeUpdate.map((fn) => fn())), new Promise((r) => setTimeout(r, 4000))])
}

// Start the updater, then quit. (pauseControl.ts has paused the work and
// saved the resume plan by now.) `prepared`: in the Rust app built from this
// repo, the build updateStage.ts made and checked while Evani.App ran
// (updateStageCore.ts preparedArgs): the updater then only swaps it in.
export async function restartAndUpdate(quit: () => void, prepared?: string[]): Promise<void> {
  const why = unavailable()
  if (why) throw new Error(why)
  if (updateRunning()) throw new Error('An update is already running.')
  fs.mkdirSync(updateDir(), { recursive: true })
  await Promise.race([Promise.allSettled(beforeUpdate.map((fn) => fn())), new Promise((r) => setTimeout(r, 4000))])

  // The Rust app built from this repo: its own updater takes over.
  if (selfBuilt()) return startShellUpdater(quit, prepared?.length ? { extra: prepared } : {})

  // An installed copy: the downloaded installer takes over and reopens Evani.App.
  if (app.isPackaged) {
    appendUpdateLog('[update] Installing the downloaded version of Evani.App')
    installDownloadedUpdate()
    // If something holds the quit up, don't leave the installer waiting.
    setTimeout(() => app.exit(0), 15_000).unref()
    return
  }

  // Prefer Node from PATH: then the updater doesn't run from node_modules'
  // electron.exe, which it may need to reinstall. Otherwise use Electron as Node.
  const node = findOnPath('node')
  const env: Record<string, string | undefined> = { ...process.env }
  if (node) delete env.ELECTRON_RUN_AS_NODE
  else env.ELECTRON_RUN_AS_NODE = '1'
  const args = [
    updaterScript(),
    '--pid', String(process.pid),
    '--app-dir', appDir(),
    '--data-dir', app.getPath('userData'),
    '--kill-after-wait',
    '--source', 'app'
  ]
  // On Windows the updater runs outside Evani.App's process tree (its --detach),
  // so stopping an Evani.App that won't close can never stop the updater too.
  // (Only with Node: a detached updater gets a fresh environment, without the
  // ELECTRON_RUN_AS_NODE that Electron would need to act as Node.)
  if (process.platform === 'win32' && node) {
    const outside = await startOutsideTree(node, args, env, appDir())
    if (outside.ok) {
      appendUpdateLog(`[update] Started the updater outside Evani.App: ${outside.detail}`)
      setTimeout(quit, 300)
      return
    }
    appendUpdateLog(`[update] Couldn't start the updater outside Evani.App (${outside.detail}); starting it directly`)
  }
  const child = spawn(node || process.execPath, args, { cwd: appDir(), env, detached: true, stdio: 'ignore', windowsHide: true })
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', (e) => reject(new Error(`Couldn't start the updater: ${e.message}`)))
  })
  child.unref()
  setTimeout(quit, 300)
}

// `updater.mjs --detach ...`: it starts the real updater through WMI (its
// parent is then Windows' WMI service, not Evani.App) and exits, printing its pid.
function startOutsideTree(node: string, args: string[], env: Record<string, string | undefined>, cwd: string): Promise<{ ok: boolean; detail: string }> {
  return new Promise((resolve) => {
    let out = ''
    let settled = false
    const done = (ok: boolean, detail: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok, detail: detail.trim().split(/\r?\n/).pop()?.slice(0, 300) || detail })
    }
    const child = spawn(node, [args[0], '--detach', ...args.slice(1)], { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout?.on('data', (d) => (out += String(d)))
    child.stderr?.on('data', (d) => (out += String(d)))
    child.once('error', (e) => done(false, e.message))
    child.once('close', (code) => done(code === 0 && /pid \d+/.test(out), code === 0 ? out : `exit code ${code}: ${out}`))
    const timer = setTimeout(() => {
      child.kill()
      done(false, 'it took over 20s')
    }, 20_000)
  })
}

// ---- The Rust app built from this repo (shellSelfBuild.ts) ----

const shellNodeCopy = () => path.join(updateDir(), 'node.exe')
function shellNode(): { node: string; copyFrom?: string } | null {
  return pickShellNode({ onPath: findOnPath('node'), repo: appDir(), shellExe: process.env.EVANI_SHELL_EXE, copyTo: shellNodeCopy(), exists: (f) => fs.existsSync(f) })
}

// Start rust-shell/scripts/shell-updater.mjs (it waits for the shell to close,
// builds the Rust package from this repo, installs it, checks it starts and
// reopens it, or rolls back), then quit.
// Settings › Recover (recover.ts) starts the same updater the same way, with --recover
// (`script`: in a download install, the copy taken out of the install; no repo).
export async function startRecoverUpdater(quit: () => void, o: { script: string; repo: string | null; cwd: string; extra: string[] }): Promise<void> {
  if (!process.env.EVANI_SHELL_EXE) throw new Error("Evani.App didn't say where it is installed, so it can't go back.")
  if (updateRunning()) throw new Error('An update is already running.')
  fs.mkdirSync(updateDir(), { recursive: true })
  return startShellUpdater(quit, o)
}

async function startShellUpdater(quit: () => void, o: { script?: string; repo?: string | null; cwd?: string; extra?: string[] } = {}): Promise<void> {
  const picked = shellNode()
  if (!picked) throw new Error("There's no Node to run the Rust app's updater with.")
  if (picked.copyFrom) {
    try {
      fs.copyFileSync(picked.copyFrom, picked.node)
    } catch (e) {
      // An earlier copy (e.g. still in use) does as well.
      if (!fs.existsSync(picked.node)) throw new Error(`Couldn't copy Node for the updater: ${(e as Error).message}`)
      appendUpdateLog(`[update] Couldn't refresh ${picked.node} (${(e as Error).message}); using the copy there`)
    }
  }
  const node = picked.node
  const env: Record<string, string | undefined> = { ...process.env }
  // The updater isn't the shell's sidecar, and the new shell sets its own.
  for (const key of Object.keys(env)) if (/^(EVANI_SHELL|ELECTRON_RUN_AS_NODE$|VIBEDECK_HEALTH_FILE$)/.test(key)) delete env[key]
  // Stage 6 T11: the engines the owner uses and the conformance switch as this app has it, for the new version's hidden smoke.
  Object.assign(env, smokeUpdaterEnv())
  const repo = o.repo === undefined ? appDir() : o.repo
  const cwd = o.cwd ?? repo ?? appDir()
  const args = shellUpdaterArgs({ script: o.script ?? shellUpdaterScript(), shellPid: shellPid(), shellExe: process.env.EVANI_SHELL_EXE!, dataDir: app.getPath('userData'), repo, extra: o.extra })
  appendUpdateLog(`[update] ${o.extra?.includes('--recover') ? 'Recover' : 'Restart & update'} in the Rust app: ${node} ${args.join(' ')}`)
  // Outside the shell's process tree (its --detach, through WMI), so closing the shell can never stop it.
  if (process.platform === 'win32') {
    const outside = await startOutsideTree(node, args, env, cwd)
    if (outside.ok) {
      appendUpdateLog(`[update] Started the Rust app's updater outside Evani.App: ${outside.detail}`)
      setTimeout(quit, 300)
      return
    }
    appendUpdateLog(`[update] Couldn't start the Rust app's updater outside Evani.App (${outside.detail}); starting it directly`)
  }
  // Detached: the shell starts it outside its job object (rust-shell/bridge/shim/native.cjs).
  const child = spawn(node, args, { cwd, env, detached: true, stdio: 'ignore', windowsHide: true })
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', (e) => reject(new Error(`Couldn't start the Rust app's updater: ${e.message}`)))
  })
  child.unref()
  appendUpdateLog(`[update] Started the Rust app's updater directly: pid ${child.pid}`)
  setTimeout(quit, 300)
}

// Build first (updateStage.ts): the updater with --stage, a plain child of Evani.App
// (it ends with it). Keep the coordinator at normal priority for file
// staging. Compiler jobs retain their own limits. It builds and test-starts the new
// version while everything keeps running; its outcome is update/staged.json.
export function spawnShellStage(): ChildProcess {
  const picked = shellNode()
  if (!picked) throw new Error("There's no Node to run the Rust app's updater with.")
  if (picked.copyFrom && !fs.existsSync(picked.node)) fs.copyFileSync(picked.copyFrom, picked.node)
  const env: Record<string, string | undefined> = { ...process.env }
  for (const key of Object.keys(env)) if (/^(EVANI_SHELL|ELECTRON_RUN_AS_NODE$|VIBEDECK_HEALTH_FILE$)/.test(key)) delete env[key]
  const repo = appDir()
  fs.mkdirSync(updateDir(), { recursive: true })
  const args = shellStageArgs({ script: shellUpdaterScript(), shellPid: shellPid(), shellExe: process.env.EVANI_SHELL_EXE!, dataDir: app.getPath('userData'), repo })
  appendUpdateLog(`[update] Restart & update builds first, while Evani.App keeps running: ${picked.node} ${args.join(' ')}`)
  const child = spawn(picked.node, args, { cwd: repo, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_NORMAL)
  } catch {
    // It lowers its build's priority as well.
  }
  return child
}

export const stagedOutcomeFile = (): string => path.join(updateDir(), 'staged.json')

// Just before the updater starts: how long the pause took (and which checked build it
// installs), so the update's result can say how long each phase took (shellInstall.mjs updateTimings).
// The helpers left running through this update, for the "Installing updates" card (src/shared/restartKeepsGoing.ts):
// written as the update starts, removed when there are none so an older list is never shown.
export function writeKeepsRunning(f: KeepsRunningFile | null): void {
  const file = path.join(updateDir(), KEEPS_RUNNING_FILE)
  try {
    if (!f || !f.helpers.length) {
      fs.rmSync(file, { force: true })
      return
    }
    fs.mkdirSync(updateDir(), { recursive: true })
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(f))
    fs.renameSync(`${file}.tmp`, file)
  } catch {
    // Only the card's list is missing; the update goes ahead.
  }
}

export function writeHandover(h: { pauseMs: number | null; stageId: string | null }): void {
  try {
    fs.mkdirSync(updateDir(), { recursive: true })
    fs.writeFileSync(path.join(updateDir(), 'handover.json'), JSON.stringify({ time: new Date().toISOString(), ...h }))
  } catch {
    // Only the timings miss the pause.
  }
}

// ---- The orchestrator's tool ----
// Only Evani.App's own project gets it: it restarts Evani.App, not the user's app.

// (In the Rust app built from this repo: that repo, shellSelfBuild.ts.)
export function isVibeDeckFolder(folder: string): boolean {
  return sameFolder(folder, appDir())
}

// Restart & update building first (updateStage.ts, set by pauseControl.ts): the tool says so instead of asking again.
let stagingLookup: () => boolean = () => false
export function setStagingLookup(fn: () => boolean): void {
  stagingLookup = fn
}

// When it last asked (attention.ts: a reply saying it waits for this isn't a question card too).
let restartAsked = 0
export const restartAskedAt = (): number => restartAsked

export function askToRestart(request: RestartRequest): void {
  restartAsked = Date.now()
  // Stage 6 T4 (ownerGrants.ts): the owner's own typed message asked for exactly this ("restart and update now", "pause
  // and quit"): it starts with no card and no window (UPDATE-002). The safety net (the updater or an installer run by
  // hand) is never this: only this tool's normal Restart & update.
  const said = request.projectId ? ownerWordLine(request.projectId, 'orchestrator', request.quit ? 'pause_and_quit' : 'restart_and_update', {}) : null
  if (said && restartConfirm.approved(request)) return
  // The chat card (Restart now / Later) and the window's dialog answer the same request (restartConfirmCore.ts).
  // The card brings its own notification; without a card, the dialog's notification below is the one.
  const carded = restartConfirm.ask(request)
  if (ui && !ui.isDestroyed()) ui.send('update:confirm', request)
  // Seen even when Evani.App is behind other windows: clicking it brings the dialog forward.
  if (carded || headless || !Notification.isSupported()) return
  const n = new Notification(restartNoticeText(request))
  n.on('click', () => {
    const w = ui && !ui.isDestroyed() ? BrowserWindow.fromWebContents(ui) : null
    if (w?.isMinimized()) w.restore()
    w?.show()
    w?.focus()
  })
  n.show()
}

// The `vibedeck` MCP server: `tools` for every project (e.g. ask_user, see
// askUserTool.ts), plus restart_and_update in Evani.App's own project.
export function vibedeckMcpServers(project: Project, given: SdkMcpToolDefinition<any>[] = []): Record<string, McpServerConfig> | undefined {
  const tools = vibedeckServerTools(project, given)
  const build = (list: SdkMcpToolDefinition<any>[]) => createSdkMcpServer({ name: 'vibedeck', version: '1.0.0', tools: list })
  // The one tool list in the shadow (Stage 6 T0, shared/toolsShadow.ts): the names served, noted; the list is unchanged.
  noteToolListing('claude-code', 'session', 'vibedeck', tools.map((t) => t.name))
  // Remembered so a session on a model of the user's own can get the smaller local set instead (applyProviderOptions,
  // shared/localToolSet.ts); every other session keeps this full server exactly as it is.
  return { vibedeck: rememberToolServer(build(tools), (adapt) => {
    const list = adapt(tools)
    noteToolListing('local', 'session', 'vibedeck', list.map((t) => t.name))
    return build(list)
  }, tools) }
}

// The `vibedeck` server's tools, in order: restart_and_update (Evani.App's own project only), pause_and_quit
// (every project: e.g. when the user says they're shutting the PC down), then `given`. Codex workers'
// tools endpoint reads the same list (codexSharedTools.ts).
export function vibedeckServerTools(project: Project, given: SdkMcpToolDefinition<any>[] = []): SdkMcpToolDefinition<any>[] {
  // Every tool tidies a loosely filled call (null for an optional field, "1" for 1, a list as JSON text)
  // before checking it, so small open-source and cloud models aren't refused for those slips.
  const tools = [pauseAndQuitTool(project), ...given].map(lenientDefinition)
  return isVibeDeckFolder(project.path) ? [lenientDefinition(restartAndUpdateTool(project)), ...tools] : tools
}

function restartAndUpdateTool(project: Project): SdkMcpToolDefinition<any> {
  return tool(
    'restart_and_update',
    'Restart Evani.App so changes to its own code take effect. Evani.App asks the user to confirm, then builds the new version from this folder and ' +
      'test-starts it while all work carries on (a few minutes; nothing pauses or closes). Only once that has passed does it close, swap the checked version in and reopen (closed for about half a minute). ' +
      'It restarts straight away: it never pauses helpers or waits for jobs to finish. Helpers with a session of their own keep working through the update ' +
      '(handed to the helper host while Evani.App is closed, and taken back after); only brief waits remain: saves and merges into this project’s folder wait while the update builds from it, ' +
      'every step waits for the few seconds the app is closed, and this chat (with any helpers you run inside it) is stopped at a safe point (every agent finishes the step it is on and ends its turn; nothing new starts) and picks up afterwards. ' +
      'So there is no need to wait for work to finish before calling it. ' +
      'Only a disruptive update (one marked by hand for its release in src/shared/disruptiveUpdate.json) pauses every job, helpers included, and offers to let running jobs finish first; the card and the reply say so. ' +
      'This conversation resumes afterwards, and you are told about any workers that were paused and how to carry ' +
      'each one on (they keep their context). ' +
      'If the build or its test start fails, nothing pauses or closes: you are told what failed and the error report; fix it and call this tool again. ' +
      'If the new version fails after the swap, the previous one is restored and the user gets an error report. ' +
      'Before asking, it type-checks this folder (a few seconds, nothing closes): if that fails, the update waits for the running workers that own the failing files ' +
      '(or for a fix) and asks the user once it passes; the reply says what it waits for. ' +
      'After the pause, right before closing, it checks the checked version is still there unchanged: if not, or the new version fails after the swap and is rolled back, ' +
      'the update goes on hold: all work stays paused, you are told what failed and the error report, and you fix it and call this tool again, ' +
      'which then checks the folder and restarts without asking the user again. ' +
      'Only call it when the user wants the changes live and the work is finished and typechecks.',
    { reason: z.string().optional().describe('One line for the user: what the update contains') },
    async ({ reason }) => {
      const why = unavailable()
      if (why) return { content: [{ type: 'text', text: `Restart & update isn't available: ${why}` }], isError: true }
      if (!ui || ui.isDestroyed()) return { content: [{ type: 'text', text: 'The Evani.App window is closed.' }], isError: true }
      // Already building first (the user confirmed): it pauses and restarts by itself once the new version passes.
      if (stagingLookup()) {
        return {
          content: [
            {
              type: 'text',
              text:
                'Evani.App is already building and test-starting the new version while all work carries on (the user confirmed this update). ' +
                'Once it passes, Evani.App restarts by itself (this chat stops at a safe point; helpers with a session of their own keep working through it); if it fails, you are told what failed. ' +
                'Changes made since that build started are not in it: call restart_and_update again after the restart for them. End your turn with one short line saying the update is being built.'
            }
          ]
        }
      }
      // The update is on hold (it failed; all work stays paused): check now, and restart without asking again if it builds.
      const retried = await retryHeldUpdate()
      // CEO mode's guards changed since his click (the fourth review's S6): his Restart & update card again, which only
      // his own click answers.
      if (retried?.ask) askToRestart({ projectName: project.name, projectId: project.id, reason })
      if (retried) return { content: [{ type: 'text', text: retried.text }], ...(retried.started ? {} : { isError: true }) }
      // Nothing new to install (updatePending.ts): say so instead of restarting.
      const pending = await checkUpdatePending()
      if (!pending.pending) {
        return {
          content: [
            {
              type: 'text',
              text:
                `${UP_TO_DATE} Its build already matches this folder, so there is nothing to install and nothing was restarted. ` +
                'If you expected changes, check they are saved in this folder. The user can still force an update in Settings › General › Update anyway.'
            }
          ]
        }
      }
      // A full update first checks the folder builds, while everything keeps running: unfinished
      // work would break it, so it waits for that work instead of asking (updateWait.ts).
      if (!pending.kind?.live) {
        const gate = await passUpdateGate({ projectName: project.name, projectId: project.id, reason })
        if (gate && !gate.go) return { content: [{ type: 'text', text: gate.toolText }] }
      }
      askToRestart({ projectName: project.name, projectId: project.id, reason, ...(pending.kind?.live ? { live: true } : {}), ...(pending.disruptive && !pending.kind?.live ? { disruptive: true } : {}) })
      // Only the window changed (src/shared/updateKind.ts): the dialog offers it without a pause.
      if (pending.kind?.live) {
        return {
          content: [
            {
              type: 'text',
              text:
                "This update only changes Evani.App's window, so Evani.App offers the user \"Update without pausing\": it builds and checks the " +
                'new window, then reloads it, and nothing stops (this conversation and every worker keep running). The user can still ' +
                'choose a full Restart & update. Evani.App shows the user a plain card in this chat (Update now / Later) and a confirm window, and tells you what they chose. ' +
                'End your reply with one plain line saying the update is waiting for their choice; do not ask them again or point at "the card".'
            }
          ]
        }
      }
      return {
        content: [
          {
            type: 'text',
            text:
              (pending.disruptive
                ? `Evani.App is asking the user to confirm. This is a disruptive update (${pending.disruptive.why}), so every job pauses this time, helpers with a session of their own included, and the user may choose to let running jobs finish first. `
                : 'Evani.App is asking the user to confirm. Once they do, it restarts straight away: nothing waits for running work, and helpers with a session of their own keep working through the update (only brief waits: saves and merges into this folder while it builds, and the few seconds the app is closed). ') +
              'This chat, and any helpers you run inside it, stop at a safe point: new steps (tool calls) are ' +
              'refused with a note that Evani.App is pausing, running ones finish, and each worker ends its turn. This conversation ' +
              'resumes after the restart, and those workers carry on with their context. ' +
              'If they cancel, nothing happens. Evani.App shows the user a plain card in this chat (Restart now / Later) and a confirm window, and tells you what they chose. ' +
              'Stop here: end your reply with one plain line saying the restart is waiting for their choice; do not ask them again or point at "the card".'
          }
        ]
      }
    }
  )
}

// pause_and_quit: shows the "Pause all and quit" confirmation in the window;
// nothing happens until the user confirms there.
function pauseAndQuitTool(project: Project): SdkMcpToolDefinition<any> {
  return tool(
    'pause_and_quit',
    'Ask Evani.App to pause all work and close, e.g. when the user says they are shutting down the PC. Evani.App shows the user a ' +
      'confirmation listing what is running in every project. If they confirm, every agent finishes the step it is on, nothing new ' +
      'starts, the work is saved and Evani.App closes. Next time it starts, this conversation resumes and you are told which workers were paused.',
    { reason: z.string().optional().describe('One line for the user: why (e.g. "You are shutting down the PC")') },
    async ({ reason }) => {
      if (!ui || ui.isDestroyed()) return { content: [{ type: 'text', text: 'The Evani.App window is closed.' }], isError: true }
      askToRestart({ projectName: project.name, projectId: project.id, reason, quit: true })
      return {
        content: [
          {
            type: 'text',
            text:
              'Evani.App is asking the user to confirm. If they do, it pauses all work at a safe point and closes; this conversation ' +
              'resumes next time Evani.App starts. If they cancel, nothing happens. Evani.App shows the user a plain card in this chat (Pause and close / Later) and tells you what they chose. ' +
              'Stop here: end your reply with one plain line saying closing is waiting for their choice; do not ask them again.'
          }
        ]
      }
    }
  )
}

// Added to the orchestrator's instructions in Evani.App's own project.
import { SELF_UPDATE_ELECTRON, SELF_UPDATE_RUST } from '../shared/bible/repo' // words: the Evani Bible
export function selfUpdateNote(project: Project): string {
  if (!isVibeDeckFolder(project.path)) return ''
  if (selfBuilt()) {
    return SELF_UPDATE_RUST
  }
  return SELF_UPDATE_ELECTRON
}

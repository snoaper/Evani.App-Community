// Helpers that keep running through restarts (docs/helpers-survive-restarts.md). Evani.App's side of the helper host
// (src/main/helper-host/host.mjs): putting the host's files in the data folder and starting it outside Evani.App's
// process job, starting helpers on it, letting go of them when Evani.App restarts for an update, taking them back
// after the restart, and carrying a dead host's helpers on from their saved conversations.
//
//   Why a host: a helper's Claude Code (or `codex app-server`) used to be Evani.App's own child, inside its
//   kill-on-close job, its pipes and control channel held by the app; every restart ended every helper and fresh
//   "catch-up" helpers lost 20-60 minutes each. Now the host owns the process and its pipes; Evani.App keeps every
//   guard, card and tool (the SDK's control requests still come to it) and after a restart a new SDK session attaches
//   to the same running Claude Code, which takes its re-initialize (new hook ids, the old window's hooks retired).
//
//   Starting the host: child_process.spawn(..., {detached: true, stdio: 'ignore'}), which the Rust shell's bridge hands
//   to the shell (native.spawn-detached: CREATE_BREAKAWAY_FROM_JOB | DETACHED_PROCESS, rust-shell/DECISIONS.md P2/R2),
//   so it is outside the app job and outlives Evani.App. If Windows refuses the breakaway (Evani.App was started inside
//   a job that forbids it), helpers start the normal way and Evani.App says once, plainly, that they stop at a restart.
//   The host runs from <data>/helper-host/bin with its own copy of Node, and a helper's program (claude.exe) runs from a
//   copy there too, so nothing of Evani.App's install folder is held while an update replaces it. On Windows each runs
//   under the name evani-inference.exe, so Task Manager folds them under one entry (inferenceCopiesCore.ts).
//
//   Versions: the host's version is its file's hash. New helpers start on a host of this version (started when
//   missing); an older host is told to retire: it takes no new helpers and exits once its last one has ended.
//
//   Off: EVANI_HELPER_HOST=0. Hidden test instances (VIBEDECK_HEADLESS=1, --smoke-test) and code loaded by tests under
//   plain Node only with EVANI_HELPER_HOST=1.

import { app } from 'electron'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Options, SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk'
import { hostedProgram, markRefused, namedCopiesWanted, type HostedProgram } from './inferenceCopiesCore'
import { HostConnection, HostedProcess, addRelay, hostStarts, isBreakawayRefusal, startedHost, relayCodexAddresses, repointCodexAddresses, setRelay, reattachAll, readHostFiles, readSavedSessions, pidAlive, newestStartByRun, isLeaving, setLeaving, stableProgram as copyOut, type HostFile, type HostedRecord } from './helperHostClientCore'
import { addHostedRun, removeHostedRun } from './helperHostLive'
import { helperEngineExited, noteHelperEngine } from './helperLeftovers'
import { noOutsideDebuggerFlags } from './noOutsideDebuggerCore'
import { alsoOnStopAll, guardedSession, type OwnedSession } from './procOwner'
import { hasOwnSession, keepOnHost, releaseKept, setHostStopper } from './ownSessionWorkers'
import { helperHostWanted, hostDir, releaseAllKept } from './helperHostKept'
import { endRuns, getActivity, noteStopUnconfirmed } from './activity'
import { createHostStop, HOST_STOP_FIRST_MS } from './hostStopCore'
import { getState } from './store'
import { CODEX_GUARD_TOKEN_ENV, CODEX_GUARD_URL_ENV } from './codexGuardCore'
import { CODEX_TOOLS_TOKEN_ENV } from './deviceMcpHttpCore'
import { heldByStop } from '../shared/stopHold'
import { replacedBy } from '../shared/carriedOn'
import { releaseLine, UnattachedWatch, UNATTACHED_TAKE_BACK_MS, WATCH_EVERY_MS, type HostedRecordFacts } from './hungHelperCore'
import { setHostedRunning } from './ownSessionWorkers'

// The host's source (bundled as text by Vite) and its version, its hash. Loaded only when the host is used: modules
// that import this one load in tests under plain Node, whose resolvers don't know Vite's `?raw`.
let source: { text: string; version: string } | null = null
async function hostSource(): Promise<{ text: string; version: string }> {
  if (source) return source
  const text = (await import('./helper-host/host.mjs?raw')).default as string
  return (source = { text, version: createHash('sha256').update(text).digest('hex').slice(0, 12) })
}
export const hostVersion = async (): Promise<string> => (await hostSource()).version
const PROTOCOL = 1

export const BREAKAWAY_REFUSED =
  "Helpers can't keep running through restarts on this PC right now: Windows didn't let Evani.App start its helper host outside the app. Helpers work as before and carry on from their saved conversations after a restart."

const log = (line: string) => console.log(`[helper host] ${line}`)

// Whether the host is used, and its folder: helperHostKept.ts (light, so the activity log can ask it at load).
export { helperHostWanted, hostDir, noteKeptHelpers } from './helperHostKept'
const binDir = (): string => path.join(hostDir(), 'bin')

let current: HostConnection | null = null
let connecting: Promise<HostConnection | null> | null = null
let unavailable: string | null = null
let retryAfter = 0
const connections = new Map<number, HostConnection>() // every host this window talks to, by its pid
const procs = new Map<string, { proc: HostedProcess; runId: string; projectId: string }>() // by host session id

export function helperHostStatus(): { on: boolean; why?: string; version?: string; pid?: number } {
  return { on: helperHostWanted() && !unavailable, ...(unavailable ? { why: unavailable } : {}), ...(source ? { version: source.version } : {}), ...(current ? { pid: current.host.pid } : {}) }
}

// Whether the user was told (once a run) that helpers stop at a restart here.
let toldUnavailable = false
export function takeUnavailableNotice(): string | null {
  if (!unavailable || toldUnavailable || unavailable !== BREAKAWAY_REFUSED) return null
  toldUnavailable = true
  return unavailable
}

// The environment the host itself runs with: Evani.App's, without sign-in tokens or keys (each helper brings its own).
function hostEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/TOKEN|SECRET|PASSWORD|API_KEY|_KEY$|^ANTHROPIC_|^OPENAI|^CLAUDE_CODE_OAUTH/i.test(k)) env[k] = v
  return { ...env, ...extra }
}

// A program inside Evani.App's install folder runs from a copy in the host's own folder (helperHostClientCore.ts).
const stableProgram = (file: string, roots = installRoots()): string => copyOut(file, { roots, bin: binDir(), log })

function installRoots(): string[] {
  const out: string[] = []
  try {
    out.push(app.getAppPath())
  } catch {
    // Not in an app (tests).
  }
  if (process.resourcesPath) out.push(process.resourcesPath)
  // The Rust shell's own Node is in its install folder.
  if (process.env.EVANI_SHELL === '1') out.push(path.dirname(process.execPath))
  return out.filter(Boolean)
}

// What the host or a helper runs: under the name evani-inference.exe, so Task Manager folds them all under one entry
// (inferenceCopiesCore.ts, where the switch is), when this build has the Evani Inference program to fold them under.
function program(file: string, roots?: string[]): HostedProgram {
  return hostedProgram(stableProgram(file, roots), namedCopiesWanted() && !!inferenceFile(), { bin: binDir(), log })
}

// The host's script (this version) and how to run it with Node.
async function hostCommand(): Promise<{ node: HostedProgram; script: string; env: NodeJS.ProcessEnv; inference: HostedProgram | null }> {
  const { text, version } = await hostSource()
  const bin = binDir()
  fs.mkdirSync(bin, { recursive: true })
  const script = path.join(bin, `host-${version}.mjs`)
  if (!fs.existsSync(script)) {
    fs.writeFileSync(`${script}.${process.pid}.tmp`, text)
    fs.renameSync(`${script}.${process.pid}.tmp`, script)
  }
  // Electron's own binary needs ELECTRON_RUN_AS_NODE (and can't be copied alone); Node is copied out of the install folder.
  if (process.versions.electron) return { node: { command: process.execPath }, script, env: hostEnv({ ELECTRON_RUN_AS_NODE: '1' }), inference: null }
  const file = inferenceFile()
  return { node: program(process.execPath, [path.dirname(process.execPath), ...installRoots()]), script, env: hostEnv(), inference: file ? program(file) : null }
}

// The Evani Inference program above the host (docs/task-manager-names.md): Windows, the Rust shell, this build has it.
// It runs from a copy in the host's folder too, so it never holds the install folder during an update.
function inferenceFile(): string | null {
  if (process.platform !== 'win32' || process.env.EVANI_SHELL !== '1' || !process.resourcesPath) return null
  const file = path.join(process.resourcesPath, 'bin', 'evani-inference.exe')
  return fs.existsSync(file) ? file : null
}

async function launchHost(): Promise<HostFile> {
  const dir = hostDir()
  const { node, script, env, inference } = await hostCommand()
  const version = await hostVersion()
  // The helper host runs every helper's session: it refuses an outside debugger whenever the engine does (REPO-27).
  const starts = hostStarts({ node, args: [...noOutsideDebuggerFlags(process.execArgv), script, '--serve', '--dir', dir, '--version', version], inference })
  let failure: Error | null = null
  for (const start of starts) {
    if (failure) log(`Task Manager name: the host didn't start under the Evani Inference name (${failure.message}); starting it under its own name`)
    try {
      const h = await launchOnce(start, dir, env, version)
      // The renamed copies were what failed: not tried again until they next change.
      if (!start.named && failure) for (const p of [node, inference]) if (p?.fallback) markRefused(p.command)
      return h
    } catch (e) {
      failure = e as Error
      // Windows refusing the start outside the app's job has nothing to do with the name: helpers start the normal way.
      if (isBreakawayRefusal(failure.message)) throw failure
    }
  }
  throw failure
}

async function launchOnce(start: { command: string; args: string[] }, dir: string, env: NodeJS.ProcessEnv, version: string): Promise<HostFile> {
  const before = new Set(readHostFiles(dir).map((f) => f.pid))
  const child = spawn(start.command, start.args, { detached: true, stdio: 'ignore', windowsHide: true, cwd: dir, env })
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve())
    child.once('error', (e) => reject(e))
  })
  child.unref()
  const pid = child.pid
  for (let i = 0; i < 200; i++) {
    const h = startedHost(readHostFiles(dir), { pid, before, version })
    if (h) return h
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error('The helper host did not start in time.')
}

async function connectTo(h: HostFile): Promise<HostConnection> {
  const known = connections.get(h.pid)
  if (known && !known.closed) return known
  const c = await HostConnection.connect(h)
  connections.set(h.pid, c)
  c.on('close', () => {
    if (connections.get(h.pid) === c) connections.delete(h.pid)
    if (current === c) current = null
  })
  return c
}

// The host new helpers start on: this version's (started when there's none). Null: helpers start the normal way.
export async function helperHost(): Promise<HostConnection | null> {
  if (!helperHostWanted() || unavailable === BREAKAWAY_REFUSED) return null
  if (current && !current.closed) return current
  if (Date.now() < retryAfter) return null
  return (connecting ??= (async () => {
    try {
      fs.mkdirSync(hostDir(), { recursive: true })
      const version = await hostVersion()
      const found = readHostFiles(hostDir()).find((f) => f.version === version && f.protocol === PROTOCOL && !f.retiring)
      const c = await connectTo(found ?? (await launchHost()))
      current = c
      unavailable = null
      // Older hosts take no new helpers and exit once theirs have ended.
      for (const h of readHostFiles(hostDir())) if (h.version !== version && !h.retiring) void connectTo(h).then((o) => o.request('retire')).catch(() => {})
      return c
    } catch (e) {
      const message = (e as Error).message
      unavailable = isBreakawayRefusal(message) ? BREAKAWAY_REFUSED : `The helper host couldn't start: ${message}`
      retryAfter = Date.now() + 5 * 60_000
      log(unavailable)
      return null
    } finally {
      connecting = null
    }
  })())
}

export interface HostedMeta {
  threadAttempt?: string
  projectId: string
  runId: string
  sessionId: string
  worker: string
  project: string // its folder (the deny-list's "inside the project")
}

// The processes list's Stop all ends hosted helpers too (they aren't the process owner's).
let stopAllHooked = false
function hookStopAll(): void {
  if (stopAllHooked) return
  stopAllHooked = true
  alsoOnStopAll(() => {
    for (const { proc } of procs.values()) proc.kill()
  })
}

// startedAt: no later than its engine's start (when it is being started now, or its record's start when taken back), so
// what the engine starts can be told from older programs once it has ended (helperLeftovers.ts, SAFE-15).
function track(meta: { runId: string; projectId: string }, sid: string, proc: HostedProcess, stderr?: (data: string) => void, startedAt = Date.now()): void {
  hookStopAll()
  if (stderr) proc.stderr.on('data', (d) => stderr(String(d)))
  addHostedRun(meta.runId, meta.projectId, sid)
  procs.set(sid, { proc, runId: meta.runId, projectId: meta.projectId })
  noteHelperEngine(meta.projectId, meta.runId, sid, startedAt)
  proc.once('exit', () => {
    removeHostedRun(meta.runId, sid)
    procs.delete(sid)
    // Let go for a restart, or the link to it broke (a take-back that broke off): it still runs on its host, so nothing it
    // started is left over.
    if (!leaving && !(proc.brokeOff && !proc.engineExited)) helperEngineExited(meta.projectId, meta.runId, sid, proc.pid)
  })
}

// Whether this Claude session can live on the host: every one can. An Evani Cloud model talks to Evani.App's own local
// proxy, which moves at a restart, so it reaches it through the host's relay (its env says VIBEDECK_CLOUD_PROXY).
export const hostableClaude = (_options: Options): boolean => true
const isCloud = (env: Record<string, string | undefined> | undefined): boolean => env?.VIBEDECK_CLOUD_PROXY === '1' && !!env.ANTHROPIC_BASE_URL

// A worker's Claude Code started on the host: the SDK's own spawn goes there (its program copied out of the install
// folder), with the deny-list check first in its PreToolUse as an owned session has. Its returned handle is the
// OwnedSession the call site already uses.
export function hostClaude(options: Options, conn: HostConnection, meta: HostedMeta): OwnedSession {
  const owned = guardedSession(options, { project: meta.project, projectId: meta.projectId, runId: meta.runId })
  const sid = `${meta.runId}-${randomBytes(3).toString('hex')}`
  options.spawnClaudeCodeProcess = (o: SpawnOptions): SpawnedProcess => {
    const base = { kind: 'worker', engine: 'claude', projectId: meta.projectId, runId: meta.runId, sessionId: meta.sessionId, worker: meta.worker, threadAttempt: meta.threadAttempt }
    const spawn = { ...program(o.command), args: o.args, cwd: o.cwd, env: o.env }
    // An Evani Cloud model: its proxy address becomes a relay, so after a restart it reaches the proxy's new port, with
    // the proxy's new token for it (attachClaude).
    const env = o.env as Record<string, string | undefined>
    const start = isCloud(env)
      ? addRelay(conn, String(env.ANTHROPIC_BASE_URL), { cloud: String(env.ANTHROPIC_AUTH_TOKEN ?? '') }).then((r) => ({ engine: 'claude', spawn: { ...spawn, env: { ...env, ANTHROPIC_BASE_URL: r.url } }, meta: { ...base, relays: { cloud: r.key } } }))
      : { engine: 'claude', spawn, meta: base }
    const proc = new HostedProcess(conn, sid, { start })
    track(meta, sid, proc, options.stderr)
    return proc as unknown as SpawnedProcess
  }
  return owned
}

// After a restart: the SDK session for a helper already running on the host attaches to it (the whole of its events
// replayed, marked `_evaniReplay`, so its turn's state is rebuilt; nothing answered is asked again).
export function attachClaude(options: Options, conn: HostConnection, rec: HostedRecord, meta: { runId: string; projectId: string; project: string }, onProc?: (proc: HostedProcess) => void): OwnedSession {
  const owned = guardedSession(options, { project: meta.project, projectId: meta.projectId, runId: meta.runId })
  // An Evani Cloud model: its relay now reaches the proxy where it listens now, with its token for this model now
  // (options.env is built afresh for this window: threadDirect.ts helperSession). Sent before the attach, in order.
  const cloud = typeof rec.meta?.relays?.cloud === 'string' ? rec.meta.relays.cloud : ''
  const env = options.env as Record<string, string | undefined> | undefined
  if (cloud && isCloud(env)) void setRelay(conn, cloud, String(env!.ANTHROPIC_BASE_URL), { cloud: String(env!.ANTHROPIC_AUTH_TOKEN ?? '') }).catch((e) => log(`${rec.id}: its cloud relay couldn't be set: ${(e as Error).message}`))
  options.spawnClaudeCodeProcess = (): SpawnedProcess => {
    const proc = new HostedProcess(conn, rec.id, { attach: { from: 0, tagReplay: true } })
    proc.pid = rec.pid
    track(meta, rec.id, proc, options.stderr, rec.startedAt)
    onProc?.(proc)
    return proc as unknown as SpawnedProcess
  }
  return owned
}

// ---- OpenAI (Codex) helpers ----

const CODEX_NAMES = { guardUrl: CODEX_GUARD_URL_ENV, guardToken: CODEX_GUARD_TOKEN_ENV, toolsToken: CODEX_TOOLS_TOKEN_ENV }

export interface HostedCodex {
  // Its Codex started on the host (`codex app-server`, engine 'codex'; or `codex exec`, a plain engine), its guard and
  // tools addresses through relays. Throws only before anything started (the run starts the normal way then).
  start(): HostedProcess
}

// Prepared before its start: the relays, then a start the run's `start()` hands to its runner.
export async function hostCodex(conn: HostConnection, o: { exe: string; args: string[]; env: Record<string, string>; cwd: string; runtime: boolean; meta: { projectId: string; runId: string; worker: string; threadId?: string; mcpFingerprint?: string; threadAttempt?: string } }): Promise<HostedCodex> {
  const r = await relayCodexAddresses(conn, o.env, o.args, CODEX_NAMES)
  const sid = `${o.meta.runId}-${randomBytes(3).toString('hex')}`
  return {
    start: () => {
      const proc = new HostedProcess(conn, sid, {
        start: { engine: o.runtime ? 'codex' : 'plain', spawn: { ...program(o.exe), args: r.args, cwd: o.cwd, env: r.env }, meta: { kind: 'worker', engine: 'codex', runtime: o.runtime, ...o.meta, relays: r.relays } }
      })
      track(o.meta, sid, proc)
      return proc
    }
  }
}

// After a restart: its relays reach the guard and tools endpoint set up for this window, and its runner attaches to the
// running Codex (every event so far replayed).
export async function attachCodex(conn: HostConnection, rec: HostedRecord, o: { env: Record<string, string>; args: string[]; meta: { projectId: string; runId: string } }): Promise<HostedCodex> {
  const priorThrough = await repointCodexAddresses(conn, rec.meta?.relays, o.env, o.args, CODEX_NAMES, rec.id)
  return {
    start: () => {
      const proc = new HostedProcess(conn, rec.id, { attach: { from: 0, priorThrough } })
      proc.pid = rec.pid
      track(o.meta, rec.id, proc, undefined, rec.startedAt)
      return proc
    }
  }
}

// Stop: a hosted process is ended by its host (its whole tree), and only lets go while Evani.App leaves for a restart.
export const isHosted = (c: unknown): c is HostedProcess => c instanceof HostedProcess

// Restart & update: Evani.App is leaving. Every hosted helper is let go of (what was read is acknowledged), and from
// here a Stop or a closed input only lets go too, so nothing of the shutdown ends a helper that should carry on.
let leaving = false
export function leaveForRestart(): void {
  leaving = true
  setLeaving(true)
  for (const [sid, { proc, runId, projectId }] of procs) {
    proc.letGo()
    log(handOverLine(sid, projectId, runId, 'handed over to the helper host before close; it keeps running'))
  }
  log(`left ${procs.size} helper${procs.size === 1 ? '' : 's'} running for the restart`)
}

// The per-helper lines the next real update is checked by (app log, `[helper host]` prefix; the host's own log says
// `hand-over:` / `hand-back:` too). Pure, so the tests can pin the words.
export const handOverLine = (sid: string, projectId: string, runId: string, result: string): string => `hand-over: ${sid} (project ${projectId}, run ${runId}) ${result}`
export const handBackLine = (sid: string, projectId: string, runId: string, result: string): string => `hand-back: ${sid} (project ${projectId}, run ${runId}) ${result}`

// A take-back that broke off while its engine still runs on the host (threadDirect.ts reattachClaudeHelper,
// helperHostClientCore.ts afterTakeBack): it counts as working meanwhile and is taken back again a little later, on a
// fresh look at the host's record. 2026-11-03 (05:36 UTC): six live helpers' take-backs timed out and they were marked
// failed, while their engines ran on with nobody answering their questions.
export const TAKE_BACK_AGAIN_MS = 5_000
export function takeBackLater(projectId: string, runId: string, sid: string, hostPid: number, attempt: number, why: string): void {
  keepOnHost(runId, projectId)
  log(handBackLine(sid, projectId, runId, `the take-back broke off (${why}); it keeps running on the host and is taken back again (try ${attempt + 1})`))
  const t = setTimeout(() => void takeBackAgain(projectId, runId, sid, hostPid, attempt + 1).catch((e) => log(`${runId}: ${(e as Error).message}`)), TAKE_BACK_AGAIN_MS)
  t.unref?.()
}

async function takeBackAgain(projectId: string, runId: string, sid: string, hostPid: number, attempt: number): Promise<void> {
  // Not taken back: it ends as failed, so the usual resume carries it on from its saved conversation.
  const gone = (why: string, end = true) => {
    releaseKept(runId)
    log(handBackLine(sid, projectId, runId, `not taken back: ${why}`))
    if (end) endRuns(projectId, [runId], `It could not be taken back after the restart: ${why}.`, 'failed')
  }
  if (hasOwnSession(runId)) return gone('its run already carries on in a session of this window', false)
  const h = readHostFiles(hostDir()).find((f) => f.pid === hostPid)
  if (!h) return gone('its host has gone')
  let conn: HostConnection
  let rec: HostedRecord | undefined
  try {
    conn = await connectTo(h)
    rec = (await conn.list()).find((r) => r.id === sid)
  } catch (e) {
    return gone(`its host could not be reached (${(e as Error).message})`)
  }
  const run = getActivity(projectId).runs.find((r) => r.id === runId)
  if (!rec || !run) return gone(rec ? 'its run is no longer in the project' : 'its host no longer has it')
  // A Stop holds (stopHold.ts; the review's C-R1): stopped (or archived) while it waited to be taken back again, it is
  // never taken back: its engine is ended on the host and the run keeps its stopped end.
  if (heldByStop(run) || run.archived) {
    if (rec.state !== 'exited') void conn.request('kill', { sid }).catch(() => {})
    return gone('it was stopped on purpose, so the host was told to end it', false)
  }
  // Its end, if it ended meanwhile, is read the same way (the host answers a new session for an ended one).
  const td = await import('./threadDirect')
  const ok = await td.reattachClaudeHelper(projectId, run, conn, rec, attempt).catch((e) => (log(`${runId}: ${(e as Error).message}`), false))
  if (!ok) return gone('its engine could not be attached')
  log(handBackLine(sid, projectId, runId, `taken back after the reopen (try ${attempt + 1}); it kept running`))
}

export const CARRY_ON_AFTER_HOST_LOSS =
  'Evani.App restarted, and the background process that kept you running had stopped, so your session was reopened from its saved conversation. ' +
  'A step you were in the middle of may not have finished: check what is done, then carry on with the rest of your task. Never repeat a finished step or start another worker.'

// After a restart (pauseControl.ts resumeAfterRestart, before the plan): take back every helper the hosts kept, and
// carry on, from its saved conversation, each one whose host has gone (helperHostClientCore.ts reattachAll).
export async function reattachHostedHelpers(): Promise<{ reattached: string[]; ended: string[]; carriedOn: string[] }> {
  if (!helperHostWanted()) return { reattached: [], ended: [], carriedOn: [] }
  // One take-back at a time (the restart's own, the watch's and a thread tool's): two would attach twice.
  while (takingBack) await takingBack.catch(() => {})
  const run = (async () => {
    try {
      return await reattachKept()
    } finally {
      // Whatever wasn't reached (its record went, it couldn't be attached) takes the usual paths from here.
      releaseAllKept()
    }
  })()
  takingBack = run
  try {
    return await run
  } finally {
    if (takingBack === run) takingBack = null
    firstTakeBackDone = true
  }
}
let takingBack: Promise<unknown> | null = null
let firstTakeBackDone = false

// Take back one helper the host keeps running (its record), as the restart's take-back does: false when it wasn't
// (stopped: ended on the host instead; carried on by a newer session; its engine couldn't be attached).
async function takeBackRecord(projectId: string, runId: string, conn: HostConnection, rec: HostedRecord, how = 'after the reopen'): Promise<boolean> {
  const td = await import('./threadDirect')
  const run = getActivity(projectId).runs.find((r) => r.id === runId)
  if (!run) {
    log(handBackLine(rec.id, projectId, runId, 'not taken back: its run is no longer in the project'))
    return false
  }
  // One copy of a task: its run already carries on in a newer session of this window (started while this one was
  // away), so this older engine is ended rather than taken back beside it.
  if (hasOwnSession(runId)) {
    void conn.request('kill', { sid: rec.id }).catch(() => {})
    log(handBackLine(rec.id, projectId, runId, 'not taken back: its run already carries on in a newer session, so this older copy was ended'))
    return false
  }
  // Stopped while the hand-back was under way (a Stop holds, stopHold.ts): ended on the host, never taken back.
  if (heldByStop(run) || run.archived) {
    releaseKept(runId)
    if (rec.state !== 'exited') void conn.request('kill', { sid: rec.id }).catch(() => {})
    log(handBackLine(rec.id, projectId, runId, 'not taken back: it was stopped on purpose, so the host was told to end it'))
    return false
  }
  let ok = false
  try {
    if (rec.meta?.engine === 'codex') {
      const project = getState().projects.find((p) => p.id === projectId)
      ok = !!project && (await (await import('./workerAccount')).reattachCodexHelper(project, run, conn, rec))
    } else ok = rec.engine === 'claude' ? await td.reattachClaudeHelper(projectId, run, conn, rec) : false
  } catch (e) {
    log(handBackLine(rec.id, projectId, runId, `failed to take back: ${(e as Error).message}`))
    throw e
  } finally {
    releaseKept(runId)
  }
  log(handBackLine(rec.id, projectId, runId, ok ? `taken back ${how} (${rec.meta?.engine === 'codex' ? 'OpenAI' : rec.engine}); it kept running` : 'not taken back (its engine could not be attached)'))
  return ok
}

async function reattachKept(): Promise<{ reattached: string[]; ended: string[]; carriedOn: string[] }> {
  const td = await import('./threadDirect')
  const runOf = (projectId: string, runId: string) => getActivity(projectId).runs.find((r) => r.id === runId)
  const out = await reattachAll({
    dir: hostDir(),
    version: await hostVersion(),
    connect: connectTo,
    run: runOf,
    // A later worker carries its job on: its leftover engine is ended, never taken back (decideHosted).
    replaced: (projectId, runId) => {
      const runs = getActivity(projectId).runs
      const run = runs.find((r) => r.id === runId)
      return !!run && !!replacedBy(run, runs)
    },
    projectExists: (projectId) => getState().projects.some((p) => p.id === projectId),
    taken: (sid) => procs.has(sid),
    reattach: (projectId, runId, conn, rec: HostedRecord) => takeBackRecord(projectId, runId, conn, rec),
    // Its host has gone: Claude carries on from its saved conversation; OpenAI from its saved thread (a new app-server,
    // thread/resume), as a usage hold's carry-on does.
    carryOn: async (projectId, runId, rec) => {
      const run = runOf(projectId, runId)
      // A Stop holds (stopHold.ts): one stopped meanwhile is never carried on, and its start checks again (current).
      if (!run || heldByStop(run)) return
      const current = () => !heldByStop(runOf(projectId, runId))
      if (rec.meta?.engine === 'codex') {
        const project = getState().projects.find((p) => p.id === projectId)
        if (project) await (await import('./workerAccount')).resumeCodexHelper(project, run, CARRY_ON_AFTER_HOST_LOSS, [], current)
        return
      }
      await td.resumeClaudeHelper(projectId, run, CARRY_ON_AFTER_HOST_LOSS, current, true, { checkpointFromRecord: true, afterHostLoss: true })
    },
    log
  })
  if (out.reattached.length || out.carriedOn.length || out.ended.length) log(`after the restart: ${out.reattached.length} taken back, ${out.carriedOn.length} carried on from their saved conversations, ${out.ended.length} ended`)
  return out
}

// ---- Helpers no window took back (hungHelperCore.ts; 2026-11-19, Holy Hell) ----
// The restart's take-back runs only once the start counts as healthy (pauseControl.ts resumeAfterRestart). On 2026-11-19
// the update's new build and then the rolled-back previous one both reported a window error, so the start the owner kept
// using never took back the 5 helpers the host kept running: every step of theirs waited for a window, timed out and
// came back "not executed", and every check read them as "still working". Now a watch takes back any running helper on a
// live host that no window is attached to (seen so for UNATTACHED_TAKE_BACK_MS), and a start whose health check failed
// takes them back once the updater is done with it (takeBackLeftHelpers).

const watch = new UnattachedWatch()
const WATCH_TRIES = 3
const watchTries = new Map<string, number>() // host session id -> the watch's failed take-backs of it
function hostedFacts(): HostedRecordFacts[] {
  let records: HostedRecord[] = []
  try {
    records = readSavedSessions(hostDir())
  } catch {
    return []
  }
  const newest = newestStartByRun(records)
  return records
    .filter((r) => (r.startedAt ?? 0) >= (newest.get(String(r.meta?.runId ?? '')) ?? -1))
    .map((r) => ({
      id: r.id,
      runId: String(r.meta?.runId ?? ''),
      projectId: String(r.meta?.projectId ?? ''),
      state: r.state,
      attached: !!r.attached,
      hostAlive: pidAlive(r.hostPid),
      engineAlive: pidAlive(r.pid)
    }))
}

// Its engine on a helper host as the host saved it (thread_repair's hung look), or null when it has none running there.
export function hostedStateOf(runId: string): { sid: string; attached: boolean; takenHere: boolean; engineAlive: boolean; hostAlive: boolean; unattachedSince?: number } | null {
  if (!helperHostWanted()) return null
  const r = hostedFacts().find((x) => x.runId === runId && x.state === 'running')
  if (!r) return null
  const since = watch.since(r.id)
  return { sid: r.id, attached: r.attached, takenHere: procs.has(r.id), engineAlive: r.engineAlive, hostAlive: r.hostAlive, ...(since !== undefined ? { unattachedSince: since } : {}) }
}

// The timeline line, on the thread itself (loaded when used: the repair desk imports much of the app).
async function noteRelease(projectId: string, runId: string, text: string): Promise<void> {
  try {
    ;(await import('./threadRepair')).noteThreadAction(projectId, runId, 'self-heal', text)
  } catch {
    // Best effort: the take-back itself is logged.
  }
}

// Take back the given helpers (the watch's due ones, or every one unattached): each through the same steps as the
// restart's take-back. Returns the run ids taken back.
async function takeBackRecords(due: readonly HostedRecordFacts[], why: (r: HostedRecordFacts) => string): Promise<string[]> {
  if (!due.length || isLeaving()) return []
  while (takingBack) await takingBack.catch(() => {})
  const run = (async () => {
    const out: string[] = []
    const hosts = readHostFiles(hostDir())
    const byHost = new Map<number, HostConnection>()
    for (const d of due) {
      if (procs.has(d.id)) continue
      const rec0 = readSavedSessions(hostDir()).find((r) => r.id === d.id)
      const h = rec0 ? hosts.find((x) => x.pid === rec0.hostPid) : undefined
      if (!rec0 || !h) continue
      try {
        const conn = byHost.get(h.pid) ?? (await connectTo(h))
        byHost.set(h.pid, conn)
        // A fresh look at the host's own list: attached meanwhile (another window), or ended, is left as it is.
        const rec = (await conn.list()).find((r) => r.id === d.id)
        if (!rec || rec.attached || rec.state !== 'running') continue
        const words = why(d)
        if (await takeBackRecord(d.projectId, d.runId, conn, rec, 'by its watch')) {
          out.push(d.runId)
          watchTries.delete(d.id)
          void noteRelease(d.projectId, d.runId, releaseLine({ act: 'take-back', why: words }, 'self-heal'))
        } else watchTries.set(d.id, (watchTries.get(d.id) ?? 0) + 1)
      } catch (e) {
        watchTries.set(d.id, (watchTries.get(d.id) ?? 0) + 1)
        log(handBackLine(d.id, d.projectId, d.runId, `not taken back by its watch: ${(e as Error).message}`))
      }
    }
    return out
  })()
  takingBack = run
  try {
    return await run
  } finally {
    if (takingBack === run) takingBack = null
  }
}

let watchTimer: ReturnType<typeof setInterval> | null = null
// Started once at launch. Each look reads the hosts' saved records only; it acts on a helper seen unattached for
// UNATTACHED_TAKE_BACK_MS, and never while the restart's own take-back runs or a start is still being checked.
// Until the restart's own take-back has run once, the watch waits WATCH_FIRST_MS (it may still be on its way: the
// start-up gate, a slow PC); a start whose take-back never comes is covered by takeBackLeftHelpers and then by this.
export const WATCH_FIRST_MS = 10 * 60_000
const launchedAt = Date.now()
export function startUnattachedWatch(o: { checking: () => boolean }): void {
  if (watchTimer || !helperHostWanted()) return
  const look = () => {
    if (o.checking() || isLeaving() || takingBack) return
    if (!firstTakeBackDone && Date.now() - launchedAt < WATCH_FIRST_MS) return
    const now = Date.now()
    // One the watch couldn't take back WATCH_TRIES times (its run gone from every project, its engine refusing) is left to
    // the host's own orphan limit; the thread tools can still try it by name.
    const due = watch.look(hostedFacts(), now, (sid) => procs.has(sid)).filter((r) => (watchTries.get(r.id) ?? 0) < WATCH_TRIES)
    if (!due.length) return
    log(`watch: ${due.length} helper${due.length === 1 ? '' : 's'} on the host with no window attached for ${Math.round(UNATTACHED_TAKE_BACK_MS / 60_000)}+ min: taking ${due.length === 1 ? 'it' : 'them'} back`)
    void takeBackRecords(due, (r) => {
      const since = watch.since(r.id)
      const min = since !== undefined ? Math.max(1, Math.round((now - since) / 60_000)) : undefined
      return `its engine ran on the helper host with no Evani.App window attached${min ? ` for ${min} min` : ''} after a restart, so none of its steps could be answered`
    }).catch((e) => log(`watch: ${(e as Error).message}`))
  }
  watchTimer = setInterval(look, WATCH_EVERY_MS)
  watchTimer.unref?.()
}

// A start whose health check failed is still the app (the updater stopped a rejected start long ago): the restart's
// take-back never ran here, so every helper the host keeps with no window attached is taken back now.
export async function takeBackLeftHelpers(why: string): Promise<string[]> {
  if (!helperHostWanted() || firstTakeBackDone) return []
  const due = hostedFacts().filter((r) => r.runId && r.projectId && r.state === 'running' && !r.attached && r.hostAlive && r.engineAlive && !procs.has(r.id))
  releaseAllKept()
  firstTakeBackDone = true
  if (due.length) log(`${due.length} helper${due.length === 1 ? '' : 's'} the restart left on the host taken back now (${why})`)
  return takeBackRecords(due, () => `its engine ran on the helper host with no Evani.App window attached after a restart (${why}), so none of its steps could be answered`)
}

// thread_repair / thread_restart on a helper no window is attached to: taken back now.
export async function takeBackRunNow(projectId: string, runId: string, why: string): Promise<boolean> {
  const r = hostedFacts().find((x) => x.runId === runId && x.projectId === projectId && x.state === 'running' && !x.attached && x.engineAlive && x.hostAlive)
  if (!r) return false
  return (await takeBackRecords([r], () => why)).includes(runId)
}

// thread_restart fresh on a hung helper: its engine on the host is ended (a fresh worker takes the job on). True when
// the host was told to.
export async function endHostedEngine(runId: string): Promise<boolean> {
  const rec = readSavedSessions(hostDir()).find((r) => String(r.meta?.runId ?? '') === runId && r.state === 'running' && pidAlive(r.pid))
  const h = rec ? readHostFiles(hostDir()).find((x) => x.pid === rec.hostPid) : undefined
  if (!rec || !h) return false
  try {
    const conn = await connectTo(h)
    await conn.request('kill', { sid: rec.id })
    return true
  } catch {
    return false
  }
}

// ---- Stop of a helper on the host (hostStopCore.ts; the review's C-R2, C-T1, B7-R6) ----
// Its Stop reaches the host: the host is asked to end it (its existing `kill`) and the engine is checked until it has
// ended; until then the row says so in plain words, and it keeps trying while the engine runs.
const hostStop = createHostStop({
  records: (runId) => {
    try {
      return readSavedSessions(hostDir())
        .filter((r) => String(r.meta?.runId ?? '') === runId)
        .map((r) => ({ sid: r.id, pid: r.pid, hostPid: r.hostPid, startedAt: r.startedAt, exited: r.state === 'exited' }))
    } catch {
      return []
    }
  },
  alive: pidAlive,
  kill: async (hostPid, sid) => {
    const h = readHostFiles(hostDir()).find((f) => f.pid === hostPid)
    if (!h) return 'unreachable'
    let conn: HostConnection
    try {
      conn = await connectTo(h)
    } catch {
      return 'unreachable'
    }
    try {
      await conn.request('kill', { sid })
    } catch {
      // The host doesn't have it any more (it has ended); the next look checks its engine.
    }
    return 'sent'
  },
  stopped: (projectId, runId) => heldByStop(getActivity(projectId).runs.find((r) => r.id === runId)),
  mark: (projectId, runId, words) => noteStopUnconfirmed(projectId, runId, words),
  confirmed: (_projectId, runId) => releaseKept(runId),
  leaving: isLeaving,
  after: (ms, fn) => {
    const t = setTimeout(fn, ms)
    t.unref?.()
  },
  now: () => Date.now(),
  log: (line) => log(`stop: ${line}`)
})
// A session of this window's own was just told to stop (its engine ends by itself): looked at a little later.
setHostStopper((runId, projectId, own) => hostStop.stop(projectId, runId, own ? HOST_STOP_FIRST_MS : 250))
// A Stop of a helper still on the host that no window holds (the kept window long over): it reaches the host too.
setHostedRunning((runId) => {
  if (!helperHostWanted()) return null
  const r = hostedFacts().find((x) => x.runId === runId && x.state === 'running' && x.engineAlive && !procs.has(x.id))
  return r ? r.projectId : null
})

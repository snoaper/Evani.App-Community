// Starting provider sessions owned (rust-shell/DECISIONS.md Stage 1b, E3–E8):
// every Agent SDK call site passes its options through ownSession() before
// query(), and Codex's own spawns go through ownedSpawn(). The CLI stays the
// real, unmodified CLI: the same flags and environment; only the program the
// SDK starts is evani-launch, which puts the CLI in Evani.App's app job and a
// job of its own (Windows) or a process group of its own (macOS) before its
// first instruction. The owner (processJob.ts) then lists, stops, pauses and
// logs it. When the owner isn't running, everything here does nothing and
// sessions start exactly as before (E11).

import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import type { HookCallbackMatcher, Options } from '@anthropic-ai/claude-agent-sdk'
import { isDesktopApp } from './cliOnly'
import type { ProcSession } from '../shared/procs'
import { askWorkJob, nextRequest, onWorkJobLine, ownerOn, sendWorkJob, workJobStatus, type OwnerLaunch } from './processJob'
import type { DenyDecision, HelperLine } from './processJobCore'
import { smoothEnv, smoothFlags } from './smoothDesktop'
import {
  ADMIT_FRESH_MS,
  ADMIT_POLL_MS,
  LOAD_WAIT_MS,
  OWNER_ANSWER_MS,
  OWNER_START_WAIT_MS,
  admissionWords,
  appJobName,
  binaryNames,
  checkCommand,
  denyDecisionStands,
  denyHookAnswer,
  findOwnerBinaries,
  freezeCommand,
  isNativeProgram,
  launchArgs,
  newSessionId,
  prepareCommand,
  sessionLogName,
  sessionRow,
  sessionsCommand,
  stepOf,
  type OwnerBinaries,
  type SessionMeta
} from './procOwnerCore'

export type { SessionMeta } from './procOwnerCore'
import type { BypassAsks } from '../shared/bypass'
import { sessionSettingsWithModels } from '../shared/claudeAllowedModels'
import { withMoneyGuard } from './moneyGuard'
import { withSyncPublishGuard } from './syncPublishGuard'

let found: OwnerBinaries | null | undefined
let appDir = process.cwd()
let launcherPath = ''
let ownerData = '' // the owner's folder: its manifest, deny-list and session logs

// Where the two programs are (once). `appPath`: app.getAppPath(); `resourcesPath`: an installed copy's.
export function locateOwner(o: { appPath: string; resourcesPath?: string; dataDir: string }): { launch: OwnerLaunch | null; missing?: string } {
  appDir = o.appPath
  ownerData = path.join(o.dataDir, 'process-owner')
  found = findOwnerBinaries({
    platform: process.platform,
    outBin: path.join(__dirname, '..', 'bin'),
    resourcesBin: o.resourcesPath ? path.join(o.resourcesPath, 'bin') : undefined,
    repoDir: o.appPath,
    override: process.env.VIBEDECK_PROCOWN_DIR || undefined,
    exists: (f) => {
      try {
        return fs.statSync(f).isFile()
      } catch {
        return false
      }
    },
    readText: (f) => {
      try {
        return fs.readFileSync(f, 'utf8')
      } catch {
        return null
      }
    }
  })
  if (!found) return { launch: null, missing: `${binaryNames(process.platform).owner} isn't in this copy of Evani.App yet (Restart & update builds it)` }
  launcherPath = found.launcher
  return { launch: { owner: found.owner, launcher: found.launcher, dataDir: ownerData } }
}

// Where the owner keeps its files (empty before locateOwner).
export const ownerDataDir = (): string => ownerData

// The account a session runs on, in the processes list's words (index.ts sets
// how: the account's email, else its label). Never a token or a secret.
let nameAccount: (id: string) => string = (id) => id
export function setAccountNames(fn: (id: string) => string): void {
  nameAccount = fn
}
export function accountName(id: string): string {
  try {
    return nameAccount(id) || id
  } catch {
    return id
  }
}

// Settings' Claude Code path as given ("claude.exe" on PATH works too), made absolute.
function onPath(file: string): string {
  if (!file || path.isAbsolute(file) || /[\\/]/.test(file)) return file
  const names = process.platform === 'win32' && !/\.exe$/i.test(file) ? [`${file}.exe`, file] : [file]
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    for (const n of names) {
      const f = path.join(dir.replace(/^"|"$/g, ''), n)
      try {
        if (dir && fs.statSync(f).isFile() && !isDesktopApp(f)) return f // never a desktop app's copy (cliOnlyCore.ts)
      } catch {
        // Not here.
      }
    }
  }
  return file
}

// The SDK's own Claude Code binary, found the way the SDK finds it.
export function bundledClaude(): string | null {
  const exe = process.platform === 'win32' ? '.exe' : ''
  try {
    const req = createRequire(path.join(appDir, 'package.json'))
    const file = req.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude${exe}`)
    return fs.existsSync(file) ? file : null
  } catch {
    return null
  }
}

// ---- Live sessions: what Electron knows that the owner can't ----

interface Live {
  lastOutputMs: number
  idle: boolean // its last message ended a turn (or none came yet): it waits for the next prompt
  waiting: () => boolean
  bypass?: () => boolean // its permission mode now (it can change mid-session)
  asks?: () => BypassAsks // on Bypass, what you still want asked (Settings › Safety), read per step
  stop?: () => void | Promise<void> // close it the gentle way first (the SDK closes its input)
}
const live = new Map<string, Live>()

export interface OwnedSession {
  id: string | null // null: not owned (the owner isn't running, or the program can't be launched this way)
  // It said something just now (the stuck flag's "last output"). With the
  // message: a `result` means the turn is over and it waits for the next prompt.
  output(message?: { type?: string }): void
  waitingWhen(fn: () => boolean): void // whether it waits for the user (an answer, a permission, the next message)
  // Whether it is on Bypass now (the row's pill, and the safety list's asks give way on Bypass),
  // and what you still want asked there (spending money, publishing live: src/shared/bypass.ts).
  bypassWhen(fn: () => boolean, asks?: () => BypassAsks): void
  onStop(fn: () => void | Promise<void>): void // how Stop closes it gently before ending its job
  end(): void // its call site is done with it (the owner keeps what's left for `close`)
}

const NOT_OWNED: OwnedSession = { id: null, output() {}, waitingWhen() {}, bypassWhen() {}, onStop() {}, end() {} }

let warned = false

// Steps the safety list said to ask about, by tool use id: a chat on Bypass
// must still show its card for them (chat.ts asks safetyListAsked first).
const asked = new Map<string, { label: string; rule?: string; at: number }>()
const ASKED_KEEP_MS = 10 * 60_000

export function safetyListAsked(toolUseId: string | undefined): string | null {
  if (!toolUseId) return null
  const a = asked.get(toolUseId)
  return a ? a.label || 'a step on the safety list' : null
}

// The list's rule behind that ask ('edit-outside', …): a folder you allowed edits in answers
// only the list's "edit outside the project" ask, never another rule (chat.ts, editGrant.ts).
export function safetyListRule(toolUseId: string | undefined): string | null {
  return (toolUseId && asked.get(toolUseId)?.rule) || null
}

// The deny-list, first in every session's PreToolUse (E8): block, ask, or
// nothing; with no answer within 3 s the step goes ahead (the other hooks and
// Claude Code's own rules still apply).
function denyGuard(id: string, project: string): HookCallbackMatcher {
  return {
    hooks: [
      async (input: any) => {
        if (input?.hook_event_name !== 'PreToolUse') return {}
        const step = stepOf(input.tool_name, input.tool_input)
        if (!step) return {}
        const req = nextRequest()
        const line = await askWorkJob(checkCommand(req, id, step, project), req, OWNER_ANSWER_MS)
        if (line?.kind !== 'checked') return {}
        // An "outside the folder" ask about an ordinary command in the project is a mis-fire: no card (procOwnerCore.ts).
        // On Bypass, such an ask stands only for publishing live or a payment (bypassGate.ts).
        const entry = live.get(id)
        if (!denyDecisionStands(line.decision, input.tool_name, input.tool_input, project, entry?.bypass?.() ?? false, entry?.asks?.())) return {}
        if (line.decision?.action === 'ask' && typeof input.tool_use_id === 'string') {
          const now = Date.now()
          for (const [k, v] of asked) if (now - v.at > ASKED_KEEP_MS) asked.delete(k)
          asked.set(input.tool_use_id, { label: line.decision.label ?? '', ...(line.decision.rule ? { rule: line.decision.rule } : {}), at: now })
        }
        return denyHookAnswer(line.decision) as any
      }
    ]
  }
}

// The safety list's decision on one step of a run that isn't an Agent SDK session (a Codex
// worker's step, codexGuard.ts), which decides itself what an answer means: 'off' when the owner
// isn't running, 'no-answer' when it didn't answer in time, null for a step it doesn't check.
// `waitMs`: a longer wait for its second ask, after a busy PC kept it from answering (codexGuardCore.ts codexSafetyListHook).
export async function safetyListCheck(id: string, tool: string, input: unknown, project: string, waitMs = OWNER_ANSWER_MS): Promise<DenyDecision | null | 'off' | 'no-answer'> {
  if (!ownerOn()) return 'off'
  const step = stepOf(tool, input)
  if (!step) return null
  const req = nextRequest()
  const line = await askWorkJob(checkCommand(req, id, step, project), req, waitMs)
  if (!line) return ownerOn() ? 'no-answer' : 'off'
  return line.kind === 'checked' ? line.decision : 'no-answer'
}

// Make these SDK options start the CLI owned. Changes `options` in place and
// returns the session's handle. The CLI's flags and environment are untouched.
// `belowNormal`: it and all it starts run at "below normal" priority from the
// first instruction (Windows; a chat's sessions, workPriority.ts). Such work also
// joins the shared work job and gets the build tools' limits ("Keep my mouse and
// apps smooth", smoothDesktop.ts); Evani.App's own sessions (EVANI AI, App Studio) don't.
// Every session Evani.App starts (here, or on the helper host: guardedSession) may run the models that are on in
// Settings (Auto or Manual) and the one it asks for, whatever the account's own availableModels says
// (claudeAllowedModels.ts, REPO-20).
function allowModelsOn(options: Options): void {
  const allowed = sessionSettingsWithModels(options.settings, options.model, options.env as Record<string, string | undefined> | undefined)
  if (allowed) options.settings = allowed as Options['settings']
}

// `extra.runId`: a helper's own run, so the money block reads the mode its job was requested in (OWN-13).
export function ownSession(options: Options, meta: Omit<SessionMeta, 'provider' | 'bypass'> & { bypass?: boolean }, extra?: { programArgs?: string[]; belowNormal?: boolean; runId?: string }): OwnedSession {
  // CEO mode's money block (OWN-13, moneyGuard.ts): first in every session's PreToolUse, owned or not, in every mode.
  withMoneyGuard(options, { projectId: meta.projectId, project: meta.project, kind: (meta as { kind?: string }).kind, ...(extra?.runId ? { runId: extra.runId } : {}) })
  // A publish or push in a project synced with other PCs finds both PCs' git on the same version first (Sync with…).
  withSyncPublishGuard(options, { projectId: meta.projectId, project: meta.project })
  allowModelsOn(options)
  if (extra?.belowNormal) {
    const env = smoothEnv(options.env, meta.project)
    if (env) options.env = env
  }
  if (!ownerOn() || !launcherPath) return NOT_OWNED
  const o = options as Options & { onProcessSpawned?: (pid: number) => void }
  if (o.spawnClaudeCodeProcess || o.executableArgs?.length) return NOT_OWNED
  const program = o.pathToClaudeCodeExecutable ? onPath(o.pathToClaudeCodeExecutable) : bundledClaude()
  if (!program || !isNativeProgram(program, process.platform)) {
    if (!warned) console.warn(`[process owner] ${program || 'Claude Code'} isn't a program it can start directly; this session runs the older way`)
    warned = true
    return NOT_OWNED
  }
  const id = newSessionId(Date.now())
  const full: SessionMeta = { ...meta, provider: 'claude', bypass: meta.bypass ?? o.permissionMode === 'bypassPermissions' }
  if (!sendWorkJob(prepareCommand(id, full))) return NOT_OWNED
  o.pathToClaudeCodeExecutable = launcherPath
  o.executableArgs = launchArgs({ platform: process.platform, appPid: process.pid, id, program, programArgs: extra?.programArgs, belowNormal: extra?.belowNormal, smooth: extra?.belowNormal ? smoothFlags() : [] })
  const before = o.onProcessSpawned
  o.onProcessSpawned = (pid: number) => {
    sendWorkJob(`started ${id} ${pid}`)
    before?.(pid)
  }
  o.hooks = { ...(o.hooks ?? {}), PreToolUse: [denyGuard(id, meta.project), ...(o.hooks?.PreToolUse ?? [])] }
  const entry: Live = { lastOutputMs: Date.now(), idle: true, waiting: () => entry.idle }
  live.set(id, entry)
  return {
    id,
    output: (m) => {
      entry.lastOutputMs = Date.now()
      if (m?.type) entry.idle = m.type === 'result'
    },
    waitingWhen: (fn) => void (entry.waiting = fn),
    bypassWhen: (fn, asks) => {
      entry.bypass = fn
      if (asks) entry.asks = asks
    },
    onStop: (fn) => void (entry.stop = fn),
    end: () => void live.delete(id)
  }
}

// A session whose Claude Code runs on the helper host (helperHost.ts): never the owner's (its jobs end with Evani.App,
// and the owner's stop-all and reaper would end it at a restart), but with the same deny-list check first in its
// PreToolUse and the same live facts (Bypass, what still asks). The host ends it with its process tree on Stop.
export function guardedSession(options: Options, meta: { project: string; projectId: string; runId?: string }): OwnedSession {
  // CEO mode's money block (OWN-13, moneyGuard.ts), as in ownSession; and the synced projects' publish check.
  withMoneyGuard(options, { projectId: meta.projectId, project: meta.project, kind: (meta as { kind?: string }).kind, ...(meta.runId ? { runId: meta.runId } : {}) })
  withSyncPublishGuard(options, { projectId: meta.projectId, project: meta.project })
  allowModelsOn(options)
  const id = `hosted-${newSessionId(Date.now())}`
  if (ownerOn()) options.hooks = { ...(options.hooks ?? {}), PreToolUse: [denyGuard(id, meta.project), ...(options.hooks?.PreToolUse ?? [])] }
  const entry: Live = { lastOutputMs: Date.now(), idle: true, waiting: () => entry.idle }
  live.set(id, entry)
  return {
    id: null,
    output: (m) => {
      entry.lastOutputMs = Date.now()
      if (m?.type) entry.idle = m.type === 'result'
    },
    waitingWhen: (fn) => void (entry.waiting = fn),
    bypassWhen: (fn, asks) => {
      entry.bypass = fn
      if (asks) entry.asks = asks
    },
    onStop: (fn) => void (entry.stop = fn),
    end: () => void live.delete(id)
  }
}

// A provider program Evani.App starts itself (Codex's sign-in): owned the same
// way when the owner runs, otherwise started directly. No shell either way.
// `belowNormal`: work (a Codex worker), as ownSession's.
export function ownedSpawn(program: string, args: string[], opts: SpawnOptions, meta: Omit<SessionMeta, 'bypass'>, extra?: { belowNormal?: boolean }): ChildProcess {
  if (extra?.belowNormal) {
    const env = smoothEnv(opts.env, meta.project)
    if (env) opts = { ...opts, env }
  }
  if (!ownerOn() || !launcherPath || !isNativeProgram(program, process.platform)) return spawn(program, args, { windowsHide: true, ...opts, shell: false })
  const id = newSessionId(Date.now())
  if (!sendWorkJob(prepareCommand(id, { ...meta, bypass: false }))) return spawn(program, args, { windowsHide: true, ...opts, shell: false })
  const child = spawn(launcherPath, launchArgs({ platform: process.platform, appPid: process.pid, id, program, programArgs: args, belowNormal: extra?.belowNormal, smooth: extra?.belowNormal ? smoothFlags() : [] }), { windowsHide: true, ...opts, shell: false })
  if (child.pid) sendWorkJob(`started ${id} ${child.pid}`)
  return child
}

// A helper Evani.App runs itself on an agent's behalf (desktop control's
// driver, cuaDriver.ts): started through the launcher into the app job, so it
// ends with Evani.App even after a crash (Windows; null: start it directly).
// `gpuHelper` (ComfyUI, the local video model): it joins the shared work job too,
// at below-normal priority (never idle) with quiet disk and memory while "Keep my mouse and apps smooth" is on.
export function appOwnedCommand(program: string, args: string[], o: { belowNormal?: boolean; gpuHelper?: boolean } = {}): { file: string; args: string[] } | null {
  if (process.platform !== 'win32' || !ownerOn() || !launcherPath || !isNativeProgram(program, process.platform)) return null
  return {
    file: launcherPath,
    args: ['--app-job', appJobName(process.pid), ...(o.belowNormal ? ['--below-normal'] : []), ...(o.gpuHelper ? smoothFlags({ gpuHelper: true }) : []), '--', program, ...args]
  }
}

// Others Evani.App runs for its sessions that Stop all ends too (desktop control's driver).
const stopAllAlso = new Set<() => void>()
export function alsoOnStopAll(fn: () => void): void {
  stopAllAlso.add(fn)
}

// ---- The processes list ----

// The session rows, with the stuck flag worked out from what Electron knows.
// Null: the owner runs but didn't answer in time (the list keeps its last rows).
export async function ownedSessions(): Promise<ProcSession[] | null> {
  if (!ownerOn()) return []
  const facts: Record<string, { lastOutputMs: number; waiting: boolean }> = {}
  for (const [id, l] of live) {
    let waiting = false
    try {
      waiting = l.waiting()
    } catch {
      // Not known: not waiting.
    }
    facts[id] = { lastOutputMs: l.lastOutputMs, waiting }
  }
  const req = nextRequest()
  const line = await askWorkJob(sessionsCommand(req, facts), req, 8000)
  if (line?.kind !== 'sessions') return ownerOn() ? null : []
  const rows = line.views.map((v) => sessionRow(v, os.cpus().length, 'Evani.App')).filter((s): s is ProcSession => !!s && s.state !== 'stopped')
  for (const r of rows) {
    try {
      const now = live.get(r.id)?.bypass?.()
      if (now !== undefined) r.bypass = now
    } catch {
      // As it started.
    }
  }
  return rows
}

// Stop: the gentle close first (its input closed), then the owner ends its job
// and checks that nothing of it remains (P4).
export async function stopOwnedSession(id: string): Promise<{ ok: boolean; remaining: number; error?: string }> {
  if (!ownerOn()) return { ok: false, remaining: 0, error: "Evani.App's process helper isn't running." }
  try {
    await live.get(id)?.stop?.()
  } catch {
    // The owner ends it anyway.
  }
  const req = nextRequest()
  const line = await askWorkJob(`stop ${req} ${id}`, req, 30_000)
  if (line?.kind !== 'stopped') return { ok: false, remaining: 0, error: "The process helper didn't answer in time." }
  live.delete(id)
  return line.remaining > 0 ? { ok: false, remaining: line.remaining, error: `${line.remaining} of its processes couldn't be ended.` } : { ok: true, remaining: 0 }
}

// Stop all: every session Evani.App owns, and everything each one started.
export async function stopAllOwned(): Promise<{ ok: boolean; sessions: number; remaining: number; error?: string }> {
  for (const fn of stopAllAlso) {
    try {
      fn()
    } catch {
      // Its own problem; the sessions still stop.
    }
  }
  if (!ownerOn()) return { ok: false, sessions: 0, remaining: 0, error: "Evani.App's process helper isn't running." }
  await Promise.all([...live.values()].map(async (l) => l.stop?.()).map((p) => p.catch(() => {})))
  const req = nextRequest()
  const line = await askWorkJob(`stop-all ${req}`, req, 45_000)
  if (line?.kind !== 'stopped-all') return { ok: false, sessions: 0, remaining: 0, error: "The process helper didn't answer in time." }
  live.clear()
  return { ok: line.remaining === 0, sessions: line.sessions, remaining: line.remaining, ...(line.remaining ? { error: `${line.remaining} processes couldn't be ended.` } : {}) }
}

// The session's log file (P10): every command and file change it asked for,
// with the safety list's decision. The owner's answer, else where it writes
// them (a session from an earlier run, or the owner not running now).
export async function ownedSessionLog(id: string): Promise<string | null> {
  const req = nextRequest()
  const line = await askWorkJob(`log ${req} ${id}`, req, OWNER_ANSWER_MS)
  if (line?.kind === 'log' && line.path) return line.path
  if (!ownerData) return null
  const file = path.join(ownerData, 'session-logs', sessionLogName(id))
  return fs.existsSync(file) ? file : null
}

// ---- Starting under load (P7): the PC under 70%, at most 12 sessions ----

let lastAdmit: { start: boolean; reason: string; at: number } | null = null

// May one more session start now? With no answer, yes.
export async function admitSession(): Promise<{ start: boolean; reason: string }> {
  const req = nextRequest()
  const line = await askWorkJob(`admit ${req}`, req, OWNER_ANSWER_MS)
  const a = line?.kind === 'admit' ? { start: line.start, reason: line.reason } : { start: true, reason: '' }
  lastAdmit = { ...a, at: Date.now() }
  return a
}

// Whether a chat about to start should wait (chat.ts), without waiting to find
// out: the owner's last answer (asked again now for the next start), or the
// owner still starting. Null: start now. Nothing waits without the owner (E11).
export function admissionHold(): string | null {
  const s = workJobStatus()
  if (s.mode === 'owner' && s.state === 'starting') return 'the process helper is starting'
  if (!ownerOn()) return null
  const a = lastAdmit
  void admitSession()
  return a && !a.start && Date.now() - a.at < ADMIT_FRESH_MS ? a.reason || 'waiting for room' : null
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// Wait until one more session may start. True: start it now; false: cancelled.
// Says why it waits (once per reason). The ceiling of 12 waits as long as it
// takes; a busy PC at most LOAD_WAIT_MS, then it starts with a note.
export async function waitForRoom(o: { notice: (text: string) => void; cancelled: () => boolean; pollMs?: number; loadWaitMs?: number }): Promise<boolean> {
  const since = Date.now()
  let said = ''
  for (;;) {
    if (o.cancelled()) return false
    const s = workJobStatus()
    if (s.mode === 'owner' && s.state === 'starting') {
      // The helper is a moment from ready; a session started before then wouldn't be owned.
      if (Date.now() - since > OWNER_START_WAIT_MS) return true
      await sleep(200)
      continue
    }
    if (!ownerOn()) return true
    const a = await admitSession()
    if (o.cancelled()) return false
    if (a.start) {
      if (said) o.notice('There’s room now: starting.')
      return true
    }
    const words = admissionWords(a.reason, Date.now() - since, o.loadWaitMs ?? LOAD_WAIT_MS)
    if (words.go) {
      o.notice(words.text)
      return true
    }
    if (words.kind !== said) o.notice(words.text)
    said = words.kind
    await sleep(o.pollMs ?? ADMIT_POLL_MS)
  }
}

// Pausing one job's processes (jobFreeze.ts, Windows): null when the owner can't do it now.
export async function ownerFreeze(action: 'suspend' | 'resume', procs: readonly { pid: number; created: string }[]): Promise<Map<string, string> | null> {
  if (!ownerOn() || process.platform !== 'win32') return null
  const req = nextRequest()
  const command = freezeCommand(req, action, procs)
  if (!command) return new Map()
  const line = await askWorkJob(command, req, 30_000)
  if (line?.kind !== 'froze') return null
  return new Map(line.items.map((i) => [`${i.pid}:${i.created}`, i.status]))
}

export const ownerSafety = (): { full: boolean; note?: string } => {
  const s = workJobStatus()
  if (ownerOn()) return { full: true }
  return { full: false, ...(s.limited ? { note: s.limited } : {}) }
}

// Test copies only (headless, VIBEDECK_PROCOWN_TEST=1): scripts/procown-check.mjs
// starts a stand-in CLI (procown-fixture) through the real SDK and this path.
if (process.env.VIBEDECK_HEADLESS === '1' && process.env.VIBEDECK_PROCOWN_TEST === '1') {
  // What the owner said from its first line on (its `reaped` line comes before anyone can attach).
  const said: HelperLine[] = []
  onWorkJobLine((l) => void (said.length < 2000 && said.push(l)))
  ;(globalThis as any).__vibedeckProcOwnTest = {
    status: () => workJobStatus(),
    lines: () => said,
    start: async (o: { program: string; args: string[]; cwd: string; name?: string; bypass?: boolean; projectId?: string }) => {
      const { query } = await import('@anthropic-ai/claude-agent-sdk')
      const options: Options = { cwd: o.cwd, pathToClaudeCodeExecutable: o.program, persistSession: false, settingSources: [] }
      const s = ownSession(options, { name: o.name ?? 'Test session', account: 'Test account', project: o.cwd, projectId: o.projectId ?? 'test-project', kind: 'test', bypass: o.bypass }, { programArgs: o.args })
      const q = query({ prompt: 'test', options })
      s.onStop(() => q.close())
      void (async () => {
        try {
          for await (const _ of q) s.output()
        } catch {
          // The stand-in never answers: the SDK gives up when it is stopped.
        }
      })()
      return { id: s.id, launcher: options.pathToClaudeCodeExecutable, args: options.executableArgs }
    },
    sessions: () => ownedSessions(),
    stop: (id: string) => stopOwnedSession(id),
    stopAll: () => stopAllOwned()
  }
}

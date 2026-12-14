// "Approve Windows admin prompts for jobs", wired up (SAFE-33, docs/admin-prompts.md; the order of checks and the
// session are adminPromptsCore.ts's, the words and the switch src/shared/adminPrompts.ts's). Loaded at start-up from
// index.ts (setupAdminPrompts):
//
//   - the switch lives in settings.json as adminPrompts { on, pc }, bound to this PC and Windows user; only its own
//     channel (adminPrompts:set, from Evani.App's own window) changes it, never Settings' general save. It counts as on
//     only with the switch's record too, which the elevated helper itself writes when the owner switches it on (S6);
//   - the admin helper: its two programs (evani-admin.exe, evani-admin-risky-command.exe), signed by the release
//     build, whose SHA-256s this version carries (resources/app/admin-helper.json, written by package.mjs). The first
//     approved session copies them from resources/bin into %ProgramData%\Evani.App\bin (Administrators only) after
//     checking them; every later start runs them from there, checked again each time (S1). A test instance (headless)
//     may name a debug build in EVANI_ADMIN_EXE; nothing else can point it anywhere;
//   - Evani.App vouches for its own brokers over a pipe of this process (AdminVoucher, S2);
//   - run_as_admin's guard: the command goes through the same checks as that agent's own PowerShell step would
//     (private data, stopping Evani.App or shared processes, the keys folder, a browser on the owner's screen, the
//     safety list and its "ask before deleting outside the project", M2), then the spend gate (bypassGate.ts), then
//     the deny list, then the helper;
//   - Off and quit end every helper at once (its broker is told to stop, its stdin closed, then ended by its PID).
// Evani.Link's jobs and the other PC never reach it: the only way in is this in-process tool and Evani.App's own window.

import { app, ipcMain, shell } from 'electron'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ADMIN_IDLE_MINUTES,
  ADMIN_SESSION_ABOUT,
  ADMIN_SETUP_ABOUT,
  adminPromptsOn,
  adminSettingOf,
  availabilityOf,
  mergeLogs,
  parseProbe,
  pcIdOf,
  SWITCH_RECORD_NAME,
  switchRecordOn,
  type AdminAvailability,
  type AdminProbe,
  type AdminPromptsView
} from '../shared/adminPrompts'
import { gateOf } from '../shared/bypassGate'
import { spendVerdict } from '../shared/moneyGuard'
import type { Project } from '../shared/types'
import { getActivity, onHookEvent } from './activity'
import {
  AdminBroker,
  AdminSessions,
  AdminVoucher,
  adminDeletes,
  adminExpectOf,
  adminOutcomeText,
  firewallProgramsOf,
  guardRefusalOf,
  logMonths,
  noteLine,
  noteOf,
  runAsAdmin,
  SPEND_WHY,
  timeoutMsOf,
  wrapBroker,
  type AdminExpect,
  type AdminNote,
  type AdminRequest,
  type BrokerLaunch
} from './adminPromptsCore'
import { ADMIN_TOOL_FULL_NAME, setAdminDesk, type ToolResult } from './adminPromptsTool'
import { ADMIN_HELPER_IDLE_MINUTES, ADMIN_UNHELD_IDLE_MINUTES, REQUEST_ADMIN_TOOL_FULL_NAME } from '../shared/adminJobs'
import { adminJobs, adminToolResult, configureAdminJobs, setupAdminJobs } from './adminJobs'
import { askMaxWaitMinutes } from '../shared/askUser'
import { appKillHook } from './appKillGuard'
import { browserLaunchHook } from './browserLaunchGuard'
import { dataGuardHook } from './dataGuard'
import { CODEX_RUN_META } from './deviceMcpHttpCore'
import { readHookAnswer } from './gateChainCore'
import { fromOwnWindow, headless, NOT_OWN_WINDOW, registeredChannels } from './health'
import { keyGuardHookAsync } from './keyFolderGate'
import { ceoOnNow, spendContextFor } from './moneyGuard'
import { safetyListCheck } from './procOwner'
import { denyDecisionStands } from './procOwnerCore'
import { getState, updateState } from './store'
import { remotePairedDevices, remotePhonesPaired } from './remote'

const EXE = 'evani-admin.exe'
const RISKY_EXE = 'evani-admin-risky-command.exe'
const thisPc = (): string => pcIdOf(os.hostname(), os.userInfo().username)

function exists(f: string): boolean {
  try {
    return fs.statSync(f).isFile()
  } catch {
    return false
  }
}

// A test instance only (headless, its own data folder): a debug build, which alone honours the test switches, and a
// test folder standing in for %ProgramData%\Evani.App.
const testExe = (): string | null => (headless && process.env.EVANI_ADMIN_EXE ? process.env.EVANI_ADMIN_EXE : null)
const testRoot = (): string | null => (headless && process.env.EVANI_ADMIN_TEST_ROOT ? process.env.EVANI_ADMIN_TEST_ROOT : null)

/** %ProgramData%\Evani.App: the helper's protected folders (admin-log, bin, switch). */
const programDataFolder = (): string => testRoot() ?? path.join(process.env.ProgramData || 'C:\\ProgramData', 'Evani.App')

/** The admin helper as this copy of Evani.App installed it (resources/bin), or null when this copy has none. */
export function helperExe(): string | null {
  if (process.platform !== 'win32') return null
  const t = testExe()
  if (t) return exists(t) ? t : null
  if (!app.isPackaged) return null
  const f = path.join(process.resourcesPath, 'bin', EXE)
  return exists(f) ? f : null
}

// ---- Its fingerprints (S1): carried by this version, never read from the helper itself ----

const sha256Of = (f: string): string | null => {
  try {
    return createHash('sha256').update(fs.readFileSync(f)).digest('hex')
  } catch {
    return null
  }
}

let expectCache: AdminExpect | null | undefined
function expected(): AdminExpect | null {
  if (expectCache !== undefined) return expectCache
  const t = testExe()
  if (t) {
    // A test instance's debug build: its own files as they are now (a release build carries them from package.mjs).
    const admin = sha256Of(t)
    const risky = sha256Of(path.join(path.dirname(t), RISKY_EXE))
    expectCache = admin && risky ? { admin, risky } : null
    return expectCache
  }
  try {
    expectCache = app.isPackaged ? adminExpectOf(JSON.parse(fs.readFileSync(path.join(process.resourcesPath, 'app', 'admin-helper.json'), 'utf8'))) : null
  } catch {
    expectCache = null
  }
  return expectCache
}

/** Whether a folder's two programs are the ones this version was built with. */
function programsMatch(dir: string, want: AdminExpect | null): boolean {
  return !!want && sha256Of(path.join(dir, EXE)) === want.admin && sha256Of(path.join(dir, RISKY_EXE)) === want.risky
}

// ---- Can it work here (the helper's own probe, kept a minute) ----

let probed: { at: number; probe: AdminProbe | null } | null = null
function probe(): Promise<AdminProbe | null> {
  const exe = helperExe()
  if (!exe) return Promise.resolve(null)
  if (probed && Date.now() - probed.at < 60_000) return Promise.resolve(probed.probe)
  return new Promise((resolve) => {
    execFile(exe, ['--probe'], { windowsHide: true, timeout: 10_000 }, (err, stdout) => {
      const p = err ? null : parseProbe(String(stdout))
      probed = { at: Date.now(), probe: p }
      resolve(p)
    })
  })
}
const availability = async (): Promise<AdminAvailability> => {
  const a = availabilityOf(process.platform, process.platform === 'win32' && helperExe() ? await probe() : null)
  if (a.ok && !expected()) return { ok: false, code: 'no-helper', why: 'This copy of Evani.App doesn’t carry its admin helper’s fingerprints, so it won’t start it.' }
  return a
}

// ---- The broker, a plain child of this process ----

const voucher = new AdminVoucher()

function launchBroker(): BrokerLaunch {
  const installed = helperExe()
  if (!installed) throw new Error('the admin helper isn’t part of this copy of Evani.App')
  const want = expected()
  // S1: the protected copy when it is this version's; otherwise the installed one, and this start copies it there.
  const protectedBin = path.join(programDataFolder(), 'bin')
  const fromProtected = !testExe() && exists(path.join(protectedBin, EXE)) && programsMatch(protectedBin, want)
  const exe = fromProtected ? path.join(protectedBin, EXE) : installed
  const env: Record<string, string | undefined> = { ...process.env }
  // The test switches reach only a test instance's debug build (a release build doesn't even have them: N9).
  if (!headless) for (const k of Object.keys(env)) if (/^EVANI_ADMIN_TEST_/.test(k)) delete env[k]
  const proc = wrapBroker(spawn(exe, ['--broker', '--app-pid', String(process.pid)], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env }))
  return {
    proc,
    install: !fromProtected && !testExe(),
    // Again once the broker holds both programs: nothing can swap them between this check and Windows' prompt.
    verify: async () => (programsMatch(path.dirname(exe), want) ? null : 'the admin helper’s programs don’t match the ones this version of Evani.App was built with, so they weren’t started')
  }
}

let viewChanged: () => void = () => {}

// ---- The logs ----

const appLogFile = (): string => path.join(app.getPath('userData'), 'admin-prompts', 'refusals.jsonl')
const unsentFile = (): string => path.join(app.getPath('userData'), 'admin-prompts', 'unsent-notes.json')
const helperLogFolder = (): string => path.join(programDataFolder(), 'admin-log')

function appLog(n: AdminNote): void {
  try {
    fs.mkdirSync(path.dirname(appLogFile()), { recursive: true })
    fs.appendFileSync(appLogFile(), noteLine(n))
  } catch {
    // The agent is still told why; only the log line is missing.
  }
  viewChanged()
}

const sessions = new AdminSessions({
  launch: launchBroker,
  setup: () => {
    const expect = expected()
    return expect ? { voucher, expect, pc: thisPc() } : null
  },
  // Job end replaces the idle end (the owner, 18 Nov 2026): the session stays while any job's yes is live and ends when
  // the last one ends; the helper's own end is only a last resort past the longest yes.
  idleMinutes: () => ADMIN_HELPER_IDLE_MINUTES,
  holds: () => adminJobs.liveCount(),
  unheldIdleMs: ADMIN_UNHELD_IDLE_MINUTES * 60_000,
  appLog,
  changed: () => viewChanged(),
  // S2: notes not yet in the helper's protected log survive a restart.
  loadQueue: () => {
    try {
      return JSON.parse(fs.readFileSync(unsentFile(), 'utf8'))
    } catch {
      return null
    }
  },
  saveQueue: (notes) => {
    try {
      const f = unsentFile()
      fs.mkdirSync(path.dirname(f), { recursive: true })
      const tmp = `${f}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(notes))
      fs.renameSync(tmp, f)
    } catch {
      // Kept in memory; the next note tries again.
    }
  }
})

configureAdminJobs({
  ready: async () => {
    if (!isOn()) return { ok: false, off: true, why: '' }
    const a = await availability()
    return a.ok ? { ok: true } : { ok: false, off: false, why: a.why }
  },
  // A job's yes, No and end, and one command's answer on the phone: into the helper's protected log (or queued for it).
  log: (e) =>
    sessions.note(noteOf({ command: e.command ?? '', who: { project: e.project, job: e.job, agent: e.agent, jobId: e.jobId } }, e.kind, e.why ?? '', e.kind, new Date(e.at), { by: e.by, code: e.code })),
  changed: () => {
    sessions.check()
    viewChanged()
  },
  switchPhones: () => adminSettingOf((getState().settings as { adminPrompts?: unknown }).adminPrompts)?.phones ?? []
})

const readText = (f: string): string => {
  try {
    return fs.readFileSync(f, 'utf8')
  } catch {
    return ''
  }
}
const readLogs = () => {
  const helper = logMonths().map((n) => readText(path.join(helperLogFolder(), n))).join('\n')
  return mergeLogs(helper, readText(appLogFile()), 200)
}

// ---- The switch: the setting AND the helper's own record (S6) ----

function switchRecords(): string[] {
  const dir = path.join(programDataFolder(), 'switch')
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => SWITCH_RECORD_NAME.test(n))
      .map((n) => readText(path.join(dir, n)))
  } catch {
    return []
  }
}
const isOn = (): boolean => adminPromptsOn(getState().settings as { adminPrompts?: unknown }, thisPc()) && switchRecordOn(switchRecords(), thisPc())

// ---- Who asks (the PreToolUse hook saw the call first: tool use id -> agent) ----

const callers = new Map<string, { projectId: string; agentId: string }>()
onHookEvent((project, event, _activity, input) => {
  if (event !== 'PreToolUse' || (input?.tool_name !== ADMIN_TOOL_FULL_NAME && input?.tool_name !== REQUEST_ADMIN_TOOL_FULL_NAME) || !input.tool_use_id) return
  callers.set(String(input.tool_use_id), { projectId: project.id, agentId: input.agent_id || 'orchestrator' })
  while (callers.size > 200) callers.delete(callers.keys().next().value!)
})

function callerOf(projectId: string, extra: unknown): string {
  const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta
  const run = meta?.[CODEX_RUN_META]
  if (typeof run === 'string' && run && getActivity(projectId).runs.some((r) => r.id === run)) return run
  const id = meta?.['claudecode/toolUseId']
  const seen = typeof id === 'string' ? callers.get(id) : undefined
  if (!seen || seen.projectId !== projectId) return ''
  callers.delete(id as string)
  return seen.agentId
}

const jobOf = (projectId: string, agentId: string): string | undefined => (agentId ? getActivity(projectId).runs.find((r) => r.id === agentId)?.task?.slice(0, 300) : undefined)

// ---- The checks before the helper ----

async function guardOf(project: Project, agentId: string, command: string, cwd: string): Promise<string | null> {
  // The command as that agent's own PowerShell step.
  const step = { hook_event_name: 'PreToolUse', tool_name: 'PowerShell', tool_input: { command }, cwd: cwd || project.path, agent_id: agentId || undefined, tool_use_id: '' }
  const reads = [dataGuardHook(project.id, step, project.path), appKillHook(step), await keyGuardHookAsync(project.id, step, project.path), browserLaunchHook(step)].map(readHookAnswer)
  // A step the hooks already stopped never asks the safety list too.
  if (reads.some((r) => r.deny || r.ask)) return guardRefusalOf(reads, null)
  const safety = await safetyListCheck(agentId || 'orchestrator', 'PowerShell', { command }, project.path)
  // M2: the safety list's "ask before deleting outside the project" stands exactly as it would for this agent's own
  // PowerShell step (its hook drops it only for an ordinary command in the project); with no safety list, Evani.App's
  // own delete check.
  return guardRefusalOf(reads, safety, {
    stands: (d) => denyDecisionStands(d, 'PowerShell', { command }, project.path, false),
    deletes: () => adminDeletes(command, project.path)
  })
}

// The Bypass gate's reading of the command; in CEO mode also CEO mode's own money reading (scripts it runs, hidden
// text, paid per-use services: the eighth review's MF2). A reading that throws counts as spending (SF8: fail closed).
const spendOf = (project: Project, command: string, cwd?: string): string | null => {
  try {
    const g = gateOf('PowerShell', { command }, project.path)
    if (g.kind !== 'allow') return `${SPEND_WHY} (${g.why})`
    if (!ceoOnNow(project.id)) return null
    const s = spendVerdict('PowerShell', { command }, spendContextFor(project.path, project.id, cwd || project.path))
    return s ? `${SPEND_WHY} (${s.why})` : null
  } catch {
    return `${SPEND_WHY} (Evani.App couldn’t read the command)`
  }
}

function ownFolders(): string[] {
  const out = [app.getPath('userData'), path.join(process.env.ProgramData || 'C:\\ProgramData', 'Evani.App')]
  if (app.isPackaged) out.push(process.resourcesPath)
  if (process.env.EVANI_SHELL_EXE) out.push(path.dirname(process.env.EVANI_SHELL_EXE))
  return out
}

// ---- The one-time set-up's firewall rules ----

function whereAll(names: string[]): Promise<{ name: string; path: string }[]> {
  return new Promise((resolve) => {
    const where = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'where.exe')
    execFile(where, names, { windowsHide: true, timeout: 10_000 }, (_err, stdout) => {
      const lines = String(stdout ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      resolve(lines.map((p) => ({ path: p, name: path.basename(p) })))
    })
  })
}
let programsFound: { at: number; list: ReturnType<typeof firewallProgramsOf> } | null = null
async function setupPrograms(): Promise<ReturnType<typeof firewallProgramsOf>> {
  if (programsFound && Date.now() - programsFound.at < 120_000) return programsFound.list
  const list = firewallProgramsOf(await whereAll(['node.exe', 'python.exe', 'py.exe', 'deno.exe', 'bun.exe']), exists)
  programsFound = { at: Date.now(), list }
  return list
}

let firewallChecked: { at: number; done: boolean } | null = null
function firewallDone(): Promise<boolean> {
  if (firewallChecked && Date.now() - firewallChecked.at < 120_000) return Promise.resolve(firewallChecked.done)
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return new Promise((resolve) => {
    // Reading the rules needs no admin rights.
    execFile(ps, ['-NoProfile', '-NonInteractive', '-Command', "(Get-NetFirewallRule -Group 'Evani.App jobs' -ErrorAction SilentlyContinue | Measure-Object).Count"], { windowsHide: true, timeout: 15_000 }, (_e, out) => {
      const done = Number(String(out ?? '').trim()) > 0
      firewallChecked = { at: Date.now(), done }
      resolve(done)
    })
  })
}

// ---- The tool ----

setAdminDesk({
  async run(project, args, extra): Promise<ToolResult> {
    const agentId = callerOf(project.id, extra)
    const req: AdminRequest = {
      command: String(args?.command ?? ''),
      cwd: typeof args?.cwd === 'string' ? args.cwd : undefined,
      timeoutMinutes: typeof args?.timeout_minutes === 'number' ? args.timeout_minutes : undefined,
      reason: typeof args?.reason === 'string' ? args.reason.slice(0, 160) : undefined,
      who: { project: project.name, ...(jobOf(project.id, agentId) ? { job: jobOf(project.id, agentId) } : {}), ...(agentId ? { agent: agentId } : {}) }
    }
    const signal = (extra as { signal?: AbortSignal } | undefined)?.signal
    const o = await runAsAdmin(req, {
      on: isOn,
      availability,
      job: () => adminJobs.gate(project.id, agentId),
      askCommand: (grant, r, rule, why) => adminJobs.askCommand(grant, agentId, { command: r.command, cwd: r.cwd ?? '', timeoutMs: timeoutMsOf(r.timeoutMinutes) }, rule, why, { waitMs: askMaxWaitMinutes(getState().settings) * 60_000, signal }),
      phoneRoute: () => adminJobs.commandPhoneReady(),
      guard: (r) => guardOf(project, agentId, r.command, r.cwd ?? ''),
      spend: (r) => spendOf(project, r.command, r.cwd),
      ownFolders,
      run: (mode, r, about) => sessions.run(mode, r, about),
      noteRefusal: (r, rule, why) => sessions.note(noteOf(r, rule, why, 'refused'))
    })
    viewChanged()
    return { content: [{ type: 'text', text: adminOutcomeText(o) }], ...(o.kind === 'ran' && o.result.exit === 0 && !o.result.timedOut ? {} : { isError: true }) }
  },
  // request_admin_for_job: the job's one ask, at its start.
  async requestJob(project, args, extra): Promise<ToolResult> {
    const agentId = callerOf(project.id, extra)
    const r = await adminJobs.requestJob(project.id, agentId, args, { waitMs: askMaxWaitMinutes(getState().settings) * 60_000, signal: (extra as { signal?: AbortSignal } | undefined)?.signal })
    viewChanged()
    return adminToolResult(r)
  }
})

// ---- Settings ----

async function view(): Promise<AdminPromptsView> {
  const avail = await availability()
  const s = sessions.view()
  const programs = avail.ok ? await setupPrograms() : []
  return {
    platform: process.platform,
    availability: avail,
    on: isOn(),
    helper: s.helper,
    ...(s.helperPid ? { helperPid: s.helperPid } : {}),
    ...(s.since ? { since: s.since } : {}),
    ...(s.lastUse ? { lastUse: s.lastUse } : {}),
    idleMinutes: ADMIN_IDLE_MINUTES,
    firewall: { programs, done: avail.ok ? await firewallDone() : false },
    log: readLogs().slice(0, 50),
    logFolder: helperLogFolder(),
    ...(probed?.probe?.signed ? { signed: probed.probe.signed } : {}),
    jobs: adminJobs.list(),
    phonePaired: remotePhonesPaired(),
    phones: phonesView()
  }
}

// S8: the paired phones by name: those paired when the switch was turned on, and those since.
function phonesView(): { command: string[]; since: string[] } {
  const kept = new Set(adminSettingOf((getState().settings as { adminPrompts?: unknown }).adminPrompts)?.phones ?? [])
  const all = remotePairedDevices()
  return { command: all.filter((d) => kept.has(d.id)).map((d) => d.name), since: all.filter((d) => !kept.has(d.id)).map((d) => d.name) }
}

function saveSwitch(on: boolean): void {
  // S8: the phones paired now are the ones that may answer a risky command until it is switched on again.
  const phones = on ? remotePairedDevices().map((d) => d.id).slice(0, 50) : []
  updateState((st) => {
    ;(st.settings as { adminPrompts?: unknown }).adminPrompts = { on, pc: thisPc(), at: Date.now(), ...(on ? { phones } : {}) }
  })
}

async function setSwitch(on: boolean): Promise<{ ok: boolean; error?: string }> {
  if (!on) {
    saveSwitch(false)
    // Every job's yes ends, and every waiting card is called off, before the helper goes.
    adminJobs.revokeAll('switched-off')
    // A running session's helper removes the switch's record first (S6).
    sessions.stop({ switchOff: true })
    return { ok: true }
  }
  const avail = await availability()
  if (!avail.ok) return { ok: false, error: avail.why }
  // You are here and just switched it on: Windows asks for the session's one yes now, and the helper writes the
  // switch's record (reason "switch"). Only then is it on; a No leaves it off.
  if (sessions.current()) sessions.stop()
  const b = await sessions.ensure(ADMIN_SESSION_ABOUT, 'switch')
  if (b instanceof AdminBroker || b.ok) {
    saveSwitch(true)
    viewChanged()
    return { ok: true }
  }
  saveSwitch(false)
  viewChanged()
  return { ok: false, error: b.code === 'declined' ? 'You answered No in Windows’ prompt, so it stays off.' : `It stays off: ${b.why}.` }
}

async function setup(remove: boolean): Promise<{ ok: boolean; error?: string; text?: string }> {
  if (!isOn()) return { ok: false, error: 'Switch on “Approve Windows admin prompts for jobs” first.' }
  const programs = remove ? [] : await setupPrograms()
  if (!remove && !programs.length) return { ok: false, error: 'Neither Node nor Python was found on this PC, so there is nothing to set up yet.' }
  const b = await sessions.ensure(ADMIN_SETUP_ABOUT, 'setup')
  if (!(b instanceof AdminBroker)) return { ok: false, error: b.ok ? 'the admin helper ended' : b.why }
  const a = remove ? await b.firewallRemove() : await b.firewall(programs)
  firewallChecked = null
  viewChanged()
  if (!a.ok) return { ok: false, error: a.why }
  if (a.result.exit !== 0) return { ok: false, error: a.result.why || a.result.stderr.slice(-300) || `the set-up ended with exit code ${a.result.exit ?? '?'}` }
  return { ok: true, text: remove ? 'The firewall permissions were removed.' : `Done: ${programs.map((p) => p.name).join(', ')} may accept connections from your home network.` }
}

let started = false
export function setupAdminPrompts(o: { send?: (channel: string) => void } = {}): void {
  if (started) return
  started = true
  viewChanged = () => o.send?.('adminPrompts:changed')
  setupAdminJobs()
  // Quit (or a crash: the broker's stdin closes by itself) ends every helper.
  app.on('will-quit', () => {
    sessions.stop()
    voucher.close()
  })
  const own = (fn: (...a: any[]) => unknown) => async (event: Electron.IpcMainInvokeEvent, ...a: any[]) => {
    if (!fromOwnWindow(event.sender)) throw new Error(NOT_OWN_WINDOW)
    return fn(...a)
  }
  ipcMain.handle('adminPrompts:view', own(() => view()))
  ipcMain.handle('adminPrompts:set', own((on: unknown) => setSwitch(on === true)))
  ipcMain.handle('adminPrompts:setup', own((remove: unknown) => setup(remove === true)))
  ipcMain.handle('adminPrompts:openLog', own(async () => {
    const f = helperLogFolder()
    const err = fs.existsSync(f) ? await shell.openPath(f) : 'Nothing has been run as administrator yet, so there is no log folder.'
    return err ? { ok: false, error: err } : { ok: true }
  }))
  for (const c of ['adminPrompts:view', 'adminPrompts:set', 'adminPrompts:setup', 'adminPrompts:openLog']) registeredChannels.add(c)
}

// Wires desktop control (desktopControlCore.ts) to the real Cua Driver
// (cuaDriver.ts), the low-priority helper (desktopProbeCore.ts), the window
// (the "Claude is using <app>" bar, approval cards, Settings) and the global
// Stop hotkey (Ctrl+Alt+Esc, only while a session controls the computer).
//
//   desktop:update        the bar's state (who is using which app, cards)
//   desktop:setupStatus   "Set up computer control" progress
//
// Its files live in <profile>/desktop-control: the driver, approvals.json
// (apps allowed "Always"), settings.json (the on/off switch and "Remember apps
// I always allow") and logs/ (one append-only action log per session, also
// shown in that session's Log in the Processes list).
//
// An administrator can stop "Always" being saved for everyone on the PC with
// %ProgramData%\Evani.App\policy.json: { "desktopControl": { "allowSavedApprovals": false } }.
// Evani.App only reads that file.

import { app, BrowserWindow, globalShortcut, ipcMain, Notification, powerMonitor, screen, shell, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Project } from '../shared/types'
import { onHookEvent } from './activity'
import { createDriverProcess, driverInstalled, pathsFor, setupDriver, setupRunning } from './cuaDriver'
import type { SetupStatus } from './cuaDriverSetupCore'
import { alsoOnStopAll, appOwnedCommand } from './procOwner'
import { nativePointerContext, nativePointerDrag } from './desktopPointer'
import { isPremium, onPremiumChange, requirePremium } from './entitlement' // desktop app control is part of Premium
import { premiumRefusal } from '../shared/entitlement'
import {
  createActionLog,
  createApprovals,
  createDesktopControl,
  createLock,
  desktopClaims,
  desktopLogLines,
  desktopOwnerLine,
  logNamePart,
  rememberRule,
  tierFor,
  type ApprovalChoice,
  type ApprovalFile,
  type ApprovalRequest,
  type Controller,
  type DesktopControl,
  type DesktopStatus
} from './desktopControlCore'
import { PROBE_CSHARP, PROBE_SCRIPT, createLineRpc, identityOf, passwordFieldsOf, type AppIdentity, type LineRpc } from './desktopProbeCore'
import { DESKTOP_TOOL_PREFIX, setDesktopHandlers } from './desktopTool'
import { CODEX_RUN_META } from './deviceMcpHttpCore'
import { headless, registeredChannels, untrustedSenders } from './health'
import { redactSecrets } from './secretRedact'
import { appExe } from './appExe'
import { onOpenCards, ownerAskedFor, ownerWordLine } from './ownerGrants'

export const STOP_HOTKEY = 'Control+Alt+Escape'
export const STOP_HOTKEY_TEXT = 'Ctrl+Alt+Esc'
const PROBE_IDLE_MS = 2 * 60_000
const PROBE_EXIT_GRACE_MS = 5000

let ui: WebContents | null = null
let control: DesktopControl | null = null
let lastSetup: SetupStatus = { stage: 'idle', text: '' }

const root = () => path.join(app.getPath('userData'), 'desktop-control')
const settingsFile = () => path.join(root(), 'settings.json')

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}
function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
  fs.renameSync(tmp, file)
}

interface DesktopSettingsFile {
  enabled?: boolean
  rememberApprovals?: boolean
}
const readSettings = (): DesktopSettingsFile => readJson<DesktopSettingsFile>(settingsFile()) ?? {}
const writeSettings = (patch: DesktopSettingsFile): void => writeJson(settingsFile(), { ...readSettings(), ...patch })
const enabled = (): boolean => readSettings().enabled === true
const policyFile = () => path.join(process.env.ProgramData || 'C:\\ProgramData', 'Evani.App', 'policy.json')
const remember = () => rememberRule(readSettings(), readJson(policyFile()))
const installed = (): boolean => process.platform === 'win32' && driverInstalled(app.getPath('userData'))

function send(channel: string, ...args: unknown[]): void {
  if (ui && !ui.isDestroyed()) ui.send(channel, ...args)
}

// ---- The helper ----

let probe: { child: ChildProcess; rpc: LineRpc } | null = null
let probeIdle: ReturnType<typeof setTimeout> | null = null

function probeRpc(): LineRpc {
  if (probeIdle) clearTimeout(probeIdle)
  probeIdle = setTimeout(stopProbe, PROBE_IDLE_MS)
  probeIdle.unref?.()
  if (probe) return probe.rpc
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const child = spawn(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(PROBE_SCRIPT, 'utf16le').toString('base64')], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, VD_PROBE_CS: PROBE_CSHARP }
  })
  if (child.pid) {
    try {
      os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
    } catch {
      // Normal priority, then.
    }
  }
  const rpc = createLineRpc((line) => void child.stdin?.write(line))
  child.stdout?.on('data', (c) => rpc.feed(c))
  child.stdin?.on('error', () => undefined)
  const gone = () => {
    rpc.closed('The helper stopped.')
    if (probe?.child === child) probe = null
  }
  child.on('exit', gone)
  child.on('error', gone)
  probe = { child, rpc }
  return rpc
}

function stopProbe(): void {
  const p = probe
  probe = null
  if (!p) return
  try {
    p.child.stdin?.end() // it exits when its input closes
  } catch {
    p.child.kill()
  }
  // One that doesn't exit by itself is ended (it starts nothing of its own).
  if (p.child.exitCode === null && p.child.signalCode === null) {
    const t = setTimeout(() => {
      if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill()
    }, PROBE_EXIT_GRACE_MS)
    t.unref?.()
    p.child.once('exit', () => clearTimeout(t))
  }
}

async function ask(op: string, params: Record<string, unknown>): Promise<any> {
  const rpc = probeRpc()
  try {
    await rpc.ready
  } catch (e) {
    // It never got going (or stopped): start afresh next time.
    if (probe?.rpc === rpc) stopProbe()
    throw e
  }
  try {
    return await rpc.ask(op, params)
  } catch (e) {
    // Stuck on a request: start afresh next time rather than queue behind it.
    if ((e as Error).message === 'The helper took too long.' && probe?.rpc === rpc) stopProbe()
    throw e
  }
}

// ---- Cards ----

const waiting = new Map<string, (c: ApprovalChoice) => void>()
const notices = new Map<string, Notification>()

// The same card as a "needs you" card (source 'desktop'): in the asking job's chat and on the paired phone, answerable
// there (the owner, 2026-12-08: his keyboard and mouse were dead, he was on his phone, and the card was only on the PC).
// attention.ts wires it (raiseAttention / settleAttention) and sends the card's answer back with answerDesktopCard.
export interface DesktopCardWiring {
  raise(r: ApprovalRequest): boolean
  close(key: string, why: string): void
}
let cardWiring: DesktopCardWiring | null = null
export function setDesktopCardWiring(w: DesktopCardWiring | null): void {
  cardWiring = w
}
export const desktopCardKey = (id: string): string => `desktop:${id}`
/** The card's answer (the owner's own, on the PC's chat or the paired phone): false when it no longer waits. */
export function answerDesktopCard(key: string, choice: ApprovalChoice): boolean {
  const id = key.startsWith('desktop:') ? key.slice('desktop:'.length) : ''
  const done = id ? waiting.get(id) : undefined
  if (!done) return false
  done(choice)
  return true
}

function showWindow(): void {
  const win = ui && !ui.isDestroyed() ? BrowserWindow.fromWebContents(ui) : null
  if (!win) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function askCard(r: ApprovalRequest, signal: AbortSignal): Promise<ApprovalChoice> {
  return new Promise((resolve) => {
    const done = (c: ApprovalChoice) => {
      if (!waiting.has(r.id)) return
      waiting.delete(r.id)
      notices.get(r.id)?.close()
      notices.delete(r.id)
      try {
        cardWiring?.close(desktopCardKey(r.id), c === 'deny' ? 'It was answered (not allowed) or it stopped waiting.' : 'It was allowed.')
      } catch {
        // The chat card is a copy: the bar's answer stands either way.
      }
      resolve(c)
    }
    waiting.set(r.id, done)
    signal.addEventListener('abort', () => done('deny'), { once: true })
    try {
      cardWiring?.raise(r)
    } catch (e) {
      console.warn(`The desktop card couldn't go to the chat and phone: ${(e as Error).message}`)
    }
    if (!headless && Notification.isSupported()) {
      const title =
        r.kind === 'pointer' ? `Allow one mouse drag in ${r.app}?` : r.kind === 'foreground' ? `${r.app} needs to come to the front` : r.kind === 'open' ? `The agent wants to open ${r.app}` : `The agent wants to use ${r.app}`
      const n = new Notification({ title: redactSecrets(title), body: `${r.projectName}: allow it or say no in Evani.App or on your paired phone.` })
      n.on('click', showWindow)
      notices.set(r.id, n)
      n.show()
    }
  })
}

// ---- Hotkeys ----

let stopKey = false
let escKey = false
function hotkeys(on: { stop: boolean; escape: boolean }): void {
  if (headless) return
  if (on.stop !== stopKey) {
    stopKey = on.stop
    if (on.stop) globalShortcut.register(STOP_HOTKEY, () => control?.stop())
    else globalShortcut.unregister(STOP_HOTKEY)
  }
  // Plain Esc only while an app is in front for Claude (a foreground swap).
  if (on.escape !== escKey) {
    escKey = on.escape
    if (on.escape) globalShortcut.register('Escape', () => control?.stop())
    else globalShortcut.unregister('Escape')
  }
}

// ---- Who called: tool_use id -> agent (as askUserControl.ts does) ----

const callers = new Map<string, { projectId: string; agentId: string }>()
onHookEvent((project, event, _a, input) => {
  if (event === 'PreToolUse' && String(input?.tool_name ?? '').startsWith(DESKTOP_TOOL_PREFIX) && input.tool_use_id) {
    callers.set(String(input.tool_use_id), { projectId: project.id, agentId: input.agent_id || 'orchestrator' })
    while (callers.size > 200) callers.delete(callers.keys().next().value!)
  }
  if (!control) return
  if (event === 'UserPromptSubmit') control.userMessage(project.id)
  // A turn or a worker ended: it lets go of the computer.
  else if (event === 'Stop') control.release({ projectId: project.id, agentId: 'orchestrator' })
  else if (event === 'SubagentStop' && input?.agent_id) control.release({ projectId: project.id, agentId: String(input.agent_id) })
})

export function controllerOf(project: Project, extra: unknown): Controller {
  const id = (extra as { _meta?: Record<string, unknown> })?._meta?.['claudecode/toolUseId']
  const who = typeof id === 'string' ? callers.get(id) : undefined
  if (who && typeof id === 'string') callers.delete(id)
  const run = (extra as { _meta?: Record<string, unknown> })?._meta?.[CODEX_RUN_META]
  return { projectId: project.id, agentId: typeof run === 'string' && run ? run : who?.projectId === project.id ? who.agentId : 'orchestrator', projectName: project.name }
}

// ---- Start ----

function createControl(): DesktopControl {
  const userData = app.getPath('userData')
  // Started inside Evani.App's app job when the process owner runs, so it ends
  // with Evani.App even after a crash; Stop all in the processes list ends it too.
  const driver = createDriverProcess({ userData, version: app.getVersion(), wrap: (exe, args) => appOwnedCommand(exe, args, { belowNormal: true }) })
  alsoOnStopAll(() => {
    if (control) control.stop() // as the Stop button: ends the action, the driver and the hold on the PC
    else driver.stop()
  })
  const logs = path.join(root(), 'logs')
  const approvalsFile = path.join(root(), 'approvals.json')
  let tick: ReturnType<typeof setInterval> | null = null
  const lock = createLock({
    onChange: (holder) => {
      if (holder && !tick) tick = setInterval(() => control?.tick(), 5000)
      if (!holder && tick) {
        clearInterval(tick)
        tick = null
      }
    }
  })
  return createDesktopControl({
    pointerContext: nativePointerContext,
    pointerDrag: nativePointerDrag,
    call: (tool, args, signal, timeoutMs) => driver.call(tool, args, signal, timeoutMs),
    tools: () => driver.tools(),
    stopDriver: () => driver.stop(),
    identity: async (pids) => {
      const raw = await ask('identity', { pids })
      return (Array.isArray(raw) ? raw : [raw]).map(identityOf).filter((x): x is AppIdentity => !!x)
    },
    passwords: async (windowId) => passwordFieldsOf(await ask('passwords', { hwnd: windowId })),
    hosted: async (windowId) => Number(await ask('hosted', { hwnd: windowId })) || 0,
    sample: async () => {
      const cursor = screen.getCursorScreenPoint()
      const fg = await ask('foreground', {}).catch(() => null)
      return { cursor, foregroundPid: fg && Number(fg.pid) > 0 ? Number(fg.pid) : null }
    },
    idleMs: () => powerMonitor.getSystemIdleTime() * 1000,
    own: () => ({ pids: new Set([process.pid, ...app.getAppMetrics().map((m) => m.pid)]), exe: appExe() }),
    ask: askCard,
    // The owner's own typed message (only Evani.App's owner paths feed it: ownerGrants.ts) settles the card for the job.
    ownerWord: (c, r) => desktopOwnerLine(r, (claim, accept) => ownerWordLine(c.projectId, c.agentId, `desktop ${r.kind}`, { app: r.app }, { claim, ...(accept ? { accept } : {}) })),
    ownerAsked: (c, r) => ownerAskedFor(c.projectId, c.agentId, desktopClaims(r).claims),
    status: (s: DesktopStatus) => send('desktop:update', s),
    hotkeys,
    approvals: createApprovals({ load: () => readJson<ApprovalFile>(approvalsFile), save: (f) => writeJson(approvalsFile, f) }, Date.now, () => remember().on),
    lock,
    log: createActionLog({
      runId: `${Date.now().toString(36)}`,
      append: (file, line) => {
        fs.mkdirSync(logs, { recursive: true })
        fs.appendFileSync(path.join(logs, file), line)
      },
      redact: redactSecrets
    }),
    now: Date.now,
    sleep: (ms, signal) =>
      new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new Error('aborted'))
        const t = setTimeout(resolve, ms)
        signal?.addEventListener('abort', () => (clearTimeout(t), reject(new Error('aborted'))), { once: true })
      }),
    newId: () => randomUUID(),
    installed,
    enabled
  })
}

// A desktop card already open when the owner's message asking for it arrives is settled as his This time (ownerGrants.ts
// settleOpen). A browser or money app's card isn't: only a message naming it would do, so it stays for his click.
onOpenCards((projectId) =>
  (control?.status().requests ?? [])
    .filter((r) => r.projectId === projectId && !r.viewOnly)
    .map((r) => ({ agentId: r.agentId || 'orchestrator', tool: `desktop ${r.kind}`, input: { app: r.app }, claim: desktopClaims(r).claims[0], settle: () => void answerDesktopCard(desktopCardKey(r.id), 'session') }))
)

export function setDesktopUi(webContents: WebContents): void {
  ui = webContents
}

export function registerDesktopControl(isMainWindow: (sender: WebContents) => boolean): void {
  control = createControl()
  setDesktopHandlers({
    ready: () => isPremium() && installed() && enabled(),
    release: (projectId, runId) => control?.release({ projectId, agentId: runId }, true),
    call: async (project, name, args, extra) => {
      if (!isPremium()) return { content: [{ type: 'text', text: premiumRefusal('desktop') }], isError: true }
      const c = controllerOf(project, extra)
      const a = args ?? {}
      if (!control) return { content: [{ type: 'text', text: 'Desktop control is not available.' }], isError: true }
      const meta = extra as { _meta?: Record<string, unknown>; signal?: AbortSignal }
      const signal = meta?._meta?.[CODEX_RUN_META] ? meta.signal : undefined
      if (name === 'windows') return control.windows(c, signal)
      if (name === 'open') return control.open(c, a.app, signal)
      if (name === 'read') return control.read(c, a, signal)
      if (name === 'look') return control.look(c, a, signal)
      if (name === 'act') return control.act(c, a, signal)
      return { content: [{ type: 'text', text: `Unknown desktop tool ${name}.` }], isError: true }
    }
  })
  const only =
    (fn: (...args: unknown[]) => unknown) =>
    (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      if (untrustedSenders.has(event.sender) || !isMainWindow(event.sender)) throw new Error('Only Evani.App’s own window can change computer control.')
      return fn(...args)
    }
  const add = (channel: string, fn: (...args: unknown[]) => unknown) => {
    ipcMain.handle(channel, only(fn))
    registeredChannels.add(channel)
  }
  const view = () => ({
    ...control!.status(),
    supported: process.platform === 'win32',
    setup: { ...lastSetup, running: setupRunning() },
    approvals: control ? approvalsList() : [],
    remember: remember().on,
    rememberLocked: remember().locked,
    hotkey: STOP_HOTKEY_TEXT,
    logFolder: path.join(root(), 'logs')
  })
  add('desktop:status', () => view())
  add('desktop:setup', async () => {
    if (process.platform !== 'win32') return view()
    requirePremium('desktop')
    const r = await setupDriver(app.getPath('userData'), (s) => {
      lastSetup = s
      send('desktop:setupStatus', s)
    })
    // Set up from Settings: switched on (it's what the user asked for).
    if (r.ok) writeSettings({ enabled: true })
    control?.refresh()
    return view()
  })
  add('desktop:setEnabled', (on) => {
    if (on === true) requirePremium('desktop')
    writeSettings({ enabled: on === true })
    if (on !== true) control?.stop()
    control?.refresh()
    return view()
  })
  add('desktop:setRemember', (on) => {
    // An administrator's policy wins: the switch can't turn it back on.
    if (!remember().locked) writeSettings({ rememberApprovals: on === true })
    control?.refresh()
    return view()
  })
  add('desktop:removeApproval', (key) => {
    if (typeof key === 'string') control?.forgetApproval(key)
    return view()
  })
  add('desktop:stop', () => {
    control?.stop()
    return view()
  })
  add('desktop:resume', () => {
    control?.resume()
    return view()
  })
  add('desktop:answer', (id, choice) => {
    const c = choice === 'always' || choice === 'session' ? choice : 'deny'
    if (typeof id === 'string') waiting.get(id)?.(c)
    return view()
  })
  // Premium ends: any session using the computer stops now (the switch is kept for when it's back).
  onPremiumChange((premium) => {
    if (!premium) control?.stop()
    control?.refresh()
    send('desktop:update', control?.status())
  })
  add('desktop:openLogs', () => {
    const dir = path.join(root(), 'logs')
    fs.mkdirSync(dir, { recursive: true })
    void shell.openPath(dir)
    return dir
  })
}

// The list in Settings: read straight from the file (the source of truth), each
// marked view-only where Claude may only look (browsers, money apps).
function approvalsList() {
  const f = readJson<ApprovalFile>(path.join(root(), 'approvals.json'))
  const list = Array.isArray(f?.always) ? f!.always : []
  return list.map((e) => (tierFor({ exe: e.exe, label: e.label, product: e.product, publisher: e.publisher }).tier === 'view' ? { ...e, viewOnly: true } : e))
}

// A session's steps in desktop apps, for its Log in the Processes list: that
// project's entries between two times, from the per-session log files.
export async function desktopStepsFor(projectId: string, from: number, to: number): Promise<{ at: number; text: string }[]> {
  const dir = path.join(root(), 'logs')
  let names: string[]
  try {
    names = await fs.promises.readdir(dir)
  } catch {
    return []
  }
  const part = `_${logNamePart(projectId)}_`
  const firstDay = new Date(from - 86_400_000).toISOString().slice(0, 10)
  const out: { at: number; text: string }[] = []
  for (const name of names) {
    if (!name.endsWith('.jsonl') || !name.includes(part) || name.slice(0, 10) < firstDay) continue
    const text = await fs.promises.readFile(path.join(dir, name), 'utf8').catch(() => '')
    out.push(...desktopLogLines(text, { projectId, from, to }))
  }
  return out.sort((a, b) => a.at - b.at).slice(-2000)
}

// What CEO mode's money block reads of a desktop act step: its window and the elements it acts on (moneyGuard.ts).
export function desktopStepFacts(input: unknown): { window?: string; app?: string; labels: string[]; unknown?: boolean } | undefined {
  return control?.stepFacts(input as { window_id?: unknown; steps?: unknown })
}

// "Free my mouse" (freeMouse.ts): the running session stops, as with its Stop.
export function stopDesktopSession(): void {
  control?.stop()
}

export function stopDesktopControl(): void {
  control?.stop()
  stopProbe()
  globalShortcut.unregister(STOP_HOTKEY)
}

export const desktopPaths = () => pathsFor(app.getPath('userData'))

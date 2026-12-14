// Desktop control: Claude using desktop apps through Cua Driver, inside
// Evani.App's own safety wrapper. No Electron here (desktopControl.ts wires the
// real driver, helper, window and hotkey), so tests run it against a stub.
//
// How it stays safe and out of your way:
// - Background first. Cua Driver clicks and types into a window without
//   bringing it forward or moving your pointer. When it can't
//   (background_unavailable), Claude may ask for a brief "foreground swap":
//   Evani.App shows a card the first time for each app, and only keyboard steps
//   may use that grant. A separate one-use window card can authorize a bounded
//   left drag through the native guardian. Other foreground pointer actions,
//   whole-screen clicks, killing apps and the clipboard remain refused.
// - Per-app approval, keyed by publisher, product and program file, "This
//   time" (until Evani.App closes) or "Always" (listed in Settings, unless
//   "Remember apps I always allow" is off or the PC's policy forbids it).
// - Tiers by kind of app: browsers and banking, trading or crypto apps are
//   view-only (read and look, never act); everything else asks, then acts.
// - Refused outright: terminals, code editors, password managers, Windows'
//   administrator (UAC), sign-in and security prompts, apps running as
//   administrator, Evani.App's own windows, and typing or pasting into
//   password boxes.
// - One session controls the computer at a time; it lets go after a minute
//   without actions, on Stop, or when its turn ends.
// - Stop (the bar's button or Ctrl+Alt+Esc) aborts what's running; that
//   project's Claude can't use the computer again until you send it a message.
//   During a foreground swap, if you move the mouse or switch windows,
//   control pauses until you press Resume.
// - Every action is appended to a log file per session.

import type { AppIdentity, PasswordField } from './desktopProbeCore'
import {pointerDrag,screenshotDimensions,type PointerContext,type PointerSnapshot,type PointerDrag} from './desktopPointerCore'
import { DESKTOP_OFF_MESSAGE } from '../shared/computerSwitches'
import type { DesktopApprovalEntry as ApprovalEntry, DesktopApprovalRequest as ApprovalRequest, DesktopChoice, DesktopStatus } from '../shared/desktopControl'
export type { ApprovalEntry, ApprovalRequest, DesktopStatus }
import {
  adaptArgs,
  needsForeground,
  parseWindowRead,
  parseWindows,
  type DriverTool,
  type DriverWindow,
  type ElementRow,
  type ToolOutcome
} from './cuaDriverClientCore'

// ---- Refusals ----

export const TERMINAL_EXES = new Set(
  [
    'windowsterminal.exe', 'wt.exe', 'openconsole.exe', 'conhost.exe', 'cmd.exe', 'powershell.exe', 'pwsh.exe', 'powershell_ise.exe',
    'mintty.exe', 'alacritty.exe', 'wezterm.exe', 'wezterm-gui.exe', 'hyper.exe', 'tabby.exe', 'cmder.exe', 'conemu.exe', 'conemu64.exe',
    'putty.exe', 'kitty.exe', 'bash.exe', 'wsl.exe', 'wslhost.exe', 'ubuntu.exe', 'git-bash.exe', 'fluentterminal.app.exe', 'warp.exe'
  ]
)
// Store apps (Calculator, Settings, Photos...) all draw inside this host's windows:
// the app inside is found per window (DesktopDeps.hosted), never keyed as the host.
export const FRAME_HOST_EXES = new Set(['applicationframehost.exe'])
export const SYSTEM_PROMPT_EXES = new Set([
  'consent.exe', 'credentialuibroker.exe', 'logonui.exe', 'lockapp.exe', 'securityhealthsystray.exe', 'useraccountcontrolsettings.exe',
  'sechealthui.exe', 'smartscreen.exe', 'credwiz.exe', 'msra.exe'
])
// Code editors and IDEs: Claude edits code through its own tools, never by typing into an editor
// (an editor's terminal, extensions and run buttons are a terminal by another name).
export const IDE_EXES = new Set(
  [
    'code.exe', 'code - insiders.exe', 'code-insiders.exe', 'vscodium.exe', 'codium.exe', 'cursor.exe', 'windsurf.exe', 'kiro.exe', 'trae.exe', 'positron.exe', 'antigravity.exe',
    'devenv.exe', 'idea.exe', 'idea64.exe', 'pycharm64.exe', 'webstorm64.exe', 'rider64.exe', 'clion64.exe', 'goland64.exe', 'phpstorm64.exe', 'rubymine64.exe',
    'datagrip64.exe', 'dataspell64.exe', 'rustrover64.exe', 'aqua64.exe', 'fleet.exe', 'studio64.exe', 'sublime_text.exe', 'zed.exe', 'eclipse.exe', 'netbeans64.exe'
  ]
)
export const PASSWORD_MANAGER_EXES = new Set(
  [
    '1password.exe', 'bitwarden.exe', 'keepass.exe', 'keepassxc.exe', 'lastpass.exe', 'dashlane.exe', 'keeperpasswordmanager.exe', 'keeper password manager.exe',
    'enpass.exe', 'roboform.exe', 'nordpass.exe', 'proton pass.exe', 'protonpass.exe'
  ]
)
// Look only: browsers (Claude has the Browser tab and Chrome tools for the web, where it can see
// what a click does) and anything that moves money.
export const BROWSER_EXES = new Set(
  [
    'chrome.exe', 'msedge.exe', 'firefox.exe', 'brave.exe', 'opera.exe', 'vivaldi.exe', 'arc.exe', 'iexplore.exe', 'librewolf.exe', 'waterfox.exe', 'thorium.exe',
    'chromium.exe', 'zen.exe', 'floorp.exe', 'duckduckgo.exe', 'whale.exe', 'comet.exe', 'yandex.exe'
  ]
)
export const MONEY_EXES = new Set(
  [
    'tradingview.exe', 'thinkorswim.exe', 'tws.exe', 'ibgateway.exe', 'ninjatrader.exe', 'tradestation.exe', 'ctrader.exe', 'sierrachart_64.exe', 'saxotrader.exe',
    'webull desktop.exe', 'moomoo.exe', 'futunn.exe', 'etoro.exe', 'robinhood.exe', 'coinbase.exe', 'binance.exe', 'kraken desktop.exe', 'ledger live.exe',
    'exodus.exe', 'trezor suite.exe', 'electrum.exe', 'sparrow.exe', 'wasabi wallet.exe', 'atomic wallet.exe', 'bitcoin-qt.exe', 'qw.exe', 'moneydance.exe'
  ]
)
// Words in an app's name, product or publisher that mean money: banking, trading, brokers, crypto.
const MONEY_WORDS =
  /\b(?:banks?|banking|brokers?|brokerage|trad(?:er|ers|ing)|invest(?:ing|ments?)?|crypto|bitcoin|ethereum|wallet|forex|stocks?|metatrader|tradingview|thinkorswim|ninjatrader|tradestation|quicken)\b/i

export const baseName = (p: string): string => String(p ?? '').split(/[\\/]/).pop()!.toLowerCase()

export interface OwnProcess {
  pids: Set<number> // Evani.App's own processes (window, renderers, GPU...)
  exe: string // Evani.App's program (another copy of it, e.g. a test instance, is off limits too)
}

// Why this app is off limits, in plain words, or null.
export function refusalFor(app: { pid: number; exe: string; name?: string; elevated: boolean }, own: OwnProcess): string | null {
  const exe = baseName(app.exe || app.name || '')
  if (own.pids.has(app.pid) || (own.exe && app.exe && app.exe.toLowerCase() === own.exe.toLowerCase())) return "That's Evani.App itself; Claude never controls Evani.App's own windows."
  if (SYSTEM_PROMPT_EXES.has(exe)) return "Windows' administrator, sign-in and password prompts are off limits."
  if (TERMINAL_EXES.has(exe) || TERMINAL_EXES.has(`${exe}.exe`)) return 'Terminals are off limits; use the shell tools for commands instead.'
  if (IDE_EXES.has(exe) || IDE_EXES.has(`${exe}.exe`)) return 'Code editors are off limits; change code with your own file tools instead.'
  if (PASSWORD_MANAGER_EXES.has(exe) || PASSWORD_MANAGER_EXES.has(`${exe}.exe`)) return 'Password managers are off limits.'
  if (app.elevated) return 'This app runs as administrator (or Evani.App cannot tell); Claude never controls those.'
  return null
}

// ---- What Claude may do in each kind of app ----

// full: read, look and act (after the user's approval). view: read and look only, never a click
// or a key. Refused apps (refusalFor) never get this far.
export type AppTier = 'full' | 'view'
export type AppKind = 'browser' | 'money' | 'other'

export function tierFor(app: { exe: string; label?: string; product?: string; publisher?: string }): { tier: AppTier; kind: AppKind } {
  const exe = baseName(app.exe)
  if (BROWSER_EXES.has(exe)) return { tier: 'view', kind: 'browser' }
  if (MONEY_EXES.has(exe) || MONEY_WORDS.test([app.label, app.product, app.publisher].filter(Boolean).join(' · '))) return { tier: 'view', kind: 'money' }
  return { tier: 'full', kind: 'other' }
}

export function viewOnlyRefusal(label: string, kind: AppKind): string {
  const why =
    kind === 'browser'
      ? 'Browsers are look-only here: use the Browser tab or the Chrome tools to work on web pages.'
      : 'Banking, trading and money apps are look-only: the agent can read them but never clicks or types in them.'
  return `Refused: ${label} is view-only. ${why} Tell the user what to click instead.`
}

// By name only, before an app is opened (desktop open).
export function refusalForName(name: string): string | null {
  const n = baseName(name).replace(/\s+/g, '')
  const exe = n.endsWith('.exe') ? n : `${n}.exe`
  if (TERMINAL_EXES.has(exe) || /^(terminal|windowsterminal|commandprompt|powershell|cmd)$/.test(n.replace(/\.exe$/, ''))) return 'Terminals are off limits; use the shell tools for commands instead.'
  if (SYSTEM_PROMPT_EXES.has(exe) || /^(uac|regedit|regedit\.exe)$/.test(n)) return 'System prompts and settings editors are off limits.'
  if (/^(evani|evani\.app|vibedeck|electron)(\.exe)?$/.test(n)) return "That's Evani.App itself."
  if (IDE_EXES.has(exe) || /^(visualstudio(code)?|vscode|code|cursor|windsurf|intellij(idea)?|pycharm|webstorm|rider|clion|goland|androidstudio|sublimetext|zed|eclipse)$/.test(n.replace(/\.exe$/, '')))
    return 'Code editors are off limits; change code with your own file tools instead.'
  if (PASSWORD_MANAGER_EXES.has(exe) || /^(1password|bitwarden|keepass(xc)?|lastpass|dashlane|keeper|enpass|roboform|nordpass|protonpass)$/.test(n.replace(/\.exe$/, '')))
    return 'Password managers are off limits.'
  return null
}

const PASSWORDISH = /pass(?:word|code|phrase|wort)?\b|\bpwd\b|\bpin\b|kennwort|contrase|mot de passe|senha|wachtwoord|parola|secret/i
const EDITISH = /edit|text|field|combo|document|password|secure/i

// Is this row (or, with no row, the window's focused box) a password box?
export function isPasswordTarget(row: ElementRow | undefined, fields: PasswordField[]): boolean {
  if (!row) return fields.some((f) => f.focused)
  if (/password|securetext/i.test(row.role)) return true
  if (fields.some((f) => (f.automationId && f.automationId === row.id) || (f.name && f.name === row.name))) return true
  return EDITISH.test(row.role) && (PASSWORDISH.test(row.name) || PASSWORDISH.test(row.id))
}

// ---- Approvals ----

export interface AppInfo {
  key: string // publisher|product|exe, lower case
  label: string // what the user sees: "Notepad"
  publisher: string
  product: string
  exe: string // file name
}

export function appInfo(id: Pick<AppIdentity, 'exe' | 'company' | 'product' | 'description'>, fallbackName = ''): AppInfo {
  const exe = baseName(id.exe) || baseName(fallbackName) || 'unknown'
  const publisher = (id.company || '').trim()
  const product = (id.product || '').trim()
  const label = (id.description || product || exe.replace(/\.exe$/, '') || fallbackName).trim()
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ')
  return { key: `${norm(publisher) || 'unknown publisher'}|${norm(product) || 'unknown product'}|${exe}`, label, publisher: publisher || 'Unknown publisher', product: product || label, exe }
}

export interface ApprovalFile {
  always: ApprovalEntry[]
}

export type ApprovalState = 'always' | 'session' | 'denied' | null

// Can "Always" be saved and used? Off in Settings, or turned off for the whole PC by an
// administrator (policy file), it can't: every app is asked about again each time Evani.App
// starts, and apps saved earlier are kept but not used (nothing is deleted).
export interface RememberRule {
  on: boolean
  locked: boolean // set by the PC's administrator: the Settings switch can't change it
}

export function rememberRule(settings: { rememberApprovals?: unknown } | null, policy: { desktopControl?: { allowSavedApprovals?: unknown } } | null): RememberRule {
  if (policy?.desktopControl?.allowSavedApprovals === false) return { on: false, locked: true }
  return { on: settings?.rememberApprovals !== false, locked: false }
}

export function createApprovals(store: { load(): ApprovalFile | null; save(f: ApprovalFile): void }, now: () => number = Date.now, remember: () => boolean = () => true) {
  const loaded = store.load()
  let always: ApprovalEntry[] = Array.isArray(loaded?.always) ? loaded!.always.filter((e) => e && typeof e.key === 'string') : []
  const session = new Set<string>()
  const denied = new Set<string>() // `${projectId}\n${key}`: until the user's next message there
  const foreground = new Set<string>() // app keys allowed to come to the front this session
  const entry = (a: AppInfo): ApprovalEntry => ({ key: a.key, label: a.label, publisher: a.publisher, product: a.product, exe: a.exe, at: now() })
  return {
    state(projectId: string, key: string): ApprovalState {
      if (denied.has(`${projectId}\n${key}`)) return 'denied'
      if (remember() && always.some((e) => e.key === key)) return 'always'
      if (session.has(key)) return 'session'
      return null
    },
    grant(app: AppInfo, scope: 'session' | 'always'): void {
      session.add(app.key)
      if (scope === 'always' && remember() && !always.some((e) => e.key === app.key)) {
        always = [...always, entry(app)]
        store.save({ always })
      }
    },
    deny(projectId: string, key: string): void {
      denied.add(`${projectId}\n${key}`)
    },
    clearDenials(projectId: string): void {
      for (const d of [...denied]) if (d.startsWith(`${projectId}\n`)) denied.delete(d)
    },
    remove(key: string): boolean {
      // The file is what Settings lists: start from it, so Remove always takes the app off it.
      const fresh = store.load()
      const onFile = Array.isArray(fresh?.always) ? fresh!.always.filter((e) => e && typeof e.key === 'string') : []
      always = [...always, ...onFile.filter((e) => !always.some((m) => m.key === e.key))]
      const before = always.length
      always = always.filter((e) => e.key !== key)
      session.delete(key)
      foreground.delete(key)
      if (always.length !== before) store.save({ always })
      return always.length !== before
    },
    list: (): ApprovalEntry[] => always.map((e) => ({ ...e })),
    remembers: (): boolean => remember(),
    foregroundAllowed: (key: string) => foreground.has(key),
    allowForeground: (key: string) => void foreground.add(key)
  }
}
export type Approvals = ReturnType<typeof createApprovals>

// ---- One controller at a time ----

export interface Controller {
  projectId: string
  agentId: string
  projectName?: string
}

export const LOCK_IDLE_MS = 60_000
const same = (a: Controller | null, b: Controller | null) => !!a && !!b && a.projectId === b.projectId && a.agentId === b.agentId

export function createLock(o: { now?: () => number; idleMs?: number; onChange?(holder: Controller | null): void } = {}) {
  const now = o.now ?? Date.now
  const idleMs = o.idleMs ?? LOCK_IDLE_MS
  let holder: Controller | null = null
  let last = 0
  const set = (h: Controller | null) => {
    const changed = !same(h, holder)
    holder = h
    if (changed) o.onChange?.(h)
  }
  const expire = () => {
    if (holder && now() - last >= idleMs) set(null)
  }
  return {
    acquire(c: Controller): { ok: true } | { ok: false; holder: Controller } {
      expire()
      if (holder && !same(holder, c)) return { ok: false, holder }
      last = now()
      set({ ...c })
      return { ok: true }
    },
    touch(c: Controller): void {
      if (same(holder, c)) last = now()
    },
    release(c?: Partial<Controller>): boolean {
      if (!holder) return false
      if (c && c.projectId && c.projectId !== holder.projectId) return false
      if (c && c.agentId && c.agentId !== holder.agentId) return false
      set(null)
      return true
    },
    tick(): void {
      expire()
    },
    holder: (): Controller | null => (holder ? { ...holder } : null)
  }
}
export type Lock = ReturnType<typeof createLock>

// ---- The log ----

export interface LogEntry {
  tool: string // windows, open, read, look, act, approval, stop...
  app?: string
  windowId?: number
  action?: string
  detail?: string
  result: 'ok' | 'failed' | 'refused' | 'skipped' | 'needs_foreground' | 'needs_verification' | 'allowed' | 'denied' | 'stopped' | 'paused'
  code?: string
  ms?: number
}

const safePart = (s: string) => String(s || 'x').replace(/[^\w.-]+/g, '_').slice(0, 60)
export const logNamePart = safePart

export function logFileName(c: Controller, runId: string, at: number): string {
  return `${new Date(at).toISOString().slice(0, 10)}_${safePart(c.projectId)}_${safePart(c.agentId)}_${safePart(runId)}.jsonl`
}

// Append-only: each entry is one more line; nothing is ever rewritten.
export function createActionLog(o: { append(file: string, line: string): void; runId: string; now?: () => number; redact?(s: string): string }) {
  const now = o.now ?? Date.now
  const files = new Map<string, string>()
  return {
    write(c: Controller, e: LogEntry): string {
      const id = `${c.projectId}\n${c.agentId}`
      let file = files.get(id)
      if (!file) files.set(id, (file = logFileName(c, o.runId, now())))
      const detail = e.detail === undefined ? undefined : (o.redact ? o.redact(e.detail) : e.detail).slice(0, 300)
      const line = JSON.stringify({ t: new Date(now()).toISOString(), project: c.projectId, agent: c.agentId, ...e, ...(detail === undefined ? {} : { detail }) })
      try {
        o.append(file, line + '\n')
      } catch {
        // A full disk shouldn't stop the action; the log is best effort.
      }
      return file
    }
  }
}
export type ActionLog = ReturnType<typeof createActionLog>

// Desktop steps as plain lines for a session's log (Processes › Sessions › Log): the entries of
// one project between two times, oldest first, each "HH:MM:SS  <what happened>".
const LOG_RESULT_WORDS: Record<string, string> = {
  ok: 'done',
  failed: 'failed',
  refused: 'refused',
  skipped: 'not run',
  needs_foreground: 'needs the app in front',
  needs_verification: 'dispatched; visual effect unverified',
  allowed: 'you allowed it',
  denied: 'you said no',
  stopped: 'stopped',
  paused: 'paused'
}
const LOG_TOOL_WORDS: Record<string, string> = { windows: 'Listed windows', open: 'Open', read: 'Read', look: 'Screenshot', act: 'Step', approval: 'Asked you', stop: 'Stop', pause: 'Pause' }

export function desktopLogLines(jsonl: string, o: { projectId: string; from: number; to: number }): { at: number; text: string }[] {
  const out: { at: number; text: string }[] = []
  for (const raw of jsonl.split(/\r?\n/)) {
    if (!raw.trim()) continue
    let e: Record<string, unknown>
    try {
      e = JSON.parse(raw)
    } catch {
      continue
    }
    if (!e || typeof e !== 'object' || e.project !== o.projectId) continue
    const at = Date.parse(String(e.t ?? ''))
    if (!Number.isFinite(at) || at < o.from || at > o.to) continue
    const what = LOG_TOOL_WORDS[String(e.tool)] ?? String(e.tool ?? 'Step')
    const app = e.app ? ` ${String(e.app)}` : ''
    const detail = e.detail ? `: ${String(e.detail).replace(/\s+/g, ' ').slice(0, 160)}` : ''
    const result = LOG_RESULT_WORDS[String(e.result)] ?? String(e.result ?? '')
    const by = e.agent && e.agent !== 'orchestrator' ? ` (${String(e.agent)})` : ''
    out.push({ at, text: `Desktop · ${what}${app}${detail} [${result}]${by}` })
  }
  return out.sort((a, b) => a.at - b.at)
}

// ---- Steps ----

export const POINTER_ACTIONS = new Set(['click', 'double_click', 'right_click', 'scroll', 'drag'])
export const KEYBOARD_ACTIONS = new Set(['type', 'type_chars', 'key', 'hotkey'])
export const TEXT_ACTIONS = new Set(['type', 'type_chars', 'set_value'])
export const ACTION_TOOLS: Record<string, string> = {
  click: 'click',
  double_click: 'double_click',
  right_click: 'right_click',
  scroll: 'scroll',
  drag: 'drag',
  type: 'type_text',
  type_chars: 'type_text_chars',
  key: 'press_key',
  hotkey: 'hotkey',
  set_value: 'set_value'
}
// Driver tools Evani.App never calls for Claude.
export const NEVER_TOOLS = new Set(['get_desktop_state', 'kill_app', 'set_config', 'move_cursor', 'run_actions', 'clipboard_read', 'clipboard_write', 'get_clipboard', 'set_clipboard'])

// Keys a step may not set itself (they would pick another window, element snapshot or delivery).
export const RESERVED_KEYS = new Set(['pid', 'window_id', 'target', 'element_token', 'element_index', 'delivery_mode', 'foreground_fallback', 'scope', 'session', 'capture_id', 'ms'])

export const SKIPPED_TEXT = 'Not executed: an earlier computer action in this turn failed.'
export const STOPPED_TEXT = 'Not executed: the user stopped computer control.'
export const POINTER_REFUSAL =
  'Refused: foreground clicks, scrolls and other pointer actions are not enabled. Use background input, a keyboard step with foreground:true, or set_value. Only one bounded left drag can request its own window-specific pointer permission.'
export const FOREGROUND_HINT =
  'This app would not take this step in the background. If it is a keyboard step (type, type_chars, key, hotkey), retry just that step with "foreground": true: Evani.App asks the user once to let this app come to the front briefly (the pointer never moves).'

export interface Step {
  action: string
  element?: number
  foreground?: boolean
  ms?: number // for wait
  [key: string]: unknown
}

export interface StepReport {
  index: number
  action: string
  status: 'done' | 'failed' | 'refused' | 'skipped' | 'needs_foreground' | 'needs_verification'
  text: string
  code?: string
  ms: number
}

export interface StepDeps {
  call(tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolOutcome>
  tool(name: string): DriverTool | undefined
  snapshotId(): string | null
  row(index: number): ElementRow | undefined
  passwordFields(): Promise<PasswordField[]>
  // Approval card (first time) and the "user is idle" check; then the swap runs inside guard.
  foreground(): Promise<{ ok: true } | { ok: false; reason: string }>
  foregroundDrag?(step:Step):Promise<ToolOutcome>
  backgroundPixelsReady?():boolean
  guard<T>(fn: () => Promise<T>, step: Step): Promise<T>
  sleep(ms: number, signal: AbortSignal): Promise<void>
  now(): number
  signal: AbortSignal
  log(r: StepReport, step: Step): void
}

const describeStep = (s: Step): string => {
  const parts = [s.action]
  if (s.element !== undefined) parts.push(`[${s.element}]`)
  if (typeof s.text === 'string') parts.push(JSON.stringify(s.text.length > 40 ? `${s.text.slice(0, 40)}…` : s.text))
  if (typeof s.key === 'string') parts.push(s.key)
  if (Array.isArray(s.keys)) parts.push(s.keys.join('+'))
  if (s.foreground) parts.push('(front)')
  return parts.join(' ')
}
export { describeStep }

// A key step that puts characters into a box: one printable key (Shift at most), or paste.
// Enter, Tab, arrows and shortcuts are not typing, so they stay allowed beside a password box.
export function entersCharacters(step: Step): boolean {
  const mods = (v: unknown) => (Array.isArray(v) ? v.map((m) => String(m).toLowerCase()) : [])
  if (step.action === 'key') {
    const key = String(step.key ?? '')
    const m = mods(step.modifiers)
    if ([...key].length === 1 && m.every((x) => x === 'shift')) return true
    return (m.some((x) => x === 'ctrl' || x === 'control') && key.toLowerCase() === 'v') || (m.includes('shift') && key.toLowerCase() === 'insert')
  }
  if (step.action === 'hotkey') {
    const keys = mods(step.keys)
    return (keys.some((k) => k === 'ctrl' || k === 'control') && keys.includes('v')) || (keys.includes('shift') && keys.includes('insert'))
  }
  return false
}

const aborted = (e: unknown, signal: AbortSignal) => signal.aborted || (e as { code?: string })?.code === 'aborted'

// Runs steps in order against one window; stops at the first one that doesn't succeed.
export async function runSteps(target: { pid: number; windowId: number }, steps: Step[], d: StepDeps): Promise<StepReport[]> {
  const out: StepReport[] = []
  let stopped: 'failed' | 'stopped' | null = null
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i] ?? ({ action: '' } as Step)
    const action = String(step.action ?? '')
    const t0 = d.now()
    const report = (status: StepReport['status'], text: string, code?: string): StepReport => {
      const r: StepReport = { index: i + 1, action, status, text, ...(code ? { code } : {}), ms: d.now() - t0 }
      out.push(r)
      d.log(r, step)
      if (status !== 'done' && !stopped) stopped = 'failed'
      return r
    }
    if (d.signal.aborted && !stopped) stopped = 'stopped'
    if (stopped) {
      report('skipped', stopped === 'stopped' ? STOPPED_TEXT : SKIPPED_TEXT)
      continue
    }
    if (action === 'wait') {
      const ms = Math.max(0, Math.min(3000, Number(step.ms ?? 500) || 0))
      try {
        await d.sleep(ms, d.signal)
        report('done', `Waited ${ms} ms.`)
      } catch {
        stopped = 'stopped'
        report('skipped', STOPPED_TEXT)
      }
      continue
    }
    const toolName = ACTION_TOOLS[action]
    if (!toolName) {
      report('failed', `Unknown action "${action}". Use one of: ${[...Object.keys(ACTION_TOOLS), 'wait'].join(', ')}.`)
      continue
    }
    if (step.scope === 'desktop') {
      report('refused', 'Refused: whole-screen coordinates move the real pointer. Use a window element or window coordinates.', 'pointer')
      continue
    }
    if (step.foreground && POINTER_ACTIONS.has(action)) {
      if(action!=='drag'||!d.foregroundDrag){report('refused', POINTER_REFUSAL, 'pointer');continue}
      try {
        const outcome=await d.foregroundDrag(step)
        if(outcome.ok)report('needs_verification','The approved foreground drag finished and released its button. Inspect the returned screenshot before continuing; do not repeat automatically.','drag-effect-unverified')
        else report('failed',outcome.text||'Foreground drag failed.',outcome.code)
      }catch(e){
        const sent=!!(e as {pointerDispatched?:boolean})?.pointerDispatched
        const message=e instanceof Error?e.message:String(e)
        report(sent?'failed':d.signal.aborted?'skipped':'refused',sent?`${message} The gesture may have partly changed the window; inspect it before another gesture and do not retry automatically.`:message,d.signal.aborted?'stopped':'pointer')
      }
      continue
    }
    if(POINTER_ACTIONS.has(action)&&step.element===undefined&&d.backgroundPixelsReady?.()===false){report('refused','The latest image is for approved native pointer input. Use desktop look without pointer:true before background pixel actions.','screenshot_context_missing');continue}
    if (TEXT_ACTIONS.has(action) || entersCharacters(step)) {
      const row = step.element === undefined ? undefined : d.row(Number(step.element))
      let fields: PasswordField[] = []
      try {
        fields = await d.passwordFields()
      } catch {
        fields = []
      }
      if (isPasswordTarget(row, fields)) {
        report('refused', 'Refused: that looks like a password box. Claude never types passwords; ask the user to type it themselves.', 'password')
        continue
      }
    }
    // Evani.App decides the window, the element addressing and the delivery: those keys from Claude are dropped.
    const { action: _a, foreground, element, ...given } = step
    const rest = Object.fromEntries(Object.entries(given).filter(([k]) => !RESERVED_KEYS.has(k)))
    const adapted = adaptArgs(d.tool(toolName), { ...rest, pid: target.pid, window_id: target.windowId, ...(element === undefined ? {} : { element }), ...(foreground ? { foreground: true } : {}) }, d.snapshotId())
    if (!adapted.ok) {
      report('failed', adapted.reason)
      continue
    }
    try {
      let outcome: ToolOutcome
      if (foreground) {
        const ok = await d.foreground()
        if (!ok.ok) {
          report('refused', ok.reason, 'foreground_denied')
          continue
        }
        outcome = await d.guard(() => d.call(toolName, adapted.args, d.signal), step)
      } else outcome = await d.call(toolName, adapted.args, d.signal)
      if (outcome.ok && action === 'drag') report('needs_verification', 'The background drag was dispatched, but its visual effect is not verified. Inspect the returned screenshot before continuing; do not repeat the gesture automatically. Some drawing controls ignore background button messages. If needed, use a fresh desktop look with pointer:true and request one left drag with foreground:true; it requires separate explicit mouse permission and a native release guardian.', 'drag-effect-unverified')
      else if (!outcome.ok && outcome.code === 'screenshot_context_missing') report('failed', 'No screenshot context exists for this window in the current driver session. Use desktop look (or desktop read with screenshot:true), inspect the fresh image, then choose coordinates from that image. The rejected action was not executed.', outcome.code)
      else if (outcome.ok) report('done', outcome.text.split('\n')[0]?.slice(0, 200) || 'Done.')
      else if (needsForeground(outcome)) report('needs_foreground', `${outcome.text.slice(0, 300)}\n${FOREGROUND_HINT}`, outcome.code)
      else report('failed', outcome.text.slice(0, 500) || 'The driver reported an error.', outcome.code)
    } catch (e) {
      if (aborted(e, d.signal)) {
        stopped = 'stopped'
        report('skipped', STOPPED_TEXT, 'stopped')
      } else report('failed', e instanceof Error ? e.message : String(e))
    }
  }
  return out
}

export function formatReports(reports: StepReport[]): string {
  const done = reports.filter((r) => r.status === 'done').length
  const lines = reports.map((r) => `${r.index}. ${r.action}: ${r.status === 'done' ? 'done' : r.status.replace('_', ' ')}. ${r.text}`)
  return [`${done} of ${reports.length} steps done.`, ...lines].join('\n')
}

// ---- Auto-pause during a foreground swap ----

export interface SwapSample {
  cursor: { x: number; y: number }
  foregroundPid: number | null
}

// The user moved the mouse, or switched to another app, while the target was in front.
export function swapTripped(start: SwapSample, now: SwapSample, targetPid: number, ownPids: Set<number>): boolean {
  if (Math.abs(now.cursor.x - start.cursor.x) > 2 || Math.abs(now.cursor.y - start.cursor.y) > 2) return true
  const fg = now.foregroundPid
  if (fg === null || fg === targetPid || fg === start.foregroundPid) return false
  // The app being driven may hand focus to a child window of its own; Evani.App's own isn't the user.
  return !ownPids.has(fg)
}

// ---- The controller: what the desktop tools do ----

export type ApprovalChoice = DesktopChoice

/**
 * What a desktop card's Allow stands for, for the owner's word (src/shared/ownerGrant.ts): a mouse drag is the real
 * mouse ("use my mouse", "… with the mouse"); any other card is that app ("use the Settings app", "use computer use"),
 * or the real mouse and keyboard ("take over my computer"). A browser or money app (look only) is settled only by a
 * message naming it (`namedOnly`): "use computer use" alone never lets an agent read a bank's or a browser's screen.
 */
export function desktopClaims(r: Pick<ApprovalRequest, 'kind' | 'app' | 'exe' | 'viewOnly'>): { claims: { action: 'desktop-app' | 'real-input'; target: string }[]; namedOnly: boolean } {
  if (r.kind === 'pointer') return { claims: [{ action: 'real-input', target: '' }], namedOnly: false }
  const exe = baseName(String(r.exe ?? '')).replace(/\.exe$/i, '')
  const target = [r.app, exe].filter(Boolean).join(' ')
  return { claims: [{ action: 'desktop-app', target }, ...(r.viewOnly ? [] : [{ action: 'real-input' as const, target: '' }])], namedOnly: !!r.viewOnly }
}

/**
 * The owner's word for one desktop card: each of its claims checked in turn through `check` (ownerGrants.ts
 * ownerWordLine), a look-only app only against a grant that names an app. The first line found, or null (the card shows).
 */
export function desktopOwnerLine(
  r: Pick<ApprovalRequest, 'kind' | 'app' | 'exe' | 'viewOnly'>,
  check: (claim: { action: 'desktop-app' | 'real-input'; target: string }, accept?: (g: { target: { kind: string } }) => boolean) => string | null
): string | null {
  const { claims, namedOnly } = desktopClaims(r)
  const accept = namedOnly ? (g: { target: { kind: string } }) => g.target.kind === 'named' : undefined
  for (const claim of claims) {
    const line = check(claim, accept)
    if (line) return line
  }
  return null
}

export interface DesktopDeps {
  pointerContext?(windowId:number,pid:number):Promise<PointerContext|null>
  pointerDrag?(drag:PointerDrag,signal:AbortSignal):Promise<ToolOutcome>
  call(tool: string, args: Record<string, unknown>, signal?: AbortSignal, timeoutMs?: number): Promise<ToolOutcome>
  tools(): Promise<Map<string, DriverTool>>
  stopDriver(): void // kills the running driver (Stop, auto-pause)
  identity(pids: number[]): Promise<AppIdentity[]>
  passwords(windowId: number): Promise<PasswordField[]>
  hosted?(windowId: number): Promise<number> // the pid of the Store app inside a frame-host window (0: none)
  sample(): Promise<SwapSample>
  idleMs(): number // seconds since the user's last input, in ms
  own(): OwnProcess
  ask(r: ApprovalRequest, signal: AbortSignal): Promise<ApprovalChoice> // shows the card; resolves on the user's click
  // The owner's own typed message already allowed this step for the asker's job (ownerGrants.ts ownerWordFor, with
  // desktopClaims): the line to log ("Approved by your message at 14:02."), and no card. Null: the card shows.
  ownerWord?(c: Controller, r: ApprovalRequest): string | null
  // The owner's message asked for it, though it doesn't settle the card (the switch in shadow, a browser not named):
  // the card then recommends This time, never Don't allow.
  ownerAsked?(c: Controller, r: ApprovalRequest): boolean
  status(s: DesktopStatus): void
  hotkeys(on: { stop: boolean; escape: boolean }): void
  approvals: Approvals
  lock: Lock
  log: ActionLog
  now(): number
  sleep(ms: number, signal?: AbortSignal): Promise<void>
  newId(): string
  installed(): boolean
  enabled(): boolean
}

export type DesktopResult = { content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]; isError?: boolean }

const text = (t: string, isError = false): DesktopResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })

export const IDLE_BEFORE_SWAP_MS = 1000
export const IDENTITY_TTL_MS = 30_000
export const MAX_IMAGE_EDGE = 1280
export const ASK_TIMEOUT_MS = 10 * 60_000

export function createDesktopControl(d: DesktopDeps) {
  let paused: string | null = null
  let resumeWaiters: (() => void)[] = []
  const stopped = new Set<string>() // project ids: until the user's next message there
  let running = new AbortController()
  const pending = new Map<string, { r: ApprovalRequest; abort: AbortController }>()
  let active: DesktopStatus['active'] = null
  const identities = new Map<number, { id: AppIdentity; at: number }>()
  const windowsSeen = new Map<number, DriverWindow>()
  const reads = new Map<number, { snapshotId: string | null; rows: Map<number, ElementRow> }>()
  const pointerSnapshots = new Map<number, PointerSnapshot>()
  const nativeImages = new Set<number>()
  let pointerActive = false

  const status = (): DesktopStatus => ({ installed: d.installed(), enabled: d.enabled(), active, paused, stoppedProjects: [...stopped], requests: [...pending.values()].map((p) => p.r) })
  const push = () => {
    d.hotkeys({ stop: !!d.lock.holder() || pending.size > 0, escape: false })
    d.status(status())
  }

  async function identityOf(pid: number): Promise<AppIdentity | null> {
    const hit = identities.get(pid)
    if (hit && d.now() - hit.at < IDENTITY_TTL_MS) return hit.id
    const [id] = await d.identity([pid])
    if (id) identities.set(pid, { id, at: d.now() })
    return id ?? null
  }

  // Who a window really belongs to: for a Store app's frame window, the app inside it.
  // If that can't be found, the window's title keys it, so approving one Store app never approves the others.
  async function windowIdentity(w: DriverWindow): Promise<AppIdentity | null> {
    const id = await identityOf(w.pid)
    if (!id || !FRAME_HOST_EXES.has(baseName(id.exe))) return id
    const inner = d.hosted ? await d.hosted(w.windowId).catch(() => 0) : 0
    if (inner > 0 && inner !== w.pid) {
      const app = await identityOf(inner).catch(() => null)
      if (app) return { ...app, pid: w.pid, elevated: app.elevated || id.elevated }
    }
    const title = w.title.trim() || 'Unknown app'
    return { ...id, product: `${id.product || 'Store app'}: ${title}`, description: title }
  }

  const signalFor = (signal?: AbortSignal) => signal ? AbortSignal.any([running.signal, signal]) : running.signal

  async function findWindow(windowId: number, pid?: number, signal = running.signal): Promise<DriverWindow | null> {
    const seen = windowsSeen.get(windowId)
    if (seen && (pid === undefined || seen.pid === pid)) return seen
    const list = parseWindows(await d.call('list_windows', pid ? { pid } : {}, signal))
    for (const w of list) windowsSeen.set(w.windowId, w)
    const w = windowsSeen.get(windowId)
    return w && (pid === undefined || w.pid === pid) ? w : null
  }

  async function askUser(r: Omit<ApprovalRequest, 'id' | 'at'>, signal = running.signal): Promise<ApprovalChoice> {
    if (signal.aborted) return 'deny'
    const req: ApprovalRequest = { ...r, id: d.newId(), at: d.now(), ...(d.approvals.remembers() ? {} : { canRemember: false }) }
    const abort = new AbortController()
    const stop = () => abort.abort()
    signal.addEventListener('abort', stop, { once: true })
    pending.set(req.id, { r: req, abort })
    push()
    const timer = setTimeout(stop, ASK_TIMEOUT_MS)
    try {
      return await d.ask(req, abort.signal)
    } catch {
      return 'deny'
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      pending.delete(req.id)
      push()
    }
  }

  // Asks the owner, unless their own typed message already allowed it for this job ('word': go ahead, nothing saved as
  // This time or Always, so it stays with that job). Kept per asker, app and kind until a new message in the project
  // (then checked again, so a newer "stop" or "wait" takes it back); a mouse drag is checked every time.
  const byWord = new Set<string>()
  async function decide(c: Controller, r: Omit<ApprovalRequest, 'id' | 'at'>, signal = running.signal): Promise<ApprovalChoice | 'word'> {
    if (signal.aborted) return 'deny'
    const memo = `${c.projectId}\n${c.agentId}\n${r.kind}\n${(r.exe || r.app).toLowerCase()}`
    if (r.kind !== 'pointer' && byWord.has(memo)) return 'word'
    const probe: ApprovalRequest = { ...r, agentId: c.agentId, id: '', at: d.now() }
    let line: string | null = null
    let asked = false
    try {
      line = d.ownerWord?.(c, probe) ?? null
      asked = !line && !!d.ownerAsked?.(c, probe)
    } catch {
      line = null // any doubt: the card shows
    }
    if (line) {
      if (r.kind !== 'pointer') byWord.add(memo)
      d.log.write(c, { tool: 'approval', app: r.app, result: 'allowed', detail: `${r.kind}: ${line}` })
      return 'word'
    }
    return askUser({ ...r, agentId: c.agentId, ...(asked ? { ownerAsked: true } : {}) }, signal)
  }

  async function waitIfPaused(signal = running.signal): Promise<string | null> {
    if (signal.aborted) return 'Computer control was stopped.'
    if (!paused) return null
    await new Promise<void>((resolve) => {
      const done = () => resolve()
      resumeWaiters.push(done)
      signal.addEventListener('abort', done, { once: true })
      setTimeout(done, ASK_TIMEOUT_MS)
    })
    return paused ? 'Computer control is still paused because the user was using the computer. Wait for them to press Resume.' : signal.aborted ? 'The user stopped computer control.' : null
  }

  type Admitted = { ok: true; window: DriverWindow; app: ReturnType<typeof appInfo> } | { ok: false; result: DesktopResult }

  // Everything a call on a window goes through: stop, pause, the lock, refusals, approval.
  async function admit(c: Controller, tool: string, windowId: number, pid?: number, signal = running.signal): Promise<Admitted> {
    const no = (t: string, result: LogEntry['result'] = 'refused'): Admitted => {
      d.log.write(c, { tool, windowId, result, detail: t })
      return { ok: false, result: text(t, true) }
    }
    if (!d.installed() || !d.enabled()) return no(DESKTOP_OFF_MESSAGE)
    if (stopped.has(c.projectId)) return no('The user stopped computer control. Do not use the desktop tools again unless they ask you to.', 'stopped')
    const why = await waitIfPaused(signal)
    if (signal.aborted) return no('Computer control was stopped.', 'stopped')
    if (why) return no(why, 'paused')
    const lock = d.lock.acquire(c)
    if (!lock.ok) return no(`Another session (${lock.holder.projectName || lock.holder.projectId}) is using the computer right now. Only one can at a time; try again in a minute.`)
    push()
    if (!Number.isInteger(windowId) || windowId <= 0) return no('window_id is required: get it from the desktop windows tool.')
    const w = await findWindow(windowId, pid, signal)
    if (signal.aborted) return no('Computer control was stopped.', 'stopped')
    if (!w) return no(`No window ${windowId}${pid ? ` for pid ${pid}` : ''}. List windows again; it may have closed.`)
    const id = (await windowIdentity(w)) ?? { pid: w.pid, exe: '', company: '', product: '', description: '', elevated: true }
    if (signal.aborted) return no('Computer control was stopped.', 'stopped')
    const refusal = refusalFor({ pid: w.pid, exe: id.exe, name: w.app, elevated: id.elevated }, d.own())
    if (refusal) return no(`Refused: ${refusal}`)
    const app = appInfo(id, w.app)
    const { tier, kind } = tierFor(app)
    const viewOnly = tier === 'view'
    // A view-only app never gets a click or a key, so it isn't even asked about for one.
    if (viewOnly && tool === 'act') return no(viewOnlyRefusal(app.label, kind))
    const state = d.approvals.state(c.projectId, app.key)
    if (state === 'denied') return no(`The user said no to Claude using ${app.label}. Don't ask again unless they bring it up.`)
    if (!state) {
      const choice = await decide(c, { kind: 'app', projectId: c.projectId, projectName: c.projectName || c.projectId, app: app.label, publisher: app.publisher, exe: app.exe, ...(viewOnly ? { viewOnly: true } : {}) }, signal)
      if (signal.aborted) return no('Computer control was stopped.', 'stopped')
      if (choice !== 'word') {
        d.log.write(c, { tool: 'approval', app: app.label, result: choice === 'deny' ? 'denied' : 'allowed', detail: `${choice} (${app.key})` })
        if (choice === 'deny') {
          d.approvals.deny(c.projectId, app.key)
          return no(`The user didn't allow Claude to use ${app.label}.`, 'denied')
        }
        d.approvals.grant(app, choice)
      }
    }
    d.lock.touch(c)
    active = { projectId: c.projectId, projectName: c.projectName || c.projectId, agentId: c.agentId, app: app.label, since: active?.app === app.label ? active.since : d.now(), ...(viewOnly ? { viewOnly: true } : {}) }
    push()
    return { ok: true, window: w, app }
  }

  async function readWindow(w: DriverWindow, o: { screenshot?: boolean; pointer?:boolean; changesOnly?: boolean; query?: string; maxElements?: number; treeOff?: boolean }, signal = running.signal): Promise<ToolOutcome> {
    if(o.screenshot){pointerSnapshots.delete(w.windowId);nativeImages.delete(w.windowId)}
    const tools = await d.tools()
    signal.throwIfAborted()
    const prev = reads.get(w.windowId)
    const wanted: Record<string, unknown> = {
      pid: w.pid,
      window_id: w.windowId,
      include_screenshot: !!o.screenshot,
      ...(o.screenshot ? { max_image_dimension: MAX_IMAGE_EDGE } : {}),
      ...(o.treeOff ? { include_accessibility_tree: false } : {}),
      ...(o.query ? { query: o.query } : {}),
      ...(o.maxElements ? { max_elements: Math.min(1000, Math.max(20, Math.trunc(o.maxElements))) } : {}),
      ...(o.changesOnly && prev?.snapshotId ? { since: prev.snapshotId } : {})
    }
    const captureStarted=d.now()
    const captured=o.screenshot&&o.pointer?await d.pointerContext?.(w.windowId,w.pid).catch(()=>null):null
    signal.throwIfAborted()
    if(captured?.image)wanted.include_screenshot=false
    const a = adaptArgs(tools.get('get_window_state'), wanted)
    if (!a.ok) return { ok: false, text: a.reason, images: [], structured: {} }
    const out = await d.call('get_window_state', a.args, signal)
    if(o.screenshot&&out.ok&&!signal.aborted){
      const image=captured?.image,size=image?screenshotDimensions(image.data):null
      // Cua's WGC fallback omits its origin. Never infer it from aspect ratio.
      // Only the guardian's own capture can authorize native pointer coordinates.
      if(captured&&image&&size&&!signal.aborted){
        out.images=[image]
        nativeImages.add(w.windowId)
        pointerSnapshots.set(w.windowId,{context:captured,imageWidth:size.width,imageHeight:size.height,at:captureStarted})
        if(pointerSnapshots.size>20)pointerSnapshots.delete(pointerSnapshots.keys().next().value!)
      }else if(o.pointer)out.text+='\nNative mapped capture is unavailable. This fallback image cannot authorize foreground dragging; background observation remains available.'
    }
    if (out.ok && !o.treeOff) {
      const parsed = parseWindowRead(out.text, out.structured)
      // A changes-only read lists only what changed: keep the rows we knew.
      const rows = o.changesOnly && prev ? new Map([...prev.rows, ...parsed.rows]) : parsed.rows
      reads.set(w.windowId, { snapshotId: parsed.snapshotId ?? prev?.snapshotId ?? null, rows })
    }
    return out
  }

  const withImages = (o: ToolOutcome, t: string): DesktopResult => ({
    content: [{ type: 'text', text: t }, ...o.images.slice(-1).map((i) => ({ type: 'image' as const, data: i.data, mimeType: i.mimeType }))],
    ...(o.ok ? {} : { isError: true })
  })

  const guarded = async <T>(fn: () => Promise<T>): Promise<T | DesktopResult> => {
    try {
      return await fn()
    } catch (e) {
      if (running.signal.aborted || (e as { code?: string })?.code === 'aborted') return text('The user stopped computer control.', true)
      return text(`Computer control hit a problem: ${e instanceof Error ? e.message : String(e)}`, true)
    }
  }

  const api = {
    status,

    // What CEO mode's money block reads of an act step (src/shared/moneyGuard.ts, S2): the window's title and app, and
    // the names of the elements its steps act on, from the window's last reading. A lookup only: it never acts.
    stepFacts(a: { window_id?: unknown; steps?: unknown } | null | undefined): { window?: string; app?: string; labels: string[]; unknown?: boolean } {
      const id = Number(a?.window_id)
      const w = windowsSeen.get(id)
      const rows = reads.get(id)?.rows
      const labels: string[] = []
      let unknown = false
      for (const s of (Array.isArray(a?.steps) ? a.steps : []) as { action?: unknown; element?: unknown }[]) {
        const act = String(s?.action ?? '')
        if (act === 'scroll' || act === 'wait') continue
        const row = typeof s?.element === 'number' ? rows?.get(s.element) : undefined
        if (row) labels.push(`${row.role} ${row.name} ${row.value}`.trim())
        else if (POINTER_ACTIONS.has(act) || act === 'key' || act === 'hotkey') unknown = true
      }
      return { ...(w?.title ? { window: w.title } : {}), ...(w?.app ? { app: w.app } : {}), labels, ...(unknown ? { unknown: true } : {}) }
    },

    async windows(c: Controller, callSignal?: AbortSignal): Promise<DesktopResult> {
      const signal = signalFor(callSignal)
      return guarded(async () => {
        signal.throwIfAborted()
        if (!d.installed() || !d.enabled()) return text(DESKTOP_OFF_MESSAGE, true)
        if (stopped.has(c.projectId)) return text('The user stopped computer control. Do not use the desktop tools again unless they ask you to.', true)
        const list = parseWindows(await d.call('list_windows', { on_screen_only: true }, signal)).filter((w) => w.title.trim() && !w.minimized)
        list.sort((a, b) => (b.z ?? 0) - (a.z ?? 0))
        for (const w of list) windowsSeen.set(w.windowId, w)
        const pids = [...new Set(list.map((w) => w.pid))]
        const ids = new Map<number, AppIdentity>()
        try {
          for (const id of await d.identity(pids)) {
            ids.set(id.pid, id)
            identities.set(id.pid, { id, at: d.now() })
          }
        } catch {
          // Unknown identities are shown as "needs a check".
        }
        const own = d.own()
        const shown = list.slice(0, 60)
        const perWindow = new Map<number, AppIdentity | null>()
        for (const w of shown) {
          const id = ids.get(w.pid)
          if (id && FRAME_HOST_EXES.has(baseName(id.exe))) perWindow.set(w.windowId, await windowIdentity(w).catch(() => null))
        }
        const lines = shown.map((w) => {
          const id = perWindow.has(w.windowId) ? perWindow.get(w.windowId) ?? undefined : ids.get(w.pid)
          const refusal = id ? refusalFor({ pid: w.pid, exe: id.exe, name: w.app, elevated: id.elevated }, own) : refusalFor({ pid: w.pid, exe: '', name: w.app, elevated: false }, own)
          const app = id ? appInfo(id, w.app) : null
          const state = app ? d.approvals.state(c.projectId, app.key) : null
          const view = !refusal && app && tierFor(app).tier === 'view' ? ', view only: read and look, never act' : ''
          const tag = refusal ? `off limits: ${refusal}` : state === 'denied' ? 'the user said no' : `${state ? 'approved' : 'asks the user first'}${view}`
          return `- window_id=${w.windowId} pid=${w.pid} ${app?.label || w.app} "${w.title.slice(0, 80)}" (${tag})`
        })
        d.log.write(c, { tool: 'windows', result: 'ok', detail: `${list.length} windows` })
        return text(lines.length ? `On-screen windows, front first:\n${lines.join('\n')}` : 'No on-screen windows found.')
      })
    },

    async open(c: Controller, name: string, callSignal?: AbortSignal): Promise<DesktopResult> {
      const signal = signalFor(callSignal)
      return guarded(async () => {
        const app = String(name ?? '').trim()
        const no = (t: string, r: LogEntry['result'] = 'refused') => {
          d.log.write(c, { tool: 'open', app, result: r, detail: t })
          return text(t, true)
        }
        if (!app) return no('Say which app to open.')
        if (!d.installed() || !d.enabled()) return no(DESKTOP_OFF_MESSAGE)
        if (stopped.has(c.projectId)) return no('The user stopped computer control. Do not use the desktop tools again unless they ask you to.', 'stopped')
        const refusal = refusalForName(app)
        if (refusal) return no(`Refused: ${refusal}`)
        const why = await waitIfPaused(signal)
        if (signal.aborted) return no('Computer control was stopped.', 'stopped')
        if (why) return no(why, 'paused')
        const lock = d.lock.acquire(c)
        if (!lock.ok) return no(`Another session (${lock.holder.projectName || lock.holder.projectId}) is using the computer right now. Try again in a minute.`)
        push()
        const guess = tierFor({ exe: /\.exe$/i.test(app) ? app : `${app.replace(/\s+/g, '')}.exe`, label: app })
        const choice = await decide(c, { kind: 'open', projectId: c.projectId, projectName: c.projectName || c.projectId, app, ...(guess.tier === 'view' ? { viewOnly: true } : {}) }, signal)
        if (signal.aborted) return no('Computer control was stopped.', 'stopped')
        if (choice !== 'word') d.log.write(c, { tool: 'approval', app, result: choice === 'deny' ? 'denied' : 'allowed', detail: `open: ${choice}` })
        if (choice === 'deny') return no(`The user didn't allow Claude to open ${app}.`, 'denied')
        const tools = await d.tools()
        signal.throwIfAborted()
        const a = adaptArgs(tools.get('launch_app'), { name: app })
        if (!a.ok) return no(a.reason, 'failed')
        const t0 = d.now()
        const out = await d.call('launch_app', a.args, signal, 60_000)
        const pid = Number(out.structured?.pid)
        if (out.ok && Number.isInteger(pid) && pid > 0) {
          const id = await identityOf(pid).catch(() => null)
          if (id && FRAME_HOST_EXES.has(baseName(id.exe))) {
            // A Store app: approve the app inside each window it opened, not the shared frame host.
            for (const w of parseWindows(out)) {
              const inner = await windowIdentity(w).catch(() => null)
              // Allowed by the owner's message: nothing is kept beyond this job (the app's own card is settled by it too).
              if (choice !== 'word' && inner && !refusalFor({ pid: w.pid, exe: inner.exe, name: app, elevated: inner.elevated }, d.own())) d.approvals.grant(appInfo(inner, app), choice)
            }
          } else if (id) {
            const r = refusalFor({ pid, exe: id.exe, name: app, elevated: id.elevated }, d.own())
            if (r) return no(`Opened, but Claude can't use it: ${r}`)
            if (choice !== 'word') d.approvals.grant(appInfo(id, app), choice)
          }
          identities.delete(pid)
          windowsSeen.clear()
        }
        d.log.write(c, { tool: 'open', app, result: out.ok ? 'ok' : 'failed', detail: out.text.split('\n')[0], ms: d.now() - t0, ...(out.code ? { code: out.code } : {}) })
        return text(out.ok ? `${out.text.slice(0, 1500)}\nNext: read the window with desktop read (window_id from above, or list windows).` : out.text.slice(0, 800) || `Couldn't open ${app}.`, !out.ok)
      })
    },

    async read(c: Controller, a: { window_id: number; pid?: number; screenshot?: boolean; changes_only?: boolean; query?: string; max_elements?: number }, callSignal?: AbortSignal): Promise<DesktopResult> {
      const signal = signalFor(callSignal)
      return guarded(async () => {
        const ok = await admit(c, 'read', Number(a.window_id), a.pid === undefined ? undefined : Number(a.pid), signal)
        if (!ok.ok) return ok.result
        const t0 = d.now()
        const out = await readWindow(ok.window, { screenshot: a.screenshot, changesOnly: a.changes_only, query: a.query, maxElements: a.max_elements }, signal)
        d.log.write(c, { tool: 'read', app: ok.app.label, windowId: ok.window.windowId, result: out.ok ? 'ok' : 'failed', ms: d.now() - t0, ...(out.code ? { code: out.code } : {}) })
        return withImages(out, out.text || (out.ok ? 'Read.' : 'Could not read the window.'))
      })
    },

    async look(c: Controller, a: { window_id: number; pid?: number; pointer?:boolean; zoom?: { x: number; y: number; width: number; height: number } }, callSignal?: AbortSignal): Promise<DesktopResult> {
      const signal = signalFor(callSignal)
      return guarded(async () => {
        const ok = await admit(c, 'look', Number(a.window_id), a.pid === undefined ? undefined : Number(a.pid), signal)
        if (!ok.ok) return ok.result
        const t0 = d.now()
        let out: ToolOutcome
        if (a.zoom) {
          pointerSnapshots.delete(ok.window.windowId)
          nativeImages.delete(ok.window.windowId)
          if(a.pointer) return text('Use an unzoomed desktop look with pointer:true to prepare foreground dragging.',true)
          const tools = await d.tools()
          signal.throwIfAborted()
          const z = adaptArgs(tools.get('zoom'), { pid: ok.window.pid, window_id: ok.window.windowId, ...a.zoom, max_image_dimension: MAX_IMAGE_EDGE })
          out = z.ok ? await d.call('zoom', z.args, signal) : { ok: false, text: z.reason, images: [], structured: {} }
        } else out = await readWindow(ok.window, { screenshot: true, pointer:a.pointer===true, treeOff: true }, signal)
        d.log.write(c, { tool: 'look', app: ok.app.label, windowId: ok.window.windowId, result: out.ok && (!a.pointer || pointerSnapshots.has(ok.window.windowId)) ? 'ok' : 'failed', ms: d.now() - t0 })
        if(a.pointer&&!pointerSnapshots.has(ok.window.windowId))return {...withImages(out,'Native mapped capture could not be prepared for this window. The fallback image is for observation only and cannot authorize foreground dragging. Do not retry a foreground gesture using these coordinates.'),isError:true}
        return withImages(out, out.ok ? `Screenshot of ${ok.app.label} (long edge at most ${MAX_IMAGE_EDGE} px).` : out.text || 'Could not take a screenshot.')
      })
    },

    async act(c: Controller, a: { window_id: number; pid?: number; steps: Step[]; observe?: boolean }, callSignal?: AbortSignal): Promise<DesktopResult> {
      if(pointerActive)return text('Another foreground drag or its permission card is already active. Wait for it to finish.',true)
      const signal = signalFor(callSignal)
      return guarded(async () => {
        const ok = await admit(c, 'act', Number(a.window_id), a.pid === undefined ? undefined : Number(a.pid), signal)
        if (!ok.ok) return ok.result
        const steps = Array.isArray(a.steps) ? a.steps.slice(0, 25) : []
        if (!steps.length) return text('No steps given.', true)
        const tools = await d.tools()
        const w = ok.window
        const reports = await runSteps({ pid: w.pid, windowId: w.windowId }, steps, {
          call: (tool, args, s) => d.call(tool, args, s),
          tool: (n) => tools.get(n),
          snapshotId: () => reads.get(w.windowId)?.snapshotId ?? null,
          row: (i) => reads.get(w.windowId)?.rows.get(i),
          passwordFields: () => d.passwords(w.windowId),
          backgroundPixelsReady:()=>!nativeImages.has(w.windowId),
          foregroundDrag: async step => {
            if(pointerActive)throw Error('Another foreground drag or its permission card is already active. Wait for it to finish.')
            pointerActive=true
            try {
            if(!d.pointerDrag||!d.pointerContext)throw Error('The cancellable native pointer guardian is unavailable. Update Evani.App before requesting foreground dragging.')
            const snapshot=pointerSnapshots.get(w.windowId)
            pointerDrag(snapshot,step,d.now()) // Validate before displaying a permission card.
            if((await d.passwords(w.windowId)).length)throw Error('Foreground dragging is refused in a window containing password fields.')
            const choice=await decide(c,{kind:'pointer',windowId:w.windowId,projectId:c.projectId,projectName:c.projectName||c.projectId,app:ok.app.label,publisher:ok.app.publisher,exe:ok.app.exe,canRemember:false},signal)
            signal.throwIfAborted()
            if(choice==='deny')throw Error('The user did not allow this mouse drag. No pointer input was sent.')
            const quietDeadline=d.now()+5000
            while(d.idleMs()<IDLE_BEFORE_SWAP_MS){
              signal.throwIfAborted()
              if(d.now()>=quietDeadline)throw Error('The user is using the computer. No pointer input was sent; wait for a quiet moment and ask again.')
              await d.sleep(100,signal)
            }
            signal.throwIfAborted()
            const current=await admit(c,'act',w.windowId,w.pid,signal)
            if(!current.ok)throw Error('This window is no longer approved for computer input.')
            if((await d.passwords(w.windowId)).length)throw Error('The window now contains password fields. No pointer input was sent.')
            const command=pointerDrag(snapshot,step,d.now())
            pointerSnapshots.delete(w.windowId) // A permission and snapshot authorize one gesture only.
            d.log.write(c,{tool:'approval',app:ok.app.label,windowId:w.windowId,result:'allowed',detail:'one foreground left-button drag'})
            d.hotkeys({stop:true,escape:true})
            try{return await d.pointerDrag(command,signal)}catch(error){throw Object.assign(error instanceof Error?error:Error(String(error)),{pointerDispatched:true})}finally{d.hotkeys({stop:!!d.lock.holder(),escape:false})}
            } finally {pointerActive=false}
          },
          foreground: async () => {
            if (!d.approvals.foregroundAllowed(ok.app.key)) {
              const choice = await decide(c, { kind: 'foreground', projectId: c.projectId, projectName: c.projectName || c.projectId, app: ok.app.label, publisher: ok.app.publisher, exe: ok.app.exe }, signal)
              if (signal.aborted) return { ok: false, reason: 'Computer control was stopped.' }
              if (choice !== 'word') d.log.write(c, { tool: 'approval', app: ok.app.label, result: choice === 'deny' ? 'denied' : 'allowed', detail: `foreground: ${choice}` })
              if (choice === 'deny') return { ok: false, reason: `The user didn't allow ${ok.app.label} to come to the front. Find a background way or ask the user.` }
              if (choice !== 'word') d.approvals.allowForeground(ok.app.key)
            }
            // Never while the user is typing or moving the mouse: wait up to 5 s for a quiet second.
            const until = d.now() + 5000
            while (d.idleMs() < IDLE_BEFORE_SWAP_MS) {
              if (d.now() >= until || signal.aborted) return { ok: false, reason: 'The user is using the computer right now, so Evani.App did not bring the app forward. Try again shortly.' }
              await d.sleep(200, signal).catch(() => undefined)
            }
            return { ok: true }
          },
          guard: async (fn, step) => {
            const own = d.own().pids
            const start = await d.sample()
            const escapeInStep = /esc/i.test(JSON.stringify([step.key ?? '', step.keys ?? '']))
            d.hotkeys({ stop: true, escape: !escapeInStep })
            let tripped = false
            let done = false
            const watch = (async () => {
              while (!done) {
                await d.sleep(100).catch(() => undefined)
                if (done) break
                const now = await d.sample().catch(() => null)
                if (now && swapTripped(start, now, w.pid, own)) {
                  tripped = true
                  break
                }
              }
            })()
            try {
              const r = await Promise.race([fn(), watch.then(() => (tripped ? Promise.reject(Object.assign(new Error('paused'), { code: 'aborted' })) : new Promise<never>(() => undefined)))])
              return r
            } catch (e) {
              if (tripped) api.pause('You used the mouse or switched windows while Claude had an app in front, so Evani.App paused computer control.', c)
              throw e
            } finally {
              done = true
              d.hotkeys({ stop: true, escape: false })
            }
          },
          sleep: (ms, s) => d.sleep(ms, s),
          now: d.now,
          signal,
          log: (r, step) =>
            d.log.write(c, { tool: 'act', app: ok.app.label, windowId: w.windowId, action: r.action, detail: describeStep(step), result: r.status === 'done' ? 'ok' : r.status, ms: r.ms, ...(r.code ? { code: r.code } : {}) })
        })
        d.lock.touch(c)
        let body = formatReports(reports)
        const images: DesktopResult['content'] = []
        const inspectDrag = reports.some((r) => r.status === 'needs_verification')
        if ((inspectDrag || a.observe !== false && reports.some((r) => r.status === 'done')) && !signal.aborted && !paused) {
          const after = await readWindow(w, { changesOnly: !inspectDrag, screenshot: inspectDrag, pointer:inspectDrag&&steps.some(s=>s.action==='drag'&&s.foreground) }, signal).catch(() => null)
          if (after) {
            body += `\n\nWindow after the steps${inspectDrag ? ' (inspect the image; dispatch is not proof of drawing)' : ' (changes only)'}:\n${after.text.slice(0, 6000)}`
            if (inspectDrag) images.push(...after.images.map(image => ({ type: 'image' as const, ...image })))
          }
          if (inspectDrag && !after?.images.length) body += '\nA verification screenshot was unavailable. Do not claim the drag changed the canvas; use desktop look before continuing.'
        }
        const failed = reports.some((r) => r.status !== 'done')
        return { content: [{ type: 'text', text: body }, ...images], ...(failed ? { isError: true } : {}) }
      })
    },

    // The bar's Stop, the hotkey, or Settings turning it off.
    stop(projectId?: string): void {
      pointerSnapshots.clear()
      const holder = d.lock.holder()
      const target = projectId ?? holder?.projectId
      if (target) stopped.add(target)
      if (holder) d.log.write(holder, { tool: 'stop', result: 'stopped', detail: 'Stopped by the user' })
      running.abort()
      running = new AbortController()
      for (const p of pending.values()) p.abort.abort()
      d.stopDriver()
      d.lock.release()
      active = null
      paused = null
      for (const w of resumeWaiters.splice(0)) w()
      push()
    },

    pause(reason: string, c?: Controller): void {
      pointerSnapshots.clear()
      paused = reason
      if (c) d.log.write(c, { tool: 'pause', result: 'paused', detail: reason })
      running.abort()
      running = new AbortController()
      d.stopDriver()
      push()
    },

    resume(): void {
      paused = null
      for (const w of resumeWaiters.splice(0)) w()
      push()
    },

    // The user wrote to that project again: it may use the computer again (and ask again for refused apps).
    userMessage(projectId: string): void {
      const had = stopped.delete(projectId)
      d.approvals.clearDenials(projectId)
      // A newer message may take back what an earlier one allowed: check the owner's word again next time.
      for (const k of [...byWord]) if (k.startsWith(`${projectId}\n`)) byWord.delete(k)
      if (had) push()
    },

    // A turn or worker ended: it lets go of the computer.
    release(c: Partial<Controller>, cancel = false): void {
      if (d.lock.release(c)) {
        pointerSnapshots.clear()
        // A Codex run can end while a call/card is pending. Cancel only its hold;
        // another session's driver and lock must remain untouched.
        if (cancel || pointerActive) {
          running.abort()
          running = new AbortController()
          d.stopDriver()
        }
        active = null
        push()
      }
    },

    tick(): void {
      const before = d.lock.holder()
      d.lock.tick()
      if (before && !d.lock.holder()) {
        if(pointerActive){running.abort();running=new AbortController();pointerSnapshots.clear()}
        active = null
        push()
      }
    },

    forgetApproval(key: string): boolean {
      const r = d.approvals.remove(key)
      if(r&&pointerActive){running.abort();running=new AbortController();pointerSnapshots.clear()}
      push()
      return r
    },

    refresh: push
  }
  return api
}
export type DesktopControl = ReturnType<typeof createDesktopControl>

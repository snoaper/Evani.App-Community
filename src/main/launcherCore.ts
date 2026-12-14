// The taskbar launcher, the tray and "Claude is ready": the plain logic, with
// everything it touches passed in, so it runs in Node tests without Electron
// (tests/launcher.test.mjs). tray.ts, quitRequest.ts, shortcut.ts and chat.ts
// wire it up. Type-only imports, no runtime ones.
//
//   pickLaunchProject   which project's orchestrator starts with Evani.App
//   readinessFromAccount / signedInFrom   what Claude Code's first answer says
//   trayStatus          the tray tooltip and status line
//   closeDecision       closing the window: hide to the tray, or really quit
//   quitRequestAction   the quit-request file: quit, ignore it, or remove it
//   shortcutProblem     does a shortcut read back from disk launch this Evani.App?

import type { AppState, ClaudeReadiness, Project } from '../shared/types'

// The Windows AppUserModelID. The Start Menu shortcut carries the same one
// (scripts/create-shortcut.ps1), so a pinned taskbar icon and the running
// window share one taskbar button, and notifications show the shortcut's name
// ("Evani.App"). The ID keeps its name from before the rebrand (a legacy name),
// so pinned icons and notification settings carry over.
export const APP_USER_MODEL_ID = 'app.evani.community'
export const SHORTCUT_NAME = 'Evani Community'
// The shortcut's name before the rebrand: making the new shortcut removes it
// (only when it launches this same app).
export const LEGACY_SHORTCUT_NAME = 'Evani Community Legacy'

// ---- Which project starts with Evani.App ----
// The one you were last on (lastActiveProjectId, saved when you switch
// projects), else the selected one. Never a project that's gone. Other
// projects stay idle until you open them.

export function pickLaunchProject(state: Pick<AppState, 'projects' | 'selectedProjectId' | 'lastActiveProjectId'>): Project | null {
  const find = (id: string | null | undefined) => (id ? state.projects.find((p) => p.id === id) ?? null : null)
  return find(state.lastActiveProjectId) ?? find(state.selectedProjectId)
}

// ---- Is Claude ready? ----
// Claude Code answers its first (initialize) request with the account it is
// signed in as. Seen live: signed in, {email, organization, subscriptionType,
// apiProvider: 'firstParty'}; signed out (an empty config folder),
// {tokenSource: 'none', apiProvider: 'firstParty'}.

export interface AccountLike {
  email?: string
  tokenSource?: string
  apiKeySource?: string
  apiProvider?: string
}

// true: signed in; false: clearly not; null: can't tell (counts as ready).
export function signedInFrom(account: AccountLike | null | undefined): boolean | null {
  if (!account) return null
  if (account.apiProvider && account.apiProvider !== 'firstParty') return true // Bedrock, Vertex, a gateway: auth is external
  if (account.email) return true
  if (account.apiKeySource && account.apiKeySource !== 'none') return true
  if (account.tokenSource && account.tokenSource !== 'none') return true
  if (account.tokenSource === 'none' || account.apiKeySource === 'none') return false
  return null
}

export const SIGNED_OUT_DEFAULT =
  'This project’s Claude account isn’t signed in. Reconnect it in Settings › Accounts, then press Try again.'
export const SIGNED_OUT_ADDED = 'This project’s Claude account isn’t signed in. Sign it in again in Settings › Accounts, then press Try again.'
export const CLAUDE_AUTH_RECONNECT = 'This project’s Claude sign-in has expired or was rejected. Reconnect the same account in Settings › Accounts, then press Try again. The failed turn will not be replayed automatically.'
export function claudeAuthFailure(error: unknown): boolean {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return /authentication[_ ](?:failed|error)|oauth_org_not_allowed|oauth[^\n]{0,80}(?:expired|invalid|revoked)|(?:expired|invalid|revoked)[^\n]{0,40}oauth|invalid_grant|not (?:logged|signed) in|please (?:run \/login|log in again)|invalid (?:api key|bearer token)/i.test(text)
}

export function readinessFromAccount(account: AccountLike | null | undefined, isDefaultAccount: boolean, now: number): ClaudeReadiness {
  if (signedInFrom(account) === false) {
    return { state: 'error', signedOut: true, reason: isDefaultAccount ? SIGNED_OUT_DEFAULT : SIGNED_OUT_ADDED, since: now }
  }
  return { state: 'ready', since: now }
}

// Claude Code stopped or never answered: a plain reason.
export function readinessFromFailure(error: unknown, now: number, claudeAccount = true): ClaudeReadiness {
  if (claudeAccount && claudeAuthFailure(error)) return { state: 'error', signedOut: true, reason: CLAUDE_AUTH_RECONNECT, since: now }
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const first = text.split('\n').find((l) => l.trim())?.trim() ?? ''
  let reason = first ? `Claude Code stopped: ${first.slice(0, 200)}` : 'Claude Code stopped unexpectedly.'
  if (/ENOENT|not found|cannot find|is not recognized/i.test(text)) reason = 'Claude Code couldn’t be started. Check that it’s installed, or the Claude command in Settings.'
  return { state: 'error', reason, since: now }
}

export const STARTUP_TIMEOUT_MS = 60_000
export const STARTUP_TIMEOUT_REASON = 'Claude Code didn’t answer within a minute.'

// Whether messages should wait in the queue (they're sent once it's ready):
// while it starts, and while it isn't signed in.
export function holdsMessages(r: ClaudeReadiness | undefined): boolean {
  return r?.state === 'starting' || (r?.state === 'error' && !!r.signedOut)
}

// ---- The tray ----

export function trayStatus(readiness: ClaudeReadiness | undefined, projectName: string | null): { tooltip: string; line: string } {
  let line: string
  if (!projectName) line = 'No project open'
  else if (!readiness || readiness.state === 'idle') line = `Chat not started (${projectName})`
  else if (readiness.state === 'starting') line = 'Starting chat…'
  else if (readiness.state === 'ready') line = `Chat ready (${projectName})`
  else if (readiness.signedOut) line = 'Claude not signed in'
  else line = `Claude couldn’t start (${projectName})`
  // Windows limits a tray tooltip to 127 characters.
  return { tooltip: `Evani.App · ${line}`.slice(0, 127), line }
}

// ---- Closing the window ----
// A close you start (the X, Alt+F4, the taskbar's Close window) arrives as
// WM_SYSCOMMAND/SC_CLOSE first; a bare WM_CLOSE (taskkill without /F, e.g. an
// updater) doesn't, and really quits so nothing waits on a hidden window.

export const USER_CLOSE_WINDOW_MS = 2000

export interface CloseInput {
  quitting: boolean // before-quit has run (Quit, Restart & update, shutdown)
  trayReady: boolean // there's a tray icon to come back from
  detectsUserClose: boolean // SC_CLOSE is being watched (Windows)
  userCloseAt: number | null // when the last SC_CLOSE arrived
  now: number
}

export type CloseDecision = 'close' | 'hide' | 'quit'

export function closeDecision(i: CloseInput): CloseDecision {
  if (i.quitting || !i.trayReady) return 'close'
  if (i.detectsUserClose && (i.userCloseAt === null || i.now - i.userCloseAt > USER_CLOSE_WINDOW_MS)) return 'quit'
  return 'hide'
}

// WM_SYSCOMMAND's wParam: the low four bits are for Windows' own use.
export const WM_SYSCOMMAND = 0x0112
export const SC_CLOSE = 0xf060
export const isScClose = (wParam: number) => (wParam & 0xfff0) === SC_CLOSE

// ---- The quit-request file (<userData>/update/quit-request) ----
// Written by scripts/updater.mjs and scripts/bootstrap-update.mjs as
// {"by": "...", "pid": <Evani.App pid>, "time": "<ISO>"} (any content, even
// none, asks whoever sees it to quit). See quitRequest.ts.

export interface QuitRequestInput {
  text: string | null // the file's content, null if it's not there
  mtimeMs: number // when it was written
  ownPid: number | readonly number[] // this Evani.App's pids (in the Rust app also the shell's)
  startedAt: number // when this Evani.App started
  isAlive(pid: number): boolean
}

export type QuitRequestAction = { action: 'none' } | { action: 'quit'; by: string } | { action: 'remove'; why: string } | { action: 'ignore'; why: string }

export function quitRequestAction(i: QuitRequestInput): QuitRequestAction {
  if (i.text === null) return { action: 'none' }
  let body: { pid?: unknown; time?: unknown; by?: unknown } = {}
  try {
    const parsed = i.text.trim() ? JSON.parse(i.text) : {}
    if (parsed && typeof parsed === 'object') body = parsed
  } catch {
    // Not JSON: still a request to quit.
  }
  const pid = typeof body.pid === 'number' && Number.isFinite(body.pid) ? body.pid : null
  const time = typeof body.time === 'string' ? Date.parse(body.time) : NaN
  const written = Number.isFinite(time) ? time : i.mtimeMs
  // Meant for another Evani.App: leave it to that one while it runs.
  const own = typeof i.ownPid === 'number' ? [i.ownPid] : i.ownPid
  if (pid !== null && !own.includes(pid)) {
    return i.isAlive(pid) ? { action: 'ignore', why: `for pid ${pid}` } : { action: 'remove', why: `left over from pid ${pid}` }
  }
  // Written before this Evani.App started (and not addressed to it): left over.
  if (pid === null && written < i.startedAt - 1000) return { action: 'remove', why: 'written before this start' }
  return { action: 'quit', by: typeof body.by === 'string' && body.by ? body.by : 'quit-request' }
}

// ---- The shortcut ----

export interface ShortcutSpec {
  name: string
  target: string // electron.exe
  appDir: string // Evani.App's folder: the shortcut's argument (quoted) and working folder
  icon: string
  appId: string
  description: string
}

export interface ShortcutReadBack {
  target?: string
  args?: string
  workingDir?: string
  icon?: string
  appId?: string
}

const samePath = (a = '', b = '') => a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase()
const unquote = (s = '') => s.trim().replace(/^"(.*)"$/, '$1')

// Why a shortcut on disk doesn't launch this Evani.App properly, or null if it does.
export function shortcutProblem(found: ShortcutReadBack, spec: ShortcutSpec): string | null {
  if (!samePath(found.target, spec.target)) return `it starts ${found.target || 'nothing'}`
  if (!samePath(unquote(found.args), spec.appDir)) return `it opens ${found.args || 'no folder'}`
  if (found.appId !== spec.appId) return found.appId ? `its taskbar ID is ${found.appId}` : 'it has no taskbar ID, so a pinned icon would show twice'
  if (!samePath(found.icon?.replace(/,\s*-?\d+$/, ''), spec.icon)) return 'its icon is different'
  return null
}

// Icon refresh: which shortcuts on this PC are this Evani.App's, and what is wrong
// with them. Only a shortcut that starts this folder's Electron with this folder
// as its argument is ever treated as ours; any other shortcut stays exactly as it is.
//   current    ours, with the Evani.App icon and the app's taskbar ID: nothing to do
//   fix-icon   ours, but the icon or the taskbar ID is wrong: set both, change nothing else
//   stray-id   starts this folder's Electron with NO folder (it opens Electron's own
//              demo, not Evani.App) yet carries the app's taskbar ID: Windows then
//              picks it for the taskbar button and shows Electron's atom. Only the
//              taskbar ID is removed from it; the file itself stays.
//   other      not ours: never touched
export type ShortcutKind = 'current' | 'fix-icon' | 'stray-id' | 'other'

export function classifyShortcut(found: ShortcutReadBack, spec: ShortcutSpec): ShortcutKind {
  if (!samePath(found.target, spec.target)) return 'other'
  if (samePath(unquote(found.args), spec.appDir)) {
    const m = /^(.*?)(?:,\s*(-?\d+))?$/.exec(found.icon ?? '')
    const iconOk = samePath(m?.[1], spec.icon) && (m?.[2] ?? '0') === '0'
    return iconOk && found.appId === spec.appId ? 'current' : 'fix-icon'
  }
  if (!unquote(found.args).trim() && found.appId === spec.appId) return 'stray-id'
  return 'other'
}

// A shortcut named before the rebrand ("VibeDeck.lnk"). When it is ours it is
// remade as Evani.App.lnk next to it (Start Menu, desktop; never a taskbar pin).
export const isLegacyName = (file: string): boolean => file.replace(/^.*[\\/]/, '').toLowerCase() === `${LEGACY_SHORTCUT_NAME}.lnk`.toLowerCase()

// The icon file's fingerprint: when it changes (a new design), Windows is asked to
// forget the pictures it remembered, even when no shortcut needed a fix.
export const iconStamp = (size: number, mtimeMs: number): string => `${size}-${Math.round(mtimeMs)}`

// What the taskbar button of every window needs (BrowserWindow.setAppDetails):
// the app's ID, its icon and how to start it again, so the button shows the
// Evani.App icon even with no shortcut pinned. Dev copies start Electron with
// this folder; an installed copy starts its own exe.
export function windowDetails(spec: ShortcutSpec, packaged: boolean) {
  return {
    appId: spec.appId,
    appIconPath: spec.icon,
    appIconIndex: 0,
    relaunchCommand: packaged ? `"${spec.target}"` : `"${spec.target}" "${spec.appDir}"`,
    relaunchDisplayName: spec.name
  }
}

// PowerShell's single-quoted string ('' is a quote inside).
const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`

// The arguments for scripts/create-shortcut.ps1. (The script quotes the app
// folder itself: Windows PowerShell mangles arguments that contain quotes.)
export function shortcutScriptArgs(spec: ShortcutSpec, outDir: string): string[] {
  return [
    '-OutDir', outDir,
    '-Name', spec.name,
    '-Target', spec.target,
    '-AppDir', spec.appDir,
    '-Icon', spec.icon,
    '-AppId', spec.appId,
    '-Description', spec.description
  ]
}

// The same as one command line, to run by hand.
export function shortcutCommand(script: string, spec: ShortcutSpec, outDir: string): string {
  const args = shortcutScriptArgs(spec, outDir).map((a) => (a.startsWith('-') && !a.includes(' ') ? a : psQuote(a)))
  return `powershell.exe -NoProfile -ExecutionPolicy Bypass -File ${psQuote(script)} ${args.join(' ')}`
}

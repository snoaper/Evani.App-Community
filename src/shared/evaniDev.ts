// The Evani.dev tab (EvaniDevPanel.tsx, src/main/evaniDev.ts): the live game
// engine (Evani.Dev's live server) in a locked-down page, with a
// chat strip under it that talks to the current project's orchestrator.
//
// Pure helpers shared by the window, the main process and the page script:
//   - the settings (hotkey, mouse button, engine address, engine folder), checked
//   - which keys may be the hotkey, and whether a key or mouse press is it
//   - the send gate: only text you typed in Evani.App's own chat strip goes,
//     at most one message every 2 s and 6 a minute

import { WORKERS, WORKER_MODEL_INFO, availableRoster, isMaxWorker, userRoster, workerByName, workerFor, workerPolicyOf } from './workers'
import { assetLabel, type AssetLabelFor, type AssetSupport, type DevAssetFocus } from './evaniDevAssets'

// ---- The hotkey and the mouse button ----

export interface DevHotkey {
  code: string // KeyboardEvent.code, e.g. 'Backquote', 'F2', 'KeyK'
  key: string // what it shows as, e.g. '`'
  ctrl: boolean
  alt: boolean
  shift: boolean
}

// Mouse buttons (MouseEvent.button): 1 middle, 3 back (Mouse 4), 4 forward (Mouse 5).
// The left and right buttons are the game's.
export type DevMouseButton = 1 | 3 | 4 | null
export const MOUSE_BUTTONS: readonly { value: DevMouseButton; label: string }[] = [
  { value: null, label: 'None' },
  { value: 3, label: 'Mouse 4 (back)' },
  { value: 4, label: 'Mouse 5 (forward)' },
  { value: 1, label: 'Middle button' }
]

export interface DevSettings {
  hotkey: DevHotkey
  mouseButton: DevMouseButton
  url: string // the engine page, e.g. http://localhost:8096/?live=1
  folder: string // a manual override for the engine folder (empty = Auto: found from the project on screen, resolveEngine in src/main/evaniDevCore.ts)
  worker: string | null // the worker picked for what Evani.dev sends (null = Auto), one setting for all projects
}

// Evani.Dev is the one engine this tab uses (the contract is Evani.Dev's docs/LIVE_API.md).
// Its address is the default; its usual folder is the last place Auto looks.
export const DEFAULT_ENGINE_FOLDER = 'C:\\VibeArea\\Evani.Dev'
export const DEFAULT_ENGINE_PORT = 8096
// The retired engine's port: a saved address still on it moves to the default port.
const RETIRED_ENGINE_PORT = '8095'

// The same keys as the engine's own chat (live-session.js), so they
// do the same thing in Evani.dev as in a plain browser.
export const DEFAULT_DEV_SETTINGS: DevSettings = {
  hotkey: { code: 'Backquote', key: '`', ctrl: false, alt: false, shift: false },
  mouseButton: 3,
  url: `http://localhost:${DEFAULT_ENGINE_PORT}/?live=1`,
  folder: '',
  worker: null
}

const MODIFIER_CODES = new Set(['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'OSLeft', 'OSRight', 'CapsLock', 'NumLock', 'Fn'])
// Keys that never open the chat: Esc always frees the mouse and closes things; Tab moves focus.
const NEVER = new Set(['Escape', 'Tab', 'Backspace', 'Delete', 'ContextMenu'])
const FUNCTION_KEY = /^F([1-9]|1[0-9]|2[0-4])$/
// Keys that type something or move you in a game: only with Ctrl or Alt.
const TYPING = /^(Key[A-Z]|Digit[0-9]|Numpad[0-9]|Space|Enter|NumpadEnter|Arrow(Up|Down|Left|Right)|Minus|Equal|BracketLeft|BracketRight|Semicolon|Quote|Comma|Period|Slash|NumpadAdd|NumpadSubtract|NumpadMultiply|NumpadDivide|NumpadDecimal)$/
const CODE = /^[A-Za-z0-9]{1,24}$/

export interface KeyLike {
  code: string
  key: string
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  metaKey?: boolean
}

// A key you pressed in Settings as the new hotkey, or why it can't be.
export function hotkeyFromKey(e: KeyLike): { ok: true; hotkey: DevHotkey } | { ok: false; reason: string } {
  if (!CODE.test(e.code ?? '')) return { ok: false, reason: 'That key can’t be used. Try another.' }
  if (MODIFIER_CODES.has(e.code)) return { ok: false, reason: 'Press a key, with Ctrl, Alt or Shift if you like.' }
  if (e.metaKey) return { ok: false, reason: 'The Windows key is Windows’ own. Try another.' }
  if (e.code === 'F11' && !e.ctrlKey && !e.altKey && !e.shiftKey) return { ok: false, reason: 'F11 is kept for full screen. Try another, or add Ctrl or Alt.' }
  if (NEVER.has(e.code)) return { ok: false, reason: `${e.code === 'Escape' ? 'Esc' : e.code} is kept for closing things and freeing the mouse. Try another.` }
  if (TYPING.test(e.code) && !e.ctrlKey && !e.altKey) return { ok: false, reason: 'That key types or moves you in the game. Add Ctrl or Alt, or pick a key like ` or F2.' }
  return { ok: true, hotkey: { code: e.code, key: shownKey(e), ctrl: !!e.ctrlKey, alt: !!e.altKey, shift: !!e.shiftKey } }
}

function shownKey(e: KeyLike): string {
  if (FUNCTION_KEY.test(e.code)) return e.code
  if (e.code === 'Backquote') return '`'
  if (e.code === 'Space') return 'Space'
  if (e.code.startsWith('Key')) return e.code.slice(3)
  if (e.code.startsWith('Digit')) return e.code.slice(5)
  const k = typeof e.key === 'string' ? e.key : ''
  return k.length === 1 ? k.toUpperCase() : k.length > 1 && k.length <= 16 ? k : e.code
}

export function hotkeyLabel(h: DevHotkey): string {
  return [h.ctrl && 'Ctrl', h.alt && 'Alt', h.shift && 'Shift', h.key || h.code].filter(Boolean).join('+')
}

export function mouseButtonLabel(b: DevMouseButton): string {
  return MOUSE_BUTTONS.find((m) => m.value === b)?.label ?? 'None'
}

// Is this key press the hotkey? In a text box (the game's own, or ours) a plain
// key types as usual; only a hotkey with Ctrl or Alt, or a function key, acts there.
export function hotkeyMatches(h: DevHotkey, e: KeyLike, inTextBox: boolean): boolean {
  if (e.code !== h.code || !!e.ctrlKey !== h.ctrl || !!e.altKey !== h.alt || !!e.shiftKey !== h.shift || e.metaKey) return false
  if (inTextBox && !h.ctrl && !h.alt && !FUNCTION_KEY.test(h.code)) return false
  return true
}

export const buttonMatches = (b: DevMouseButton, button: number): boolean => b !== null && button === b

// ---- The engine's address ----

// Only a page on this computer: http(s)://localhost or 127.0.0.1, with a port.
export function engineUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 500) return null
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  if (u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') return null
  if (u.username || u.password) return null
  return u.toString()
}

// A saved address that still points at the retired engine's port (8095) moves to Evani.Dev's.
export function migrateEngineUrl(url: string): string {
  try {
    const u = new URL(url)
    if (u.port !== RETIRED_ENGINE_PORT) return url
    u.port = String(DEFAULT_ENGINE_PORT)
    return u.toString()
  } catch {
    return url
  }
}

// The page and its own files only: the same origin as the engine's address.
export function sameEngine(url: string, engine: string): boolean {
  try {
    return new URL(url).origin === new URL(engine).origin
  } catch {
    return false
  }
}

// ---- The settings, as the window saves them ----

const hotkeyOk = (raw: unknown): DevHotkey | null => {
  if (!raw || typeof raw !== 'object') return null
  const h = raw as Record<string, unknown>
  if (typeof h.code !== 'string') return null
  const r = hotkeyFromKey({ code: h.code, key: typeof h.key === 'string' ? h.key.slice(0, 16) : '', ctrlKey: h.ctrl === true, altKey: h.alt === true, shiftKey: h.shift === true })
  return r.ok ? r.hotkey : null
}

export function parseDevSettings(raw: unknown): DevSettings {
  const s = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const button = s.mouseButton === null ? null : MOUSE_BUTTONS.some((m) => m.value === s.mouseButton) ? (s.mouseButton as DevMouseButton) : DEFAULT_DEV_SETTINGS.mouseButton
  // Empty = Auto. A folder saved before Auto existed was always the default: it becomes Auto too.
  const typed = typeof s.folder === 'string' && s.folder.length <= 400 && !/[\0\r\n]/.test(s.folder) ? s.folder.trim() : ''
  const folder = sameFolder(typed, DEFAULT_ENGINE_FOLDER) ? '' : typed
  const worker = typeof s.worker === 'string' && workerByName(s.worker) ? s.worker : null // unknown = Auto
  return {
    hotkey: hotkeyOk(s.hotkey) ?? DEFAULT_DEV_SETTINGS.hotkey,
    mouseButton: button,
    url: migrateEngineUrl(engineUrl(s.url) ?? DEFAULT_DEV_SETTINGS.url),
    folder,
    worker
  }
}

// ---- What goes to the orchestrator ----

export const MAX_DEV_MESSAGE = 2000

// Your words, cleaned: no control characters, at most 2000 characters. Null when empty.
export function cleanTyped(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const text = raw.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim()
  if (!text) return null
  return text.length > MAX_DEV_MESSAGE ? text.slice(0, MAX_DEV_MESSAGE) : text
}

// The message as the orchestrator sees it: your words, marked as typed over the running game.
// With a worker picked in the toolbar, the binding line the orchestrator honours is added
// ("Worker: sonnet-medium (chosen by the user)"); Auto (null) adds nothing.
// With an asset focused (evaniDevAssets.ts), the asset's label comes first: its name, id and file.
export const devMessage = (text: string, worker?: string | null, focus?: AssetLabelFor | null): string => {
  const w = workerByName(worker ?? undefined)
  return `[Evani.dev] ${focus ? `${assetLabel(focus)}\n\n` : ''}${text}${w ? `\n\n${devWorkerLine(w.name)}` : ''}`
}

export const devWorkerLine = (name: string): string => `Worker: ${name} (chosen by the user)`

// ---- The model picker (per project; Auto = the orchestrator chooses) ----

// "Opus · high", "Sonnet · medium", "Haiku" (Haiku has one level).
export function devWorkerLabel(name: string): string {
  const w = workerByName(name)
  if (!w) return 'Auto'
  const info = WORKER_MODEL_INFO[w.model]
  return w.model === 'haiku' && !WORKERS.some((x) => x.model === 'haiku' && x.name !== w.name) ? info.short : `${info.short} · ${w.effort}`
}

// The picks offered in a project: the workers its settings allow.
export function devWorkerOptions(project: { workerModels?: unknown } | null | undefined): { name: string; label: string }[] {
  // userRoster: the owner's own picker, so a Manual model (Fable, say) is offered too.
  return userRoster(workerPolicyOf(project)).map((w) => ({ name: w.name, label: devWorkerLabel(w.name) }))
}

// The worker chosen, or null (Auto) if none or the target project no longer offers it. One whose
// model or effort is switched off in Settings > Models: the nearest offered one (devWorkerSwitched).
export function devWorkerChoice(settings: Pick<DevSettings, 'worker'>, project?: { workerModels?: unknown } | null): string | null {
  const name = settings.worker
  if (!name || !workerByName(name)) return null
  const options = devWorkerOptions(project)
  return options.some((o) => o.name === name) ? name : (devWorkerSwitched(name, options)?.name ?? null)
}

// A saved pick switched off in Settings > Models: the offered worker used instead, and the short
// line the toolbar shows ("Opus · xhigh is off: using Opus · high"). null: not switched off.
export function devWorkerSwitched(saved: string | null | undefined, options: { name: string }[]): { name: string; note: string } | null {
  const w = workerByName(saved ?? undefined)
  if (!w || options.some((o) => o.name === w.name)) return null
  // A Max worker never stands in at another effort: with its Max off the picker is back on Auto.
  if (isMaxWorker(w)) return null
  const kept = availableRoster([w])
  if (kept.length && !kept[0].run) return null // not switched off: the project's Worker models leave it out (Auto)
  const roster = options.map((o) => workerByName(o.name)).filter((x): x is NonNullable<typeof x> => !!x)
  if (!roster.length) return null
  const to = workerFor(w.model, w.effort, roster)
  return { name: to.name, note: `${devWorkerLabel(w.name)} is off: using ${devWorkerLabel(to.name)}` }
}

// The project Evani.dev talks to: the one whose folder is the engine folder chosen in the
// tab's settings. Null when no project uses that folder (nothing is sent then).
export const sameFolder = (a: string, b: string): boolean => {
  const norm = (x: string) => x.trim().replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase()
  return !!a && !!b && norm(a) === norm(b)
}
// The tab's engine folder setting unchanged? Empty (Auto) on both sides counts as the same: an
// Auto setting compared with sameFolder ('' never matches) restarted the engine and reloaded the
// game on every project switch.
export const sameFolderSetting = (a: string, b: string): boolean => (!a.trim() && !b.trim()) || sameFolder(a, b)
export function findEngineProject<P extends { id: string; name: string; path: string }>(engineFolder: string, projects: P[]): P | null {
  return projects.find((p) => p.path && sameFolder(p.path, engineFolder)) ?? null
}
export const NO_ENGINE_PROJECT = 'No project uses this engine folder. Add the folder as a project, or choose another folder in this tab’s settings.'

// At most one message every `gapMs` and `perMinute` a minute (a page, or a stuck
// key, can't fire a stream of messages in your name).
export function createSendGate(o: { now: () => number; gapMs?: number; perMinute?: number }) {
  const gap = o.gapMs ?? 2000
  const per = o.perMinute ?? 6
  let sent: number[] = []
  return {
    check(): { ok: true } | { ok: false; waitMs: number } {
      const t = o.now()
      sent = sent.filter((x) => t - x < 60_000)
      const last = sent[sent.length - 1]
      if (last !== undefined && t - last < gap) return { ok: false, waitMs: gap - (t - last) }
      if (sent.length >= per) return { ok: false, waitMs: 60_000 - (t - sent[0]) }
      return { ok: true }
    },
    take(): { ok: true } | { ok: false; waitMs: number } {
      const r = this.check()
      if (r.ok) sent.push(o.now())
      return r
    }
  }
}

// ---- The Live API version handshake (Evani.Dev's docs/LIVE_API.md 5.1) ----
//
// The engine says which Live API it speaks in the first thing the tab reads from it: the
// `protocol` field of GET /live/status (a `live_hello`), "evani-live/<major>", and the same
// field on a `live_hello`/`hello` message. The tab compares <major> with the versions it
// supports: a newer engine asks for an Evani.App update, an older one for an engine update.
// No version at all (an engine from before the handshake) still connects, with a quiet note.

export const LIVE_API_VERSION = 1 // LIVE_API.md's protocol is `evani-live/1`
export const LIVE_API_SUPPORTED: readonly number[] = [LIVE_API_VERSION]

// "evani-live/1" -> 1. Null when the field is missing or isn't that shape (legacy).
export function liveApiOf(raw: unknown): number | null {
  const p = raw && typeof raw === 'object' ? (raw as { protocol?: unknown }).protocol : raw
  if (typeof p !== 'string') return null
  const m = /^evani-live\/(\d{1,4})$/.exec(p.trim())
  return m ? Number(m[1]) : null
}

export type LiveApiCheck = { kind: 'ok'; engine: number } | { kind: 'legacy' } | { kind: 'newer'; engine: number } | { kind: 'older'; engine: number }

export function compareLiveApi(engine: number | null, supported: readonly number[] = LIVE_API_SUPPORTED): LiveApiCheck {
  if (engine === null) return { kind: 'legacy' }
  if (supported.includes(engine)) return { kind: 'ok', engine }
  return engine > Math.max(...supported) ? { kind: 'newer', engine } : { kind: 'older', engine }
}

export const liveApiAppLabel = (supported: readonly number[] = LIVE_API_SUPPORTED): string => `Evani.App speaks Live API v${supported.join(', v')}`
export const LIVE_API_LEGACY_NOTE = 'Engine doesn’t report its Live API version yet'

// What the tab says about it: a mismatch is an error with one fix (never a quiet failure);
// a missing version is only a note; a match says nothing beyond the tooltip.
export function liveApiMessage(check: LiveApiCheck, supported: readonly number[] = LIVE_API_SUPPORTED): { error: string; fix: string; action?: 'update-app' } | { note: string } | null {
  const app = `Evani.App speaks Live API v${supported.join(' and v')}`
  if (check.kind === 'newer') return { error: `This engine needs a newer Evani.App. It speaks Live API v${check.engine}; ${app}.`, fix: 'Update Evani.App.', action: 'update-app' }
  if (check.kind === 'older') return { error: `This engine is older than Evani.App expects. It speaks Live API v${check.engine}; ${app}.`, fix: 'Update the engine.' }
  if (check.kind === 'legacy') return { note: LIVE_API_LEGACY_NOTE }
  return null
}

// The toolbar's tooltip: both sides' versions.
export function liveApiTitle(engine: number | null | undefined, supported: readonly number[] = LIVE_API_SUPPORTED): string {
  const side = engine === undefined ? 'Not connected to an engine yet.' : engine === null ? `${LIVE_API_LEGACY_NOTE}.` : `The engine speaks Live API v${engine}.`
  return `${liveApiAppLabel(supported)}. ${side}`
}

// /live/status `look_guard` (Evani.Dev's LIVE_API.md 15.6) for the same tooltip: "Look approvals on",
// else the engine's reason. Undefined when the engine reports no look guard.
export function lookApprovalsNote(status: unknown): string | undefined {
  const g = (status as { look_guard?: { approvals?: unknown; reason?: unknown } } | null)?.look_guard
  if (!g || typeof g !== 'object') return undefined
  if (g.approvals === 'enabled') return 'Look approvals on'
  const why = typeof g.reason === 'string' ? g.reason.trim().slice(0, 300).replace(/\.+$/, '') : ''
  return why ? `Look approvals off: ${why}` : 'Look approvals off'
}

// ---- The tab's state, as the window sees it ----

export type DevState = 'idle' | 'checking' | 'starting' | 'loading' | 'up' | 'error'

export interface DevChatLine {
  id: string
  who: 'you' | 'ai' | 'note'
  text: string
  at: number
  bad?: boolean
  tag?: string // the model picked when this was sent, e.g. "Sonnet · medium"
}

export interface DevView {
  state: DevState
  error?: string // plain words, when state is 'error': the real reason
  fix?: string // the one thing to do about it
  action?: 'update-app' // a button for the fix: Restart & update (an engine that needs a newer Evani.App)
  errorKind?: 'version' | 'upgrade' | 'engine' | 'held' // a Live API version mismatch; a game pinned to an engine that isn't installed (the upgrade offer); the installed engine couldn't be set up
  liveApi?: { app: number[]; engine: number | null; note?: string } // the handshake: what each side speaks (engine null = not reported); absent before the engine answered
  lookGuard?: string // /live/status look_guard.approvals in plain words (lookApprovalsNote), for the status tooltip
  url: string // the engine page
  engineNote?: string // the engine's latest build news ("Rebuilding the engine...")
  preparing?: string // "Starting <game>…": the game is being prepared (the waiting line); never an error
  started: boolean // Evani.App started the engine's dev server
  stopped?: boolean // the owner pressed Kill Dev-server: it stays stopped until Load (shared/evaniDevToolbar.ts)
  engine?: { root: string; game: string | null; via: 'settings' | 'project' | 'bundled' | 'default' | 'download'; version?: string } | null // the engine found (Auto or the settings; bundled: installed with Evani.App, its version)
  // The engine installed with Evani.App (src/shared/enginePack.ts, docs/evani-engine-in-app.md):
  enginePack?: import('./enginePack').PackStatus & { text: string } // being placed or fetched, or why it couldn't be
  requirements?: import('./enginePack').RequirementsView // the requirements card (not ready, not dismissed)
  upgrade?: { offer: import('./enginePack').UpgradeOffer | null; run: import('./enginePack').UpgradeRunView | null } // the upgrade offer and its run
  retention?: { packs: { version: string; games: number; bytes: number }[] } // a 4th old engine would be kept: which goes
  projectId: string | null // the project whose tab is on screen
  chat: DevChatLine[] // this project's chat lines (the newest 40)
  waiting: boolean // a message went and its reply hasn't come yet
  target?: { name: string; options: { name: string; label: string }[] } | null // the project requests go to (null = no project uses the engine folder)
  buildIssue?: BuildIssue | null // the last live build failed, or can't be swapped in place
  draft?: { text: string; at: number } // typed in the game's own chat panel: yours to send (or not)
  assets?: AssetSupport // the engine's asset view (asset.list/focus/clear): there, missing, or not asked yet
  focus?: DevAssetFocus | null // the asset shown on its own now (null: the whole game)
  fullscreen?: boolean // the game fills the screen (shared/evaniDevFullscreen.ts)
  materials?: import('./evaniDevMaterials').MaterialsView // the material library: closed, opening, open (in the game's place) or why it couldn't
  publish?: DevPublish // the Publish button's build on this tab's engine, while it runs and its result until dismissed
  publishBusy?: string // a build for another engine is running: one quiet line (Publish waits for it)
  ai?: DevAi // "Talk to the AI": straight to one Claude session (src/main/evaniDevAiCore.ts), or the orchestrator
}

// "Talk to the AI" (src/main/evaniDevAiCore.ts): 'direct' = one Claude session of its own, kept warm
// while the strip is open; 'orchestrator' = the project's orchestrator, as before (a project that runs
// on another provider: Claude only for now, `note` says so).
export interface DevAi {
  mode: 'direct' | 'orchestrator'
  note?: string
  running: boolean // the session's process is up (direct)
  busy: boolean // a message of yours is being answered
  doing?: string // what it's doing right now ("Editing slime.rs")
}

// ---- The tab's Publish button (docs/one-click-publish.md, src/main/evaniDevPublishCore.ts) ----

export type DevPublishMode = 'publish' | 'check'
export interface DevPublish {
  game: string // "kart-racer"
  mode: DevPublishMode // 'check': "Check only" (a dry run, no card)
  state: 'running' | 'done' | 'failed' | 'stopped'
  phase: string // plain words: "Checking the package"
  startedAt: number
  endedAt?: number
  root: string // the engine folder it builds in (only tabs on that engine show it)
  projectName?: string // the project whose chat gets the card
  message?: string // the result in one or two plain sentences
  tone?: 'ok' | 'warn' | 'block'
  lines?: { text: string; tone: 'ok' | 'warn' | 'block'; fix?: string }[] // the build's lines (shared/evaniPlatform.ts evaniGameBuildLines)
}
export interface DevGames {
  games: string[] // the engine's games (apps/*/evani.toml)
  pick: string | null // the one to offer first
  error?: string // why none can be listed
}

// ---- Live builds: never reload by itself, never swap a broken build in ----

export type BuildIssue = { kind: 'failed'; error: string } | { kind: 'fresh-start' }

export const BUILD_FAILED_NOTE = 'The last change didn’t build — still showing the working version.'
export const FRESH_START_NOTE = 'This change needs a fresh start — Reload when ready.'

// What the engine's live news does to the note in the toolbar. A failed build leaves the
// running game alone; a build that passed Evani.App's hidden check (src/main/evaniDevLiveCore.ts)
// or an in-place swap clears the note ("built" alone doesn't: the check decides); a build that
// can't be swapped in place asks for a Reload the user presses (nothing reloads by itself).
export function nextBuildIssue(
  prev: BuildIssue | null,
  note: { type: 'status'; state: string; message: string } | { type: 'swapped'; ok: boolean } | { type: 'reload' } | { type: 'checked'; ok: true } | { type: 'checked'; ok: false; error: string }
): BuildIssue | null {
  if (note.type === 'reload') return null
  if (note.type === 'checked') return note.ok ? (prev?.kind === 'failed' ? null : prev) : { kind: 'failed', error: note.error.trim().slice(0, 600) || 'The build failed when it started.' }
  if (note.type === 'swapped') return note.ok ? null : { kind: 'fresh-start' }
  if (/error|fail/i.test(note.state) || /failed to build/i.test(note.message)) return { kind: 'failed', error: note.message.trim().slice(0, 600) || 'The build failed.' }
  return prev
}

// What "Send to <project> to fix" sends (only ever on that click).
export const buildFixText = (error: string): string => `The last build failed: ${error.replace(/\s+/g, ' ').trim().slice(0, 600)}. Please fix it and keep the last working version on screen.`

// What "Send to <project> to update the engine" sends (only ever on that click): the engine speaks an
// older Live API than this tab (compareLiveApi 'older'). Null when the engine isn't older.
export function engineUpdateText(engine: number | null | undefined, supported: readonly number[] = LIVE_API_SUPPORTED): string | null {
  if (typeof engine !== 'number' || compareLiveApi(engine, supported).kind !== 'older') return null
  const want = Math.max(...supported)
  return `The Evani.dev tab speaks Live API v${want} but this engine speaks v${engine}. Please update the engine's live server to evani-live/${want}.`
}

// ---- No auto-open (2026-10-21) ----
//
// Opening a project, even an Evani.Dev game project, no longer starts its engine in the background:
// that kept a game drawing and a live server running all day for nobody (Chris: "it should only run
// when i tell it too or a worker needs it"). The engine starts when you open the Evani.dev tab or a
// worker asks for it, and stops by itself once unused (src/main/evaniDevIdleCore.ts).

// Main process -> window events, beside the view.
// show-tab: an agent launched an Evani.dev game in that project (evani_dev_show_game): make Evani.dev its
// open tab (App.tsx): shown at once when the user is on it, else remembered for when they next go there.
export type DevUiEvent = { type: 'hotkey'; via: 'key' | 'mouse' } | { type: 'focus-chat' } | { type: 'show-tab' }

export const DEV_UPDATE = 'evaniDev:update'
export const DEV_EVENT = 'evaniDev:event'

// Switching projects without waiting for the main process (the owner, 18 Nov 2026: "I need to be able to
// switch between a project within half a second", even when the PC is very busy).
//
// Before: a click on a project asked the main process to save the choice (the whole settings file,
// rewritten and flushed to the disk) and send the whole app state back, and only then did the window show
// the project. With the main process busy for helpers, or held by the drive, the click waited behind all of it.
//
// Now the window shows the project at once from what it already holds (the project list, the chats it has
// opened) and tells the main process afterwards on a small channel of its own (`projects:switch`); the choice
// is saved in a small file of its own (main/store.ts switchProject), never by rewriting the settings file.
//
//   withSelection(state, id)            the state with that project on screen (what main's handler also sets)
//   newPending / keepLocalSelection     a state that main sent before it had heard of the window's newest switch
//                                       keeps the window's own selection (it never flicks back to the old project)
//   settled(pending, seq)               main has confirmed switch `seq`: later states are taken as they are
//   SwitchTiming, startTiming, ...      the timing marker of one switch, from the click to the view taking input
//   cleanSwitchTiming(x)                the window's report as the main process logs it (health.log, `project-switch`)
//
// Pure: tests/projectSwitch.test.mjs. The window's side is renderer/src/projectSwitchStore.ts.

export const SWITCH_BUDGET_MS = 500

export interface SelectionState {
  projects: { id: string }[]
  selectedProjectId: string | null
  lastActiveProjectId?: string | null
  selectedWebChatId?: string | null
}

// The project `id` on screen: its orchestrator chat (a project opens on its local chat, not a web chat).
// The same state object when nothing changes, so nothing redraws for it.
export function withSelection<S extends SelectionState>(state: S, id: string): S {
  if (!state.projects.some((p) => p.id === id)) return state
  if (state.selectedProjectId === id && state.lastActiveProjectId === id && !state.selectedWebChatId) return state
  return { ...state, selectedProjectId: id, lastActiveProjectId: id, selectedWebChatId: null }
}

// A switch the window has made that the main process has not confirmed yet.
export interface PendingSwitch {
  projectId: string
  seq: number
}

export const newPending = (projectId: string, seq: number): PendingSwitch => ({ projectId, seq })

// Main confirmed switch `seq` (its answers come back in the order it handled them, so every state it sends
// from now on already has that switch in it). An older switch's confirmation changes nothing.
export const settled = (pending: PendingSwitch | null, seq: number): PendingSwitch | null => (pending && pending.seq === seq ? null : pending)

// A state from the main process, as the window takes it: while a switch is unconfirmed, the window's own
// selection stays (the state may have been made before main heard of the switch). A project that has gone
// from the list meanwhile (removed) can't stay selected: main's state is taken as it is.
export function keepLocalSelection<S extends SelectionState>(next: S, pending: PendingSwitch | null): S {
  return pending ? withSelection(next, pending.projectId) : next
}

// ---- The timing marker ----
//
// One switch, in ms from the click (the click's own time, so a wait before the window even ran the click
// counts). `null`: that step did not happen (e.g. the chat was already in the window, so nothing was loaded).

export interface SwitchTiming {
  seq: number
  from: string | null // the project left
  to: string // the project switched to
  /** The window's own state changed to the new project (the click's handler ran and React took it). */
  stateMs: number | null
  /** The new project's chat and message box were in the page (drawn at the next frame). */
  viewMs: number | null
  /** The chat's messages were there: at once when the window already held them, else after `chatOpenMs`. */
  chatMs: number | null
  /** The frame with all of that was painted. */
  paintMs: number | null
  /** The first moment after that frame at which the window could take a click or a key: the switch's time. */
  interactiveMs: number | null
  /** The project side (its tabs and lists) was in the page: after the chat is on screen, never holding it up. */
  sideMs: number | null
  /** Round trips to the main process (in the background; the view does not wait for them). */
  ackMs: number | null // projects:switch: main knows the project on screen
  chatOpenMs: number | null // chat:open: the chat as main has it (starts its orchestrator if it isn't running)
  /** The chat was already in the window when the switch began. */
  chatCached: boolean
  /** Another switch began before this one finished (its later steps were not timed). */
  superseded?: boolean
  /** Over the half-second budget. */
  slow?: boolean
}

export type SwitchStep = 'stateMs' | 'viewMs' | 'chatMs' | 'paintMs' | 'interactiveMs' | 'sideMs' | 'ackMs' | 'chatOpenMs'
const STEPS: SwitchStep[] = ['stateMs', 'viewMs', 'chatMs', 'paintMs', 'interactiveMs', 'sideMs', 'ackMs', 'chatOpenMs']

export interface TimingRun {
  t0: number
  timing: SwitchTiming
}

export function startTiming(seq: number, from: string | null, to: string, t0: number, chatCached: boolean): TimingRun {
  return { t0, timing: { seq, from, to, stateMs: null, viewMs: null, chatMs: null, paintMs: null, interactiveMs: null, sideMs: null, ackMs: null, chatOpenMs: null, chatCached } }
}

// A step reached at `now` (first time only: a later redraw doesn't move it).
export function markStep(run: TimingRun, step: SwitchStep, now: number): void {
  if (run.timing[step] === null) run.timing[step] = Math.max(0, Math.round((now - run.t0) * 10) / 10)
}

// Whether every step the switch still waits for has been reached (then its line is written).
export function timingComplete(t: SwitchTiming): boolean {
  return t.interactiveMs !== null && t.sideMs !== null && t.ackMs !== null && (t.chatCached ? true : t.chatMs !== null)
}

export function finishTiming(run: TimingRun, superseded = false): SwitchTiming {
  const t = { ...run.timing }
  if (superseded) t.superseded = true
  if (t.interactiveMs !== null && t.interactiveMs > SWITCH_BUDGET_MS) t.slow = true
  return t
}

const ms = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 3_600_000 ? Math.round(v * 10) / 10 : null)
const id = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 && v.length <= 200 ? v : null)

// The window's report, checked before it is logged (only these fields, only these shapes).
export function cleanSwitchTiming(x: unknown): SwitchTiming | null {
  if (!x || typeof x !== 'object') return null
  const r = x as Record<string, unknown>
  const to = id(r.to)
  if (!to || typeof r.seq !== 'number' || !Number.isFinite(r.seq)) return null
  const out: SwitchTiming = { seq: Math.trunc(r.seq), from: id(r.from), to, stateMs: null, viewMs: null, chatMs: null, paintMs: null, interactiveMs: null, sideMs: null, ackMs: null, chatOpenMs: null, chatCached: r.chatCached === true }
  for (const k of STEPS) out[k] = ms(r[k])
  if (r.superseded === true) out.superseded = true
  if (out.interactiveMs !== null && out.interactiveMs > SWITCH_BUDGET_MS) out.slow = true
  return out
}

// ---- The saved choice (a small file of its own) ----

// A switch to a project (its orchestrator chat on screen), and when it was made.
export interface SavedSelection {
  projectId: string
  at: number // ms
}

export const savedSelectionText = (projectId: string, at: number): string => JSON.stringify({ projectId, at })

export function parseSavedSelection(text: string): SavedSelection | null {
  try {
    const v = JSON.parse(text) as Record<string, unknown>
    if (!v || typeof v !== 'object' || typeof v.at !== 'number' || !Number.isFinite(v.at)) return null
    if (typeof v.projectId !== 'string' || !v.projectId || v.projectId.length > 200) return null
    return { projectId: v.projectId, at: v.at }
  } catch {
    return null
  }
}

// The saved choice put over a loaded state, when it is newer than the settings file itself (`settingsSavedAt`:
// that file's time; a later save of the settings already has the choice in it) and its project still exists.
// Changes `state` in place, as main's own switch does; says whether it did.
export function applySavedSelection(state: SelectionState, saved: SavedSelection | null, settingsSavedAt: number): boolean {
  if (!saved || !(saved.at > settingsSavedAt)) return false
  if (!state.projects.some((p) => p.id === saved.projectId)) return false
  state.selectedProjectId = saved.projectId
  state.lastActiveProjectId = saved.projectId
  state.selectedWebChatId = null
  return true
}

// Restart & update from the phone (Evani Remote, docs/remote.md "Restart & update"): the plain rules both
// sides share. The PC's side (src/main/remoteRestartCore.ts) decides what a phone may do and when; the phone's
// side (src/renderer/src/remote/RestartPanel.tsx) draws the same choices as the PC's confirm window
// (RestartDialog.tsx) and the chat's restart card, adds its own confirm step before anything starts, and says
// what happened once the PC is back. Plain data, no imports from Electron or React: tests use it as is.

import { RESTART_LATER, RESTART_NOW, RESTART_WHEN_DONE, restartWords, type RestartWords } from './restartAsk'
import { PHONE_SHIP_CONFIRM, phoneUpdateLabel } from './shipPipeline'

// The pre-flight wait card's "Update anyway" (src/main/updatePreflightCore.ts UPDATE_ANYWAY; a test keeps them equal).
export const UPDATE_ANYWAY = 'Update anyway'

// ---- What the PC sends a phone (remoteRestartCore.pickUpdateStatus) ----

export type PausePhase = 'none' | 'waiting' | 'pausing' | 'stuck' | 'updating' | 'held'

export interface PhoneWorkProject {
  projectId: string
  name: string
  orchestratorBusy: boolean
  agents: { task: string; worker: string }[]
  held: number
}

export interface PhoneWork {
  projects: PhoneWorkProject[]
  busyOrchestrators: number
  workingAgents: number
  heldMessages: number
  // Helpers that keep running through the restart (src/shared/restartKeepsGoing.ts): their thread's title, worker
  // type and project's name only.
  keepsRunning?: { task: string; worker: string; projectName: string }[]
}

export interface PhoneStep {
  projectName: string
  who: string
  what: string
  since: number
}

export interface PhonePause {
  phase: PausePhase
  purpose?: 'update' | 'shutdown' | 'usage' | 'user'
  mode?: 'idle' | 'now'
  resumeWork?: boolean
  step?: string
  error?: string
  hold?: { stage: 'check' | 'start' | 'build'; ownerName?: string; error?: string }
  inFlight?: PhoneStep[]
  timeoutMs?: number
  startedAt?: number // waiting: when the wait began (with timeoutMs: when it pauses safely instead)
  summary?: PhoneWork
  startedOn?: 'phone'
  // pausing: who it still waits for, and why (src/shared/pauseSteps.ts), with Stop now where it is safe.
  waitingFor?: PhoneWaitRow[]
}

export interface PhoneWaitRow {
  projectId: string
  name: string
  doing: string
  eta: string
  canStopNow: boolean
  stopping?: boolean
}

// The outcome of the last update (update/last-result.json): the id tells one update from the next.
export interface PhoneResult {
  id: string
  result: 'success' | 'failed'
  step?: string
  reason?: string
  changed?: boolean // failed after changing the build: rolled back
  live?: boolean
  interrupted?: boolean
}

// The orchestrator's request waiting for your OK (its chat card), if one is.
export interface PhoneRequest {
  projectId: string
  projectName?: string
  reason?: string
  quit?: boolean
  live?: boolean
}

export interface PhoneUpdateStatus {
  pause: PhonePause
  work: PhoneWork | null
  pending: { pending: boolean; reason: string; live: boolean; packaged: boolean; disruptive?: string } // disruptive: its reason (disruptiveUpdate.ts)
  live: { phase: 'idle' | 'running' | 'done' | 'failed' | 'refused'; step?: string }
  unavailable?: string
  lastResult: PhoneResult | null
  request: PhoneRequest | null
  shipFirst?: boolean // the PC saves to GitHub first ("Update GitHub and PC", src/shared/shipPipeline.ts)
}

export interface PhoneUpdateSummary {
  finished: string[]
  committed: string[]
  uncommitted: string[]
  source: 'ai' | 'fallback' | 'none'
  warning?: string
}

// ---- What a phone may ask for ----

// The confirm window's buttons, each the same main-process call as on the PC (pauseControl.ts, liveUpdate.ts).
export type UpdateAction = 'begin' | 'quit' | 'live' | 'cancel' | 'force' | 'keepWaiting' | 'resumeHeld' | 'stopNow'

// Which phases each button shows in on the PC (RestartDialog.tsx): anything else is refused, so a phone that
// was a step behind (the PC already moved on) can't act on what it no longer shows.
const ALLOWED: Record<UpdateAction, readonly PausePhase[]> = {
  begin: ['none', 'waiting', 'held'], // Restart & update / Pause safely now / Try the update now
  quit: ['none'], // Pause all and quit
  live: ['none'], // Update without pausing
  cancel: ['none', 'waiting', 'pausing', 'stuck'], // Cancel (Later, before anything started) / Cancel update
  force: ['pausing', 'stuck'], // Force update / Force quit
  keepWaiting: ['stuck'], // Keep waiting
  resumeHeld: ['held'], // Resume work anyway
  stopNow: ['pausing'] // a project's Stop now (redo after restart)
}

export const actionAllowed = (action: UpdateAction, phase: PausePhase): boolean => ALLOWED[action]?.includes(phase) ?? false

// The buttons that start something (a restart, a quit or a window update): these get the phone's own confirm
// step and the PC's rate limit. Pause safely now (while waiting) only hurries one already started.
export const startsSomething = (action: UpdateAction, phase: PausePhase): boolean =>
  action === 'quit' || action === 'live' || (action === 'begin' && (phase === 'none' || phase === 'held'))

// A restart card's option that starts it: Restart now / Update now / Pause and close (the first option of the
// orchestrator's card, key restart:…), or the pre-flight wait card's Update anyway (key updatewait:…).
export function startsRestartOption(ask: { source?: string; key?: string; options?: string[] }, option: number | undefined): boolean {
  if (ask?.source !== 'restart' || typeof option !== 'number') return false
  if (ask.key?.startsWith('updatewait:')) return ask.options?.[option] === UPDATE_ANYWAY
  if (!ask.key?.startsWith('restart:')) return false
  // Restart & update's card: Restart now (and a disruptive update's Restart when jobs finish) starts it; Later doesn't.
  return ask.options?.length ? option < ask.options.length && ask.options[option] !== RESTART_LATER : option === 0
}

// ---- The phone's confirm step ----

export type ConfirmKind = 'now' | 'idle' | 'live' | 'quit' | 'anyway'

export interface ConfirmWords {
  title: string
  body: string
  yes: string
}

// The same plain words as the PC's restart card (restartAsk.ts restartWords), so the phone and the
// computer say one thing; the phone adds only what is true of the phone. shipFirst: the PC saves to GitHub first
// ("Update GitHub and PC", shipPipeline.ts PHONE_SHIP_CONFIRM), which only the plain restart's step says.
export function confirmWords(kind: ConfirmKind, shipFirst = false): ConfirmWords {
  const said = (w: RestartWords, extra = ''): ConfirmWords => ({ title: w.question, body: `${w.reason} ${w.impact}${extra}`, yes: w.options[0] })
  switch (kind) {
    case 'quit':
      return said(restartWords({ quit: true }), ' Your phone can’t open it again: it has to be started on the PC.')
    case 'live':
      return said(restartWords({ live: true }))
    case 'idle': {
      // Only a disruptive update offers it (REPO-16).
      const w = restartWords({ disruptive: true })
      return { title: 'Restart Evani.App once all work has finished, to bring in the latest changes?', body: `Nothing new starts meanwhile. ${w.reason} ${w.impact}`, yes: 'Wait, then update' }
    }
    case 'anyway':
      return { ...said(restartWords({}), ' The check before updating found a problem, so if the update goes wrong the copy you have now comes back.'), yes: UPDATE_ANYWAY }
    default: {
      const w = said(restartWords({}))
      return shipFirst ? { title: PHONE_SHIP_CONFIRM.title, body: `${PHONE_SHIP_CONFIRM.lead} ${w.body}`, yes: PHONE_SHIP_CONFIRM.yes } : { ...w, yes: RESTART_NOW }
    }
  }
}

// Which confirm a restart card's option needs (only the ones startsRestartOption says start something).
// `option`: the place picked; a disruptive update's Restart when jobs finish is the wait-until-finished confirm.
export function confirmForCard(ask: { key?: string; options?: string[]; restart?: { quit?: boolean; live?: boolean } }, option?: number): ConfirmKind {
  if (ask.key?.startsWith('updatewait:')) return 'anyway'
  if (ask.restart?.quit) return 'quit'
  if (ask.restart?.live) return 'live'
  return typeof option === 'number' && ask.options?.[option] === RESTART_WHEN_DONE ? 'idle' : 'now'
}

// ---- The words of the PC's confirm window (RestartDialog.tsx), for the phone's sheet ----

export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

// The waiting screen's line (the window and the phone): running work finishes, nothing new starts,
// your own messages go, and when the backstop pauses safely instead (pause.ts WAIT_LIMIT_MS).
export function waitingNote(p: { startedAt?: number; timeoutMs?: number }, now = Date.now()): string {
  const base = 'Evani.App updates as soon as this work has finished. Nothing new starts in the meantime; messages you send yourself still go now.'
  if (!p.timeoutMs) return base
  const left = typeof p.startedAt === 'number' ? p.startedAt + p.timeoutMs - now : p.timeoutMs
  return left > 0
    ? `${base} If it hasn't finished within ${plural(Math.max(1, Math.ceil(left / 60_000)), 'minute')}, it pauses the work safely and updates then.`
    : `${base} It's pausing the work safely now.`
}

export const waitingLabel = (work?: PhoneWork | null): string => `Waiting for ${plural((work?.busyOrchestrators ?? 0) + (work?.workingAgents ?? 0), 'agent')}…`

// The confirm button: as on the PC.
// A normal Restart & update waits for nothing (REPO-16), so its button just restarts; only a disruptive update's
// says what it pauses or waits for.
export function confirmLabel(o: { quit: boolean; nothingRunning: boolean; canLive: boolean; mode: 'now' | 'idle'; agents: number; disruptive?: boolean; shipFirst?: boolean }): string {
  if (o.quit) return o.nothingRunning ? 'Quit Evani.App' : `Pause ${plural(o.agents, 'agent')} and quit`
  if (o.nothingRunning || !o.disruptive) return o.canLive ? `${phoneUpdateLabel(o.shipFirst)} anyway` : phoneUpdateLabel(o.shipFirst)
  return o.mode === 'now' ? `Pause ${plural(o.agents, 'agent')} and update` : 'Wait, then update'
}

// ---- The notice in the phone's top bar ----

export interface PhoneNotice {
  text: string
  tone: 'info' | 'busy' | 'warn'
}

// What the phone's top bar says (null: nothing). `cards`: restart cards waiting on the PC that the phone can show.
export function phoneNotice(s: PhoneUpdateStatus | null, cards = 0): PhoneNotice | null {
  if (!s) return null
  const p = s.pause
  const quit = p.purpose === 'shutdown'
  if (p.phase === 'held') return { text: 'Update on hold', tone: 'warn' }
  if (p.phase === 'stuck') return { text: 'Some work hasn’t stopped yet', tone: 'warn' }
  if (p.phase === 'pausing') return { text: quit ? 'Pausing work before closing…' : 'Updating Evani.App…', tone: 'busy' }
  if (p.phase === 'waiting') return { text: waitingLabel(p.summary ?? s.work), tone: 'busy' }
  if (p.phase === 'updating') return { text: quit ? 'Closing Evani.App…' : 'Restarting Evani.App…', tone: 'busy' }
  if (s.live.phase === 'running') return { text: 'Updating Evani.App’s window…', tone: 'busy' }
  if (s.request || cards > 0) return { text: s.request?.quit ? 'Pause all and close: waiting for your OK' : `${phoneUpdateLabel(s.shipFirst)}: waiting for your OK`, tone: 'warn' }
  // An update that is simply ready shows only at the foot of Projects (RestartFooter's "⟳ Restart & update
  // computer"), not here too (owner, 2026-10-25: one button, the bottom one).
  return null
}

// ---- While the PC restarts, and after ----

// Kept in the phone's storage, so it survives the page reloading (a new version) and the app being reopened.
export const RESTARTING_KEY = 'evani.remote.restarting'
export const RESTARTING_MAX_MS = 30 * 60_000 // after this the phone stops saying "Restarting…" and just shows the PC

export interface Restarting {
  v: 1
  kind: 'update' | 'quit'
  since: number // the phone's clock
  before: string | null // the last update result's id before it started (a new one is this update's)
}

export function parseRestarting(raw: string | null, now: number): Restarting | null {
  if (!raw) return null
  try {
    const r = JSON.parse(raw) as Partial<Restarting>
    if (r?.v !== 1 || (r.kind !== 'update' && r.kind !== 'quit') || typeof r.since !== 'number') return null
    if (now - r.since > RESTARTING_MAX_MS || r.since > now + 60_000) return null
    return { v: 1, kind: r.kind, since: r.since, before: typeof r.before === 'string' ? r.before : null }
  } catch {
    return null
  }
}

// The PC has reached the point of closing (it closes in a moment): the phone starts saying "Restarting…".
export function restartingFrom(s: PhoneUpdateStatus, now: number): Restarting | null {
  if (s.pause.phase !== 'updating') return null
  return { v: 1, kind: s.pause.purpose === 'shutdown' ? 'quit' : 'update', since: now, before: s.lastResult?.id ?? null }
}

export type RestartOutcome =
  | { state: 'waiting' } // still restarting (or closing, or not back yet)
  | { state: 'done'; tone: 'ok' | 'bad'; title: string; text: string }
  | { state: 'clear' } // nothing to say: it never closed after all

// Once the phone hears from the PC again: what happened, in plain words. `connected`: the phone is talking to it.
export function restartOutcome(r: Restarting, s: PhoneUpdateStatus | null, connected: boolean): RestartOutcome {
  if (!connected || !s) return { state: 'waiting' }
  if (s.pause.phase === 'updating') return { state: 'waiting' } // not closed yet
  const fresh = s.lastResult && s.lastResult.id !== r.before ? s.lastResult : null
  if (r.kind === 'quit') {
    if (s.pause.phase === 'none' || s.pause.phase === 'held') return { state: 'done', tone: 'ok', title: 'Evani.App is running again', text: 'It was started again on your PC, and the paused work carries on.' }
    return { state: 'clear' }
  }
  if (fresh?.result === 'success') return { state: 'done', tone: 'ok', title: 'Updated and running again', text: 'Evani.App restarted with the new version. Paused work carries on where it left off.' }
  if (fresh?.result === 'failed') {
    const why = plainReason(fresh)
    return fresh.changed
      ? { state: 'done', tone: 'bad', title: 'Rolled back', text: `The new version had a problem, so the previous one came back. ${why}` }
      : { state: 'done', tone: 'bad', title: 'The update didn’t go in', text: `Nothing was changed. ${why}` }
  }
  if (s.pause.phase === 'held') return { state: 'done', tone: 'bad', title: 'Update on hold', text: s.pause.step || 'The update failed. Work stays paused while it is fixed.' }
  if (s.pause.phase === 'none') return { state: 'done', tone: 'ok', title: 'Evani.App is running again', text: 'Your PC is back. Paused work carries on where it left off.' }
  return { state: 'clear' }
}

function plainReason(r: PhoneResult): string {
  const reason = (r.reason ?? '').replace(/\s+/g, ' ').trim()
  const line = reason ? (reason.length > 220 ? `${reason.slice(0, 219).trimEnd()}…` : reason) : r.step ? `The step “${r.step}” failed.` : 'It didn’t say why.'
  return /[.!?…]$/.test(line) ? line : `${line}.`
}

// The PC chat's note when a phone started it (remoteRestartCore.ts posts it).
export function phoneStartedNote(kind: 'update' | 'quit' | 'live'): string {
  return kind === 'quit' ? 'Pause all and close was started from your phone.' : kind === 'live' ? 'The window update was started from your phone.' : 'Restart & update was started from your phone.'
}

// "Resume work anyway" once the PC accepted it: that hold stays hidden on the phone even if a status already on its
// way (or a PC slow to clear it) still says "held", until the PC leaves the hold. A later hold shows again.
export function createResumeFollower() {
  let resumed: string | null = null
  const key = (p: PhonePause): string => JSON.stringify([p.hold?.stage ?? '', p.hold?.error ?? '', p.step ?? ''])
  return {
    follow(s: PhoneUpdateStatus): PhoneUpdateStatus {
      if (resumed === null) return s
      if (s.pause.phase !== 'held' || key(s.pause) !== resumed) {
        resumed = null
        return s
      }
      return { ...s, pause: { phase: 'none' } }
    },
    accepted(current: PhoneUpdateStatus | null): void {
      const p = current?.pause
      resumed = p && p.phase === 'held' ? key(p) : null
    }
  }
}

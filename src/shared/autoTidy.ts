// Keeping orchestrator conversations short, so every turn costs less.
//
//   Auto-tidy   When an orchestrator's context passes a share of its window
//               (Settings > Chat & agents, default 50%; a project can set its
//               own or turn it off), Evani.App compacts it at the end of a turn
//               while it's idle and its prompt cache is still hot (so reading
//               it once more to write the summary is cheap), with a focus line
//               that keeps what the orchestrator needs to carry on. Never
//               mid-turn, never while a finished worker's report is on its way
//               in, never during a pause, and at most once every 30 minutes.
//               Claude Code's own auto-compact (near the end of the window)
//               still happens if this is off.
//   New conversation with handoff
//               The orchestrator writes a handoff note (goal, open threads with
//               their ids, pending decisions, the plan) and Evani.App starts a
//               fresh conversation for the project seeded with it. The old one
//               stays in the Transcript list.
//
// The rules and texts. Shared by the main process (src/main/autoTidy.ts) and
// the window (Settings, the chat header). Its imports (context.ts,
// handoffNote.ts) need no Electron, so tests load it directly
// (tests/autoTidy.test.mjs).

import { shortTokens } from './context'
import { handoffNoteRequest } from './handoffNote'

// ---- Settings ----

export const DEFAULT_TIDY_PERCENT = 50
export const MIN_TIDY_PERCENT = 30
export const MAX_TIDY_PERCENT = 90
export const TIDY_OFF = 0
// What the pickers offer: Off, then 30% to 90%.
export const TIDY_CHOICES = [TIDY_OFF, 30, 40, 50, 60, 70, 80, 90]

export const TIDY_COOLDOWN_MS = 30 * 60 * 1000
// A cache this close to expiring counts as cold (as for shrinking, shrinkControl.ts).
export const TIDY_WARM_MARGIN_MS = 20 * 1000

// A stored value as a tidy percent: 0 (off), or 30-90. Anything else: undefined.
export function normalizeTidyPercent(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined
  const n = Number(value)
  if (!Number.isFinite(n)) return undefined
  if (n <= 0) return TIDY_OFF
  return Math.min(MAX_TIDY_PERCENT, Math.max(MIN_TIDY_PERCENT, Math.round(n)))
}

// The percent that applies to a project: its own, else Settings', else 50%. 0 is off.
export function tidyPercentOf(settings: { tidyPercent?: number } | null | undefined, project?: { tidyPercent?: number } | null): number {
  return normalizeTidyPercent(project?.tidyPercent) ?? normalizeTidyPercent(settings?.tidyPercent) ?? DEFAULT_TIDY_PERCENT
}

export const tidyLabel = (percent: number): string => (percent > 0 ? `${percent}% full` : 'Off')

// ---- When to tidy ----

export interface TidyCheck {
  percent: number // the threshold (0: off)
  used: number // tokens in the context now
  window: number // the model's context window
  connected: boolean // the orchestrator is running
  busy: boolean // mid-turn
  compacting: boolean
  cacheHot: boolean | 'native' // Codex uses its own compactor and reports no Claude cache expiry.
  paused: string | null // why work is paused (Restart & update, Pause all, a usage pause), if it is
  reportsPending: number // workers that have finished but whose report hasn't reached the orchestrator yet
  queued: number // messages waiting to be sent to it
  lastTidyAt?: number // when Evani.App last tidied it (ms)
  now: number
}

export type TidyDecision = { tidy: true } | { tidy: false; why: string }

export function tidyDecision(c: TidyCheck): TidyDecision {
  const no = (why: string): TidyDecision => ({ tidy: false, why })
  if (!(c.percent > 0)) return no('off')
  if (!c.connected) return no('not running')
  if (c.busy) return no('mid-turn')
  if (c.compacting) return no('already compacting')
  if (c.paused) return no(`paused: ${c.paused}`)
  if (c.reportsPending > 0) return no('a worker report is on its way')
  if (c.queued > 0) return no('messages are waiting to be sent')
  if (!(c.window > 0) || c.used < (c.window * c.percent) / 100) return no('below the threshold')
  if (!c.cacheHot) return no('cache is cold')
  if (c.lastTidyAt && c.now - c.lastTidyAt < TIDY_COOLDOWN_MS) return no('tidied less than 30 minutes ago')
  return { tidy: true }
}

// Whether the prompt cache is still hot enough to read cheaply once more.
export function cacheIsHot(info: { lastAt: number; ttl: number; compacted?: unknown }, now: number, margin = TIDY_WARM_MARGIN_MS): boolean {
  return !info.compacted && info.lastAt > 0 && now - info.lastAt < info.ttl - margin
}

// ---- The texts ----

// What /compact is told to keep when Evani.App tidies a conversation: the one
// focus line every compaction uses (COMPACT_FOCUS, handoffNote.ts).

export const TIDYING_NOTICE = 'Tidying the conversation (it was getting long)…'

// "Tidied the conversation: 412k → 38k tokens"
export function tidyNotice(pre: number, post?: number): string {
  return post !== undefined ? `Tidied the conversation: ${shortTokens(pre)} → ${shortTokens(post)} tokens` : `Tidied the conversation (${shortTokens(pre)} tokens before)`
}

// ---- New conversation with handoff ----

// Sent to the orchestrator: write the note as your whole reply. The same note
// format as every other handoff (handoffNote.ts); whether the reply is one:
// looksLikeHandoffNote there.
export const HANDOFF_NOTE_REQUEST = handoffNoteRequest({
  who: 'orchestrator',
  situation:
    'Evani.App is about to start a new conversation for this project, so the context stays small and cheap; this one stays in the Transcript. ' +
    "Don't use any tools and don't start or message any workers. The new conversation starts from a short handoff note."
})

export const HANDOFF_SHOWN = 'Write a handoff note for a new conversation.'

// The new conversation's first message: the note, and where it came from.
// `after`: what follows the note (the questions carried over, shared/handoffReasons.ts carryOverSeed).
export function handoffSeed(note: string, previousSessionId?: string, after = ''): string {
  const from = previousSessionId ? ` (conversation ${previousSessionId}, still in Evani.App's Transcript)` : ''
  return (
    `This is a new conversation for this project, carrying on from an earlier one${from}. ` +
    `Here is the handoff note it wrote:\n\n${note.trim()}\n\n` +
    (after.trim() ? `${after.trim()}\n\n` : '') +
    "Take this as where things stand. Reply in a line or two that you've picked it up; don't start new work until the user asks."
  )
}

export const handoffShown = (note: string): string => `Handoff from the previous conversation:\n\n${note.trim()}`

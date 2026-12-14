// Pausing an account's work when its plan usage nearly runs out (src/main/usagePause.ts):
// what the window shows (the sidebar banner, the notification) and the small
// sums both sides need. No imports at run time, so tests load it directly.

import type { ShrinkSummary } from './shrink'
import type { UsageLimit } from './types'

export type UsageLimitKind = 'session' | 'week'

// One account's usage pause, as the window shows it.
export interface UsagePauseView {
  account: string
  accountLabel?: string // set when you have more than one account
  limit: UsageLimitKind // the limit that reached the threshold
  percent: number // its reading then
  threshold: number
  resetsAt: number // ms; when it resets (auto-resume is shortly after)
  pausedAt: number
  //   pausing   work is reaching a safe point (long workers write notes)
  //   tidying   long orchestrators are compacting
  //   paused    everything has stopped; messages are held until the reset
  //   resuming  starting again
  phase: 'pausing' | 'tidying' | 'paused' | 'resuming'
  step?: string // pausing/tidying: what's happening, in plain words
  projects: string[] // the account's projects (held): only ones on this account now
  projectNames?: string[] // their names, for the banner and the notification
  // Of `projects`, the ones whose work was running when it paused (an orchestrator mid-turn, or workers
  // it stopped). Only these may be asked to move to another bundle; idle ones just wait (bundleFallback.ts).
  working?: string[]
  shrink?: ShrinkSummary
  folded?: boolean // "Keep paused": the banner is folded away
  // Automatic accounts: the work is being moved to this account (its label) at a
  // safe point instead of pausing (pausing phase only; it's over once moved).
  switchTo?: string
  // Automatic accounts: every account of the bundle is at or near its limit, so
  // the work waits for the first one to come free (`resetsAt` is then its time).
  pool?: { accounts: number; firstLabel?: string }
  // No other account to move to (only one account of its kind, or Manual): the pause is the only way.
  alone?: boolean
  // The bundle's name for the card ("Claude", "OpenAI"); unset: Claude.
  bundle?: string
}

// The owner's rule (2026-11-22, "I dont get this is should just auto switch without asking this message is
// confusing"): while another account of the bundle has room, the work moves there by itself and the window
// shows no card. A card only when every account is out of room (`pool`), or there is no other account (`alone`).
export const showsCard = (v: Pick<UsagePauseView, 'pool' | 'alone'>): boolean => !!v.pool || !!v.alone

// The card when every account of the bundle is out of room, in plain words:
// "All your Claude accounts are at their weekly limit, so work waits until Tue 12:00 AM."
export function bundleOutText(v: Pick<UsagePauseView, 'pool' | 'limit' | 'resetsAt' | 'bundle'>, now: number): string {
  const limit = v.limit === 'week' ? 'weekly limit' : 'usage limit'
  const bundle = v.bundle || 'Claude'
  const n = v.pool?.accounts ?? 0
  const who = n === 2 ? `Both your ${bundle} accounts are` : `All your ${bundle} accounts are`
  return `${who} at their ${limit}, so work waits until ${resetTimeLabel(v.resetsAt, now)}.`
}

// The one line in a project's chat when its work moved to another account
// instead of pausing: "Switched to Account 2: Account 1 is nearly at its plan usage limit."
export const switchedNote = (toLabel: string, fromLabel?: string): string =>
  `Switched to ${toLabel}: ${fromLabel ?? 'its account'} is nearly at its plan usage limit.`

// The one line in a project's chat when its paused work carried on by itself (the limit reset, or Evani.App put it on
// an account of the bundle with room), naming the account it runs on now; no card (the owner, 2026-11-23).
export const resumedNote = (accountLabel?: string): string =>
  `Carried on by itself${accountLabel ? ` on ${accountLabel}` : ''} after the usage pause.`

// Why every account's work waits (Automatic, the whole bundle at or near its limit), as a sentence.
export function poolWaitText(v: Pick<UsagePauseView, 'pool' | 'resetsAt'>, now: number): string {
  const n = v.pool?.accounts ?? 0
  const all = n > 2 ? `all ${n} accounts are` : 'both accounts are'
  const first = v.pool?.firstLabel ? `, when ${v.pool.firstLabel} resets ${resetPhrase(v.resetsAt, now)}` : ` once a limit resets ${resetPhrase(v.resetsAt, now)}`
  return `Paused: ${all} at or near their plan usage limit. Work carries on by itself${first}.`
}

const LIMIT_WORD: Record<UsageLimitKind, string> = { session: 'session', week: 'week' }

// Which day a reset falls on, from `now`: today, tomorrow or later.
function resetDay(resetsAt: number, now: number): { time: string; day: 'today' | 'tomorrow' | string } {
  const at = new Date(resetsAt)
  const time = at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
  const tomorrow = new Date(now)
  tomorrow.setDate(tomorrow.getDate() + 1)
  if (new Date(now).toDateString() === at.toDateString()) return { time, day: 'today' }
  if (tomorrow.toDateString() === at.toDateString()) return { time, day: 'tomorrow' }
  return { time, day: at.toLocaleDateString('en-US', { weekday: 'short' }) }
}

// "3:20 AM", "tomorrow 1:42 AM" or "Tue 3:20 AM" (resets are within the coming week).
export function resetTimeLabel(resetsAt: number, now: number): string {
  const { time, day } = resetDay(resetsAt, now)
  return day === 'today' ? time : `${day} ${time}`
}

// "at 3:20 AM", "tomorrow at 1:42 AM" or "on Tue at 3:20 AM".
export function resetPhrase(resetsAt: number, now: number): string {
  const { time, day } = resetDay(resetsAt, now)
  return day === 'today' ? `at ${time}` : day === 'tomorrow' ? `tomorrow at ${time}` : `on ${day} at ${time}`
}

// The banner and the notification:
// "Usage at 98% of your session: I paused work and saved notes so it restarts cheaply when the limit resets at 3:20 AM."
export function usagePauseText(v: UsagePauseView, now: number): string {
  const where = v.accountLabel ? ` on ${v.accountLabel}` : ''
  const head = `Usage${where} at ${Math.round(v.percent)}% of your ${LIMIT_WORD[v.limit]}`
  const when = resetPhrase(v.resetsAt, now)
  // Mid-sentence: "…of your session: saving short notes for 2 agents…"
  const step = (text: string | undefined, fallback: string) => {
    const t = text?.trim() || fallback
    return t.charAt(0).toLowerCase() + t.slice(1)
  }
  if (v.switchTo && v.phase !== 'paused') return `${head}: switching to ${v.switchTo} at a safe point…`
  if (v.pool && v.phase === 'paused') return bundleOutText(v, now)
  switch (v.phase) {
    case 'pausing':
      return `${head}: ${step(v.step, 'pausing work at a safe point…')}`
    case 'tidying':
      return `${head}: ${step(v.step, 'tidying up so work restarts cheaply…')}`
    case 'resuming':
      return `The ${LIMIT_WORD[v.limit]} limit${where} has reset: carrying on with the paused work…`
    default: {
      const tidied = !!v.shrink && (v.shrink.notes > 0 || v.shrink.compacts > 0)
      return tidied
        ? `${head}: I paused work and saved notes so it restarts cheaply when the limit resets ${when}.`
        : `${head}: I paused work; it carries on when the limit resets ${when}.`
    }
  }
}

// Which projects the pause holds (only that account's): "Paused on Account 1:
// Rescue, Shop, Notes and 2 more." Empty when it doesn't know their names.
export function pausedProjectsLine(v: UsagePauseView, max = 4): string {
  const names = v.projectNames ?? []
  if (!names.length) return ''
  const shown = names.length > max ? names.slice(0, max - 1) : names
  const rest = names.length - shown.length
  const list = rest ? `${shown.join(', ')} and ${rest} more` : shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}` : shown[0]
  if (v.switchTo && v.phase !== 'paused') return `Moving to ${v.switchTo}: ${list}.`
  if (v.pool && v.phase === 'paused') return `Waiting: ${list}.`
  return `Paused${v.accountLabel ? ` on ${v.accountLabel}` : ''}: ${list}.`
}

// The limits at or above the threshold in a reading (the 5-hour session and
// the week across all models), most urgent first.
export function overThreshold(limits: UsageLimit[], threshold: number, now: number): { limit: UsageLimitKind; percent: number; resetsAt: number }[] {
  const out: { limit: UsageLimitKind; percent: number; resetsAt: number }[] = []
  for (const l of limits) {
    const limit: UsageLimitKind | null = l.label === 'Session' ? 'session' : l.label === 'Week' ? 'week' : null
    const percent = Number(l.percent)
    if (!limit || !Number.isFinite(percent) || percent < threshold) continue
    const at = Date.parse(String(l.resetsAt ?? ''))
    // Unknown reset time: look again in an hour.
    out.push({ limit, percent, resetsAt: Number.isFinite(at) && at > now ? at : now + 3600_000 })
  }
  // The week first: it lasts longer, so it's the one to wait for.
  return out.sort((a, b) => (a.limit === b.limit ? 0 : a.limit === 'week' ? -1 : 1))
}

// One limit window (reset times from different sources differ by seconds).
export const windowKey = (account: string, limit: UsageLimitKind, resetsAt: number) => `${account}|${limit}|${Math.round(resetsAt / 600_000)}`

// The limit itself (100%, or a request refused for it) is reached in a window that was
// already handled at the threshold: once a pause ended early in it ("Resume now anyway",
// or the project simply carried on), the limit would otherwise come with no pause at all
// and its workers would die on the 429 (incident 2026-10-23). It trips once more.
export const LIMIT_REACHED = 100
export const reachedKey = (account: string, limit: UsageLimitKind, resetsAt: number) => `${windowKey(account, limit, resetsAt)}|reached`

// The first reading over the threshold that should still trip a pause, and the keys that
// mark it handled; undefined: every one was handled already.
export function nextTrip<T extends { limit: UsageLimitKind; percent: number; resetsAt: number }>(account: string, over: readonly T[], handled: ReadonlySet<string>): { over: T; keys: string[] } | undefined {
  for (const o of over) {
    const key = windowKey(account, o.limit, o.resetsAt)
    const reached = reachedKey(account, o.limit, o.resetsAt)
    if (!handled.has(key)) return { over: o, keys: o.percent >= LIMIT_REACHED ? [key, reached] : [key] }
    if (o.percent >= LIMIT_REACHED && !handled.has(reached)) return { over: o, keys: [reached] }
  }
  return undefined
}

// How much (in $ at API prices) tidying up may cost with `percent` of a limit
// used: a share of what's left, so the tidy-up itself never uses it up.
export const HEADROOM_SHARE = 0.5
export function headroomBudget(percent: number, perDollar: number, share = HEADROOM_SHARE): number {
  if (!(perDollar > 0)) return 0
  return (Math.max(0, 100 - percent) * share) / perDollar
}

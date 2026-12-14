// A model whose own weekly allowance is used up is not the account running out (OWN-10 in the Bible, src/shared/bible/owner.ts:
// the Fable→Opus extra-high fallback, the owner's rule of 2026-11-14). Claude reports a model-only share
// ("Week · Fable") beside the account's general week; when Fable's share leaves no room on any Claude account, work
// that asked for Fable (a helper, a tab's helper, the orchestrator) runs on Opus at extra-high effort instead, with a
// plain notice and no question. Work already on Opus keeps its model and effort. Once Fable's share resets, new work
// may use Fable again; work that moved stays on Opus until it ends.
//
// The one decision, shared by every start path (main/workerAccount.ts, main/orchestrator.ts, main/accountAuto.ts,
// main/claudePlacement.ts) and offered to the reviewer/model switch (a1888e6caab8eda7c's work) so there is one
// answer to "which Claude model should this run on now". Pure: no Electron, no state.
import { claudeDecisionLimits, claudeLimitApplies, claudeLimitModel, claudeLimitsAt } from './claudeUsage'
import { providerOf, SWITCH_AT, type AccountReading } from './accountPolicy'
import type { UsageLimit } from './types'

export const FALLBACK_MODEL = 'claude-opus-5-5'
export const FALLBACK_EFFORT = 'xhigh'
export const isFableModel = (model?: string | null): boolean => !!model && /fable/i.test(model)

// A limit of one model only ("Week · Fable"), not the account's general allowance.
export const modelOnlyLimit = (l: Pick<UsageLimit, 'label'> & { model?: string }): boolean => !!claudeLimitModel(l)
// A reading's limits still in force: one whose reset time has passed no longer counts (its new window starts empty).
const inForce = (limits: UsageLimit[], now: number) => claudeLimitsAt(limits, now)
  .filter(l => Number.isFinite(l.percent) && !(l.resetsAt && Number.isFinite(Date.parse(l.resetsAt)) && Date.parse(l.resetsAt) <= now))

// Has `model` no room of its own on any Claude account? True only when every Claude account that could take work has a
// reading, and on each one a limit of this model alone is at the safe pause (`pauseAt`) or over. An account with no reading
// (unknown) means "maybe room": never out. The general allowance is not looked at here: that is the account's, not the model's.
export function modelOnlyOut(model: string, accounts: readonly AccountReading[], now: number, pauseAt = 100): boolean {
  const line = Math.min(100, Math.max(1, pauseAt))
  let seen = false
  for (const a of accounts) {
    if (providerOf(a) !== 'claude' || a.status === 'signed-out') continue
    const u = a.claudeUsage
    if (!u?.limits?.length) return false
    const own = inForce(u.limits.filter(l => modelOnlyLimit(l) && claudeLimitApplies(l, model)), now)
    if (!own.some(l => l.percent >= line)) return false
    seen = true
  }
  return seen
}

// Can this account take work on `model` now? 'model': the model's own share is at the safe pause or over; 'account': the
// account itself is past the bundle's move line (its general week, any account-wide limit, or a refusal not reset yet), so
// Evani.App places no work there; 'room': neither; 'unknown': no reading (maybe room). A paid API key or an account that
// isn't signed in is not part of the bundle's room ('skip').
type AccountRoom = 'model' | 'account' | 'room' | 'unknown' | 'skip'
export function accountRoomFor(a: AccountReading, model: string, now: number, pauseAt = 100, moveAt: number = SWITCH_AT): AccountRoom {
  if (providerOf(a) !== 'claude' || a.paidKey || a.status !== 'signed-in') return 'skip'
  const u = a.claudeUsage
  if (!u?.limits?.length) return 'unknown'
  const line = Math.min(100, Math.max(1, pauseAt))
  const limits = inForce(claudeDecisionLimits(u.limits), now)
  if (limits.some(l => modelOnlyLimit(l) && claudeLimitApplies(l, model) && l.percent >= line)) return 'model'
  if ((a.limited && (!a.limitedUntil || a.limitedUntil > now)) || limits.some(l => !modelOnlyLimit(l) && l.percent >= moveAt)) return 'account'
  return 'room'
}

// Has `model` no room anywhere in the Claude bundle NOW, because of its own share? True when every account that could
// take work is either at that model's own limit or past the bundle's move line, and at least one is held by the model's
// own limit (else the whole bundle is full and no other model has room either). modelOnlyOut misses this: on 2026-11-20
// Holy Hell's four Fable helpers waited for days with Accounts 1 and 3 at 98% / 97% of their week (past the 95% line,
// so no work goes there) while their Fable share still had room, and Account 2's Fable share at 98%: "Fable has room on
// Account 1" kept them on Fable, though Opus had room on Account 2 and the owner had said "Switch to Opus" (OWN-10).
export function modelNoRoomNow(model: string, accounts: readonly AccountReading[], now: number, pauseAt = 100, moveAt: number = SWITCH_AT): boolean {
  let byModel = false
  for (const a of accounts) {
    const r = accountRoomFor(a, model, now, pauseAt, moveAt)
    if (r === 'skip') continue
    if (r === 'room' || r === 'unknown') return false
    if (r === 'model') byModel = true
  }
  return byModel
}
// Is there an account in the Claude bundle where `model` may run now (or may: no reading yet)?
export const modelRoomNow = (model: string, accounts: readonly AccountReading[], now: number, pauseAt = 100, moveAt: number = SWITCH_AT): boolean =>
  accounts.some(a => { const r = accountRoomFor(a, model, now, pauseAt, moveAt); return r === 'room' || r === 'unknown' })

// The earliest time this model's own allowance resets on some account (for the notice), or undefined.
export function modelOnlyReset(model: string, accounts: readonly AccountReading[], now: number): number | undefined {
  const at = accounts.filter(a => providerOf(a) === 'claude').flatMap(a => inForce((a.claudeUsage?.limits ?? []).filter(l => modelOnlyLimit(l) && claudeLimitApplies(l, model)), now))
    .map(l => (l.resetsAt ? Date.parse(l.resetsAt) : NaN)).filter(t => Number.isFinite(t) && t > now)
  return at.length ? Math.min(...at) : undefined
}

export interface ModelFallback { model: string; effort: string; from: string; notice: string }
export interface FallbackInput {
  model: string | undefined
  effort?: string // the job's own effort, kept when it moves between other models (Fable always goes to extra-high)
  accounts: readonly AccountReading[]
  now: number
  pauseAt?: number
  task?: string // the job's title, for the notice ("This chat" when left out)
  // Settings > Models: may this model run here (Auto), and at which effort (the nearest that's on). Defaults: yes, as asked.
  allowed?: (model: string) => boolean
  opusAllowed?: boolean // shorthand for allowed('claude-opus-5-5') === false
  effortFor?: (model: string, wanted: string) => string | undefined
}
// The models a job may move to, best first. Fable never stands in for another model (it is often Manual, and a model of
// its own the owner chooses: workers.ts switchedRun); Opus, then Sonnet.
export const FALLBACK_ORDER = [FALLBACK_MODEL, 'claude-sonnet-5-5'] as const
const family = (m: string) => /fable|opus|sonnet|haiku/i.exec(m)?.[0].toLowerCase()
// Should this start run on another model than the one it asked for? Only when the asked model's own allowance has no room
// on any Claude account (modelOnlyOut) and a model further down FALLBACK_ORDER is on in Settings and not out itself.
// Fable moves to Opus at extra-high effort (the owner's words, 2026-11-14); any other model keeps its own effort.
// Undefined: keep the model it asked for (it has room somewhere, or nothing else may run: then only it waits, as before).
// "No room anywhere" also counts an account past the bundle's move line as having none (modelNoRoomNow), and the model it
// moves to must have room on some account now (modelRoomNow), not only a share of its own left.
export function claudeModelFallback(o: FallbackInput): ModelFallback | undefined {
  if (!o.model || !(modelOnlyOut(o.model, o.accounts, o.now, o.pauseAt) || modelNoRoomNow(o.model, o.accounts, o.now, o.pauseAt))) return undefined
  const allowed = (m: string) => (o.allowed ? o.allowed(m) : true) && !(m === FALLBACK_MODEL && o.opusAllowed === false)
  const to = FALLBACK_ORDER.find(m => family(m) !== family(o.model!) && allowed(m) && !modelOnlyOut(m, o.accounts, o.now, o.pauseAt) && modelRoomNow(m, o.accounts, o.now, o.pauseAt))
  if (!to) return undefined
  const wanted = isFableModel(o.model) ? FALLBACK_EFFORT : o.effort ?? FALLBACK_EFFORT
  const effort = o.effortFor?.(to, wanted) ?? wanted
  return { model: to, effort, from: o.model, notice: fallbackNotice(o.task, effort, o.model, to) }
}

const EFFORT_WORDS: Record<string, string> = { low: 'low', medium: 'medium', high: 'high', xhigh: 'extra-high', max: 'max' }
// The plain, button-free notice in the job's thread (the same style as the reviewer switch's notice, OWN-10).
const words = (m: string) => { const f = family(m); return f ? f[0].toUpperCase() + f.slice(1) : m }
export function fallbackNotice(task: string | undefined, effort = FALLBACK_EFFORT, from = 'claude-fable', to: string = FALLBACK_MODEL): string {
  const what = task ? `"${task.replace(/\s+/g, ' ').trim().slice(0, 80)}"` : 'This chat'
  const f = words(from), t = words(to)
  return `${what} asked for ${f}, but ${f}'s weekly allowance is used up on every Claude account, so it runs on ${t} at ${EFFORT_WORDS[effort] ?? effort} effort instead. New work can use ${f} again once its allowance resets.`
}
// The note an open "May Evani use another?" card closes with when only Fable's own allowance was out.
export const MOVED_TO_OPUS = "Only Fable's own weekly allowance ran out; your accounts still have general weekly room, so work moved to Opus at extra-high effort and carries on. Nothing needs to move."

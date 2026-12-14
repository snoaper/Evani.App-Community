// Admission is synchronous after refreshing facts: selection and reservation cannot race.
// Journal entries are metadata only. A restart never authorizes replay of an active job.
import { claudeCapacity, claudeLimitApplies, claudeLimitModel, claudeLimitsAt, claudeLimitWords, claudeReadSince, claudeLastKnown } from './claudeUsage'
import { claudeAccountFit, claudeNeed, claudeLimitScale, claudeLimitName, claudeRefusedNow, claudeShortOn, CLAUDE_DISPATCH_AT, CLAUDE_ESTIMATE_SAFETY, type ClaudeModelAvailability, type FitContext, type LimitFigure } from './claudeAccountFit'
import { autoPickable, providerOf, byWeeklyReset, type AccountReading } from './accountPolicy'
import { BUNDLE_MOVE_AT, firstBundleFree, resetPhrase } from './claudeBundle'
import { lastStretch, lastStretchText } from './claudeLastStretch'
import type { ImageAttachment, UsageLimit } from './types'
// The one "may this account take it" decision lives in claudeAccountFit.ts (routing uses it too).
export { CLAUDE_DISPATCH_AT, CLAUDE_ESTIMATE_SAFETY, type ClaudeModelAvailability }
// New work keeps this far below the move line while another account has room, so it doesn't start on an account it must
// leave within minutes (four helpers on 2 November started at 94-95% with #3 at 0-2%, and were refused on their first steps).
export const NEW_WORK_MARGIN = 3

// ---- The id a worker's start is placed under ----
//
// One placement per id: `pick` refuses an id it already holds ("This dispatch already started…"), which is what stops
// the same start from running twice. Until 2026-11-23 a worker's id was always made from its brief's words, so a start
// that did not come up and was tried again with the same brief, byte for byte, was refused as a duplicate (the fault
// F-21: Evani.commons reviewers "didn't start 3 of 3"). A start may now say which request it is (`placement`: the
// Evani.commons starter gives the step id, which changes with each try): the id is then that request's, in its
// project and tab, whatever the brief says. Without one the id is exactly what it always was. (What a tab may give as
// one is read in tabAbilities.ts readStartSpec, PLACEMENT_ID_RE.)
export function workerPlacementId(o: { project: string; job?: string | null; worker: string; task: string; promptHash: string; tab?: string | null; placement?: string | null }): string {
  if (o.placement) return JSON.stringify(['worker', o.project, 'start', o.tab ?? '', o.placement])
  return JSON.stringify(['worker', o.project, o.job, o.worker, o.task, o.promptHash])
}

export interface ClaudeJob {
  named?: boolean // a brief named this start account: new work starts there while it has room, whatever the weekly-reset order
  // The owner's own words or click chose `account` (his pick on a card or in Threads, or a brief's "Usage account" line
  // his own message names): binding, see OWN-08. ownerAccountRefuses says when it may move.
  ownerChoice?: boolean
  id: string
  project: string
  owner: string
  model: string
  effort?: string // the worker's effort, when known: with the model, says whether it is a small job (claudeLastStretch.ts)
  // A worker or helper run (never the orchestrator's own chat): it may use an account's last stretch whatever its
  // size (claudeLastStretch.ts, SAFE-08). Unset: the orchestrator's chat, which keeps the small-job rule.
  worker?: boolean
  current: string
  estimate: number // session percentage points, before the safety factor
  automatic: boolean
  pauseAt?: number // use the owner's configured safe-pause percentage for new admission
  account?: string // preferred start account (a pin or a brief's line); a lock only with ownerChoice
  resumeRun?: string // app-owned checkpoint continuation, never a fresh launch
  continuing?: boolean // an orchestrator with an existing conversation keeps a healthy account
  avoid?: string // the account this job is moving off (near or at its limit)
  // "Continue until usage runs out", the owner's own click on the bundle card: only real usage counts
  // (other work's reserved room is not held back). The safe pause still stops it at the limit.
  ignoreReserved?: boolean
  // The remote MCP servers its brief names (TOOL-37, src/main/mcpSignInCore.ts serversNeededBy), kept with the job so a
  // move inside the bundle keeps to accounts where they are signed in; and, per placement, the accounts to keep it
  // off (where one of them needs signing in). The owner's own pick (ownerChoice) is never avoided.
  mcpNeed?: string[]
  mcpAvoid?: string[]
}
// "Pause other work to make room": where pausing running work would let a held job start, and what.
export interface RoomClaim { id: string; project: string; run: string; model: string; estimate: number; holds: number } // holds: % of the plan's limit
export interface MakeRoomPlan { account: string; label: string; limit: string; needed: number; claims: RoomClaim[] }
// Every bundle-wide hold starts with this (explainClaudeHold offers the OpenAI card).
export const BUNDLE_HOLD_PREFIX = 'No account in your Claude bundle'
export const BUNDLE_CHECK_PREFIX = 'Checking availability in your Claude bundle'
// A model no account in the bundle offers: never a bundle hold (it doesn't start with BUNDLE_HOLD_PREFIX), so nothing
// waits for a reset or is told "room again" for it (src/main/bundleFallback.ts).
export const modelOutsideBundleText = (model: string): string =>
  `${model} is not offered by any account in your Claude bundle, so waiting for a reset won't start it. Start this worker with a Claude model (leave the model out), or on OpenAI only with the owner's Yes.`
export interface ClaudeReservation extends ClaudeJob {
  on: string
  at: number
  state: 'reserved' | 'active' | 'settled' | 'uncertain' | 'finished'
  endedAt?: number
  run?: string
  unconfirmed?: boolean // an earlier app process did not save an execution end
}
export interface ClaudePlacementState {
  version: 1
  reservations: ClaudeReservation[]
  refused: Record<string, { at: number; until?: number }>
}
// How long a finished claim stays in the ledger (21 Nov 2026: nothing ever left it; 5,592 claims since 12 Nov, 5,584
// of them finished, were 3.1 MB of the owner's 3.7 MB settings file, copied and saved on every placement). A finished
// claim holds no room (claimsOn skips it); it is kept only while it can still matter:
//   - one of a run (a worker's, a resume's, an observed one) for FINISHED_RUN_KEEP_MS after it ended, and as long as
//     its run is still open (not ended): it stops the same start being placed twice (pick's duplicate check) and an
//     open run being observed again (reconcile);
//   - one without a run (a chat turn's: a fresh random id each time) for FINISHED_KEEP_MS.
// Nothing that isn't finished is ever removed.
export const FINISHED_KEEP_MS = 60 * 60_000
export const FINISHED_RUN_KEEP_MS = 3 * 24 * 3600_000
export function trimFinishedClaims(reservations: readonly ClaudeReservation[], now: number, openRuns: ReadonlySet<string>): ClaudeReservation[] {
  return reservations.filter(r => {
    if (r.state !== 'finished') return true
    if (r.run && openRuns.has(r.run)) return true
    const ended = typeof r.endedAt === 'number' ? r.endedAt : r.at
    if (typeof ended !== 'number' || !Number.isFinite(ended)) return true
    return now - ended < (r.run || r.id.startsWith('[') ? FINISHED_RUN_KEEP_MS : FINISHED_KEEP_MS)
  })
}
// projected: admitted on real usage although the estimate with other work's reserved room is over the
// safe pause; which window that estimate runs out on ('week' only when the whole bundle's week does).
// mcpMissing: the MCP servers its brief names that aren't signed in on the account it got (it went there because the
// accounts signed in to them have no room: mcpRoomFallback); the owner is told in one line and gets the sign-in card.
export type ClaudePlacement = { account: string; reason?: string; projected?: 'week' | 'session'; mcpMissing?: string[] } | { hold: string; duplicate?: boolean }
// TOOL-37 with ASK-27 and OWN-08 (Holy Hell, 2026-11-20): keeping a job to the accounts signed in to an MCP server it
// needs must never turn into a wait for a usage reset (or an OpenAI offer) while another account of the bundle has room.
// `limited`: placement kept to those accounts; `open`: the same job placed on the whole bundle. Only a hold for room
// ("No account in your Claude bundle can cover this job now") falls back; a check in progress or a duplicate stands.
// `missingOn` says which servers aren't signed in on the account it gets, so the owner is told and can sign them in.
export function mcpRoomFallback(limited: ClaudePlacement, open: () => ClaudePlacement, missingOn: (account: string) => readonly string[], labelOf: (id: string) => string): ClaudePlacement {
  if (!('hold' in limited) || limited.duplicate || !limited.hold.startsWith(BUNDLE_HOLD_PREFIX)) return limited
  const any = open()
  if ('hold' in any) return any
  const where = labelOf(any.account)
  const missing = missingOn(any.account)
  const names = missing.map(s => `“${s}”`).join(' and ')
  const note = missing.length
    ? `${names} ${missing.length > 1 ? 'aren’t' : 'isn’t'} signed in on ${where} yet (the accounts signed in to ${missing.length > 1 ? 'them' : 'it'} have no room), so a sign-in card for ${where} is in the chat.`
    : ''
  const reason = [any.reason || `Started on ${where}: it has room in your Claude bundle.`, note].filter(Boolean).join(' ')
  return { ...any, reason, ...(missing.length ? { mcpMissing: [...missing] } : {}) }
}
export interface ClaudePendingDispatch {
  job: ClaudeJob
  text: string
  images: ImageAttachment[]
  options: Record<string, unknown>
  // 'check': sent, but its chat stopped, failed or Evani.App closed before Claude confirmed reading it: the
  // orchestrator's conversation is read for its id (claudeDispatchCore.ts), then it is delivered or sent again.
  state: 'pending' | 'dispatching' | 'active' | 'check' | 'uncertain'
  reason?: string
  stop?: number
  at?: number // queued (ms); an 'uncertain' row is dropped a day later
  told?: boolean // the owner was told this one may have reached Claude and was not sent again
  sentAs?: string // the id of the message it went in (Claude echoes it back once it has read it)
  waited?: number // turns that ended without reading it (it may still wait inside Claude Code)
}
export const emptyClaudePlacement = (): ClaudePlacementState => ({ version: 1, reservations: [], refused: {} })
// Why a saved Claude worker can't be continued now ("no confirmed execution end"): 'closing' while its
// own session still holds its claim (running, or ended moments ago and still closing), 'unconfirmed' when
// a run never confirmed its execution end (a crash, a restart, an unsafe checkpoint). null: free.
export function continuationHoldOf(reservations: readonly ClaudeReservation[], run: string): 'closing' | 'unconfirmed' | null {
  const rows = reservations.filter(r => r.run === run)
  if (rows.some(r => r.state === 'active' && !r.unconfirmed)) return 'closing'
  return rows.some(r => r.unconfirmed || r.state === 'uncertain') ? 'unconfirmed' : null
}
// A paused worker carried on (the owner's Resume, or thread_resume, ORCH-36): what to do with a claim of its earlier
// session first. A paused worker has ended its turn on purpose, so a claim the ledger still holds for it is only a leftover:
// a restart marks every claim not running at that moment "unconfirmed" (ClaudePlacementBook.restore), and nothing else
// ever settles it for a paused run, so its Resume was refused "no confirmed execution end" after any restart, for good
// (2026-11-18: "Build camera sharing over Evani.Link", paused at 11:20 on a load census, two restarts later). With no
// process of it anywhere (its session, a helper host, the orchestrator's live task, a start under way) its end is
// confirmed by that fact and the claim is released; while one still runs, or that can't be looked at, nothing starts.
// `alive`: a process of it runs (true), none does (false), couldn't be looked at (null).
export type PausedEndStep = { act: 'go' } | { act: 'release' } | { act: 'wait'; why: string }
export const PAUSED_END_STILL_OPEN = 'Its earlier session is still open on this PC (finishing a step, or being taken back after a restart), so nothing was started and no copy was made. thread_resume (or Resume) carries it on once that session has let go, usually within a minute.'
export const PAUSED_END_UNREADABLE = "Evani.App couldn't check that no earlier session of it still runs (the helper records couldn't be read), so nothing was started. Try thread_resume (or Resume) again in a minute."
export function pausedEndStep(f: { alive: boolean | null; hold: 'closing' | 'unconfirmed' | null }): PausedEndStep {
  if (f.alive === true) return { act: 'wait', why: PAUSED_END_STILL_OPEN }
  if (f.hold === null) return { act: 'go' }
  if (f.alive === null) return { act: 'wait', why: PAUSED_END_UNREADABLE }
  return { act: 'release' }
}

const need = claudeNeed
const refusalOpenOn =(refused: ClaudePlacementState['refused'], id: string, now: number) => {
  const r = refused[id]
  return !!r && !(r.until !== undefined && r.until <= now)
}
// Why Claude itself won't take work on the account the owner chose, in plain words; undefined: it will, so the work goes
// (or stays) there whatever its usage, the move line, the safe pause, a usage pause or other work's reservations say.
// Only what Claude really does counts: signed out, a request refused for a limit (still open), a limit at 100%, or
// the model not offered there. A model still being checked is tried: Claude answers for it.
export function ownerAccountRefuses(a: AccountReading, job: Pick<ClaudeJob, 'model'>, now: number, refused: ClaudePlacementState['refused'] = {},
  allowed: (account: string, model: string) => ClaudeModelAvailability = () => true): string | undefined {
  if (a.status === 'signed-out' || a.status === 'signing-in') return a.signIn || (a.status === 'signing-in' ? 'still signing in' : 'signed out')
  if (a.limited) return 'Claude refused it for its usage limit'
  // Here Claude's own refusal is the only line (no safe pause), so a later reading never lifts it before its time.
  if (refusalOpenOn(refused, a.id, now)) return 'Claude refused it for its usage limit recently'
  if (allowed(a.id, job.model) === false) return 'this model is not available there'
  const cap = claudeCapacity(a.claudeUsage, job.model, now)
  if (cap.state === 'unavailable') return cap.reason || 'its usage limit is used up'
  return undefined
}
// ASK-27 (the owner, 2026-11-20: "only ask when it costs money"): the one Claude account in the bundle that can do this
// job at all. Every other account of the bundle can't, whatever its usage: it is signed out, doesn't offer the model, or
// the caller left it out of `candidates` (not signed in to a tool the job needs). Its included allowance is not spending
// money, so the work starts (and stays) there past the move line and the safe pause, as on an account the owner chose
// (OWN-08), until Claude itself refuses it: never a card, never a wait for a reset while that allowance is unused.
// Not when another account could do the job but is only full for now (the usual wait for room stands), nor for a lone
// account (the owner's own "Pause before the plan runs out" stands), nor ever a paid API-key account (autoPickable).
// Undefined: no such account.
export function onlyCapableAccount(accounts: readonly AccountReading[], candidates: readonly AccountReading[], job: Pick<ClaudeJob, 'model' | 'avoid'>, now: number,
  refused: ClaudePlacementState['refused'] = {}, allowed: (account: string, model: string) => ClaudeModelAvailability = () => true): AccountReading | undefined {
  const bundle = accounts.filter(a => providerOf(a) === 'claude' && autoPickable(a) && a.id !== job.avoid)
  const open = candidates.filter(a => bundle.includes(a) && !ownerAccountRefuses(a, job, now, refused, allowed))
  if (open.length !== 1) return undefined
  const only = open[0]
  // Only on confirmed facts: an account still being checked (its sign-in, its models, its usage) may yet take the job.
  if (!(only.status === 'signed-in' && allowed(only.id, job.model) === true && claudeCapacity(only.claudeUsage, job.model, now).state === 'available')) return undefined
  const others = bundle.filter(a => a !== only)
  const cannot = (a: AccountReading) => !candidates.includes(a) || a.status === 'signed-out' || allowed(a.id, job.model) === false
  return others.length > 0 && others.every(cannot) ? only : undefined
}
// The account's highest applicable week, for the plain note (undefined: no reading).
const weekUsed = (a: AccountReading, model: string, now: number): number | undefined => {
  const l = claudeLimitsAt((a.claudeUsage?.limits ?? []).filter(l => claudeLimitApplies(l, model)), now).filter(l => Number.isFinite(l.percent))
  return l.length ? Math.max(...l.map(l => l.percent)) : undefined
}
// What one claim holds on one usage limit of its account, in that limit's session points. Work the
// reading can't show yet (reserved, or started after the limit was last read) holds its full need: the
// estimate with the safety factor. Work running since before that reading already shows in its figure for
// what it has used, so it holds only what may be left of it: its plain estimate, never its whole need again
// on top of the reading. (2026-10-25: Account #2 at 62% was refused because eleven workers running for up
// to four hours, measured at 0.14-0.71 points each, were each counted as 2 more points on top of it.)
// Ended work (settled, uncertain) holds its full need until a newer reading shows it (reconcile).
export function claimHolds(r: Pick<ClaudeReservation, 'state' | 'at' | 'estimate'>, readAt: number): number {
  if (r.state === 'active' && readAt > r.at) return Number.isFinite(r.estimate) && r.estimate >= 0 ? r.estimate : 2
  return need(r.estimate)
}
const limitName = claudeLimitName
const scaleOf = claudeLimitScale

// Must a RUNNING Claude job leave its account at its next step? Only for a real reason, so a
// healthy conversation stays put: the account is signed out, usage-paused or refused for a limit,
// a limit is used up, or its own fresh usage has reached the safe-pause point (keeping this job's
// checkpoint reserve), the same line new admission uses. A reading still being checked, a model
// list being refreshed and other jobs' reservations never stop it ("checking" is not
// "exhausted"); a real refusal still ends its turn (ClaudeCheckpoint.limited). Undefined: carry on.
export function claudeMustLeave(job: ClaudeJob, accounts: AccountReading[], now: number, refused: ClaudePlacementState['refused'] = {}): string | undefined {
  const a = accounts.find(a => a.id === job.current && providerOf(a) === 'claude')
  if (!a) return undefined
  // On the account the owner chose: it stays until Claude itself refuses (no move line, safe pause or usage pause).
  if (job.ownerChoice && job.account === job.current) return ownerAccountRefuses(a, job, now, refused)
  // The only account in the bundle that can do it (ASK-27): it stays until Claude itself refuses, as above.
  if (onlyCapableAccount(accounts, accounts.filter(o => o.id !== job.avoid && !job.mcpAvoid?.includes(o.id)), job, now, refused)?.id === a.id) return ownerAccountRefuses(a, job, now, refused)
  if (a.status === 'signed-out') return a.signIn || 'signed out'
  if (a.paused) return 'paused for usage'
  if (a.limited) return 'limit reached'
  const cap = claudeCapacity(a.claudeUsage, job.model, now)
  if (cap.state === 'unavailable') return cap.reason || 'limit reached'
  if (cap.state !== 'available') return undefined
  const limits = claudeLimitsAt(a.claudeUsage!.limits.filter(l => claudeLimitApplies(l, job.model)), now)
  const refusal = refused[a.id]
  if (refusal && !(refusal.until !== undefined && refusal.until <= now) && !limits.every(l => claudeReadSince(l, a.claudeUsage, refusal.at, now))) return 'refused for its limit recently'
  const limit = Math.min(100, Math.max(1, job.pauseAt ?? CLAUDE_DISPATCH_AT))
  const full = limits.find(l => !(l.percent < limit && l.percent + need(job.estimate) / scaleOf(l.label) <= limit))
  if (full) return `${claudeLimitWords(full)} usage ${Math.floor(full.percent)}% with the safe pause at ${limit}%`
  // At the move line (BUNDLE_MOVE_AT) the work leaves at this safe point, but only for an account that
  // really has room (a confirmed reading under the line); with none, it carries on here until the pause.
  const moveAt = Math.min(BUNDLE_MOVE_AT, limit)
  const near = limits.find(l => !(l.percent < moveAt))
  if (!near) return undefined
  // The last stretch before a weekly reset keeps a worker of any size, or a small chat, here (claudeLastStretch.ts; see SAFE-08).
  // Work already running when the account enters the window simply stays; the safe pause above still moves it.
  if (lastStretch(a, job, now, moveAt)) return undefined
  const roomyElsewhere = accounts.some(o => {
    if (o.id === a.id || providerOf(o) !== 'claude' || !autoPickable(o) || o.status !== 'signed-in' || o.paused || o.limited) return false
    const r = refused[o.id]
    if (r && !(r.until !== undefined && r.until <= now)) return false
    if (claudeCapacity(o.claudeUsage, job.model, now).state !== 'available') return false
    return claudeLimitsAt(o.claudeUsage!.limits.filter(l => claudeLimitApplies(l, job.model)), now).every(l => l.percent < moveAt)
  })
  return roomyElsewhere ? `${claudeLimitWords(near)} usage ${Math.floor(near.percent)}%, at the ${moveAt}% move line, and another account has room` : undefined
}

export class ClaudePlacementBook {
  readonly state: ClaudePlacementState
  constructor(state: ClaudePlacementState) { this.state = state }
  // Every other claim on one limit of an account, with what each holds there (claimHolds), in that
  // limit's own percent. readAt: when the limit was read (default: its own reading).
  claimsOn(jobId: string, a: AccountReading, l: LimitFigure, readAt = l.checkedAt ?? a.claudeUsage?.at ?? 0): { r: ClaudeReservation; holds: number }[] {
    return this.state.reservations.filter(r => r.state !== 'finished' && r.id !== jobId && r.on === a.id && (l.label === 'Session' || claudeLimitApplies(l as UsageLimit, r.model)))
      .map(r => ({ r, holds: claimHolds(r, readAt) / scaleOf(l.label) }))
  }
  // "Pause other work to make room": the account where pausing running work would let `job` start (its
  // real use plus this job fits under the safe pause; only other work's claims are in the way, and the
  // pausable ones cover the gap), with those claims, biggest first, and how much more room the job needs
  // on the limit that binds most. Undefined: it fits already, or pausing wouldn't be enough anywhere.
  roomPlan(job: ClaudeJob, accounts: AccountReading[], now: number, canPause: (r: ClaudeReservation) => boolean,
    allowed: (account: string, model: string) => ClaudeModelAvailability = () => true): MakeRoomPlan | undefined {
    const limit = Math.min(100, Math.max(1, job.pauseAt ?? CLAUDE_DISPATCH_AT))
    let best: MakeRoomPlan | undefined
    for (const a of accounts) {
      if (providerOf(a) !== 'claude' || !autoPickable(a) || a.id === job.avoid || a.status !== 'signed-in' || a.paused || a.limited || allowed(a.id, job.model) !== true) continue
      if (claudeCapacity(a.claudeUsage, job.model, now).state !== 'available') continue
      const refusal = this.state.refused[a.id]
      if (refusal && !(refusal.until !== undefined && refusal.until <= now)) continue
      let binding: { l: UsageLimit; gap: number } | undefined, possible = true
      for (const l of claudeLimitsAt(a.claudeUsage!.limits.filter(l => claudeLimitApplies(l, job.model)), now)) {
        const mine = need(job.estimate) / scaleOf(l.label)
        if (!(l.percent < limit) || l.percent + mine > limit) { possible = false; break }
        const claims = this.claimsOn(job.id, a, l)
        const gap = l.percent + claims.reduce((s, c) => s + c.holds, 0) + mine - limit
        if (gap <= 0) continue
        if (claims.filter(c => c.r.state === 'active' && !!c.r.run && canPause(c.r)).reduce((s, c) => s + c.holds, 0) < gap) { possible = false; break }
        if (!binding || gap > binding.gap) binding = { l, gap }
      }
      if (!possible || !binding) continue
      const claims = this.claimsOn(job.id, a, binding.l).filter(c => c.r.state === 'active' && !!c.r.run && canPause(c.r))
        .sort((x, y) => y.holds - x.holds)
        .map(c => ({ id: c.r.id, project: c.r.project, run: c.r.run!, model: c.r.model, estimate: c.r.estimate, holds: c.holds }))
      if (!best || binding.gap < best.needed) best = { account: a.id, label: a.label || a.id, limit: limitName(binding.l.label), needed: binding.gap, claims }
    }
    return best
  }
  // A run whose every process is known to be gone (pausedEndStep 'release'): its claims still held as running or
  // unconfirmed are settled, their usage counted once more until a newer reading shows it. Returns the ids settled.
  releaseRun(run: string, now: number): string[] {
    const out: string[] = []
    for (const r of this.state.reservations) if (r.run === run && (r.state === 'active' || r.state === 'uncertain' || r.unconfirmed)) {
      if (r.state === 'active' || r.state === 'uncertain') { r.state = 'settled'; r.endedAt = r.endedAt ?? now }
      r.unconfirmed = false
      out.push(r.id)
    }
    return out
  }
  restore(live: ReadonlySet<string>, now: number): boolean {
    let changed = false
    for (const r of this.state.reservations) if (r.state === 'active' && !live.has(r.id)) {
      r.state = 'uncertain'; r.unconfirmed = true; r.endedAt = now; changed = true
    }
    return changed
  }

  // Settled usage remains charged until a newer *full applicable* observation.
  reconcile(accounts: AccountReading[], terminal: ReadonlySet<string>, now: number): void {
    for (const r of this.state.reservations) if (r.run && terminal.has(r.run) && (r.state === 'active' || r.state === 'reserved')) {
      r.state = 'settled'; r.endedAt = now
    }
    for (const r of this.state.reservations) {
      const a = accounts.find(a => a.id === r.on)
      const u = a?.claudeUsage
      if ((r.state === 'settled' || r.state === 'uncertain') && u && claudeCapacity(u, r.model, now).state === 'available'
        && claudeLimitsAt(u.limits.filter(l => claudeLimitApplies(l, r.model)), now).every(l => claudeReadSince(l, u, r.endedAt ?? now, now))) r.state = 'finished'
    }
  }

  pick(job: ClaudeJob, accounts: AccountReading[], now: number, allowed: (account: string, model: string) => ClaudeModelAvailability = () => true): ClaudePlacement {
    const existing = this.state.reservations.find(r => r.id === job.id)
    if (existing && (existing.unconfirmed || existing.owner !== job.owner || existing.model !== job.model || existing.state !== 'reserved' || !!existing.run && job.resumeRun !== existing.run))
      return { hold: 'This dispatch already started or belongs to another task. Resume its existing conversation; no duplicate was started.', duplicate: true }
    // The whole Claude bundle: a pin, a named account or Manual is only where the job starts.
    // A paid API-key account only ever takes work the owner himself put there (his pick, below); never chosen by itself.
    const owners = (a: AccountReading) => !!job.ownerChoice && a.id === job.account
    // An account where an MCP server the job needs isn't signed in can't serve it (TOOL-37): left out, unless the owner chose it.
    const candidates = accounts.filter(a => providerOf(a) === 'claude' && a.id !== job.avoid && (autoPickable(a) || owners(a)) && (!job.mcpAvoid?.includes(a.id) || owners(a)))
    // The owner's own choice is binding (OWN-08): it starts there at any usage until Claude itself refuses it. A resumed
    // run is only kept there (never pulled back after it moved: that needs a safe checkpoint of its own).
    const ownerPick = job.ownerChoice && job.account && (!job.resumeRun || job.current === job.account)
      ? candidates.find(a => a.id === job.account) : undefined
    if (ownerPick && !ownerAccountRefuses(ownerPick, job, now, this.state.refused, allowed)) {
      const used = weekUsed(ownerPick, job.model, now)
      const label = ownerPick.label || ownerPick.id
      return { account: ownerPick.id, ...(used !== undefined && used >= BUNDLE_MOVE_AT
        ? { reason: `Started on ${label}, as the owner chose, although it is ${Math.floor(used)}% used: it stays there until Claude itself refuses it for its limit.` }
        : ownerPick.id !== job.current ? { reason: `Started on ${label}, as the owner chose.` } : {}) }
    }
    // A pin or named account says where new work starts; running work stays where it is unless it must move.
    const preferred = job.resumeRun ? job.current : job.account || job.current
    const limit = Math.min(100, Math.max(1, job.pauseAt ?? CLAUDE_DISPATCH_AT))
    // The one decision (claudeAccountFit.ts): what other work holds counts (claimHolds), except when the
    // owner chose "Continue until usage runs out" (only real usage counts then).
    const ctx = this.fitContext(job, now, allowed)
    const fitOf = new Map<string, ReturnType<typeof claudeAccountFit>>()
    const fit = (a: AccountReading) => fitOf.get(a.id) ?? fitOf.set(a.id, claudeAccountFit(a, job, ctx)).get(a.id)!
    const short = (a: AccountReading, limits: LimitFigure[], readAt?: number) => claudeShortOn(job, a, limits, ctx, readAt)
    const refusedNow = (a: AccountReading) => claudeRefusedNow(a, job.model, ctx)
    const fits = (a: AccountReading): boolean => { const f = fit(a); return f.ok && f.basis === 'reading' }
    const room = (a: AccountReading) => { const f = fit(a); return f.ok ? f.room : -Infinity }
    // A resumed or continuing run keeps its account only while that account has enough room (under the move line); new work keeps clear of the line.
    const continued = !!job.resumeRun || !!job.continuing
    const roomyLine = Math.min(BUNDLE_MOVE_AT, limit) - (continued ? 0 : NEW_WORK_MARGIN)
    // A worker of any size (or a small chat) may also use an account past the line whose week resets within 36 hours,
    // up to the safe pause (the fit check above still applies): its last allowance is used, not left behind (claudeLastStretch.ts).
    const stretchOf = (a: AccountReading) => lastStretch(a, job, now, roomyLine)
    const roomy = (a: AccountReading) => claudeLimitsAt(a.claudeUsage!.limits.filter(l => claudeLimitApplies(l, job.model)), now).every(l => l.percent < roomyLine) || !!stretchOf(a)
    // "Continue until usage runs out": the account with the most real room first.
    const fitting = candidates.filter(fits).sort((a, b) => (job.automatic && !job.ignoreReserved ? byWeeklyReset(a, b, now) : 0) || room(b) - room(a))
    const home = fitting.find(a => a.id === preferred)
    // Usage that can't be re-checked just now (Anthropic asked for fewer checks, say) isn't "no room":
    // an account whose last reading showed low weekly use takes new work before a nearly full one, and
    // rather than everything being held (claudeLastKnown). Its reserved work still counts.
    const lastKnown = (a: AccountReading) => { const f = fit(a); return f.ok && f.basis === 'last-known' ? f.known : undefined }
    const guessed = candidates.map(a => ({ a, known: lastKnown(a) })).filter(g => g.known)
      .sort((x, y) => Number(y.a.id === preferred) - Number(x.a.id === preferred) || x.known!.week - y.known!.week)[0]
    // Preserve healthy continuations. A new/necessary choice uses weekly-reset order.
    const first = fitting.find(roomy)
    // A resumed or continuing run keeps its account only while that account has enough room (under the
    // move line); at BUNDLE_MOVE_AT it falls through to `first`, the roomy account whose week resets soonest.
    // Weekly-reset order only moves new work, never a healthy continuation.
    const keepHome = home && roomy(home) && (continued || !job.automatic || job.named || !first || byWeeklyReset(first, home, now) >= 0)
    // A continuation whose own account is healthy on real readings stays even when a passing reason keeps it
    // out of `fitting` (a stale or estimated reading, a model check in progress, other work's reserved
    // estimate): such a chat is never moved onto an account at the move line or on a guess.
    const stays = continued ? candidates.find(a => a.id === preferred) : undefined
    const healthyStay = stays && stays.status === 'signed-in' && !stays.paused && !stays.limited && allowed(stays.id, job.model) !== false && !refusedNow(stays) && (() => {
      const cap = claudeCapacity(stays.claudeUsage, job.model, now)
      if (cap.state === 'unavailable') return false
      if (cap.state === 'available') return roomy(stays)
      const known = claudeLastKnown(stays.claudeUsage, job.model, now)
      return !known || known.limits.every(l => l.percent < Math.min(BUNDLE_MOVE_AT, limit))
    })()
    const best = job.ignoreReserved && !continued ? fitting[0] ?? guessed?.a
      : (keepHome ? home : undefined) ?? (healthyStay ? stays : undefined) ?? first ?? guessed?.a ?? home ?? fitting[0]
    const skipReason = (a: AccountReading): string => {
      if (a.status !== 'signed-in') return a.signIn || 'not signed in'
      if (a.paused) return 'paused for usage'
      if (a.limited) return 'limit reached'
      if (allowed(a.id, job.model) === 'checking') return 'model availability is still being checked'
      if (!allowed(a.id, job.model)) return 'this model is not available there'
      const cap = claudeCapacity(a.claudeUsage, job.model, now)
      if (cap.state === 'unknown') {
        const known = claudeLastKnown(a.claudeUsage, job.model, now)
        return known ? `usage not re-checked lately (last reading: ${Math.floor(known.week)}% of the week)` : 'usage unknown'
      }
      if (cap.state !== 'available') return cap.reason || 'limit reached'
      if (refusedNow(a)) return 'refused for its limit recently'
      // The real figures: how much is left before the safe pause, what other work holds there and this job's need.
      return short(a, claudeLimitsAt(a.claudeUsage!.limits.filter(l => claudeLimitApplies(l, job.model)), now)) ?? 'not enough room left for this and its reserved work'
    }
    const name = (a: AccountReading) => a.label || a.id
    // No account's usage can be read at all just now (a refused or failed usage check on every account), and
    // its last reading is too old or too high to guess on: a usage figure nobody can read is not a refusal. The
    // work starts on the best-known account Claude itself won't refuse (the lowest last weekly figure, then the
    // preferred one); a real limit refusal moves it inside the bundle as usual. Any account read just now (one
    // at 100%, say) means the bundle is readable, and the checks below decide as before.
    const unread = (a: AccountReading) => a.status === 'signed-in' && !a.paused && !a.limited && !refusedNow(a)
      && allowed(a.id, job.model) !== false && claudeCapacity(a.claudeUsage, job.model, now).state === 'unknown'
    const anyRead = candidates.some(a => a.status === 'signed-in' && claudeCapacity(a.claudeUsage, job.model, now).state !== 'unknown')
    const blind = !best && !anyRead ? candidates.filter(unread)
      .sort((x, y) => (weekUsed(x, job.model, now) ?? 101) - (weekUsed(y, job.model, now) ?? 101) || Number(y.id === preferred) - Number(x.id === preferred))[0] : undefined
    if (blind) {
      const used = weekUsed(blind, job.model, now)
      return { account: blind.id, reason: `Started on ${name(blind)}: no account's usage could be read just now${used !== undefined ? `, and its last reading showed ${Math.floor(used)}% of the week used` : ''}. If Claude refuses it for its limit, the work moves inside your Claude bundle by itself.` }
    }
    // ASK-27: the only account that can do this job takes it past the move line and the safe pause (its included
    // allowance costs no money), rather than the job waiting for a reset or a card asking the owner.
    const only = !best ? onlyCapableAccount(accounts, candidates, job, now, this.state.refused, allowed) : undefined
    if (only) {
      const used = weekUsed(only, job.model, now)
      return { account: only.id, reason: `Started on ${name(only)}${used !== undefined ? `, although it is ${Math.floor(used)}% used` : ''}: it is the only account in your Claude bundle that can do this job, and its included allowance costs no money. It stays there until Claude itself refuses it.` }
    }
    if (!best) {
      // No account in the bundle offers this model at all (an OpenAI model such as gpt-6.1-sol, say): no reset
      // brings room for it, so it is never a bundle hold that "waits for the first reset" and is woken by
      // "room again" (the 2026-11-04 loop). A plain refusal: start it with a Claude model, or on OpenAI with the owner's Yes.
      if (candidates.length && candidates.every(a => allowed(a.id, job.model) === false))
        return { hold: modelOutsideBundleText(job.model) }
      const skipped = candidates.map(a => `${name(a)}: ${skipReason(a)}`)
      const checking = candidates.some(a => a.status === 'checking' || a.status === 'signed-in' && !a.paused && !a.limited
        && claudeCapacity(a.claudeUsage, job.model, now).state !== 'unavailable'
        && (allowed(a.id, job.model) === 'checking' || claudeCapacity(a.claudeUsage, job.model, now).state === 'unknown'))
      if (checking) return { hold: `${BUNDLE_CHECK_PREFIX}${skipped.length ? ` (${skipped.join('; ')})` : ''}. This work stays queued on Claude and retries when the checks finish.` }
      // Says when: the first account to free up for this model (claudeBundle.ts firstBundleFree).
      const first = firstBundleFree(accounts, job.model, now)
      return { hold: `${BUNDLE_HOLD_PREFIX} can cover this job now${skipped.length ? ` (${skipped.join('; ')})` : ''}. It waits for the first reset and carries on by itself${first ? ` (${first.label} ${resetPhrase(first.at)})` : ''}. Moving it to OpenAI needs your OK.` }
    }
    // A named or pinned start account that can't take it now says why, in plain words.
    const asked = job.account && job.account !== best.id && !job.resumeRun ? accounts.find(a => a.id === job.account && providerOf(a) === 'claude') : undefined
    if (asked) {
      // The owner's own choice moves only when Claude itself refuses it: say so plainly.
      if (job.ownerChoice) {
        const why = asked.id === job.avoid ? 'Claude refused it for its usage limit' : ownerAccountRefuses(asked, job, now, this.state.refused, allowed) ?? 'Claude refused it'
        return { account: best.id, reason: `${name(asked)}, the account you chose, can't take this now (${why}), so it runs on ${name(best)} in your Claude bundle.` }
      }
      const why = asked.id === job.avoid ? 'at its limit' : fits(asked) ? `${BUNDLE_MOVE_AT}% used or more` : skipReason(asked)
      return { account: best.id, reason: `${name(asked)}: ${why}, so this runs on ${name(best)} in your Claude bundle.` }
    }
    if (guessed && best.id === guessed.a.id) return { account: best.id, reason: `Started on ${name(best)}: its usage couldn't be re-checked just now, and its last reading showed ${Math.floor(guessed.known!.week)}% of the week used.` }
    // On an account past the line only for its last stretch: say so, with what would otherwise go unused.
    const stretch = fits(best) ? stretchOf(best) : undefined
    if (stretch) return { account: best.id, reason: `${best.id === job.current ? 'Stays on' : best.id === preferred ? 'Started on' : 'Moved inside your Claude bundle to'} ${name(best)}: ${lastStretchText(stretch, now)}, so this work uses it before the reset (up to the ${limit}% safe pause).` }
    return { account: best.id, ...(best.id !== job.current ? { reason: best.id === preferred
      ? `Started on ${name(best)}.`
      : `Moved inside your Claude bundle to ${name(best)}: it has room and is next in weekly-reset order.` } : {}) }
  }

  // The context the shared decision (claudeAccountFit) needs from this ledger: what other work holds on a
  // limit (nothing under "Continue until usage runs out"), the recent limit refusals, the model check.
  fitContext(job: Pick<ClaudeJob, 'id' | 'ignoreReserved'>, now: number, allowed: (account: string, model: string) => ClaudeModelAvailability = () => true): FitContext {
    return {
      now, allowed, refused: this.state.refused,
      held: (a, l, readAt) => job.ignoreReserved ? 0 : this.claimsOn(job.id, a as AccountReading, l, readAt).reduce((sum, c) => sum + c.holds, 0)
    }
  }

  reserve(job: ClaudeJob, accounts: AccountReading[], now: number, allowed?: (account: string, model: string) => ClaudeModelAvailability): ClaudePlacement {
    const choice = this.pick(job, accounts, now, allowed)
    if ('hold' in choice) return choice
    this.claim(job, choice.account, now)
    return choice
  }
  private claim(job: ClaudeJob, account: string, now: number): void {
    const previous = this.state.reservations.find(r => r.id === job.id)
    if (previous) Object.assign(previous, job, { on: account, at: now })
    else this.state.reservations.push({ ...job, on: account, at: now, state: 'reserved' })
  }
  // Admission as the app runs it (main/claudePlacement.ts). The owner's rule (2026-10-25): an estimate never
  // holds work up. When the only thing in the way is the room other queued or running work is expected to
  // use, the job starts on the account with the most real room, flagged `projected` with the window that
  // estimate runs out on: 'week' only when the whole bundle's week does (the one case that may ask the owner,
  // without waiting for an answer), else 'session' (nothing is asked). Real usage still stops it at the safe
  // pause, where running work moves inside the bundle on the same model (usagePause.ts). A hold is returned
  // only when no account has real room: a true bundle-out.
  admit(job: ClaudeJob, accounts: AccountReading[], now: number, allowed: (account: string, model: string) => ClaudeModelAvailability = () => true, reserve = false): ClaudePlacement {
    const first = reserve ? this.reserve(job, accounts, now, allowed) : this.pick(job, accounts, now, allowed)
    if (!('hold' in first) || first.duplicate || job.ignoreReserved || !first.hold.startsWith(BUNDLE_HOLD_PREFIX)) return first
    const real = this.pick({ ...job, ignoreReserved: true }, accounts, now, allowed)
    if ('hold' in real) return first
    if (reserve) this.claim(job, real.account, now)
    return { ...real, projected: this.weekRunsOut(job, accounts, now, allowed, true) ? 'week' : 'session' }
  }
  // Does the whole Claude bundle's weekly limit run out for this job? Every account either can't take it
  // (signed out, model not offered) or has its general weekly limit at the safe pause, or over it with this job's
  // need (and, `projected`, other work's reserved room). Usage that isn't known (no reading, a login
  // problem, a window that has reset since) is never "run out": the 5-hour session never counts here.
  // A model's own weekly share (Fable's) is never the bundle's week: work that asked for that model moves to Opus
  // extra-high instead (modelFallback.ts, the owner's rule of 2026-11-14), so it never raises the bundle card.
  weekRunsOut(job: ClaudeJob, accounts: readonly AccountReading[], now: number, allowed: (account: string, model: string) => ClaudeModelAvailability = () => true, projected = false): boolean {
    const limit = Math.min(100, Math.max(1, job.pauseAt ?? CLAUDE_DISPATCH_AT))
    const mine = need(job.estimate) / scaleOf('Week')
    let shortSeen = false
    for (const a of accounts) {
      if (providerOf(a) !== 'claude') continue
      if (a.status === 'signed-out' || allowed(a.id, job.model) === false) continue
      const u = a.claudeUsage
      if (!u || u.stale) return false
      const weeks = u.limits.filter(l => l.label !== 'Session' && !claudeLimitModel(l) && claudeLimitApplies(l, job.model))
      if (!weeks.length) return false
      const short = weeks.some(l => {
        const reset = l.resetsAt ? Date.parse(l.resetsAt) : NaN
        if (Number.isFinite(reset) && reset <= now || !Number.isFinite(l.percent)) return false
        const held = projected && !job.ignoreReserved ? this.claimsOn(job.id, a, l).reduce((s, c) => s + c.holds, 0) : 0
        return !(l.percent < limit) || l.percent + held + mine > limit
      })
      if (!short) return false
      shortSeen = true
    }
    return shortSeen
  }
  started(id: string, run?: string): void {
    const r = this.state.reservations.find(r => r.id === id)
    if (r) { r.state = 'active'; r.run = run }
  }
  release(id: string, now: number, unused = false, safe?: boolean): void {
    const r = this.state.reservations.find(r => r.id === id)
    if (!r) return
    if (unused && r.state === 'reserved') this.state.reservations = this.state.reservations.filter(other => other !== r)
    else { r.state = 'settled'; r.endedAt = now; if (safe === false) r.unconfirmed = true }
  }
  // Claims whose work is no longer running (its run ended, was paused, archived or replaced; an observed
  // chat turn that is over) are settled: their usage counts once more, until a newer reading shows it
  // (reconcile), never as live work for ever. isLive: false = not running; undefined = can't tell, kept.
  settleIdle(isLive: (r: ClaudeReservation) => boolean | undefined, now: number): string[] {
    const settled: string[] = []
    for (const r of this.state.reservations) if ((r.state === 'active' || r.state === 'reserved') && isLive(r) === false) {
      r.state = 'settled'; r.endedAt = now; settled.push(r.id)
    }
    return settled
  }
  refused(account: string, at: number, until = at + 30 * 60_000): void { this.state.refused[account] = { at, until } }
  checkpoint(id: string): void {
    const r = this.state.reservations.find(r => r.id === id)
    if (r && r.state === 'active') r.state = 'reserved'
  }
}

// A usage reset seen between two readings of one account: a 5-hour or weekly window rolled over (its
// reset time moved on by more than reading jitter, or its figure fell after its reset time passed), or a
// figure fell by RESET_DROP points or more (a usage-limit reset credit was used). Estimated figures don't count.
export const RESET_DROP = 10
const RESET_JITTER_MS = 10 * 60_000
export function claudeResetSeen(before: readonly UsageLimit[] | undefined, after: readonly UsageLimit[] | undefined, now: number): boolean {
  if (!before?.length || !after?.length) return false
  return after.some(n => {
    const o = before.find(l => l.label === n.label)
    if (!o || o.estimated || n.estimated || !Number.isFinite(o.percent) || !Number.isFinite(n.percent)) return false
    if (o.percent - n.percent >= RESET_DROP) return true
    const was = o.resetsAt ? Date.parse(o.resetsAt) : NaN, next = n.resetsAt ? Date.parse(n.resetsAt) : NaN
    if (Number.isFinite(was) && Number.isFinite(next) && next - was > RESET_JITTER_MS) return true
    return Number.isFinite(was) && was <= now && n.percent < o.percent
  })
}

// When the Claude bundle's room next changes by itself: the earliest session or week reset, limit
// refusal or "refused recently" mark still ahead. Held work is looked at again then (main/claudePlacement.ts
// one local timer, no polling); undefined: nothing known ahead.
export function nextClaudeWake(accounts: readonly AccountReading[], refused: ClaudePlacementState['refused'], now: number): number | undefined {
  const times: number[] = []
  for (const a of accounts) {
    if (providerOf(a) !== 'claude') continue
    for (const l of a.claudeUsage?.limits ?? []) {
      const at = l.resetsAt ? Date.parse(l.resetsAt) : NaN
      if (Number.isFinite(at)) times.push(at)
    }
    if (typeof a.limitedUntil === 'number') times.push(a.limitedUntil)
  }
  for (const r of Object.values(refused ?? {})) if (typeof r.until === 'number') times.push(r.until)
  const ahead = times.filter(t => t > now)
  return ahead.length ? Math.min(...ahead) : undefined
}

// May a saved worker's conversation be copied to another account of the bundle and carried on there
// (threadDirect.ts resumeClaudeHelper)? Only at rest, so nothing still writes to it on the old account:
// - its own session saved a safe checkpoint (a finished turn, no step or background task open), or the job
//   record's checkpoint was found safe (jobResume.ts: it stands in for one; an unsafe own one still refuses);
// - or, for an explicit carry-on (thread_repair, thread_restart, a reply in its thread; never an automatic
//   one), it has ended (stopped by the repair ladder, by the owner or by a restart) with its execution end
//   confirmed and no session of it running. A stopped worker never saves a safe checkpoint (it was cut off), and
//   copying it is no riskier than continuing it where it is, which an explicit carry-on already does; without
//   this, a worker stopped at rung 3 whose account was full could never be carried on (TopGun Tom, 2026-10-30).
// A worker still running mid-step is never moved.
export interface MoveFacts {
  checkpoint?: { safe: boolean } // its own session's last saved checkpoint
  checkpointFromRecord?: boolean // the job record's checkpoint was found safe (an automatic resume's own proof)
  automatic: boolean
  ended: boolean // its end is recorded
  running: boolean // a session of it is running (its own, or inside the orchestrator's)
  endUnconfirmed: boolean // its previous session's execution end isn't confirmed (claudeContinuationBlocked)
}
export function accountMoveAtRest(f: MoveFacts): boolean {
  if (f.running || f.endUnconfirmed) return false
  if (f.checkpoint?.safe) return true
  if (f.checkpointFromRecord && !f.checkpoint) return true
  return !f.automatic && f.ended
}

// A completed provider result alone is insufficient if a step/approval or child is unresolved.
export class ClaudeCheckpoint {
  private steps = new Set<string>()
  private background = new Set<string>()
  private unknownBackground = 0
  result = false
  limited = false
  note(m: any): void {
    if (m?.type === 'stream_event' && m.event?.type === 'message_start') this.result = false
    if (m?.type === 'rate_limit_event' && m.rate_limit_info?.status === 'rejected') { this.limited = true; this.result = false }
    if (m?.type === 'assistant') {
      this.result = false
      if (m.error === 'rate_limit') this.limited = true
      for (const b of m.message?.content ?? []) if (b.type === 'tool_use') {
        this.steps.add(b.id)
        if (b.input?.run_in_background) this.unknownBackground++
      }
    }
    if (m?.type === 'user' && Array.isArray(m.message?.content)) for (const b of m.message.content) if (b.type === 'tool_result') this.steps.delete(b.tool_use_id)
    if (m?.type === 'system' && m.task_id && m.subtype === 'task_started') { this.background.add(String(m.task_id)); this.unknownBackground = Math.max(0, this.unknownBackground - 1) }
    if (m?.type === 'system' && m.task_id && m.subtype === 'task_notification') this.background.delete(String(m.task_id))
    if (m?.type === 'system' && m.subtype === 'background_tasks_changed' && Array.isArray(m.tasks)) { this.background = new Set(m.tasks.filter((t: any) => !t.ambient).map((t: any) => String(t.task_id))); this.unknownBackground = 0 }
    if (m?.type === 'result') {
      this.result = true
      if ((m.errors ?? []).some((e: unknown) => /rate[_ ]?limit|hit your (?:session |usage |weekly )?limit/i.test(String(e)))) this.limited = true
    }
  }
  get safe(): boolean { return this.result && !this.steps.size && !this.background.size && !this.unknownBackground }
}

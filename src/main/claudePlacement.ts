// Runtime adapter. No model substitution and no provider fallback. All mutations
// are saved before execution; read/refresh failures leave the work pending.
import { randomUUID } from 'node:crypto'
import { ClaudePlacementBook, emptyClaudePlacement, trimFinishedClaims, claudeMustLeave, continuationHoldOf, nextClaudeWake, claudeResetSeen, mcpRoomFallback, BUNDLE_HOLD_PREFIX, BUNDLE_CHECK_PREFIX, type ClaudeJob, type ClaudePlacement, type ClaudeModelAvailability, type ClaudeReservation, type MakeRoomPlan } from '../shared/claudePlacement'
import { accountModeOf, type AccountReading } from '../shared/accountPolicy'
import { placementSignIn } from '../shared/signInAlert'
import { accountSignIn, onAccountStatus } from './accounts'
import { modelAllowed } from '../shared/modelToggles'
import { effectiveClaudeModel } from './modelFallbackNow'
import { accountOf, DEFAULT_ACCOUNT, isClaudeKeyAccount } from './accountDirs'
import { accountCandidates } from './accountCandidates'
import { getState, updateState } from './store'
import { lastModelRefusal, onUsage, placementUsage, usageFailureKind } from './usage'
import { usagePauses } from './usagePauseControl'
import { getActivity } from './activity'
import { askSupportedModelRows } from './promptEngineerModels'
import { normalizeCatalog } from '../shared/modelCatalog'
import * as chat from './chat'
import type { AgentRun, Project, UsageLimit } from '../shared/types'
import { ownSessionWorkers } from './ownSessionWorkers'
import { setBundleSource } from './bundleSource'
import { autoPauseOf } from '../shared/shrink'
import { isSideBySide } from './sideBySide'
import { CLAUDE_PLACEMENT_REREAD_MS } from '../shared/claudeUsage'
import type { FitContext } from '../shared/claudeAccountFit'
import { mcpAvoidFor, raiseMcpSignIn, type McpAvoid } from './mcpSignInHook'
import { mcpSignInHold } from './mcpSignInCore'
import type { HeldPlacement } from './bundleFallbackCore'
import { bundleRunOutEnds, bundleRunOutOn } from '../shared/bundleRunOut'

const activeClaims = new Set<string>()
const placementStartedAt = Date.now()

export function placementOwner(p: Project): string { return JSON.stringify([p.id, p.path, 'claude', accountOf(p)]) }
// The Claude bundle as placement sees it. A sign-in that is really gone (confirmed: a request refused
// for its sign-in, the usage endpoint refusing it twice, or Claude Code's own renewal refused) is
// skipped with a plain reason until it is signed in again. A failed usage check never is: a login only
// past its expiry on disk is renewed by Claude Code when work starts there, and a 401 once, a 429 or a
// timeout say nothing about the sign-in. A real refusal is caught when the work runs (chat.ts).
// Neither is a sign-in check that hasn't answered yet (just after start-up, or Claude Code slow under
// load): it is never "not signed in" (shared/signInAlert.ts placementSignIn).
export function claudeReadings(): AccountReading[] {
  const paused = new Set(usagePauses().filter(v => v.phase !== 'resuming').map(v => v.account))
  const now = Date.now()
  return accountCandidates().map(a => {
    // Worded from the same verdict as the account's card and the sign-in bar (accounts.ts accountSignIn).
    const seen = placementSignIn({ status: a.status, verdict: accountSignIn(a.id), usageKind: usageFailureKind(a.id),
      usageAt: a.claudeUsage?.at, usageStale: a.claudeUsage?.stale, now })
    return { ...a, provider: 'claude' as const, paused: paused.has(a.id), status: seen.status, ...(seen.signIn ? { signIn: seen.signIn } : {}) }
  })
}
// The prompts and hooks read the bundle through bundleSource.ts (no import of this module from orchestrator.ts).
setBundleSource(claudeReadings)
// Finished claims leave the ledger once they can no longer matter (shared/claudePlacement.ts trimFinishedClaims),
// looked at most every TRIM_EVERY_MS; the first look after an update trims what earlier versions kept for ever.
const TRIM_EVERY_MS = 10 * 60_000
let trimmedAt = 0
function trimLedger(state: { reservations: ClaudeReservation[] }, now = Date.now()): void {
  if (now - trimmedAt < TRIM_EVERY_MS) return
  trimmedAt = now
  const openRuns = new Set<string>()
  for (const p of getState().projects) for (const r of getActivity(p.id).runs) if (!r.endedAt) openRuns.add(r.id)
  const kept = trimFinishedClaims(state.reservations, now, openRuns)
  if (kept.length === state.reservations.length) return
  const removed = state.reservations.length - kept.length
  updateState(s => { if (s.claudePlacement) s.claudePlacement = { ...s.claudePlacement, reservations: kept } })
  console.log(`[claude placement] ${removed} finished claim${removed === 1 ? '' : 's'} no longer needed left the ledger (${kept.length} kept)`)
}
// Each project's live runs (its own-session workers and its chat's live agent tasks), asked once per project per
// look instead of once per claim or thread (21 Nov 2026, scripts/load-stall-check.mjs: 0.6-0.9 s placement stalls inside
// liveAgentTasks and ownSessionWorkers, asked for every one of thousands of runs).
function liveRunsOf(): (project: string) => ReadonlySet<string> {
  const seen = new Map<string, Set<string>>()
  return (project) => {
    let s = seen.get(project)
    if (!s) seen.set(project, (s = new Set([...ownSessionWorkers(project), ...chat.liveAgentTasks(project)])))
    return s
  }
}
function book(): ClaudePlacementBook {
  let state = getState().claudePlacement ?? emptyClaudePlacement()
  if (state.version !== 1 || !Array.isArray(state.reservations) || !state.refused) throw Error('The saved Claude dispatch ledger is unavailable')
  trimLedger(state)
  state = getState().claudePlacement ?? state
  const b = new ClaudePlacementBook(structuredClone(state)), live = new Set(activeClaims), liveIn = liveRunsOf()
  for (const r of b.state.reservations) {
    if (r.run && liveIn(r.project).has(r.run)) live.add(r.id)
    if (r.id.startsWith('observed-chat:') && chat.chatStatus(r.project).busy) live.add(r.id)
  }
  if (b.restore(live, Date.now())) save(b)
  return b
}
function save(b: ClaudePlacementBook): void { updateState(s => { s.claudePlacement = b.state }) }
// Returns true when a claim was settled or finished (saved by the caller, and held work looks again).
function reconcile(b: ClaudePlacementBook, accounts: AccountReading[]): boolean {
  const before = new Set(b.state.reservations.map(r => r.id))
  const counted = b.state.reservations.filter(r => r.state !== 'finished').length
  const terminal = new Set<string>()
  const runs = new Map<string, AgentRun>(), liveRuns = new Set<string>()
  for (const p of getState().projects) {
    // The project's live runs asked once, not once per thread (as liveRunsOf, kept here: tests run reconcile alone).
    const liveHere = new Set([...ownSessionWorkers(p.id), ...chat.liveAgentTasks(p.id)])
    for (const r of getActivity(p.id).runs) {
    const live = liveHere.has(r.id)
    runs.set(r.id, r)
    if (live) liveRuns.add(r.id)
    if (r.endedAt || r.paused) {
      if (r.endedAt && !live && !b.state.reservations.some(x => x.run === r.id && x.at > r.endedAt!)) terminal.add(r.id)
      continue
    }
    if (r.codexThreadId || r.modelProvider || !accounts.some(a => a.id === (r.account || accountOf(p)))) continue
    if ((live || !r.workerSessionId && chat.chatStatus(p.id).connected && r.startedAt >= placementStartedAt) && !b.state.reservations.some(x => x.run === r.id)) b.state.reservations.push({
      id: `observed:${r.id}`, run: r.id, project: p.id, owner: placementOwner(p), model: r.model || 'claude-opus-5-5',
      current: r.account || accountOf(p), on: r.account || accountOf(p), estimate: 5, at: r.startedAt, automatic: true, state: 'active'
    })
    }
  }
  for (const p of getState().projects) if (!p.chatAccount && !p.chatProvider && chat.chatStatus(p.id).busy
    && !b.state.reservations.some(r => r.project === p.id && (r.id.startsWith('chat:') || r.id.startsWith('observed-chat:')) && r.state === 'active')) b.state.reservations.push({
      id: `observed-chat:${p.id}`, project: p.id, owner: placementOwner(p), model: chat.chatModel(p.id) || p.chatModel || 'claude-opus-5-5',
      current: accountOf(p), on: accountOf(p), estimate: 2, at: Date.now(), automatic: true, state: 'active'
    })
  b.reconcile(accounts, terminal, Date.now())
  // Work that stopped without saying so (a job paused by you or by the usage pause, an archived or
  // replaced thread, an observed chat turn that's over) no longer holds a live claim: it counts once
  // more until a newer reading shows it, never as running work for ever.
  const settled = b.settleIdle(r => {
    if (r.id.startsWith('observed-chat:')) return chat.chatStatus(r.project).busy
    if (!r.run) return undefined
    if (liveRuns.has(r.run)) return true
    const run = runs.get(r.run)
    if (!run) return r.state === 'active' ? false : undefined // its thread is gone
    if (run.paused || run.archived || run.editReplaced) return false
    return run.endedAt && r.at <= run.endedAt ? false : undefined
  }, Date.now())
  for (const id of settled) activeClaims.delete(id)
  for (const r of b.state.reservations) if (!before.has(r.id) && r.state === 'active') activeClaims.add(r.id)
  return settled.length > 0 || b.state.reservations.filter(r => r.state !== 'finished').length < counted
}
export async function refreshClaudePlacement(): Promise<void> {
  // The existing usage gate coalesces concurrent requests and enforces its budget; it re-reads an
  // expired login as soon as it is renewed. All accounts at once, each bounded, so none can hang it.
  // Usage is re-read only when the panel's reading is getting too old (placementUsage), never on every
  // start: forcing a read per job start drew "too many requests" from Anthropic. An account whose sign-in
  // check hasn't answered but whose recent usage reading proves its login (claudeReadings) counts too.
  const usable = new Set(claudeReadings().filter(a => a.status === 'signed-in').map(a => a.id))
  await Promise.all(accountCandidates().filter(a => a.status === 'signed-in' || usable.has(a.id)).map(async a => {
    let timer: ReturnType<typeof setTimeout> | undefined
    // A slow usage endpoint must not consume the model-list check's entire time budget. The model list
    // runs Claude Code on the account, which also renews a login only past its expiry on disk.
    const check = Promise.all([
      placementUsage(a.id).catch(() => null),
      !accountSignIn(a.id)?.confirmed ? refreshPlacementModels(a.id) : Promise.resolve()
    ])
    try { await Promise.race([check, new Promise(resolve => { timer = setTimeout(resolve, PLACEMENT_CHECK_MS); timer.unref?.() })]) }
    finally { clearTimeout(timer) }
  }))
}
const PLACEMENT_CHECK_MS = 15_000
const modelRefreshes = new Map<string, Promise<void>>()
const refreshListeners = new Set<() => void>()
export function onClaudePlacementRefresh(listener: () => void): void { refreshListeners.add(listener) }
const MODEL_FRESH_MS = 5 * 60_000
function refreshPlacementModels(account: string): Promise<void> {
  const known = getState().claudePlacementModels?.[account]
  if (known && !known.failed && Date.now() - known.at < MODEL_FRESH_MS) return Promise.resolve()
  if (known?.failed && Date.now() - known.at < 60_000) return Promise.resolve()
  const active = modelRefreshes.get(account)
  if (active) return active
  const refresh = askSupportedModelRows(account).then(rows => {
    const models = normalizeCatalog(rows).map(m => m.id)
    updateState(s => { (s.claudePlacementModels ??= {})[account] = { at: Date.now(), models, failed: !models.length } })
  }).catch(() => {
    updateState(s => { (s.claudePlacementModels ??= {})[account] = { at: Date.now(), models: [], failed: true } })
  }).finally(() => {
    modelRefreshes.delete(account)
    // The bounded placement wait may already have returned. Wake queued work when the late
    // result arrives; it must not depend on another message or usage event to try Claude again.
    setTimeout(() => { for (const listener of refreshListeners) listener() }, 0).unref?.()
  })
  modelRefreshes.set(account, refresh)
  return refresh
}
function modelAvailable(account: string, model: string, userModel: boolean): ClaudeModelAvailability {
  const known = getState().claudePlacementModels?.[account]
  if (!modelAllowed(model, userModel)) return false
  if (!known || known.failed || known.at > Date.now() || Date.now() - known.at >= MODEL_FRESH_MS) return 'checking'
  return known.models.includes(model)
}
export function placementJob(p: Project, id: string, model: string, estimate: number, account?: string): ClaudeJob {
  const pause = autoPauseOf(getState().settings)
  // A project on a Claude API-key account is there only by the owner's own move (accounts.ts switchProjectAccount
  // refuses anything else): that is his choice, so its work stays there until Claude itself refuses it.
  const onKey = !account && isClaudeKeyAccount(accountOf(p))
  return { id, project: p.id, owner: placementOwner(p), model, estimate, current: accountOf(p), account: account || (onKey ? accountOf(p) : p.accountPin), ...(onKey ? { ownerChoice: true } : {}),
    continuing: id.startsWith('chat:') && !!p.sessionId,
    automatic: accountModeOf(getState().settings) === 'automatic', pauseAt: pause.enabled ? pause.percent : 100 }
}
// The Fable→Opus extra-high fallback (shared/modelFallback.ts), here for every start path's use.
export { claudeFallbackFor, effectiveClaudeModel, fableOutEverywhere, runFallbackFor } from './modelFallbackNow'
// "Continue until usage runs out" (the owner's click on the bundle card, bundleFallback.ts): for a short
// while the project's starts count only real usage, not other work's reserved room. Never set otherwise.
// Answered for him while he was away (away.ts), it stays this project's for 20 minutes; his own click turns on the
// Evani-wide policy below (bundleRunOutActive), for every project until the bundle's next weekly reset.
const REAL_ROOM_MS = 20 * 60_000
const realRoomGrants = new Map<string, number>()
export function allowRealRoom(project: string): void { realRoomGrants.set(project, Date.now() + REAL_ROOM_MS) }
const realRoomOnly = (project: string) => (realRoomGrants.get(project) ?? 0) > Date.now() || bundleRunOutActive()
// "Continue until usage runs out (all jobs)" (shared/bundleRunOut.ts): on for every project and job on the Claude bundle
// until it ends by itself (dropped from the settings then) or he turns it off.
export function bundleRunOutActive(now = Date.now()): boolean {
  const p = getState().settings.bundleRunOut
  if (!p) return false
  if (bundleRunOutOn(p, now)) return true
  updateState(s => { delete s.settings.bundleRunOut })
  console.log('[claude placement] "Continue until usage runs out (all jobs)" ended: the bundle\'s weekly usage reset')
  return false
}
// His own click on the card: on from now until the bundle's next weekly reset. Returns when it ends.
export function startBundleRunOut(now = Date.now()): number {
  const until = bundleRunOutEnds(claudeReadings(), now)
  updateState(s => { s.settings.bundleRunOut = { since: now, until } })
  return until
}
// A job whose brief names a remote MCP server (job.mcpNeed, TOOL-37): first only the accounts where it is known
// signed in, then any account where it isn't marked "needs sign-in". Signed in nowhere: nothing starts (a session
// there couldn't use it); the owner gets the sign-in card instead (once per server for a while: mcpSignIn.ts).
// Only a worker's start raises it, never the chat's own checks.
// The accounts signed in to it with no room: see TOOL-37 (Holy Hell, 2026-11-20). It starts on an account with room, the
// owner is told in one line, and a real start (reserve) raises the sign-in card for that account (mcpRoomFallback).
// quiet: a check only (the held-start room check): no card.
export function placeClaude(job: ClaudeJob, reserve = false, userModel = false, quiet = false): ClaudePlacement {
  const avoid = job.mcpNeed?.length ? mcpAvoidFor(job.project, job.mcpNeed) : null
  if (!avoid) return placeClaudeNow(job, reserve, userModel)
  if (avoid.allNeed.length && !job.ownerChoice) {
    if (!quiet && (reserve || job.worker)) for (const server of avoid.allNeed) raiseMcpSignIn(job.project, server, { asker: 'A worker’s start' })
    return { hold: mcpSignInHold(avoid.allNeed) }
  }
  if (avoid.strict.length > avoid.loose.length) {
    const first = placeClaudeNow({ ...job, mcpAvoid: avoid.strict }, reserve, userModel)
    if (!('hold' in first) || first.duplicate) return first
  }
  const limited = placeClaudeNow({ ...job, mcpAvoid: avoid.loose }, reserve, userModel)
  const placed = mcpRoomFallback(limited, () => placeClaudeNow(job, reserve, userModel), account => missingOn(job.project, job.mcpNeed ?? [], account, avoid), labelOfAccount)
  if (placed === limited || !('account' in placed)) return placed
  console.log(`[claude placement] ${job.id}: the accounts signed in to ${(job.mcpNeed ?? []).join(', ')} have no room; placed on ${placed.account}`)
  if (reserve && !quiet) for (const server of placed.mcpMissing ?? []) raiseMcpSignIn(job.project, server, { accounts: [placed.account], asker: 'A worker’s start' })
  return placed
}
const labelOfAccount = (id: string): string => claudeReadings().find(a => a.id === id)?.label || id
// The servers of `need` not known signed in on `account` (the strict list keeps it off every account not signed in).
function missingOn(project: string, need: readonly string[], account: string, all: McpAvoid): string[] {
  if (!all.strict.includes(account) && !all.loose.includes(account)) return []
  return need.filter(server => {
    const one = mcpAvoidFor(project, [server])
    return !!one && (one.strict.includes(account) || one.loose.includes(account))
  })
}
function placeClaudeNow(job: ClaudeJob, reserve = false, userModel = false): ClaudePlacement {
  const b = book(), readings = claudeReadings()
  const p = getState().projects.find(p => p.id === job.project)
  job = { ...job, automatic: accountModeOf(getState().settings) === 'automatic', account: job.account || p?.accountPin }
  if (realRoomOnly(job.project)) job.ignoreReserved = true
  const pause = autoPauseOf(getState().settings)
  job.pauseAt = pause.enabled ? pause.percent : 100
  const released = reconcile(b, readings)
  const allowed = (id: string, model: string) => modelAvailable(id, model, userModel)
  // An estimate never holds work: it starts on real room (shared/claudePlacement.ts admit).
  const choice = b.admit(job, readings, Date.now(), allowed, reserve)
  if (reserve || released) save(b)
  if (released) claudeRoomChanged('release')
  // A real start whose estimate runs out the whole bundle's week: the owner is asked once whether to move,
  // while the work carries on here (never on a 5-hour estimate). Checks (reserve false) never ask.
  if (reserve && 'account' in choice && choice.projected === 'week')
    void import('./bundleFallback').then(m => m.offerBundleFallback(job.project, `${BUNDLE_HOLD_PREFIX} will have weekly room left at this rate: with the work queued and running, the estimate passes the ${job.pauseAt}% safe pause on every account's week. Work keeps running on real usage until it actually runs out.`, 'projected')).catch(() => {})
  return choice
}
// What automatic worker routing needs to ask the same "may this account take it" question placement asks
// (shared/claudeAccountFit.ts): the owner's safe pause, what reserved and running work holds on each
// limit, recent limit refusals and the model check. The ledger is read, never changed here.
export function claudeFitContext(userModel = false): { pauseAt: number } & Omit<FitContext, 'now'> {
  const pause = autoPauseOf(getState().settings)
  // Under "Continue until usage runs out (all jobs)" routing counts only real usage too, as placement does.
  const { held, refused, allowed } = book().fitContext({ id: `route-check:${randomUUID()}`, ignoreReserved: bundleRunOutActive() }, Date.now(), (id, model) => modelAvailable(id, model, userModel))
  return { pauseAt: pause.enabled ? pause.percent : 100, held, refused, allowed }
}
// Does the whole bundle's weekly limit run out for this project's next job (shared/claudePlacement.ts
// weekRunsOut)? `projected`: counting the room queued and running work is expected to use. The rescue
// card asks only then (bundleFallback.ts); a full 5-hour window waits quietly for its reset.
export function claudeWeekRunsOut(p: Project, projected: boolean): boolean {
  const b = book(), readings = claudeReadings()
  const job = placementJob(p, `week-check:${randomUUID()}`, effectiveClaudeModel(p.chatModel || 'claude-opus-5-5'), 2)
  return b.weekRunsOut(job, readings, Date.now(), (id, model) => modelAvailable(id, model, !!p.chatModelUserSelected), projected)
}
// The "Pause other work to make room" plan for a held start (bundleFallback.ts): the same ledger and
// readings as placeClaude. canPause: claims of running work the owner could pause (jobPause.ts).
export function claudeRoomPlan(job: ClaudeJob, canPause: (r: ClaudeReservation) => boolean, userModel = false): MakeRoomPlan | undefined {
  const b = book(), readings = claudeReadings()
  const pause = autoPauseOf(getState().settings)
  if (reconcile(b, readings)) { save(b); claudeRoomChanged('release') }
  return b.roomPlan({ ...job, pauseAt: pause.enabled ? pause.percent : 100 }, readings, Date.now(), canPause, (id, model) => modelAvailable(id, model, userModel))
}
export function placementStarted(id: string, run?: string): void {
  const b = book(); b.started(id, run); activeClaims.add(id); save(b)
  const project = b.state.reservations.find(r => r.id === id)?.project
  if (project) void import('./bundleFallback').then(m => m.bundleRecovered(project, id)).catch(() => {})
  void import('./askUserControl').then(({ settleAttention }) => settleAttention(r => r.key === `claude-placement:${id}` && r.state === 'pending', 'An eligible Claude account is available; the saved task is continuing.')).catch(() => {})
}
export function placementEnded(id: string, unused = false, safe?: boolean): void { const b = book(); b.release(id, Date.now(), unused, safe); save(b); activeClaims.delete(id); claudeRoomChanged('release') }
export function claudeContinuationBlocked(run: string): boolean {
  return book().state.reservations.some(r => r.run === run && (r.unconfirmed || r.state === 'active' || r.state === 'uncertain'))
}
// Which kind of hold claudeContinuationBlocked is (shared/claudePlacement.ts continuationHoldOf).
export const claudeContinuationState = (run: string): 'closing' | 'unconfirmed' | null => continuationHoldOf(book().state.reservations, run)
// The owner's own Try again: rows a crashed or restarted app left unconfirmed for this run are settled,
// so the saved conversation may continue (it inspects its checkpoint; completed steps are not repeated).
export function confirmClaudeContinuation(run: string): void {
  if (!run) return
  const b = book()
  let changed = false
  for (const r of b.state.reservations) if (r.run === run && (r.unconfirmed || r.state === 'uncertain')) {
    r.state = 'settled'; r.unconfirmed = false; changed = true
  }
  if (changed) save(b)
}
// A paused worker's carry-on (jobPause.ts resumeOwn; shared/claudePlacement.ts pausedEndStep): once the caller has
// seen that no process of it runs anywhere, its leftover claims are released so its saved conversation may continue.
export function releasePausedClaudeEnd(run: string): boolean {
  if (!run) return false
  const b = book()
  const settled = b.releaseRun(run, Date.now())
  if (!settled.length) return false
  for (const id of settled) activeClaims.delete(id)
  save(b)
  claudeRoomChanged('release')
  return true
}
// A refusal for one model's own limit (Fable's weekly share) is not the account's: the reading already holds
// that model's limit at 100% (usage.ts noteRateLimitEvent), so other models still start there.
export function placementRefused(account: string, until?: number): void {
  if (lastModelRefusal(account)) return
  const b = book(), now = Date.now(), reset = until ?? claudeReadings().find(a => a.id === account)?.limitedUntil
  b.refused(account, now, reset && reset > now ? reset : undefined); save(b)
}
// The per-step check of a running Claude job (workerAccount.ts, threadDirect.ts): a reason to end its
// turn and move, or undefined to carry on. Light enough for every step: no ledger rebuild.
export function runningClaudeMustLeave(job: ClaudeJob): string | undefined {
  const pause = autoPauseOf(getState().settings)
  return claudeMustLeave({ ...job, pauseAt: pause.enabled ? pause.percent : 100 }, claudeReadings(), Date.now(), getState().claudePlacement?.refused)
}
export function placementCheckpoint(id: string): void { const b = book(); b.checkpoint(id); save(b) }
export function placementTurnEnded(project: string): void {
  if (!getState().claudePlacement) return
  const b = book()
  let released = false
  for (const r of b.state.reservations) if (r.project === project && (r.id.startsWith('chat:') || r.id.startsWith('observed-chat:')) && r.state === 'active') { b.release(r.id, Date.now()); released = true }
  save(b)
  if (released) claudeRoomChanged('release')
}
export const newPlacementId = () => `chat:${randomUUID()}`
export function nextClaudePlacement(job: ClaudeJob, userModel = false): ClaudePlacement {
  const b = book(), readings = claudeReadings()
  const p = getState().projects.find(p => p.id === job.project)
  job = { ...job, automatic: accountModeOf(getState().settings) === 'automatic', account: job.account || p?.accountPin }
  if (realRoomOnly(job.project)) job.ignoreReserved = true
  const pause = autoPauseOf(getState().settings)
  job.pauseAt = pause.enabled ? pause.percent : 100
  if (reconcile(b, readings)) { save(b); claudeRoomChanged('release') }
  b.checkpoint(job.id)
  // A move inside the bundle keeps off accounts where an MCP server it needs is marked "needs sign-in" (TOOL-37).
  // Signed in nowhere: no account is better, so it moves as before.
  const mcpNeed = job.mcpNeed?.length ? mcpAvoidFor(job.project, job.mcpNeed) : null
  const mcpAvoid = mcpNeed && !mcpNeed.allNeed.length ? mcpNeed.loose : undefined
  const resumeRun = b.state.reservations.find(r => r.id === job.id)?.run
  const allowed = (id: string, model: string) => modelAvailable(id, model, userModel)
  const limited = b.admit({ ...job, ...(mcpAvoid?.length ? { mcpAvoid } : {}), resumeRun }, readings, Date.now(), allowed)
  // The accounts signed in to its servers have no room: it moves inside the bundle all the same, never waits for a reset
  // while another account has room (shared/claudePlacement.ts mcpRoomFallback).
  if (!mcpAvoid?.length) return limited
  return mcpRoomFallback(limited, () => b.admit({ ...job, resumeRun }, readings, Date.now(), allowed), account => (mcpAvoid.includes(account) ? job.mcpNeed ?? [] : []), labelOfAccount)
}
// Leaving the Claude bundle is the owner's call: a plain Yes/No card. No (or no answer) keeps the
// work waiting on Claude; it carries on by itself after the reset.
export const OPENAI_YES = 'Yes, move it to OpenAI'
export const OPENAI_NO = 'No, keep waiting for Claude'
// A start that was really tried and held. A worker launch or an orchestrator's resume after a usage
// pause has no queue of its own, so it is noted: once there's room, its orchestrator is told to carry
// on (bundleFallback.ts recheckBundleFallbacks). Held chat messages are retried by their own queue.
// estimate: the held start's own estimate, for the card's "this job needs" figure (bundleFallback.ts).
// more: the start's key (its worker and task) and model, so it is noted once and told only when its model has room.
// tab: a custom tab's own helper start (workerAccount.ts startTabWorker). It is never noted for the orchestrator: the
// tab gets a busy answer to try again (tabAbilitiesCore.ts, reason 'room'), and its chat notice is said once per
// TAB_HOLD_NOTICE_MS for that helper, however often the tab tries again meanwhile.
const TAB_HOLD_NOTICE_MS = 30 * 60_000
const tabHoldNotices = new Map<string, number>()
export function explainClaudeHold(projectId: string, id: string, reason: string, held?: 'launch' | 'resume', estimate?: number, more?: { key?: string; model?: string; tab?: string; placement?: HeldPlacement }): void {
  if (more?.tab) {
    const k = `${projectId}\n${more.tab}\n${more.key ?? id}`, now = Date.now(), last = tabHoldNotices.get(k)
    for (const [x, at] of tabHoldNotices) if (now - at > TAB_HOLD_NOTICE_MS) tabHoldNotices.delete(x)
    if (last === undefined || now - last > TAB_HOLD_NOTICE_MS) { tabHoldNotices.set(k, now); chat.postNotice(projectId, reason) }
  } else chat.postNotice(projectId, reason)
  // A tab's start comes without `held` (workerAccount.ts heldLaunch): never noted.
  if (held && (reason.startsWith(BUNDLE_HOLD_PREFIX) || reason.startsWith(BUNDLE_CHECK_PREFIX)))
    void import('./bundleFallback').then(m => m.noteHeldStart(projectId, id, held, estimate, { ...(more?.key ? { key: more.key } : {}), ...(more?.model ? { model: more.model } : {}), ...(more?.placement ? { placement: more.placement } : {}) })).catch(() => {})
  if (!reason.startsWith(BUNDLE_HOLD_PREFIX)) return
  void import('./bundleFallback').then(m => m.offerBundleFallback(projectId, reason)).catch(() => {})
}

// ---- Room coming back ----
// Held work and the "May Evani use another?" card look again whenever the bundle's room can have
// changed: a fresh usage reading, a claim given back (work ended, paused, archived or replaced) and the
// next known reset (one local timer: no polling and no tokens; the usage read a reset may need goes
// through the usage gate's budget as always), and an account's sign-in check answering (accounts.ts:
// work held while it was still being checked goes on). Several events in a row make one check.
type RoomWhy = 'usage' | 'release' | 'reset' | 'sign-in'
const ROOM_SETTLE_MS = 2_000
const WAKE_GRACE_MS = 60_000 // after a reset, so the usage endpoint shows it
const WAKE_MAX_MS = 6 * 3600_000
let roomTimer: ReturnType<typeof setTimeout> | undefined
let wakeTimer: ReturnType<typeof setTimeout> | undefined
let roomWhy = new Set<RoomWhy>()
export function claudeRoomChanged(why: RoomWhy): void {
  if (isSideBySide()) return
  roomWhy.add(why)
  if (roomTimer) return
  roomTimer = setTimeout(() => { roomTimer = undefined; void roomCheck() }, ROOM_SETTLE_MS)
  roomTimer.unref?.()
}
async function roomCheck(): Promise<void> {
  const why = roomWhy
  roomWhy = new Set()
  try {
    if (why.has('reset')) await refreshClaudePlacement()
    // A fresh reading already wakes held messages and saved workers (accountAuto.ts, workerResume.ts);
    // a release, a reset or a sign-in check answering comes without one, so they are woken here.
    if (why.has('release') || why.has('reset') || why.has('sign-in')) {
      for (const listener of refreshListeners) listener()
      void import('./workerResume').then(m => m.workersUsageChanged()).catch(() => {})
    }
    await import('./bundleFallback').then(m => m.recheckBundleFallbacks())
  } catch (e) {
    console.warn(`[placement] room check: ${(e as Error).message}`)
  } finally { armWake() }
}
function armWake(): void {
  if (wakeTimer) clearTimeout(wakeTimer)
  wakeTimer = undefined
  let at: number | undefined
  try { at = nextClaudeWake(claudeReadings(), getState().claudePlacement?.refused ?? {}, Date.now()) } catch { at = undefined }
  // No reset known ahead (the last reading is old, or a read was refused) while something still waits
  // for room: look once more when a reading is due again, not before.
  const waiting = (getState().claudeDispatches ?? []).some(r => r.state === 'pending') || !!getState().bundleFallbacks?.length
    || !!getState().bundleHeldStarts?.length || !!getState().bundleRoomPauses?.length
  if (at === undefined && waiting) at = Date.now() + CLAUDE_PLACEMENT_REREAD_MS - WAKE_GRACE_MS
  if (at === undefined) return
  wakeTimer = setTimeout(() => { wakeTimer = undefined; claudeRoomChanged('reset') }, Math.min(WAKE_MAX_MS, Math.max(5_000, at - Date.now() + WAKE_GRACE_MS)))
  wakeTimer.unref?.()
}
// When a tab whose helper start was held for room should try again (its busy answer's retryAfterMs): the next known
// reset or refusal's end, a minute after, between 1 and 30 minutes; 2 minutes when none is known.
export function claudeHoldRetryMs(now = Date.now()): number {
  let at: number | undefined
  try { at = nextClaudeWake(claudeReadings(), getState().claudePlacement?.refused ?? {}, now) } catch { at = undefined }
  return at === undefined ? 120_000 : Math.min(30 * 60_000, Math.max(60_000, at - now + WAKE_GRACE_MS))
}
// A usage reset (a 5-hour or weekly window rolled over, or a reset credit used) clears every open
// "May Evani use another?" card by itself, and held or paused work looks again (bundleFallback.ts).
const lastLimits = new Map<string, UsageLimit[]>()
onUsage((limits, _at, _share, _source, account) => {
  const id = account ?? DEFAULT_ACCOUNT
  const before = lastLimits.get(id)
  if (Array.isArray(limits) && limits.length) lastLimits.set(id, limits.map(l => ({ ...l })))
  if (claudeResetSeen(before, limits, Date.now()) && !isSideBySide()) {
    void import('./bundleFallback').then(m => m.usageResetSeen()).catch(() => {})
    claudeRoomChanged('reset')
    return
  }
  claudeRoomChanged('usage')
}, { allAccounts: true })
// An account's sign-in check answered with a different state (the first one after start-up, say).
onAccountStatus(() => claudeRoomChanged('sign-in'))
// Once after start-up: cards left from before (a paused project's, say) are looked at, and the timer is set.
if (!isSideBySide()) setTimeout(() => claudeRoomChanged('release'), 60_000).unref?.()
// The owner said Yes on that card: the orchestrator chat moves to a usable OpenAI account; a worker's
// job is told to the orchestrator by the card answer itself (it relaunches the work on OpenAI).
export async function openAiAllowed(projectId: string, key: string): Promise<void> {
  if (!key.startsWith('claude-placement:chat:') && !key.startsWith('claude-placement:usage:')) return
  const { listProviderAccounts } = await import('./providerAccounts')
  const { openAiUnusable } = await import('../shared/projectAccounts')
  const target = listProviderAccounts().find(a => a.provider === 'openai' && !openAiUnusable(a))
  if (!target) { chat.postNotice(projectId, 'You allowed OpenAI, but no usable OpenAI account is connected. The work keeps waiting for Claude.'); return }
  const { setProjectChatAccount } = await import('./codexChatControl')
  await setProjectChatAccount(projectId, target.id)
    .then(() => chat.postNotice(projectId, `This chat now runs on ${target.label || 'your OpenAI account'}, as you allowed.`))
    .catch(e => chat.postNotice(projectId, `Moving this chat to OpenAI did not work (${(e as Error).message}). It keeps waiting for Claude.`))
}

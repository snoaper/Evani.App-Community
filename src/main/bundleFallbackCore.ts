import { MOVED_TO_OPUS } from '../shared/modelFallback'
import { BUNDLE_RUN_OUT_BUTTON, BUNDLE_RUN_OUT_DESCRIPTION, BUNDLE_RUN_OUT_LABEL, BUNDLE_RUN_OUT_SETTLED } from '../shared/bundleRunOut'
export interface BundleTarget {
  provider: 'claude' | 'openai' | 'cloud'
  account: string
  label: string
  model?: string
}
export interface BundleFallbackRecord {
  id: string
  project: string
  owner: string
  targets: BundleTarget[]
  // 'choosing': the owner picked "Pause other work to make room" and the list of jobs is open.
  state: 'pending' | 'approved' | 'applying' | 'applied' | 'declined' | 'cancelled' | 'choosing'
  choice?: string
  error?: string
  // The owner's own ways to go on inside the Claude bundle, offered when they apply (BUNDLE_EXTRAS).
  extras?: BundleExtra[]
  // The running jobs listed on the "which work should pause" card, in its order.
  pausable?: PausableJob[]
  // Why it was asked: 'start' = work tried to start and was held; 'interrupted' = running work was
  // paused at the bundle's limit (usage pause); 'projected' = work started on real usage, but with the
  // work queued and running the whole bundle's week is set to run out (nothing waits for this answer).
  // Absent on cards from before: treated as 'start'.
  cause?: 'start' | 'interrupted' | 'projected'
}
// What the card's project is doing now (bundleFallback.ts facts).
export interface FallbackFacts {
  room: boolean // its own bundle has room for it now
  waiting: boolean // something of it is really trying to start: a held message, a held worker launch or resume, running work
  paused: boolean // paused by you, by Evani.App or by the usage pause (it isn't trying to start)
  interrupted: boolean // the usage pause still holds work of it that was running when it paused
  // The whole bundle's weekly limit has run out (weekOut) or is set to with the work queued and running
  // (weekProjected). Unknown (absent): not used. The card is only ever about the week, never the 5 hours.
  weekOut?: boolean
  weekProjected?: boolean
  // Only Fable's own weekly allowance is out on every account (shared/modelFallback.ts): its work moved to Opus
  // extra-high, so a card closing because the general week has room says that instead of the plain note.
  modelMoved?: boolean
}
// The owner's rule (2026-10-25): asked to move only when the weekly limit runs out, never the 5-hour one.
export const NO_LONGER_WEEK = 'Your bundle’s weekly usage has room for this work, so nothing needs to move. Work carries on by itself (a full 5-hour window just waits for its reset).'
export { MOVED_TO_OPUS }
export const USAGE_RESET = 'A usage limit has reset, so this question is no longer needed. Work carries on by itself where there is room.'
// Is the whole bundle's week out (or, for a 'projected' card, set to run out)? Unknown: undefined.
export const weekOutFor = (cause: BundleFallbackRecord['cause'], f: Pick<FallbackFacts, 'weekOut' | 'weekProjected'>): boolean | undefined =>
  cause === 'projected' ? f.weekProjected : f.weekOut
// Two more answers on the card, only ever acted on for the owner's own click (never "I'm away"):
// pause chosen running jobs to free room, or start counting only real usage (the safe pause still applies).
export type BundleExtra = 'pause' | 'continue'
export const PAUSE_OTHERS = 'Pause other work to make room'
// The owner's own click on it turns on the Evani-wide policy (shared/bundleRunOut.ts, the owner 2026-11-29), so it says
// "all jobs". A card raised before the rewording still answers with the old label.
export const CONTINUE_ANYWAY = BUNDLE_RUN_OUT_LABEL
export const CONTINUE_ANYWAY_BEFORE = 'Continue until usage runs out'
export const isContinueAnyway = (label: string): boolean => label === CONTINUE_ANYWAY || label === CONTINUE_ANYWAY_BEFORE
// button: the send button's own words when it is picked (none: worded from the label, decisionAction.ts choiceButton).
export const BUNDLE_EXTRAS: Record<BundleExtra, { label: string; description: string; button?: string }> = {
  pause: { label: PAUSE_OTHERS, description: 'Choose which running jobs pause at a safe point to free room. They keep their progress and carry on by themselves when there is room again.' },
  continue: { label: CONTINUE_ANYWAY, description: BUNDLE_RUN_OUT_DESCRIPTION, button: BUNDLE_RUN_OUT_BUTTON }
}
export interface PausableJob { project: string; run: string; label: string; holds: number; estimate: number; model: string }
export const PICK_SUFFIX = ':pause' // the "which work should pause" card: BUNDLE_FALLBACK_KEY + record id + this
export const NO_LONGER_ROOM = 'The original bundle has room; work continues there.'
export const NO_LONGER_PAUSED = 'This project is paused, so it is not waiting for room now. If it starts again and there is still no room, you will be asked then.'
export const NO_LONGER_IDLE = 'Nothing in this project is waiting to start any more. If something tries to start and there is still no room, you will be asked then.'
export const NOTHING_TO_PAUSE = 'Nothing running could be paused to make room just now, so nothing was paused. If work still can’t start, you will be asked again.'
// Whether an open card is still needed, or the plain reason it no longer is. A card stays only while
// its project really waits for room: work held at a start, or running work the usage pause stopped.
// A 'projected' card never needs anything to wait: it stays while the bundle's week is still set to run out.
export function fallbackNoLongerNeeded(r: Pick<BundleFallbackRecord, 'cause'>, f: FallbackFacts): string | null {
  if (weekOutFor(r.cause, f) === false) return f.modelMoved ? MOVED_TO_OPUS : NO_LONGER_WEEK
  if (r.cause === 'projected') return null
  if (f.room) return NO_LONGER_ROOM
  if ((r.cause ?? 'start') === 'interrupted') return f.interrupted ? null : f.waiting ? null : NO_LONGER_IDLE
  if (f.paused) return NO_LONGER_PAUSED
  return f.waiting ? null : NO_LONGER_IDLE
}
// ---- Starts held with no queue of their own (claudePlacement.ts explainClaudeHold) ----
// A worker launch refused for room, or an orchestrator's resume after a usage pause. Saved with the app's
// state, so a restart or an update doesn't forget them: the start-up room check carries them on
// (bundleFallback.ts recheckBundleFallbacks), as the hold's text promises. Metadata only: no prompt text.
// Only starts the orchestrator made are noted: a custom tab's own helper start that is held goes back to its tab as a
// busy answer to try again (tabAbilitiesCore.ts, reason 'room'), never as a to-do for the orchestrator.
export type HeldKind = 'launch' | 'resume'
// key: which start it is, so one start held several times is one row (heldKeyOf). model: what it needs room for, so
// "room again" is only said once that model has room (bundleFallback.ts heldFits). Both optional: rows saved before
// them still load, and their key is read from their id.
// placement: the facts its placement was held on (heldPlacementOf), so its "room again" check places the same job.
export interface HeldStart { project: string; id: string; kind: HeldKind; at: number; estimate?: number; key?: string; model?: string; placement?: HeldPlacement }
// What the "room again" check needs to ask placement the same question the start asked (Holy Hell, 2026-11-20: "room again"
// was said on a check without the brief's MCP server, and the same start was refused straight away, twice): the MCP servers
// its brief needs, the account it was to start on, and whether that is a brief's line or the owner's own choice.
export interface HeldPlacement { mcpNeed?: string[]; account?: string; named?: boolean; ownerChoice?: boolean }
export function heldPlacementOf(job: HeldPlacement): HeldPlacement | undefined {
  const out: HeldPlacement = { ...(job.mcpNeed?.length ? { mcpNeed: [...job.mcpNeed] } : {}), ...(job.account ? { account: job.account } : {}), ...(job.named ? { named: true } : {}), ...(job.ownerChoice ? { ownerChoice: true } : {}) }
  return Object.keys(out).length ? out : undefined
}
export const HELD_KEEP_MS = 12 * 3600_000
// A start told about once is not told about again for this long, unless a usage reset was seen meanwhile: "room
// again" comes at most once per real change, even when the start is held again straight away.
export const HELD_RETELL_MS = 30 * 60_000
// A worker launch's id is its placement id (workerAccount.ts workerPlacementId: ['worker', project, job, worker,
// task, hash of the brief]). The same worker and task is the same start, whatever its brief's wording this time.
export function heldWorkerOf(id: string): { worker: string; task: string } | undefined {
  try {
    const v = JSON.parse(id)
    return Array.isArray(v) && v[0] === 'worker' && typeof v[3] === 'string' && typeof v[4] === 'string' ? { worker: v[3], task: v[4] } : undefined
  } catch { return undefined }
}
export const heldLaunchKey = (worker: string, task: string): string => `launch|${worker}|${task.replace(/\s+/g, ' ').trim()}`
export function heldKeyOf(h: Pick<HeldStart, 'id' | 'kind' | 'key'>): string {
  if (h.key) return h.key
  const w = h.kind === 'launch' ? heldWorkerOf(h.id) : undefined
  return w ? heldLaunchKey(w.worker, w.task) : `${h.kind}|${h.id}`
}
// One row per start: the newest of each key (rows saved before keys existed can hold several copies).
function onePerKey(rows: HeldStart[]): HeldStart[] {
  const out = new Map<string, HeldStart>()
  for (const h of rows) {
    const k = `${h.project}\n${heldKeyOf(h)}`, was = out.get(k)
    if (!was || h.at >= was.at) out.set(k, h)
  }
  return [...out.values()]
}
export function createHeldStarts(d: { load(): HeldStart[]; save(rows: HeldStart[]): void; now(): number }) {
  const live = () => d.load().filter(h => d.now() - h.at <= HELD_KEEP_MS)
  const write = (rows: HeldStart[]) => { if (rows.length !== d.load().length) d.save(rows) }
  // When each start was last told about (project + key). A usage reset clears it (resetSeen).
  const told = new Map<string, number>()
  const tag = (h: HeldStart) => `${h.project}\n${heldKeyOf(h)}`
  const recentlyTold = (h: HeldStart) => { const at = told.get(tag(h)); return at !== undefined && d.now() - at < HELD_RETELL_MS }
  return {
    note(project: string, id: string, kind: HeldKind, estimate?: number, more: { key?: string; model?: string; placement?: HeldPlacement } = {}): void {
      const row: HeldStart = { project, id, kind, at: d.now(), ...(Number.isFinite(estimate) ? { estimate } : {}), ...(more.key ? { key: more.key } : {}), ...(more.model ? { model: more.model } : {}), ...(more.placement ? { placement: more.placement } : {}) }
      const key = heldKeyOf(row)
      d.save([...live().filter(h => !(h.project === project && (h.id === id || heldKeyOf(h) === key))), row])
    },
    of: (project: string): HeldStart[] => onePerKey(live().filter(h => h.project === project)),
    projects: (): string[] => [...new Set(live().map(h => h.project))],
    // Started after all (or no longer wanted): forget these, and any expired ones.
    drop(project: string, which: (h: HeldStart) => boolean): void { write(live().filter(h => !(h.project === project && which(h)))) },
    // Carried on: the project's held starts that can go now (fits; all when not given), one per start, removed in the
    // same step so each is told once. One told about in the last HELD_RETELL_MS stays held, unless a reset was seen.
    take(project: string, fits: (h: HeldStart) => boolean = () => true): HeldStart[] {
      const all = live(), go = onePerKey(all.filter(h => h.project === project)).filter(h => !recentlyTold(h) && fits(h))
      if (!go.length) return []
      const gone = new Set(go.map(tag))
      d.save(all.filter(h => !gone.has(tag(h))))
      for (const h of go) told.set(tag(h), d.now())
      return go
    },
    // A usage reset was seen: a real change, so a start told about recently may be told about again.
    resetSeen(): void { told.clear() }
  }
}
// ---- Jobs the owner paused to make room ("Pause other work to make room") ----
// Saved with the app's state. Each carries on by itself (jobPause.ts resume, its progress kept) once the
// job it made room for has started (or half an hour has passed), nothing in that project still waits for
// room, and the bundle has room for it again. Paused or resumed by you meanwhile: it's yours, dropped here.
// One per look, so two that each fit but not together never both start (its start is counted next time).
export interface RoomPause { project: string; run: string; task: string; for: string; at: number; estimate: number; model: string; served?: boolean }
export const ROOM_PAUSE_GRACE_MS = 30 * 60_000
export function roomPausesDue(rows: readonly RoomPause[], d: { now: number; stillPaused(r: RoomPause): boolean; waiting(project: string): boolean; fits(r: RoomPause): boolean }): { resume: RoomPause[]; keep: RoomPause[] } {
  const resume: RoomPause[] = [], keep: RoomPause[] = []
  for (const r of rows) {
    if (!d.stillPaused(r)) continue
    if (!resume.length && (r.served || d.now - r.at > ROOM_PAUSE_GRACE_MS) && !d.waiting(r.for) && d.fits(r)) resume.push(r)
    else keep.push(r)
  }
  return { resume, keep }
}
export const KEEP_BUNDLE = 'Keep paused and wait for my bundle'
export const BUNDLE_FALLBACK_KEY = 'bundle-fallback:'
interface Deps {
  load(): BundleFallbackRecord[]
  save(records: BundleFallbackRecord[]): void
  owner(project: string): string | undefined
  // cause 'projected': the own bundle still has real room, so the other bundles are offered regardless.
  targets(project: string, cause?: BundleFallbackRecord['cause']): Promise<BundleTarget[]>
  safe(project: string): boolean
  move(project: string, target: BundleTarget): Promise<void>
  ask(record: BundleFallbackRecord, reason: string): void
  id(): string
  // What the project is doing now; without it every offer may ask, and no card is settled by recheck.
  facts?(project: string): FallbackFacts
  // An open card's question is closed as no longer needed (it stays in the chat history).
  settle?(record: BundleFallbackRecord, why: string): void
  // Which of the owner's own in-bundle answers apply now (BUNDLE_EXTRAS); none: the card is as before.
  extras?(project: string): Promise<BundleExtra[]>
  // "Pause other work to make room" was picked: list the running jobs on a card of their own (multi);
  // false when there's nothing to pause any more (the card is then closed as no longer needed).
  pauseOthers?(record: BundleFallbackRecord): Promise<boolean>
  // The owner ticked these jobs (places in record.pausable) and sent them: pause them at a safe point.
  pauseChosen?(record: BundleFallbackRecord, jobs: PausableJob[]): Promise<void>
  // "Continue until usage runs out" was picked: start the held work counting only real usage.
  // `away`: answered by "I'm away" (Continue on the same model), not by the owner's own click.
  continueAnyway?(record: BundleFallbackRecord, away?: boolean): Promise<void>
  // "Continue until usage runs out (all jobs)" is on (shared/bundleRunOut.ts): no card is raised for any project.
  policyOn?(): boolean
}

// A provider change is never a side effect of inspecting usage. A saved human answer grants
// that bundle only; availability and the safe checkpoint are rechecked immediately before use.
export function createBundleFallback(d: Deps) {
  const offering = new Set<string>(), applying = new Set<string>()
  // cause 'start': work tried to start and was held. 'interrupted': running work the usage pause stopped.
  // A paused or idle project never gets a card: only one that really waits for room (fallbackNoLongerNeeded).
  async function offer(project: string, reason: string, cause: NonNullable<BundleFallbackRecord['cause']> = 'start'): Promise<void> {
    if (offering.has(project) || d.policyOn?.()) return
    offering.add(project)
    try {
      const owner = d.owner(project)
      if (!owner) return
      const existing = d.load().find(r => r.project === project && r.owner === owner && r.state !== 'cancelled')
      if (existing) { if (existing.state === 'approved') await apply(project); return }
      const facts = d.facts?.(project)
      if (facts && fallbackNoLongerNeeded({ cause }, facts)) return
      const targets = await d.targets(project, cause)
      const extras = (await d.extras?.(project).catch(() => [] as BundleExtra[])) ?? []
      if ((!targets.length && !extras.length) || d.owner(project) !== owner) return
      const record: BundleFallbackRecord = { id: d.id(), project, owner, targets, state: 'pending', cause, ...(extras.length ? { extras } : {}) }
      d.save([...d.load().filter(r => r.project !== project), record])
      d.ask(record, reason)
    } finally { offering.delete(project) }
  }
  // Every open card looked at again (room came back, a reservation was given back, a reset passed):
  // one that is no longer needed is settled and its record dropped, so a later real hold asks anew.
  // An approved move in progress is left alone. Returns the projects whose card was settled.
  function recheck(): string[] {
    if (!d.facts) return []
    const rows = d.load(), done: string[] = []
    for (const r of rows) {
      if (r.state === 'applying' || r.state === 'applied' || offering.has(r.project) || applying.has(r.project)) continue
      const f = d.facts(r.project)
      const why = r.state === 'approved' || r.state === 'cancelled' ? (f.room ? NO_LONGER_ROOM : null) : fallbackNoLongerNeeded(r, f)
      if (!why) continue
      d.settle?.(r, why)
      done.push(r.project)
    }
    if (done.length) d.save(d.load().filter(r => !done.includes(r.project) || r.state === 'applying'))
    return done
  }
  async function apply(project: string): Promise<void> {
    if (applying.has(project)) return
    applying.add(project)
    try {
      const r = d.load().find(r => r.project === project && r.state === 'approved')
      if (!r) return
      if (d.owner(project) !== r.owner) { r.state = 'cancelled'; d.save(d.load()); return }
      if (!d.safe(project)) return
      const allowed = r.targets.find(t => t.label === r.choice)
      const fresh = await d.targets(project, r.cause)
      const target = allowed && fresh.find(t => t.provider === allowed.provider &&
        (t.provider !== 'cloud' || t.account === allowed.account && t.model === allowed.model))
      if (!target || d.owner(project) !== r.owner || !d.safe(project)) return
      r.state = 'applying'; d.save(d.load())
      try { await d.move(project, target); r.state = 'applied'; delete r.error }
      catch (e) { r.state = 'approved'; r.error = (e as Error).message }
      d.save(d.load())
    } finally { applying.delete(project) }
  }
  const drop = (r: BundleFallbackRecord) => d.save(d.load().filter(x => x.id !== r.id))
  // `away`: the answer is "I'm away" going on the same model (away.ts sameModelPlan), only ever
  // CONTINUE_ANYWAY or KEEP_BUNDLE (bundleFallback.ts answerBundleFallback); `human` is then true.
  async function answer(id: string, label: string, human: boolean, away = false): Promise<void> {
    const r = d.load().find(r => r.id === id && r.state === 'pending')
    if (!r || !human) return
    if (away && !isContinueAnyway(label) && label !== KEEP_BUNDLE) return
    if (label === KEEP_BUNDLE) { r.state = 'declined'; d.save(d.load()); return }
    if (label === PAUSE_OTHERS && r.extras?.includes('pause')) {
      r.choice = label; r.state = 'choosing'; d.save(d.load())
      if (!(await d.pauseOthers?.(r))) { drop(r); d.settle?.(r, NOTHING_TO_PAUSE) }
      return
    }
    if (isContinueAnyway(label) && r.extras?.includes('continue')) {
      // Answered for him while away: a one-off for this project (a later real hold asks anew). His own click: the
      // Evani-wide policy (continueAnyway turns it on), so every other card still waiting closes and its work starts.
      drop(r)
      const waiting = away ? [] : d.load().filter(x => x.state === 'pending')
      const gone = new Set(waiting.map(x => x.id))
      if (gone.size) d.save(d.load().filter(x => !gone.has(x.id)))
      await d.continueAnyway?.(r, away)
      for (const x of waiting) d.settle?.(x, BUNDLE_RUN_OUT_SETTLED)
      return
    }
    if (!r.targets.some(t => t.label === label)) return
    r.choice = label; r.state = 'approved'; d.save(d.load())
    await apply(r.project)
  }
  // The "which work should pause" card was answered: the ticked jobs (places in record.pausable) pause.
  // Only for the owner's own answer; nothing ticked pauses nothing. The record is done either way.
  async function picked(id: string, places: readonly number[], human: boolean): Promise<void> {
    const r = d.load().find(r => r.id === id && r.state === 'choosing')
    if (!r || !human) return
    drop(r)
    const jobs = [...new Set(places)].map(i => r.pausable?.[i]).filter((j): j is PausableJob => !!j)
    if (jobs.length) await d.pauseChosen?.(r, jobs)
  }
  // Once the original bundle is usable again, a future exhaustion is a new decision.
  function recovered(project: string): void {
    const rows = d.load(), keep = rows.filter(r => r.project !== project || r.state === 'applying')
    if (keep.length !== rows.length) d.save(keep)
  }
  // A usage reset was seen (a 5-hour or weekly window rolled over, or a reset credit used): every open
  // question is closed by itself (it stays in the chat history with why) and its record dropped, so held
  // and paused work just carries on where there is room, and a later real weekly run-out asks anew.
  // An approved move still in progress is left alone. Returns the projects whose card was closed.
  function reset(): string[] {
    const rows = d.load()
    const open = rows.filter(r => r.state === 'pending' || r.state === 'choosing' || r.state === 'declined' || r.state === 'cancelled')
    if (!open.length) return []
    d.save(rows.filter(r => !open.includes(r)))
    const projects = [...new Set(open.map(r => r.project))]
    for (const r of open) if (r.state === 'pending' || r.state === 'choosing') d.settle?.(r, USAGE_RESET)
    return projects
  }
  return { offer, answer, picked, apply, recovered, recheck, reset }
}

import { randomUUID } from 'node:crypto'
import { getState, updateState, findProject } from './store'
import { accountOf } from './accountDirs'
import { autoPauseOf } from '../shared/shrink'
import { rankAccounts, usedPercent, type AccountReading } from '../shared/accountPolicy'
import { codexAccountReading } from '../shared/providers'
import { codexCapacity } from '../shared/codexUsage'
import { awayContinuedSameModel } from '../shared/away'
import { bundleRunOutNotice, bundleRunOutOn } from '../shared/bundleRunOut'
import { createBundleFallback, createHeldStarts, fallbackNoLongerNeeded, roomPausesDue, BUNDLE_EXTRAS, BUNDLE_FALLBACK_KEY, isContinueAnyway, KEEP_BUNDLE, NO_LONGER_IDLE, NO_LONGER_ROOM, PICK_SUFFIX, USAGE_RESET, type BundleExtra, type BundleTarget, type FallbackFacts, type HeldKind } from './bundleFallbackCore'
import { BUNDLE_CHECK_PREFIX, type ClaudeReservation } from '../shared/claudePlacement'
import { ownSessionWorkers } from './ownSessionWorkers'
import type { AskRequest } from '../shared/askUser'
import type { RaiseInput } from './askUserCore'
import type { BundleFallbackRecord, HeldStart, PausableJob } from './bundleFallbackCore'
import type { Project } from '../shared/types'
import type { MakeRoomPlan } from '../shared/claudePlacement'
import * as chat from './chat'
import { toolGate } from './toolGate'
import { getActivity } from './activity'

const owner = (project: string) => {
  const p = getState().projects.find(p => p.id === project)
  return p && !p.chatProvider ? JSON.stringify([p.id, p.chatAccount ? 'openai' : 'claude', p.chatAccount || accountOf(p)]) : undefined
}
const bounded = async <T>(work: Promise<T>, fallback: T): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try { return await Promise.race([work.catch(() => fallback), new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), 15_000); timer.unref?.() })]) }
  finally { clearTimeout(timer) }
}
// Has the project's own bundle room now? 'checking': usage or a model list is still being checked (not
// exhaustion: no card is raised for it, and an open card isn't settled by it either).
async function sourceRoom(project: string): Promise<boolean | 'checking'> {
  const p = findProject(project), pause = autoPauseOf(getState().settings)
  const threshold = pause.enabled ? pause.percent : 100
  if (p.chatAccount) {
    const a = await import('./providerAccounts')
    const source = a.listProviderAccounts().filter(x => x.provider === 'openai' && x.method === 'subscription' && x.status === 'connected')
    // Credits an OpenAI account holds are room in its own bundle (the owner, 2026-11-14, QQ-07): no card to leave it.
    if (source.some(x => codexCapacity(x.usage, Date.now()).state === 'credits' || codexCapacity(x.usage, Date.now()).state === 'plan' && (usedPercent(codexAccountReading(x, Date.now())) ?? 100) + 3 <= threshold)) return true
    return source.some(x => codexCapacity(x.usage, Date.now()).state === 'unknown') ? 'checking' : false
  }
  const c = await import('./claudePlacement')
  const pick = c.placeClaude(c.placementJob(p, `fallback-source:${randomUUID()}`, (c.effectiveClaudeModel ?? ((m: string) => m))(p.chatModel || 'claude-opus-5-5'), 2), false, !!p.chatModelUserSelected)
  return 'account' in pick ? true : pick.hold.startsWith(BUNDLE_CHECK_PREFIX) ? 'checking' : false
}
async function targets(project: string, cause?: BundleFallbackRecord['cause']): Promise<BundleTarget[]> {
  const p = findProject(project), out: BundleTarget[] = [], pause = autoPauseOf(getState().settings)
  const threshold = pause.enabled ? pause.percent : 100
  // Recheck the source bundle too: approval must not move a conversation unnecessarily if
  // its own bundle recovered while the card was open. Unknown is still a check, not exhaustion.
  // A 'projected' card: the own bundle still has real room (work runs on it); only its week is set to run out.
  if (cause !== 'projected' && await sourceRoom(project) !== false) return []
  if (p.chatAccount) {
    const c = await import('./claudePlacement')
    await c.refreshClaudePlacement()
    const model = (c.effectiveClaudeModel ?? ((m: string) => m))(p.chatModel || 'claude-opus-5-5')
    const choice = c.placeClaude(c.placementJob(p, `fallback:${randomUUID()}`, model, 2), false, !!p.chatModelUserSelected)
    if ('account' in choice) out.push({ provider: 'claude', account: choice.account, label: 'Use the Claude bundle', model })
  } else {
    const a = await import('./providerAccounts')
    const accounts = a.listProviderAccounts().filter(a => a.provider === 'openai' && a.method === 'subscription' && a.status === 'connected')
    await Promise.all(accounts.map(a2 => bounded(a.readCodexUsage(a2.id), undefined)))
    // Moving Claude work onto OpenAI offers only included plan allowance (its option says so), on purpose: this
    // card sends new work to OpenAI, which the owner's credits decision (2026-11-14) didn't cover.
    const readings = a.listProviderAccounts().filter(a2 => accounts.some(x => x.id === a2.id)
      && codexCapacity(a2.usage, Date.now()).state === 'plan').map(a2 => codexAccountReading(a2, Date.now()))
    const best = rankAccounts(readings.filter(a2 => (usedPercent(a2 as AccountReading) ?? 100) < Math.min(95, threshold)), true)[0]
    if (best) out.push({ provider: 'openai', account: best.id, label: 'Use the OpenAI bundle' })
  }
  // No wallet estimate or cached balance authorizes a paid fallback. This only offers a choice;
  // preparation and any spending happen after the owner's exact cloud option is accepted.
  const { getClient } = await import('./evaniPlatform')
  const status = await bounded(getClient().cloudStatus(), null)
  // The owner's optional daily limit on Evani credits (evaniDailyCredits.ts): while reached and on, no cloud offer.
  const { evaniDailyStop, noteEvaniWallet } = await import('./evaniDailyCredits')
  noteEvaniWallet(status)
  if (!evaniDailyStop() && status?.wallet?.state === 'available' && typeof status.wallet.availableCredits === 'number' && Number.isFinite(status.wallet.availableCredits) && status.wallet.availableCredits > 0) {
    const { evaniCloudConnections } = await import('./evaniCloudConnection')
    const connections = evaniCloudConnections()
    const cloud = connections?.views().find(v => !v.chatOnly && v.models.some(m => v.modelModes?.[m] !== 'off'))
    const model = cloud?.models.find(m => cloud.modelModes?.[m] === 'auto')
    if (cloud && model) out.push({ provider: 'cloud', account: cloud.id, model, label: `Use Evani Cloud credits (${cloud.modelLabels?.[model] || model})` })
  }
  return out
}
// ---- Starts that were held with no queue of their own (claudePlacement.ts explainClaudeHold) ----
// A worker launch refused for room, or an orchestrator's resume after a usage pause: once there's room,
// its orchestrator is told once to carry on (the hold's text promises it carries on by itself). Saved
// with the app's state (bundleFallbackCore.ts createHeldStarts): an update or restart in between doesn't
// lose them, and the start-up room check (claudePlacement.ts) carries them on.
const heldStarts = createHeldStarts({
  load: () => getState().bundleHeldStarts ?? [],
  save: rows => updateState(s => { s.bundleHeldStarts = rows }),
  now: Date.now
})
// more: the start's own key (its worker and task) and the model it needs room for (claudePlacement.ts explainClaudeHold).
export function noteHeldStart(project: string, id: string, kind?: HeldKind, estimate?: number, more?: { key?: string; model?: string }): void {
  if (kind) heldStarts.note(project, id, kind, estimate, more)
}
// What the held worker launch was, from its placement id (workerAccount.ts workerPlacementId).
function heldTask(id: string): string | undefined {
  try { const v = JSON.parse(id); return Array.isArray(v) && v[0] === 'worker' ? `${v[4]} (${v[3]})` : undefined } catch { return undefined }
}
// Can this held start go now? Its own model must have room, not just the orchestrator's (a Fable author held for
// Fable's limit while Opus has room stays held, and nobody is told). A resume is the orchestrator's own turn: the
// project's room (recheckBundleFallbacks) already says. Rows saved before `model` existed: their worker's model.
async function heldFits(p: Project, h: HeldStart): Promise<boolean> {
  if (h.kind !== 'launch') return true
  let model = h.model
  let worker: string | undefined
  try { const v = JSON.parse(h.id); if (Array.isArray(v) && v[0] === 'worker') worker = String(v[3]) } catch { /* not a worker id */ }
  if (!model && worker) {
    const w = await import('../shared/workers').catch(() => undefined)
    const def = w?.workerByName?.(worker)
    model = def && w?.workerRunOf ? w.workerRunOf(def).model : undefined
  }
  const c = await import('./claudePlacement')
  // The same job the start was held on (its MCP servers, its account, the owner's choice): "room again" is only said when
  // the start itself will go, never on a looser check that the start then fails (Holy Hell, 2026-11-20). Quiet: no card.
  const held = h.placement ?? {}
  const job = c.placementJob(p, `held-check:${randomUUID()}`, (c.effectiveClaudeModel ?? ((m: string) => m))(model || p.chatModel || 'claude-opus-5-5'), h.estimate ?? 2, held.account)
  return 'account' in c.placeClaude({ ...job, worker: true, ...(held.mcpNeed?.length ? { mcpNeed: held.mcpNeed } : {}), ...(held.named ? { named: true } : {}), ...(held.ownerChoice ? { ownerChoice: true } : {}) }, false, false, true)
}
// A start a custom tab made, saved before tab starts stopped being noted here: its task is a tab helper's in Threads.
// The tab restarts its own helpers, so it is never handed to the orchestrator.
function tabsOwn(project: string, h: HeldStart): boolean {
  let task: string | undefined
  try { const v = JSON.parse(h.id); if (Array.isArray(v) && v[0] === 'worker') task = String(v[4]) } catch { return false }
  const same = (t?: string) => !!t && !!task && t.replace(/\s+/g, ' ').trim() === task.replace(/\s+/g, ' ').trim()
  return h.kind === 'launch' && getActivity(project).runs.some(r => !!r.tabHelper && same(r.task))
}

// Helper continuations (a thread restart or your message to a finished helper) the bundle held for room:
// they wait in the message queue and carry on by themselves once there's room (queue.ts retryRoomHeld).
async function roomHeldQueue(): Promise<{ projects(): string[]; retry(project: string): number } | undefined> {
  const q = (await import('./queueControl').catch(() => undefined))?.queue
  return q?.roomHeldProjects ? { projects: () => q.roomHeldProjects(), retry: project => q.retryRoomHeld(project) } : undefined
}

// What a project is doing now, for its card (bundleFallbackCore.ts fallbackNoLongerNeeded).
async function factsOf(project: string): Promise<FallbackFacts> {
  const p = getState().projects.find(x => x.id === project)
  if (!p) return { room: false, waiting: false, paused: true, interrupted: false }
  const { usagePauseOf } = await import('./usagePauseControl')
  const { workPauseOf } = await import('./workPause')
  const { pauseState } = await import('./pauseControl')
  const usage = usagePauseOf(project)
  const paused = !!usage || !!workPauseOf(project) || pauseState().phase !== 'none'
  const interrupted = !!usage?.working?.includes(project)
  const status = chat.chatStatus(project)
  const runs = getActivity(project).runs
  const waiting = heldStarts.of(project).length > 0
    || (getState().claudeDispatches ?? []).some(r => r.job.project === project && r.state === 'pending')
    || !!(await roomHeldQueue())?.projects().includes(project)
    || status.busy || status.starting
    || runs.some(r => !r.archived && (!r.endedAt && !r.paused || r.end?.kind === 'failed' && r.end.failure === 'usage'))
  const room = await sourceRoom(project).catch(() => false as const) === true
  // Claude projects: is the whole bundle's week out, or set to run out with the work queued and running?
  // The card is only ever about the week (bundleFallbackCore.ts fallbackNoLongerNeeded).
  if (p.chatAccount || p.chatProvider) return { room, waiting, paused, interrupted }
  const c = await import('./claudePlacement')
  const week = (projected: boolean) => { try { return c.claudeWeekRunsOut(p, projected) } catch { return undefined } }
  const weekOut = week(false), weekProjected = weekOut || week(true)
  // Fable's own allowance out everywhere: its work runs on Opus extra-high (shared/modelFallback.ts), so a card that closes says so.
  const modelMoved = (() => { try { return c.fableOutEverywhere?.() ?? false } catch { return false } })()
  return { room, waiting, paused, interrupted, ...(weekOut !== undefined ? { weekOut } : {}), ...(weekProjected !== undefined ? { weekProjected } : {}), ...(modelMoved ? { modelMoved } : {}) }
}
const facts = new Map<string, FallbackFacts>()
// "Continue until usage runs out (all jobs)" is on (shared/bundleRunOut.ts): no bundle card for any project or job.
const runOutOn = (): boolean => !!getState().settings?.bundleRunOut && bundleRunOutOn(getState().settings.bundleRunOut, Date.now())

// ---- The owner's own in-bundle answers: pause other work, or count only real usage ----
const pct = (n: number) => `${Math.round(n * 10) / 10}%`
// What the held work needs: the largest held start's own estimate, or an orchestrator turn's.
function heldEstimate(project: string): number {
  const known = heldStarts.of(project).map(h => h.estimate).filter((e): e is number => typeof e === 'number' && Number.isFinite(e))
  return known.length ? Math.max(...known) : 2
}
// A claim of running work the owner could pause at a safe point (jobPause.ts: the orchestrator's own
// workers, in its session or one of their own; not App Studio's edits or Codex helpers).
function canPauseClaim(r: ClaudeReservation): boolean {
  const run = r.run ? getActivity(r.project).runs.find(x => x.id === r.run) : undefined
  if (!run || run.endedAt || run.paused || run.archived || run.sessionId || run.worker === 'app-studio') return false
  if (run.codexThreadId || run.codexModel || /^codex\b/i.test(run.model ?? '')) return false
  return ownSessionWorkers(r.project).includes(run.id) || chat.liveAgentTasks(r.project).includes(run.id)
}
// Which apply now, for a Claude project only: pausing would free enough room somewhere, or some account
// has real room that other work's reserved room is keeping from it.
async function extrasFor(project: string): Promise<BundleExtra[]> {
  const p = getState().projects.find(x => x.id === project)
  if (!p || p.chatAccount || p.chatProvider) return []
  const c = await import('./claudePlacement')
  const job = c.placementJob(p, `fallback-room:${randomUUID()}`, (c.effectiveClaudeModel ?? ((m: string) => m))(p.chatModel || 'claude-opus-5-5'), heldEstimate(project))
  const out: BundleExtra[] = []
  if (c.claudeRoomPlan(job, canPauseClaim, !!p.chatModelUserSelected)?.claims.length) out.push('pause')
  if ('account' in c.placeClaude({ ...job, ignoreReserved: true }, false, !!p.chatModelUserSelected)) out.push('continue')
  return out
}
// Jobs paused to make room carry on by themselves (bundleFallbackCore.ts roomPausesDue), one per look.
async function resumeRoomPauses(): Promise<void> {
  const rows = getState().bundleRoomPauses ?? []
  if (!rows.length) return
  const { jobPauseOf, resumeJob } = await import('./jobPause')
  const c = await import('./claudePlacement')
  const { resume, keep } = roomPausesDue(rows, {
    now: Date.now(),
    stillPaused: r => !!jobPauseOf(r.run) && getState().projects.some(p => p.id === r.project),
    waiting: project => heldStarts.of(project).length > 0
      || (getState().claudeDispatches ?? []).some(d => d.job.project === project && d.state === 'pending')
      // A 'projected' card holds nothing up: its project's work runs on real usage meanwhile.
      || (getState().bundleFallbacks ?? []).some(f => f.project === project && f.cause !== 'projected' && (f.state === 'pending' || f.state === 'choosing')),
    fits: r => {
      const p = getState().projects.find(x => x.id === r.project)
      return !!p && 'account' in c.placeClaude({ ...c.placementJob(p, `room-resume:${randomUUID()}`, r.model, r.estimate), worker: true }, false)
    }
  })
  updateState(s => { s.bundleRoomPauses = keep })
  for (const r of resume) {
    try {
      await resumeJob(r.project, r.run)
      chat.postNotice(r.project, `${r.task} carries on: there is room for it again.`)
    } catch (e) {
      console.warn(`[bundle] resuming ${r.run} after making room: ${(e as Error).message}`)
    }
  }
}

// The "May Evani use another?" card as the app raises it (also for scripts/bundle-card-ui-check.mjs).
export function bundleCardInput(record: Pick<BundleFallbackRecord, 'id' | 'project' | 'targets' | 'extras'>, reason: string): RaiseInput {
  // The owner's own in-bundle answers go between the other bundles and Keep (only when they apply).
  const extras = (record.extras ?? []).map(x => BUNDLE_EXTRAS[x])
  const options = [...record.targets.map(t => t.label), ...extras.map(x => x.label), KEEP_BUNDLE]
  return {
    source: 'report', key: BUNDLE_FALLBACK_KEY + record.id, projectId: record.project, agentId: 'orchestrator', choicesOnly: true,
    original: { question: 'Your current account bundle cannot take more work. May Evani use another?', reason, subject: 'Your AI accounts',
      impact: 'Without your approval, work stays on its current bundle and pauses at your configured usage limit.',
      options,
      // The send button names the chosen action (decisionAction.ts choiceButton): the others' own words, as before.
      optionButtons: options.map(o => extras.find(x => x.label === o)?.button ?? ''),
      optionDescriptions: [...record.targets.map(t => t.provider === 'cloud' ? 'Switch at a safe point; this spends your existing cloud credits.' : 'Switch at a safe point and use available included usage in this bundle.'), ...extras.map(x => x.description), 'Keep the saved work paused until this bundle has room.'] }
    // No `recommended`: a fixed-choice app card shows none (askUser.ts recommendationsOf), and a valid one
    // here only added "The suggested choice does not match an available answer" to the card. Keep stays
    // last, and nothing changes unless you choose.
  }
}
// "Pause other work to make room": the running jobs to tick, with what each frees against what's needed.
export function makeRoomCardInput(record: Pick<BundleFallbackRecord, 'id' | 'project'>, plan: Pick<MakeRoomPlan, 'label' | 'limit' | 'needed'>, jobs: PausableJob[]): RaiseInput {
  return {
    source: 'report', key: BUNDLE_FALLBACK_KEY + record.id + PICK_SUFFIX, projectId: record.project, agentId: 'orchestrator', multi: true,
    tally: { values: jobs.map(j => j.holds), needed: plan.needed, unit: `of ${plan.label}'s ${plan.limit}` },
    original: { question: `Which running work should pause to make room on ${plan.label}?`, subject: `Room on ${plan.label}`,
      reason: `This job needs ${pct(plan.needed)} more of ${plan.label}'s ${plan.limit} than is free now. Each job below holds the share shown; tick enough of them to cover it.`,
      impact: 'Nothing pauses unless you tick it and send. Ticked jobs stop at a safe point, keep their progress and carry on by themselves when there is room again.',
      options: jobs.map(j => j.label),
      optionDescriptions: jobs.map(j => `Runs on ${plan.label} and holds ${pct(j.holds)} of its ${plan.limit}.`) }
  }
}

const controller = createBundleFallback({
  load: () => getState().bundleFallbacks ?? [],
  save: rows => updateState(s => { s.bundleFallbacks = rows }), owner, targets, id: randomUUID,
  facts: project => facts.get(project) ?? { room: false, waiting: true, paused: false, interrupted: true },
  settle: (record, why) => settleCards(record.project, why),
  safe: p => {
    const status = chat.chatStatus(p)
    return !status.busy && !status.starting && !status.compacting && !toolGate.inFlight([p]).length
      && !getActivity(p).runs.some(r => !r.endedAt && !r.paused)
  },
  ask: (record, reason) => {
    void import('./askUserControl').then(({ raiseAttention }) => raiseAttention(bundleCardInput(record, reason)))
  },
  extras: extrasFor,
  pauseOthers: async record => {
    const p = getState().projects.find(x => x.id === record.project)
    if (!p) return false
    const c = await import('./claudePlacement')
    const plan = c.claudeRoomPlan(c.placementJob(p, `fallback-room:${randomUUID()}`, (c.effectiveClaudeModel ?? ((m: string) => m))(p.chatModel || 'claude-opus-5-5'), heldEstimate(record.project)), canPauseClaim, !!p.chatModelUserSelected)
    if (!plan?.claims.length) return false
    const jobs = plan.claims.map(cl => {
      const run = getActivity(cl.project).runs.find(r => r.id === cl.run)
      const where = getState().projects.find(x => x.id === cl.project)?.name
      const task = (run?.task || 'A job').replace(/\s+/g, ' ').trim()
      return { project: cl.project, run: cl.run, holds: cl.holds, estimate: cl.estimate, model: cl.model,
        label: `${task.length > 70 ? `${task.slice(0, 69)}…` : task} (${[run?.worker, where].filter(Boolean).join(', ')})` }
    })
    updateState(s => { const x = s.bundleFallbacks?.find(y => y.id === record.id); if (x) x.pausable = jobs })
    record.pausable = jobs
    const { raiseAttention } = await import('./askUserControl')
    raiseAttention(makeRoomCardInput(record, plan, jobs))
    return true
  },
  pauseChosen: async (record, jobs) => {
    const { pauseJob } = await import('./jobPause')
    const done: string[] = []
    for (const j of jobs) {
      try {
        await pauseJob(j.project, j.run)
        updateState(s => { s.bundleRoomPauses = [...(s.bundleRoomPauses ?? []).filter(x => x.run !== j.run), { project: j.project, run: j.run, task: j.label, for: record.project, at: Date.now(), estimate: j.estimate, model: j.model }] })
        done.push(j.label)
      } catch (e) {
        chat.postNotice(record.project, `${j.label} couldn't be paused: ${(e as Error).message}`)
      }
    }
    if (done.length) chat.postNotice(record.project, `Pausing ${done.length === 1 ? 'this job' : `these ${done.length} jobs`} at a safe point to make room, as you chose: ${done.join('; ')}. ${done.length === 1 ? 'It keeps its' : 'They keep their'} progress and carr${done.length === 1 ? 'ies' : 'y'} on by ${done.length === 1 ? 'itself' : 'themselves'} when there is room again.`)
  },
  continueAnyway: async (record, away) => {
    const c = await import('./claudePlacement')
    c.allowRealRoom(record.project)
    // His own click: Evani-wide until the bundle's next weekly reset (the owner, 2026-11-29). Answered for him while
    // away: only this project, for 20 minutes, as before.
    const until = !away ? c.startBundleRunOut?.() : undefined
    chat.postNotice(record.project, until !== undefined ? bundleRunOutNotice(until)
      : `Continuing until usage runs out, ${away ? 'on the same model, as you were away' : 'as you chose'}. For the next 20 minutes this project starts work on the account with the most real room, without holding room back for other work. It still pauses safely at your usage limit.`)
    // Held work everywhere looks again now: under the policy every project's held starts go where there is real room.
    c.claudeRoomChanged('release')
  },
  policyOn: runOutOn,
  move: async (project, target) => {
    const from = findProject(project).chatAccount || accountOf(findProject(project))
    if (target.provider === 'openai') {
      await (await import('./codexChatControl')).setProjectChatAccount(project, target.account)
    } else if (target.provider === 'claude') {
      // Move the saved Claude transcript first; only then select Claude as the active provider.
      await (await import('./accounts')).switchProjectAccount(project, target.account, 'move', false)
      await (await import('./codexChatControl')).setProjectChatAccount(project, null)
    } else {
      await (await import('./modelProviders')).setChatProvider(project, target.account, target.model)
    }
    ;(await import('./usagePauseControl')).accountBundleMoved(project, from, target.account)
    chat.postNotice(project, `Changed account bundle with your approval: ${target.label}.`)
  }
})
// cause 'interrupted': the usage pause stopped this project's running work (usagePauseControl.ts);
// otherwise a start was tried and held. A paused or idle project is never asked (bundleFallbackCore.ts).
export async function offerBundleFallback(project: string, reason: string, cause: NonNullable<BundleFallbackRecord['cause']> = 'start'): Promise<void> {
  if (runOutOn()) return
  facts.set(project, await factsOf(project))
  return controller.offer(project, reason, cause)
}
export const retryApprovedBundleFallback = (project: string) => controller.apply(project)
// Every open "May Evani use another?" card of the project is closed as no longer needed; it stays in
// the chat history with why. Cards left without a record (replaced, or from before) are included.
function settleCards(project: string, why: string): void {
  void import('./askUserControl').then(m => m.settleAttention(r => r.projectId === project && !!r.key?.startsWith(BUNDLE_FALLBACK_KEY) && r.state === 'pending', why)).catch(() => {})
}
// Work started in this project (claudePlacement.ts placementStarted): its bundle has room.
export function bundleRecovered(project: string, id?: string): void {
  if (id) heldStarts.drop(project, h => h.id === id || id.startsWith('chat:') && h.kind === 'resume')
  // Jobs paused to make room for this project's work: that work has started, so they may carry on
  // once there's room for them too (resumeRoomPauses).
  if ((getState().bundleRoomPauses ?? []).some(r => r.for === project && !r.served))
    updateState(s => { for (const r of s.bundleRoomPauses ?? []) if (r.for === project) r.served = true })
  const open = (getState().bundleFallbacks ?? []).some(r => r.project === project)
  controller.recovered(project)
  if (open) settleCards(project, NO_LONGER_ROOM)
}
// A usage reset was seen (claudePlacement.ts): every open card closes by itself, with its notification and
// sidebar row (askUserCore.ts settle), cards left without a record too. The caller's room check then lets
// held and paused work carry on where there is room.
export function usageResetSeen(): void {
  controller.reset()
  heldStarts.resetSeen()
  void import('./askUserControl').then(m => m.settleAttention(r => !!r.key?.startsWith(BUNDLE_FALLBACK_KEY) && r.state === 'pending', USAGE_RESET)).catch(() => {})
}
// Room may have come back, or a project stopped waiting (claudePlacement.ts roomCheck): every open card
// is looked at again, and held starts with room now are carried on.
let rechecking = false
export async function recheckBundleFallbacks(): Promise<void> {
  if (rechecking) return
  rechecking = true
  try {
    const { pendingAsks } = await import('./askUserControl')
    const records = getState().bundleFallbacks ?? []
    const cards = pendingAsks().filter(r => r.key?.startsWith(BUNDLE_FALLBACK_KEY))
    const queued = await roomHeldQueue()
    const projects = new Set([...records.map(r => r.project), ...cards.map(r => r.projectId), ...heldStarts.projects(), ...(queued?.projects() ?? [])])
    for (const project of projects) facts.set(project, await factsOf(project))
    controller.recheck()
    // A "which work should pause" list that was dismissed: its record is done (a later hold asks anew).
    const picking = new Set(cards.map(c => c.key))
    const closed = (getState().bundleFallbacks ?? []).filter(r => r.state === 'choosing' && !picking.has(BUNDLE_FALLBACK_KEY + r.id + PICK_SUFFIX)).map(r => r.id)
    if (closed.length) updateState(s => { s.bundleFallbacks = (s.bundleFallbacks ?? []).filter(r => !closed.includes(r.id)) })
    // Cards whose record is gone (replaced by a newer one, or dropped): answering them does nothing now.
    const live = new Set((getState().bundleFallbacks ?? []).flatMap(r => [BUNDLE_FALLBACK_KEY + r.id, ...(r.state === 'choosing' ? [BUNDLE_FALLBACK_KEY + r.id + PICK_SUFFIX] : [])]))
    for (const card of cards) if (!live.has(card.key!)) {
      const f = facts.get(card.projectId)
      settleCards(card.projectId, (f && fallbackNoLongerNeeded({ cause: 'start' }, f)) || NO_LONGER_IDLE)
    }
    for (const project of heldStarts.projects()) {
      const f = facts.get(project)
      if (f?.room && !f.paused) await carryOnHeld(project).catch(e => console.warn(`[bundle] carrying on held work in ${project}: ${(e as Error).message}`))
    }
    // Helper continuations held for room go again by themselves (queue.ts retryRoomHeld).
    for (const project of queued?.projects() ?? []) {
      const f = facts.get(project)
      if (f?.room && !f.paused) queued!.retry(project)
    }
    await resumeRoomPauses().catch(e => console.warn(`[bundle] jobs paused to make room: ${(e as Error).message}`))
  } finally { rechecking = false }
}
// Room is back for a held worker launch or resume: its orchestrator is told once, in a turn of its own. Only the starts
// that can really go now (heldFits), each once (heldStarts.take); a tab's own start is dropped here, never told.
async function carryOnHeld(project: string): Promise<void> {
  const p = getState().projects.find(x => x.id === project)
  // A project that's gone has nobody to tell: its held starts are dropped.
  if (!p) { heldStarts.take(project); return }
  heldStarts.drop(project, h => tabsOwn(project, h))
  const fit = new Set<string>()
  for (const h of heldStarts.of(project)) if (await heldFits(p, h).catch(() => false)) fit.add(h.id)
  const held = heldStarts.take(project, h => fit.has(h.id))
  if (!held.length) return
  const launches = [...new Set(held.filter(h => h.kind === 'launch').map(h => heldTask(h.id)).filter((t): t is string => !!t))]
  const resume = held.some(h => h.kind === 'resume')
  if (resume) await (await import('./accountContinuation')).prepareOrchestratorResume(project)
  if (!chat.chatStatus(project).open) await chat.openChat(p)
  const what = [resume ? 'the work that was paused at the usage limit' : '', launches.length ? `the worker start${launches.length === 1 ? '' : 's'} that ${launches.length === 1 ? 'was' : 'were'} held: ${launches.join('; ')}` : ''].filter(Boolean).join(', and ')
  chat.sendMessage(p, `[Evani.App] Your Claude bundle has room again. Carry on with ${what}. Start only what is still needed, and don't repeat finished work.`, [], { auto: true })
}
export async function answerBundleFallback(r: AskRequest): Promise<boolean> {
  if (!r.key?.startsWith(BUNDLE_FALLBACK_KEY)) return false
  // Only your own answer acts: never one picked while you were away, except Continue on the same model
  // (away.ts sameModelPlan): "Continue until usage runs out", or "Keep paused and wait for my bundle" when
  // that isn't offered, and nothing ticked on the "which work should pause" card. A move to another
  // provider or Evani Cloud, or pausing other work, is never taken for you.
  const human = !r.auto && r.decidedBy === 'user' && r.state === 'answered'
  const rest = r.key.slice(BUNDLE_FALLBACK_KEY.length)
  if (!human && awayContinuedSameModel(r)) {
    if (rest.endsWith(PICK_SUFFIX)) await controller.picked(rest.slice(0, -PICK_SUFFIX.length), [], true)
    else if (isContinueAnyway(String(r.answer ?? '')) || r.answer === KEEP_BUNDLE) await controller.answer(rest, String(r.answer), true, true)
    return true
  }
  if (rest.endsWith(PICK_SUFFIX)) {
    // The ticked jobs (one job only: its one option, picked by its label).
    const one = (r.original.options ?? []).indexOf(String(r.answer ?? ''))
    await controller.picked(rest.slice(0, -PICK_SUFFIX.length), r.answerOptions ?? (one >= 0 ? [one] : []), human)
    return true
  }
  await controller.answer(rest, String(r.answer ?? ''), human)
  return true
}

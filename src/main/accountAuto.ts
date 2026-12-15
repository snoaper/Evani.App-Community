// Automatic accounts (Settings › Accounts › "Assign accounts to projects").
//
// Manual (the default) changes nothing: projects stay where you put them, and
// failover (accounts.ts) works as before. Automatic treats every account of one
// provider as one bundle (Claude, OpenAI): a running project burns down its
// account and moves to another account of the same provider near the limit,
// with no cap on how often, using the one account policy
// (src/shared/accountPolicy.ts planMoves). Never across providers; a project on
// a model of your own or Evani Cloud is never moved.
//
//   when      a turn ends, the orchestrator is ready, a worker finishes, a
//             usage reading arrives or an account is refused for a limit, and
//             when you change the mode or a pin. No polling: each event asks
//             for one check (bunched up a moment).
//   who       projects whose orchestrator is running, projects waiting in
//             a usage pause, and new ones whose orchestrator never started
//             (newProjectAccountFor places them when they're made). Never one that's mid-turn, has a worker or job
//             running, is starting, compacting, switching or burning: it waits
//             for its turn to end. A pinned one ("Keep this project on …") too inside the Claude
//             bundle (a pin is where it starts, never a lock there); an OpenAI pin keeps it.
//   how       Claude: accounts.ts switchProjectAccount 'move': the conversation
//             is copied to the new account and continues there. OpenAI:
//             codexChatControl.ts setProjectChatAccount, as choosing another
//             OpenAI account by hand does. Then one plain line in its chat:
//             "Moved this project to Account 2: Account 1's session limit is used up."
//   429       a turn refused for a usage limit moves at once and goes again
//             there (limitFailoverCore.ts); idle accounts get a fresh reading
//             before a project near its limit is judged (refreshStale).
//   need      the work at hand, for the "use the last few percent" rule: one
//             orchestrator turn (the measured median, at least 1%; 2% when not
//             measured, and always 2% on OpenAI), plus each queued message
//             (one turn) and each card waiting for Confirm (its estimate).

import { BrowserWindow } from 'electron'
import { accountModeOf, newProjectAccount, planMoves, staleBundleAccounts, usedPercent, SWITCH_AT, TURN_FALLBACK, type AccountMode, type AccountReading, type PlannedMove, type PolicyPlan, type PolicyProject } from '../shared/accountPolicy'
import { isAssistant } from '../shared/assistant'
import type { SentMessage } from '../shared/safeguardRetry'
import { createLimitFailover } from './limitFailoverCore'
import { codexAccountReading } from '../shared/providers'
import { listProviderAccounts, noteCodexChatUsage, readCodexUsage, onCodexUsage } from './providerAccounts'
import { setProjectChatAccount } from './codexChatControl'
import { orchestratorTurnEstimate } from './usageForecast'
import { getQueues } from './queueControl'
import { getCards } from './promptEngineer'
import type { AppState, Project } from '../shared/types'
import * as chat from './chat'
import { getActivity, onActivityChange } from './activity'
import { freshUsage, noteRateLimitEvent, onRateLimited, onUsage } from './usage'
import { accountOf } from './accountDirs'
import { accountLabel, dismissSuggestion, isSwitching, listSuggestions, switchProjectAccount } from './accounts'
import { accountCandidates } from './accountCandidates'
import { usagePauseHandling, usagePauseOf, usagePauses } from './usagePauseControl'
import { burning } from './burn'
import { findProject, getState, getThreadMarks, updateState } from './store'
import { headless } from './health'
import { setClaudeReadings } from './runModel'
import { createClaudeDispatch } from './claudeDispatchCore'
import { newPlacementId, placementJob, placeClaude, placementOwner, refreshClaudePlacement, placementStarted, placementEnded, placementTurnEnded, placementRefused, explainClaudeHold, onClaudePlacementRefresh } from './claudePlacement'
import { effectiveClaudeModel } from './modelFallbackNow'
import { toolGate } from './toolGate'
import { chatSelection } from './modelCatalog'
import { createHash, randomUUID } from 'node:crypto'
import { noteHandoverNotice, setHandoverNoticeSeed } from '../shared/handoverNotice'
import { sessionFile } from './transcript'
import { fileHasText } from './transcriptSearchCore'
import './orchestratorOutbox' // the same outbox for OpenAI and own-model orchestrators
import { onClaudeAccountMove } from './sentMessageBridge'
import { onAskList, pendingAsks } from './askUserControl'
import { cardHolds, chatSendSteers, chatSendWait, holdsOrchestrator, ownerSend, WAIT_MOVE } from '../shared/chatSendGate'
import { outboxDelivered, outboxExpired, outboxHeld, outboxLost } from './outboxEvents'
import { autoPauseOf } from '../shared/shrink'

const SETTLE_MS = 1500 // events come in bunches (a turn end, then ready, then a reading)

const mode = (): AccountMode => accountModeOf(getState().settings)

// Mid-turn, a worker or job running, starting, compacting, switching, burning,
// or its account's usage pause is still pausing or resuming it.
function busy(projectId: string): boolean {
  const s = chat.chatStatus(projectId)
  if (s.busy || s.starting || s.compacting) return true
  if (getActivity(projectId).runs.some((r) => !r.endedAt && !r.workerSessionId && !r.codexThreadId)) return true
  if (isSwitching(projectId) || burning(projectId)) return true
  const usage = usagePauseOf(projectId)
  return !!usage && usage.phase !== 'paused'
}

// The accounts with their latest readings (stale ones are dropped by the policy):
// the Claude ones, and the OpenAI ChatGPT sign-ins (the only ones an OpenAI chat runs on).
// An OpenAI reading that is only out of date isn't counted as refused: the policy
// decides from its figures (accountPolicy.ts onlyUnconfirmed).
function readings(): AccountReading[] {
  const paused = new Set(usagePauses().map((v) => v.account))
  const now = Date.now()
  const claude = accountCandidates().map((c): AccountReading => ({ ...c, provider: 'claude', paused: paused.has(c.id) }))
  const openai = listProviderAccounts()
    .filter((a) => a.provider === 'openai' && a.method === 'subscription')
    .map((a): AccountReading => {
      const { limited: _limited, limitedUntil: _until, workerModels: _models, ...r } = codexAccountReading(a, now)
      const refused = !!a.usage?.blocked && a.usage.blockKind !== 'plan'
      return { ...r, provider: 'openai', paused: paused.has(a.id), ...(refused ? { limited: true } : {}) }
    })
  return [...claude, ...openai]
}

// One-shot helpers in Automatic read the same Claude accounts (runModel.ts bundleHelperAccount).
setClaudeReadings(() => readings().filter((a) => a.provider === 'claude'))

// The work at hand on a project's account, in % of its limit (see the top of this file).
async function workAtHand(projectId: string, provider: 'claude' | 'openai'): Promise<number> {
  const measured = provider === 'claude' ? await orchestratorTurnEstimate().catch(() => undefined) : undefined
  const turn = measured !== undefined ? Math.max(1, measured) : TURN_FALLBACK
  const queued = getQueues()[projectId]?.chat.length ?? 0
  const cards = getCards(projectId).filter((c) => c.state !== 'error').reduce((sum, c) => sum + (c.estimate ?? turn), 0)
  return turn + queued * turn + cards
}

// Test instances never start an orchestrator (chat.ts): there, an open chat counts as running.
const TEST = headless && process.env.VIBEDECK_CHAT_TEST === '1'

// Running projects, and ones waiting in a usage pause (a stopped orchestrator isn't started up again by a move).
// A chat on OpenAI is in the OpenAI bundle (its account: chatAccount); one on a model of
// your own or Evani Cloud (chatProvider) is never moved.
async function candidates(accounts: AccountReading[]): Promise<PolicyProject[]> {
  const held = new Set(getState().projects.filter((p) => usagePauseOf(p.id)?.phase === 'paused').map((p) => p.id))
  const running = (id: string) => {
    const s = chat.chatStatus(id)
    return s.connected || (TEST && s.open)
  }
  // A project whose orchestrator has never started (new, no conversation) moves too: nothing
  // is copied or restarted, it only stops pointing at an account that is out. EVANI AI picks her own.
  const fresh = (p: Project) => !p.sessionId && !isAssistant(p.id)
  const out: PolicyProject[] = []
  for (const p of getState().projects.filter((p) => running(p.id) || held.has(p.id) || fresh(p))) {
    const provider = p.chatAccount ? 'openai' : 'claude'
    const accountId = p.chatAccount || accountOf(p)
    const project: PolicyProject = { id: p.id, accountId, provider, ...(p.accountPin ? { pin: p.accountPin } : {}), busy: busy(p.id), ...(p.chatProvider ? { ownModel: true } : {}) }
    // The estimate is only worked out where it can matter: an account at SWITCH_AT% or more.
    const on = accounts.find((a) => a.id === accountId)
    const used = on ? usedPercent(on) : undefined
    if (!project.ownModel && used !== undefined && used >= SWITCH_AT) project.need = await workAtHand(p.id, provider)
    out.push(project)
  }
  return out
}

// A fresh reading (the usage endpoint: no tokens) for accounts whose room can't be
// confirmed, at most one at a time per account and never waiting more than
// READ_TIMEOUT_MS: the same pattern as usagePauseControl.ts failoverFor.
const FRESH_WITHIN_MS = 5 * 60_000
const READ_TIMEOUT_MS = 15_000
const RETRY_READ_MS = 2 * 60_000 // an account whose reading failed isn't asked again sooner
const triedAt = new Map<string, number>()
async function refreshAccounts(ids: string[], force = false): Promise<boolean> {
  const now = Date.now()
  const due = ids.filter((a) => force || now - (triedAt.get(a) ?? 0) >= RETRY_READ_MS)
  if (!due.length) return false
  for (const a of due) triedAt.set(a, now)
  const after = now - FRESH_WITHIN_MS
  const openai = new Set(listProviderAccounts().filter(a => a.provider === 'openai').map(a => a.id))
  await Promise.all(due.map((a) => Promise.race([openai.has(a) ? readCodexUsage(a, force).catch(() => null) : freshUsage(a, after).catch(() => null), new Promise((r) => setTimeout(r, READ_TIMEOUT_MS).unref?.())])))
  return true
}

// For Claude projects that may move (pinned ones too: a pin is no lock in the bundle; not on a model of your own): true when it read any.
async function refreshStale(projects: PolicyProject[], accounts: AccountReading[]): Promise<boolean> {
  const now = Date.now()
  const stale = new Set<string>()
  for (const p of projects) {
    if (p.ownModel) continue
    const bundle = accounts.filter(a => a.provider === (p.provider ?? 'claude'))
    for (const id of staleBundleAccounts(p.accountId, bundle, now)) stale.add(id)
  }
  return stale.size ? refreshAccounts([...stale]) : false
}

let lastPlan: PolicyPlan = { moves: [], waiting: [], pinned: [] }
const done: (PlannedMove & { at: number; ok: boolean; error?: string })[] = [] // for the test handle
let timer: NodeJS.Timeout | null = null
let running: Promise<void> | null = null
let again = false

// Ask for a check (several events in a row make one).
export function checkAccountsSoon(): void {
  if (mode() !== 'automatic' || timer) return
  timer = setTimeout(() => {
    timer = null
    void checkAccountsNow()
  }, SETTLE_MS)
  timer.unref?.()
}

export async function checkAccountsNow(): Promise<void> {
  if (running) {
    again = true
    return running
  }
  running = (async () => {
    do {
      again = false
      await runOnce()
    } while (again)
  })().finally(() => (running = null))
  return running
}

// The last automatic-move refusal told in each project's chat (until a move goes through).
const moveRefusalTold = new Map<string, string>()

async function runOnce(): Promise<void> {
  if (mode() !== 'automatic') {
    lastPlan = { moves: [], waiting: [], pinned: [] }
    return
  }
  let accounts = readings()
  let projects = await candidates(accounts)
  // A project's Claude account is out or near its limit: the other accounts whose
  // room can't be confirmed (idle, so no recent reading) get a fresh one first.
  if (await refreshStale(projects, accounts)) {
    accounts = readings()
    projects = await candidates(accounts)
  }
  const pause = autoPauseOf(getState().settings)
  lastPlan = planMoves({ mode: 'automatic', accounts, projects, now: Date.now(), threshold: pause.enabled ? pause.percent : 100 })
  const openai = new Set(accounts.filter((a) => a.provider === 'openai').map((a) => a.id))
  for (const move of lastPlan.moves) {
    // Still idle right now (a message may have gone in meanwhile)?
    if (busy(move.projectId)) continue
    try {
      if (openai.has(move.to)) {
        // Only ever from one OpenAI account to another (planMoves keeps to the project's own bundle).
        if (!openai.has(findProject(move.projectId).chatAccount ?? '')) continue
        await setProjectChatAccount(move.projectId, move.to, { preserveConversation: true })
        chat.postNotice(move.projectId, move.note)
      } else {
        // A Claude move only for a chat on Claude (never one on OpenAI or a model of your own).
        const p = findProject(move.projectId)
        if (p.chatAccount || p.chatProvider) continue
        const model = effectiveClaudeModel(chat.chatModel(p.id) || chatSelection(p.id).model)
        const eligible = placeClaude(placementJob(p, newPlacementId(), model, TURN_FALLBACK), false, !!p.chatModelUserSelected)
        if ('hold' in eligible || eligible.account === accountOf(p)) continue
        await switchProjectAccount(move.projectId, eligible.account, 'move', false, undefined, { note: eligible.reason || move.note, ownSessionKept: true, preserveModel: model })
      }
      done.push({ ...move, at: Date.now(), ok: true })
      moveRefusalTold.delete(move.projectId)
      console.log(`[accounts] automatic: moved ${move.projectId} from ${move.from} to ${move.to} (${move.reason})`)
      for (const w of BrowserWindow.getAllWindows()) if (!w.webContents.isDestroyed()) w.webContents.send('state:changed')
    } catch (e) {
      const why = (e as Error).message
      done.push({ ...move, at: Date.now(), ok: false, error: why })
      // Work started just then: it goes at the next turn boundary.
      if (why.startsWith('Not switched')) continue
      // Said once: every usage reading checks again, and the same refusal must not fill the chat.
      const text = `Couldn't move this project to ${accountLabel(move.to)}: ${why}`
      if (moveRefusalTold.get(move.projectId) === text) continue
      moveRefusalTold.set(move.projectId, text)
      chat.postNotice(move.projectId, text, 'error')
    }
  }
}

// ---- Events ----

chat.onTurnEnd(() => checkAccountsSoon())
chat.onChatReady(() => checkAccountsSoon())
chat.onReadinessChange(() => checkAccountsSoon())
// A worker finished: only matters for a project that was waiting for it.
onActivityChange((projectId, activity) => {
  if (lastPlan.waiting.some((m) => m.projectId === projectId) && !activity.runs.some((r) => !r.endedAt)) checkAccountsSoon()
}, 'account moves')
onUsage(() => checkAccountsSoon(), { allAccounts: true })
onRateLimited(() => checkAccountsSoon(), { models: true })
onCodexUsage(() => checkAccountsSoon())
chat.onTurnEnd(project => { void import('./bundleFallback').then(m => m.retryApprovedBundleFallback(project)).catch(() => {}) })
chat.onReadinessChange(project => { void import('./bundleFallback').then(m => m.retryApprovedBundleFallback(project)).catch(() => {}) })

// ---- A turn refused for a usage limit (a real 429): limitFailoverCore.ts ----
// A Claude chat in either account mode, pinned or not: the session moves to the bundle
// account with the most room and the turn's messages go again there, once, with no error
// shown. One it can't take now (workers running) goes to the usage pause (`refused`).

const LIMIT_ERROR = 'Claude reached its usage limit. This task is kept pending until an eligible Claude account is available.'

let dispatch: ReturnType<typeof createClaudeDispatch> | undefined
function dispatchController(): ReturnType<typeof createClaudeDispatch> {
  return dispatch ??= createClaudeDispatch({
    load: () => getState().claudeDispatches ?? [],
    recoveryFacts: id => ({ runs: getActivity(id).runs, marks: getThreadMarks(id) }),
    save: rows => { updateState(s => { s.claudeDispatches = rows }) },
    current: row => {
      const p = getState().projects.find(p => p.id === row.job.project)
      if (!p || p.chatAccount || p.chatProvider) return undefined
      const status = chat.chatStatus(p.id)
      // New conversation with handoff's carry-over (autoTidy.ts): its note request and first message go past an open question.
      // A helper's request (pastQuestions) goes past it too (chatSendGate.ts cardHolds).
      const askOpen = cardHolds(row.options, pendingAsks(p.id))
      // A new turn waits only for the orchestrator itself (shared/chatSendGate.ts): its threads, running or
      // paused on their own, never hold your message; they only hold a move to another account. An open card holds
      // only Evani.App's own messages, never the owner's (OWN-11).
      const usage = usagePauseOf(p.id)
      const gate = { busy: status.busy, starting: status.starting, compacting: status.compacting, switching: isSwitching(p.id) || burning(p.id), usagePausing: !!usage && usage.phase !== 'paused', askOpen, stopped: status.retryStopped, owner: ownerSend(row.options) }
      const wait = chatSendWait(gate)
      // An orchestrator on Fable with no Fable room on any account carries on on Opus extra-high (shared/modelFallback.ts):
      // the waiting message then goes on Opus, never held for Fable's reset or raising the bundle card.
      if (!wait && status.open) chat.chatFableFallback(p.id)
      return { owner: placementOwner(p), open: status.open, safe: !wait, why: wait?.why, ...(wait?.autoOnly ? { autoOnly: true } : {}), ...(chatSendSteers(gate) ? { steer: true } : {}), movable: !wait && !busy(p.id), moveWhy: WAIT_MOVE, model: effectiveClaudeModel(chat.chatModel(p.id) || chatSelection(p.id).model), stop: chat.chatStops(p.id), account: accountOf(p) }
    },
    refresh: refreshClaudePlacement,
    reserve: job => placeClaude({ ...job, automatic: mode() === 'automatic' }, true, !!findProject(job.project).chatModelUserSelected),
    release: placementEnded,
    started: placementStarted,
    move: async (row, account) => {
      // The owner's own message waits (this one or one behind it): a conversation whose saved file is gone starts
      // fresh for it, once (lostConversationCore.ts). Evani.App's own messages alone never start one.
      const freshIfLost = ownerSend(row.options) || (getState().claudeDispatches ?? []).some(r => r.job.project === row.job.project && r.state === 'pending' && ownerSend(r.options))
      await switchProjectAccount(row.job.project, account, 'move', false, undefined, { ownSessionKept: true, preserveModel: row.job.model, freshIfLost })
      return placementOwner(findProject(row.job.project))
    },
    send: row => chat.sendAdmittedClaude(findProject(row.job.project), row.text, row.images, { ...row.options as chat.SendOptions, ...(row.sentAs ? { deliveryId: row.sentAs } : {}) }),
    held: (row, reason) => { outboxHeld({ project: row.job.project, options: row.options }, reason); explainClaudeHold(row.job.project, row.job.id, reason) },
    // A hand-over's thread reads "handed on" only once its notice was read (shared/handoverNotice.ts).
    delivered: row => { outboxDelivered({ project: row.job.project, options: row.options }); const of = row.options?.handoverOf; if (typeof of === 'string') noteHandoverNotice(row.job.project, of, 'delivered') },
    lost: (row, why) => { outboxLost({ project: row.job.project, options: row.options }, why); const of = row.options?.handoverOf; if (typeof of === 'string') noteHandoverNotice(row.job.project, of, 'lost', why) },
    // A thread-check notice that ran out unsent (outboxEvents.ts): its threads may be named again, freshly.
    expired: row => outboxExpired({ project: row.job.project, options: row.options }),
    // Sent when its turn failed or stopped, or Evani.App closed: Claude Code writes each message it took in into the
    // conversation's transcript under its id.
    inConversation: async row => {
      const p = getState().projects.find(p => p.id === row.job.project)
      if (!p?.sessionId || !row.sentAs) return false
      const file = sessionFile(p, p.sessionId)
      if (!file) return false
      try { return await fileHasText(file, `"${row.sentAs}"`) } catch { return undefined }
    },
    // The project's chat moved to an OpenAI account or its own model: the message goes there (its own outbox).
    handOff: row => {
      const p = getState().projects.find(p => p.id === row.job.project)
      if (!p || !p.chatAccount && !p.chatProvider) return false
      const { deliveryId: _, ...options } = row.options as chat.SendOptions
      chat.sendMessage(p, row.text, row.images ?? [], options)
      return true
    },
    later: project => { setTimeout(() => void dispatch?.drain(project), 3000).unref?.() },
    newId: randomUUID
  })
}
// After a restart, a hand-over notice still saved here is 'waiting' (its thread isn't marked handed on yet).
setHandoverNoticeSeed(() => (getState().claudeDispatches ?? []).filter(r => r.state !== 'uncertain' && typeof r.options?.handoverOf === 'string')
  .map(r => ({ projectId: r.job.project, runId: r.options!.handoverOf as string })))
// What else holds a message to this orchestrator now, besides its own reply and its open questions (moving account,
// Burn mode, the usage pause): the gate's plain words, or null. New conversation with handoff checks it first (autoTidy.ts).
export function claudeHeldBy(projectId: string): string | null {
  const usage = usagePauseOf(projectId)
  return chatSendWait({ switching: isSwitching(projectId) || burning(projectId), usagePausing: !!usage && usage.phase !== 'paused' })?.why ?? null
}
// Take back messages to this orchestrator that never went (claudeDispatchCore.ts withdraw): returns why each one waited.
export function withdrawClaudeDispatch(projectId: string, pick: (text: string) => boolean): { reason?: string }[] {
  if (!getState().claudeDispatches?.some(r => r.job.project === projectId)) return []
  return dispatchController().withdraw(projectId, row => pick(row.text)).map(r => ({ ...(r.reason ? { reason: r.reason } : {}) }))
}
chat.onClaudeDispatch((p, text, images, options) => {
  if (options.revisionUpdate) { chat.sendAdmittedClaude(p, text, images, options); return }
  // Fable with no room on any account: the orchestrator moves to Opus extra-high first (chat.ts chatFableFallback).
  chat.chatFableFallback(p.id)
  const model = effectiveClaudeModel(chat.chatModel(p.id) || chatSelection(p.id).model)
  const id = options.submissionId ? `chat:${options.submissionId}` : options.auto && !options.limitRetry
    ? `chat:auto:${p.id}:${p.activeWorkerModelJob || ''}:${createHash('sha256').update(text).digest('hex')}` : newPlacementId()
  void dispatchController().enqueue({ job: placementJob(p, id, model, TURN_FALLBACK), text, images, options: { ...options }, state: 'pending', stop: chat.chatStops(p.id) })
})
onClaudeAccountMove((projectId, from, to) => {
  const p = findProject(projectId)
  if (getState().claudeDispatches?.length) dispatchController().moved(projectId, placementOwner({ ...p, accountId: from }), placementOwner({ ...p, accountId: to }), to, chat.chatStops(projectId))
})
chat.onInputsTaken((project, ids) => { dispatch?.taken(project, ids) })
chat.onTurnEnd((project, outcome) => {
  placementTurnEnded(project)
  dispatch?.ended(project, outcome)
  // Run after chat has finished updating its busy state and task bookkeeping.
  setTimeout(() => void dispatch?.drain(project), 0).unref?.()
})
onUsage(() => { for (const p of getState().projects) void dispatch?.drain(p.id) }, { allAccounts: true })
onClaudePlacementRefresh(() => { for (const p of getState().projects) void dispatch?.drain(p.id) })
onActivityChange(project => { void dispatch?.drain(project) }, 'Claude dispatch reservations')
chat.onChatReady(project => {
  if (getState().claudeDispatches?.some(r => r.job.project === project)) void dispatchController().drain(project)
})
// A card of the orchestrator's opened or closed: what waits for it goes now (an owner's message waiting for the turn's
// end steers in once the turn waits on his card; Evani.App's own go once it is answered).
onAskList(() => {
  const waiting = new Set((getState().claudeDispatches ?? []).filter(r => r.state === 'pending').map(r => r.job.project))
  for (const project of waiting) void dispatch?.drain(project)
})

// Inside the Claude bundle in both account modes: Manual only means no balancing while an account
// has room, and a pin is where the project starts, never a lock (so no `pin` here).
const limitFailover = createLimitFailover<SentMessage<chat.SendOptions>>({
  automatic: () => true,
  project: (projectId) => {
    const p = getState().projects.find((x) => x.id === projectId)
    return p ? { id: p.id, accountId: accountOf(p), chatAccount: p.chatAccount, chatProvider: p.chatProvider } : undefined
  },
  workersRunning: (projectId) => getActivity(projectId).runs.some((r) => !r.endedAt && !r.workerSessionId && !r.codexThreadId),
  switching: (projectId) => isSwitching(projectId) || burning(projectId),
  busy: (projectId) => !!chat.chatStatus(projectId).busy,
  pauseHandling: (account) => usagePauseHandling(account),
  pauseHolds: (projectId) => !!usagePauseOf(projectId),
  refresh: (accounts) => refreshAccounts(accounts, true),
  readings: () => readings().filter((a) => a.provider === 'claude'),
  target: (projectId, from) => {
    placementRefused(from)
    const p = findProject(projectId)
    const model = effectiveClaudeModel(chat.chatModel(projectId) || chatSelection(projectId).model)
    const choice = placeClaude({ ...placementJob(p, newPlacementId(), model, TURN_FALLBACK), avoid: from }, false, !!p.chatModelUserSelected)
    return 'account' in choice && choice.account !== from ? choice.account : undefined
  },
  safe: projectId => !toolGate.inFlight([projectId]).some(s => s.agentId === 'orchestrator') && !pendingAsks(projectId).some(holdsOrchestrator),
  label: (account) => accountLabel(account),
  move: async (projectId, to, note) => {
    const from = accountOf(findProject(projectId))
    const model = chat.chatModel(projectId) || chatSelection(projectId).model
    await switchProjectAccount(projectId, to, 'move', false, undefined, { note, ownSessionKept: true, preserveModel: model })
    done.push({ projectId, from, to, toLabel: accountLabel(to), reason: 'refused for a usage limit', note, exhausted: true, at: Date.now(), ok: true })
    for (const w of BrowserWindow.getAllWindows()) if (!w.webContents.isDestroyed()) w.webContents.send('state:changed')
  },
  resend: (projectId, s, toLabel) => {
    // Your own message stays yours (its owner header, your answer); anything else goes as Evani.App's.
    const own = s.options?.byYou || s.options?.owner
    try {
      chat.sendMessage(findProject(projectId), s.text, s.images, { ...s.options, submissionId: undefined, limitRetry: true, ...(own ? {} : { auto: true }) })
    } catch (e) {
      chat.postNotice(projectId, `Couldn't send the last message again on ${toLabel}: ${(e as Error).message}`, 'error')
    }
  },
  resume: (projectId, sent, from) => {
    // The copied transcript already contains the input and completed steps.
    // Continue it once; never replay the original write-bearing request.
    const last = sent.at(-1)?.options
    chat.sendMessage(findProject(projectId), 'Continue the same authorized task from the saved conversation after the Claude account limit. Inspect completed results and continue only unfinished work; do not repeat completed steps or start duplicate workers.', [], {
      auto: true, limitRetry: true, limitAccounts: [...(last?.limitAccounts ?? []), from], continueWorkerModelJob: true, workerModelJob: last?.workerModelJob, continueQQTask: true, qqTaskId: last?.qqTaskId,
      shown: 'Continuing the existing task on another Claude account.'
    })
  },
  notTaken: (projectId) => chat.limitNotTaken(projectId, LIMIT_ERROR),
  rateLimited: (account, info) => noteRateLimitEvent(info, account),
  later: (ms, fn) => void setTimeout(fn, ms).unref?.(),
  now: Date.now,
  epoch: projectId => chat.chatStops(projectId),
  log: (line) => console.log(`[accounts] automatic: ${line}`)
})

chat.onLimitHit({
  wants: (projectId, sent) => limitFailover.wants(projectId, sent),
  take: (projectId, sent) => void limitFailover.take(projectId, sent),
  refused: (projectId, text) => void limitFailover.refused(projectId, text)
})

// ---- Requests from the window ----

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function setAccountMode(next: AccountMode): AppState {
  const state = updateState((s) => {
    if (next === 'automatic') s.settings.accountMode = 'automatic'
    else delete s.settings.accountMode
  })
  if (next === 'automatic') {
    // Failover's suggestions are the policy's job now.
    for (const s of listSuggestions()) dismissSuggestion(s.projectId)
    checkAccountsSoon()
  }
  return state
}

// A new project's account (index.ts projects:create and projects:add): in Automatic it joins the
// Claude bundle on the account the bundle would use now (accountPolicy.ts newProjectAccount), not
// Account 1 by default. Manual, or a chat on a model of your own: nothing, as before. No pin is set.
export function newProjectAccountFor(chat: { chatProvider?: string }): { accountId?: string } {
  if (chat.chatProvider || mode() !== 'automatic') return {}
  try {
    const id = newProjectAccount(readings().filter((a) => a.provider === 'claude'), { mode: 'automatic', now: Date.now() })
    return id ? { accountId: id } : {}
  } catch {
    return {} // no readings: Account 1, and the between-turns check moves it if needed
  }
}

// Pin a project to the account it's on now, or unpin it.
export function pinProject(projectId: string, pinned: boolean): AppState {
  const project = findProject(projectId)
  const state = updateState((s) => {
    const p = s.projects.find((x) => x.id === project.id)
    if (!p) return
    if (pinned) p.accountPin = p.chatAccount || accountOf(p)
    else delete p.accountPin
  })
  if (!pinned) checkAccountsSoon()
  return state
}

export function registerAccountAutoHandlers(handle: Handle): void {
  handle('accounts:setMode', (next: string) => setAccountMode(next === 'automatic' ? 'automatic' : 'manual'))
  handle('accounts:pin', (projectId: string, pinned: boolean) => pinProject(String(projectId), !!pinned))
}

// ---- Test instances only (headless, VIBEDECK_CHAT_TEST=1): scripts/acctauto-ui-check.mjs ----
// Made-up readings go in the way a running orchestrator's rate-limit event does.
if (TEST) {
  ;(globalThis as any).__vibedeckAccountTest = {
    reading(account: string, session: number, week: number, resetsInMin = 120): void {
      const resetsAt = Math.round(Date.now() / 1000) + resetsInMin * 60
      noteRateLimitEvent({ status: 'allowed', unifiedWindows: { five_hour: { utilization: session / 100, resetsAt }, seven_day: { utilization: week / 100, resetsAt: resetsAt + 86_400 } } }, account)
    },
    // A made-up Codex reading for an OpenAI account (5-hour and weekly windows), as an app-server notification brings one.
    codexReading(account: string, session: number, week: number, resetsInMin = 120): void {
      const t = Date.now()
      const iso = (min: number) => new Date(t + min * 60_000).toISOString()
      noteCodexChatUsage(account, { at: t, checkedAt: t, plan: 'ChatGPT Plus', ordinaryUsageAllowed: true, windows: [
        { label: '5-hour', percent: session, windowMins: 300, resetsAt: iso(resetsInMin) },
        { label: 'Weekly', percent: week, windowMins: 10_080, resetsAt: iso(resetsInMin + 3 * 1440) }
      ] })
    },
    check: () => checkAccountsNow(),
    plan: () => lastPlan,
    moves: () => done.map(({ projectId, from, to, note, ok, error }) => ({ projectId, from, to, note, ok, error })),
    accountOf: (projectId: string) => accountOf(findProject(projectId))
  }
}

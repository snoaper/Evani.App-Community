// Wires the usage pause (usagePause.ts) to the real usage readings, chats,
// Threads, message queue, tool gate and window: pausing an account's work at
// 98% of its week (an OpenAI account's 5-hour window too), tidying it up (shrinkControl.ts) and carrying on
// once the limit resets.

import { effectiveClaudeModel } from './modelFallbackNow'
import { app, BrowserWindow, Notification, powerMonitor, type WebContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { autoPauseOf, FALLBACK_PER_DOLLAR } from '../shared/shrink'
import { headroomBudget, pausedProjectsLine, showsCard, usagePauseText, type UsagePauseView } from '../shared/usagePause'
import { createUsagePause, type UsagePauseFile } from './usagePause'
import * as chat from './chat'
import { getActivity } from './activity'
import { getCalibration } from './agentUsage'
import { DEFAULT_ACCOUNT, accountOf, knownAccounts } from './accountDirs'
import { accountLabel, setAccountMoveHook, switchProjectAccount } from './accounts'
import { failoverAccount, type AccountReading, type FailoverChoice } from '../shared/accountPolicy'
import { releaseAskWaits } from './askUserTool'
import { headless } from './health'
import { addPauseLookup } from './pauseFlags'
import { pauseState } from './pauseControl'
import { getQueues, queue, setHoldProjects } from './queueControl'
import { createShrinker } from './shrinkControl'
import { findProject, getState } from './store'
import { SWITCH_DENY_REASON, USAGE_DENY_REASON, toolGate } from './toolGate'
import { freshUsage, onRateLimited, onUsage } from './usage'
import { preparePausedWorkers } from './pausedWorkers'
import { chatSelection } from './modelCatalog'
import { listProviderAccounts, readCodexUsage, onCodexUsage } from './providerAccounts'
import { codexAccountReading, type CodexUsage } from '../shared/providers'
import { codexPauseLimitsAt } from '../shared/codexUsage'
import { claudeDecisionLimits } from '../shared/claudeUsage'
import type { UsageLimit } from '../shared/types'
import { isSafeStart } from './safeStart'
import { heldByStop } from '../shared/stopHold'
// Loaded when first needed, not at start-up: chat.ts reaches this module (through codexChat.ts) while it
// is still loading, and claudePlacement.ts's chain (tess.ts, askUserControl.ts) calls into chat.ts at load.
const placement = () => import('./claudePlacement')

const TICK_MS = 30_000

let ui: WebContents | null = null
let pausedAccounts = new Set<string>() // the accounts with a usage pause at the last emit (a pause ending nudges waiting workers)
export function setUsagePauseUi(webContents: WebContents): void {
  ui = webContents
}

const file = () => path.join(app.getPath('userData'), 'usage-pause.json')

// Started from the recovery screen without restoring the last session
// (safeStart.ts): the saved pauses aren't read, and the file is left exactly
// as it is for the next normal start (never rewritten or removed).
const safe = isSafeStart()

// Every module has loaded (the main script's first turn is over). Until then no
// chat can be open, and chat.ts may not have run yet: it reaches this module
// (through codexChat.ts) while it is still loading, so its `chats` doesn't exist.
let loaded = false
setImmediate(() => {
  loaded = true
})

// Its decisions, kept in logs/usage-pause.log (the console's lines aren't kept by the shell: on 2026-11-23 there was
// no record of why the overnight pause didn't move). Small: past LOG_MAX it starts again, keeping one older file.
const LOG_MAX = 512 * 1024
function keepLog(line: string): void {
  if (safe) return
  try {
    const f = path.join(app.getPath('userData'), 'logs', 'usage-pause.log')
    fs.mkdirSync(path.dirname(f), { recursive: true })
    try { if (fs.statSync(f).size > LOG_MAX) fs.renameSync(f, `${f}.old`) } catch { /* not there yet */ }
    fs.appendFileSync(f, `${new Date().toISOString()} ${line}\n`)
  } catch { /* never in the way */ }
}

function load(): UsagePauseFile | null {
  if (safe) return null
  try {
    const saved = JSON.parse(fs.readFileSync(file(), 'utf8')) as UsagePauseFile
    return saved?.version === 1 && Array.isArray(saved.pauses) ? saved : null
  } catch {
    return null
  }
}

function save(data: UsagePauseFile): void {
  if (safe) return
  if (!data.pauses.length && !data.handled.length) {
    fs.rmSync(file(), { force: true })
    return
  }
  fs.mkdirSync(path.dirname(file()), { recursive: true })
  fs.writeFileSync(`${file()}.tmp`, JSON.stringify(data, null, 2))
  fs.renameSync(`${file()}.tmp`, file())
}

const projectsOf = (account: string) =>
  getState()
    .projects.filter((p) => !p.chatProvider && (p.chatAccount || accountOf(p)) === account)
    .map((p) => ({ id: p.id, name: p.name, sessionId: p.sessionId }))

function heldCounts(): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const [projectId, q] of Object.entries(getQueues())) counts[projectId] = q.chat.length + q.threads.filter((m) => m.state === 'queued').length
  return counts
}

// % of the limit per $1 of API-price usage for an account (calibrated, else the fallback).
async function perDollar(account: string, limit: 'session' | 'week'): Promise<number> {
  const cal = await Promise.race([getCalibration(account).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 5000))])
  return cal?.[limit]?.perDollar ?? FALLBACK_PER_DOLLAR[limit]
}

function notify(view: UsagePauseView): void {
  if (headless || !Notification.isSupported()) return
  const which = pausedProjectsLine(view)
  const n = new Notification({
    title: view.accountLabel ? `Evani.App paused work on ${view.accountLabel}` : 'Evani.App paused work',
    body: [usagePauseText(view, Date.now()), which].filter(Boolean).join(' ')
  })
  n.on('click', () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (win) {
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    }
  })
  n.show()
}

// Where an account's work goes instead of pausing: anywhere in the Claude bundle,
// in Automatic and Manual alike (Manual only means no balancing while there is
// room). Every other account gets a fresh reading first (the usage endpoint: no
// tokens), each bounded, so one that has sat idle isn't taken as unknown and an
// expired sign-in can't hang it; then the one policy decides (accountPolicy.ts
// failoverAccount). Only the one account: null, the pause as before.
const FRESH_WITHIN_MS = 5 * 60_000
const READ_TIMEOUT_MS = 15_000
async function failoverFor(account: string, threshold: number): Promise<FailoverChoice | null> {
  const openai = listProviderAccounts().filter(a => a.provider === 'openai' && a.method === 'subscription')
  if (openai.some(a => a.id === account)) {
    if (getState().settings.accountMode !== 'automatic') return null
    await Promise.all(openai.filter(a => a.id !== account && a.status === 'connected').map(a =>
      Promise.race([readCodexUsage(a.id).catch(() => {}), new Promise(resolve => setTimeout(resolve, READ_TIMEOUT_MS).unref?.())])))
    const readings = listProviderAccounts().filter(a => openai.some(x => x.id === a.id)).map(a => codexAccountReading(a, Date.now()))
    return failoverAccount(account, readings, { now: Date.now(), threshold })
  }
  const others = knownAccounts().filter((a) => a !== account)
  if (!others.length) return null
  const after = Date.now() - FRESH_WITHIN_MS
  await Promise.all(
    others.map((a) => Promise.race([freshUsage(a, after).catch(() => null), new Promise((r) => setTimeout(r, READ_TIMEOUT_MS).unref?.())]))
  )
  // claudeReadings: an expired or refused sign-in counts as signed out (skipped with a plain reason).
  const { claudeReadings } = await placement()
  const readings: AccountReading[] = claudeReadings().map((c) => ({ ...c, paused: c.id !== account && !!c.paused }))
  const choice = failoverAccount(account, readings, { now: Date.now(), threshold })
  console.log(`[usage pause] failover from ${account}: ${choice ? (choice.to !== undefined ? `to ${choice.to} (${Math.round(choice.left)}% left)` : 'every account is near its limit') : 'none'}`)
  return choice
}

const controller = createUsagePause({
  settings: () => autoPauseOf(getState().settings),
  blocked: () => pauseState().phase !== 'none',
  projectsOf,
  accountOf: (projectId) => {
    const p = getState().projects.find((x) => x.id === projectId)
    return p && !p.chatProvider ? p.chatAccount || accountOf(p) : undefined
  },
  accountLabel: (account) => listProviderAccounts().find(a => a.id === account)?.label || (knownAccounts().length > 1 ? accountLabel(account) : undefined),
  bundleName: (account) => (listProviderAccounts().some(a => a.id === account) ? 'OpenAI' : 'Claude'),
  chats: () => (loaded ? chat.chatSummaries() : []),
  activities: () => Object.fromEntries(getState().projects.map((p) => [p.id, getActivity(p.id)])),
  held: heldCounts,
  hold: (projectIds, on) => setHoldProjects(projectIds, on),
  failover: (account, threshold) => failoverFor(account, threshold),
  // No `pinned`: a pin ("Keep this project on …") is where the project starts, never a lock inside
  // the Claude bundle, so near its limit it moves like any other.
  // The conversation (and its workers') is copied to the new account and continues there.
  moveProject: async (projectId, to, note) => {
    if (toolGate.inFlight([projectId]).length) throw Error('An existing step is still running. The conversation remains pending at its original account.')
    const selected = findProject(projectId)
    if (selected.chatAccount) {
      const from = selected.chatAccount
      await (await import('./codexChatControl')).setProjectChatAccount(projectId, to, { preserveConversation: true })
      controller.moved(projectId, from, to, note)
      return
    }
    const { placeClaude, placementJob, newPlacementId, refreshClaudePlacement } = await placement()
    // The same fresh look as an orchestrator's resume (accountContinuation.ts): without it, an account whose model
    // check is older than a few minutes holds the move ("model availability is still being checked"). Bounded.
    await refreshClaudePlacement().catch(() => {})
    const p = findProject(projectId), model = effectiveClaudeModel(chat.chatModel(projectId) || chatSelection(projectId).model)
    // Off the account that is near its limit, to the bundle account with the most room (`to` was the policy's
    // first idea; placement checks the model and reserved work too).
    const choice = placeClaude({ ...placementJob(p, newPlacementId(), model, 2), avoid: accountOf(p) }, false, !!p.chatModelUserSelected)
    if ('hold' in choice || choice.account === accountOf(p)) {
      // It stays paused (the pause's banner says why). No chat notice and no "May Evani use another?" card
      // from here: this runs for every paused project, idle ones too, at each check. The card is only for
      // work that was running when it paused (emit below) or that tries to start (claudePlacement.ts).
      throw Error('hold' in choice ? choice.hold : 'No other eligible Claude account can cover this model.')
    }
    await switchProjectAccount(projectId, choice.account, 'move', true, undefined, { note: choice.reason || note, ownSessionKept: true, preserveModel: model })
  },
  settling: (projectIds, on) => queue.setSettling(projectIds, on),
  gate: (projectIds, on, why) => toolGate.setClosedFor(projectIds, on, why === 'switch' ? SWITCH_DENY_REASON : USAGE_DENY_REASON),
  inFlight: (projectIds) => toolGate.inFlight(projectIds).filter((s) => chat.chatStatus(s.projectId).connected).length,
  liveAgents: (projectIds) => (loaded ? projectIds.flatMap((projectId) => chat.liveAgentTasks(projectId).map((agentId) => ({ projectId, agentId }))) : []),
  jobPaused: (agentId) => toolGate.jobPaused(agentId),
  // A Stop holds (stopHold.ts): a helper stopped on purpose is never part of a resume plan.
  // A helper being closed (closingArchiveCore.ts) is left out too: it archives once it stops, never picked back up.
  stopped: (projectId, agentId) => { const run = getActivity(projectId).runs.find((r) => r.id === agentId); return heldByStop(run) || !!run?.closing },
  releaseWaits: (projectIds) => void releaseAskWaits(projectIds, 'usage'),
  releasePermissions: (projectIds) => {
    for (const id of chat.releasePermissions(USAGE_DENY_REASON, projectIds)) toolGate.finish(id)
  },
  // Never stops a worker (it would count as you stopping it, and couldn't be resumed).
  interrupt: (projectIds) => chat.pauseAllChats(projectIds, { keepAgents: true }),
  prepareResume: (plan, p) => preparePausedWorkers(plan, p, (line) => console.log(`[usage pause] ${line}`)),
  // Notes and compactions within half the headroom that's left.
  shrinker: (account, projectIds, limit, percent) =>
    listProviderAccounts().some(a => a.id === account) ? null : createShrinker({
      projects: projectIds,
      account,
      limit,
      budget: async () => headroomBudget(percent, await perDollar(account, limit))
    }),
  stopChats: (projectIds) => {
    for (const id of projectIds) chat.stopChat(id)
  },
  openChat: async (projectId) => {
    await (await import('./accountContinuation')).prepareOrchestratorResume(projectId)
    await chat.openChat(findProject(projectId))
  },
  sendMessage: (projectId, text) => chat.sendMessage(findProject(projectId), text, [], { auto: true, continueWorkerModelJob: true }),
  carryOns: (projectId, tasks) => void import('./completionRequestBridge').then((m) => m.noteAppCarryOns(projectId, tasks)).catch(() => {}),
  notice: (projectId, text, tone) => chat.postNotice(projectId, text, tone),
  freshUsage: async (account, after) => {
    // Claude: the week decides whether the pause is over, never the old 5-hour session (shared/claudeUsage.ts).
    if (!listProviderAccounts().some(a => a.id === account)) {
      const limits = await freshUsage(account, after)
      return limits ? claudeDecisionLimits(limits) : limits
    }
    await readCodexUsage(account, true)
    return codexPauseLimits(listProviderAccounts().find(a => a.id === account)?.usage)
  },
  notify,
  load,
  save,
  emit: (views) => {
    if (ui && !ui.isDestroyed()) ui.send('usagePause:update', views)
    // A pause ended (its reset came, a fresh reading showed room, or Resume now): its account counts as free
    // again for placement and the bundle, so workers waiting for usage look again now, not at the next reading.
    const now = new Set(views.map((v) => v.account))
    const ended = [...pausedAccounts].some((a) => !now.has(a))
    pausedAccounts = now
    if (ended) void import('./workerResume').then((m) => m.workersUsageChanged()).catch(() => {})
    // Only projects whose work was running when it paused (view.working): an idle orchestrator on the same
    // account isn't asking for room, so it gets no card (it is asked if it starts again with no room).
    // A pause while another account has room shows no card at all (showsCard): its work is moving inside the bundle.
    for (const view of views) if (view.phase === 'paused' && showsCard(view)) for (const project of view.working ?? [])
      void import('./bundleFallback').then(m => m.offerBundleFallback(project, usagePauseText(view, Date.now()), 'interrupted')).catch(() => {})
  },
  now: Date.now,
  every: (ms, fn) => {
    const timer = setInterval(fn, ms)
    return () => clearInterval(timer)
  },
  log: (line) => {
    console.log(`[usage pause] ${line}`)
    keepLog(line)
  },
  // The saved pauses are checked once every module has loaded (see `loaded`).
  later: (fn) => {
    setImmediate(() => {
      try {
        fn()
      } catch (e) {
        console.error(`[usage pause] couldn't check the saved pauses: ${(e as Error).stack ?? e}`)
      }
    })
  }
})

// A project moved to another account: it leaves its old account's pause (and
// carries on there), or joins the new account's pause if that one is paused too.
setAccountMoveHook((projectId, from, to, message) => controller.moved(projectId, from, to, message))

// The scheduler and Next steps don't start anything in a paused project.
addPauseLookup((projectId) => (projectId ? controller.pausedWhy(projectId) : null))

if (!headless) {
  // A Claude reading trips the pause on its week only: Claude has no 5-hour session limit any more (shared/claudeUsage.ts).
  // A request Claude really refuses still does, whichever window it names (onRateLimited below).
  onUsage((limits, _at, _share, _source, account) => controller.noteUsage(account ?? DEFAULT_ACCOUNT, claudeDecisionLimits(limits)), { allAccounts: true })
  onCodexUsage((account, usage) => {
    const limits = codexPauseLimits(usage)
    if (limits?.length) controller.noteUsage(account, limits)
  })
  // A request refused for a limit (with no reading attached): the limit itself is reached, so
  // its work fails over inside the Claude bundle the same way (both account modes), and with no
  // room in the bundle it pauses until the reset, so the workers are parked instead of dying on the 429.
  onRateLimited((account, info: any) => {
    const label = info?.rateLimitType === 'seven_day' ? 'Week' : 'Session'
    // No reset time: looked at again in an hour (overThreshold).
    const resetsAt = typeof info?.resetsAt === 'number' ? new Date(info.resetsAt * 1000).toISOString() : ''
    controller.noteUsage(account ?? DEFAULT_ACCOUNT, [{ label, percent: 100, resetsAt }])
  })
  setInterval(() => void controller.tick().catch(() => {}), TICK_MS).unref()
  // Woken from sleep: look at once (each look compares the wall clock with the saved times, so a reset slept
  // through is acted on now, not one more interval later).
  try { powerMonitor.on('resume', () => setTimeout(() => void controller.tick().catch(() => {}), 5000).unref?.()) } catch { /* no power events here */ }
}

export const usagePauses = () => controller.views()
// The usage pause is deciding about, pausing, moving or holding this account's work now.
export const usagePauseHandling = (account: string) => controller.handling(account)
// The usage pause holding a project now, or null: only while it's still on the
// paused account and hasn't been carried on with since. Use this, not
// usagePauses().some(... projects.includes ...), for one project.
export const usagePauseOf = (projectId: string) => controller.pauseOf(projectId)
export const resumeUsagePause = (account: string) => controller.resumeNow(account)
export const keepUsagePaused = (account: string) => controller.keepPaused(account)
export const accountBundleMoved = (project: string, from: string, to: string) => controller.moved(project, from, to)

const codexPauseLimits = (usage: CodexUsage | undefined): UsageLimit[] | null => codexPauseLimitsAt(usage, Date.now())

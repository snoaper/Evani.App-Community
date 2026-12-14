// Burn mode (src/shared/burn.ts, src/main/burnCore.ts): wires the run to the
// real chats, Threads, Next steps, message queue, usage readings and window.
//
//   start     the Next steps tab's "Burn remaining usage", the sidebar, or EVANI AI
//             ("burn the next steps for Gauntlet", after you confirm). You pick
//             the account to burn; if the project is on another, it moves
//             there first (accounts.ts, its conversation goes along)
//   steps     each goes to the orchestrator like a step you send (it leaves
//             the list; nextsteps.ts), with burn mode's brief and worker
//   held      a step that ends with something only you may do (deploy, post,
//             delete data...) goes only as far as ready for review
//   block     burnGate.ts refuses commits, pushes, releases, anything outward
//             and questions to you while the project burns; each refusal is
//             logged in the run
//   ends      list done, usage at the auto-pause level (Settings), the usage
//             window reset, Evani.App paused the project, or you stopped it.
//             A notice in the chat, a notification, and the summary in Next steps.
// The last run per project is kept in <userData>/burn.json.

import { app, BrowserWindow, Notification, type WebContents } from 'electron'
import { safetyGuideNote, safetyLevel } from './safety'
import type { SafetyStep } from '../shared/safety'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { UsageLimit } from '../shared/types'
import type { BurnRun, BurnUsage, BurnView } from '../shared/burn'
import { autoPauseOf } from '../shared/shrink'
import { workerPolicyOf } from '../shared/workers'
import * as chat from './chat'
import { getActivity } from './activity'
import { getQueues } from './queueControl'
import { findProject, getNextSteps, getState } from './store'
import { accountOf } from './accountDirs'
import { accountLabel, listAccounts, switchProjectAccount } from './accounts'
import { isClaudeKeyAccount } from '../shared/claudeKeys'
import { getUsage, lastUsage } from './usage'
import { pausedWhy } from './pauseFlags'
import { markSent, returnToList } from './nextsteps'
import { repo } from './git'
import { headless } from './health'
import { toolGate } from './toolGate'
import { burnGate } from './burnGate'
import { chromeTargetUrl } from './chrome'
import { TICK_MS, createBurnController } from './burnCore'
import { onWorkPause, pauseWork, resumeWork, workPauseOf } from './workPause'
import { stopWork } from './stopWork'
import { triggerPending } from '../shared/stepTriggers'
import { stepPicturesFor } from './stepPictures'

let ui: WebContents | null = null

export function setBurnUi(webContents: WebContents): void {
  ui = webContents
}

const file = () => path.join(app.getPath('userData'), 'burn.json')

function load(): BurnRun[] {
  try {
    const saved = JSON.parse(fs.readFileSync(file(), 'utf8'))
    return saved?.version === 1 && Array.isArray(saved.runs) ? saved.runs : []
  } catch {
    return []
  }
}

function save(runs: BurnRun[]): void {
  fs.mkdirSync(path.dirname(file()), { recursive: true })
  fs.writeFileSync(`${file()}.tmp`, JSON.stringify({ version: 1, runs }, null, 2))
  fs.renameSync(`${file()}.tmp`, file())
}

// The week reading of an account (the latest one, if recent). Never the old 5-hour session: Claude has no such
// limit any more (shared/claudeUsage.ts), so a stale figure must not stop your burn or end it at its "reset".
function usageOf(account: string): BurnUsage | null {
  const reading = lastUsage(account)
  if (!reading) return null
  const pick = (label: string) => {
    const l = reading.limits.find((x: UsageLimit) => x.label === label && !x.model)
    const at = l ? Date.parse(String(l.resetsAt ?? '')) : NaN
    return l && Number.isFinite(Number(l.percent)) ? { percent: Number(l.percent), ...(Number.isFinite(at) ? { resetsAt: at } : {}) } : undefined
  }
  const week = pick('Week')
  return week ? { week } : null
}

// Permission prompts waiting for an answer, per project (chat.ts canUseTool).
const prompts = new Map<string, Map<string, { id: string; label: string; since: number; step?: SafetyStep }>>()
chat.onPermissionEvent((projectId, event) => {
  if (event.kind === 'stopped') return void prompts.delete(projectId)
  const list = prompts.get(projectId) ?? new Map()
  if (event.kind === 'asked') list.set(event.itemId, { id: event.itemId, label: event.label, since: Date.now(), step: event.step })
  else list.delete(event.itemId)
  prompts.set(projectId, list)
})

function notify(title: string, body: string): void {
  if (headless || !Notification.isSupported()) return
  const n = new Notification({ title, body })
  n.on('click', () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  })
  n.show()
}

const projectOf = (projectId: string) => getState().projects.find((p) => p.id === projectId)

const controller = createBurnController({
  now: Date.now,
  newId: randomUUID,
  exists: (projectId) => !!projectOf(projectId),
  projectName: (projectId) => projectOf(projectId)?.name ?? 'the project',
  projectPath: (projectId) => projectOf(projectId)?.path ?? '',
  account: (projectId) => accountOf(projectOf(projectId)),
  // Signed-in accounts (or ones not checked yet): the ones it can burn.
  // Never a Claude API-key account: it has no plan usage to burn, and it costs money per use.
  accounts: () => listAccounts(false).filter((a) => a.status !== 'signed-out' && !isClaudeKeyAccount(a)).map((a) => ({ id: a.id, label: a.label })),
  moveTo: async (projectId, account) => {
    await switchProjectAccount(projectId, account, 'move', false, `Burn mode: moved here to use ${accountLabel(account)}'s leftover usage.`)
    if (ui && !ui.isDestroyed()) ui.send('state:changed')
  },
  policy: (projectId) => workerPolicyOf(projectOf(projectId)),
  // Not ones with a start trigger still to come (stepTriggers.ts): they start by themselves.
  openSteps: (projectId) => getNextSteps(projectId).steps.filter((s) => s.status === 'open' && !triggerPending(s)),
  usage: usageOf,
  threshold: () => autoPauseOf(getState().settings).percent,
  pausedWhy: (projectId) => pausedWhy(projectId),
  project: (projectId) => {
    const s = chat.chatStatus(projectId)
    const q = getQueues()[projectId]
    return {
      connected: s.connected,
      starting: s.starting,
      failed: chat.chatReadiness(projectId).state === 'error',
      busy: s.busy,
      running: getActivity(projectId).runs.filter((r) => !r.endedAt).length,
      tasks: chat.liveTasks(projectId).length,
      queued: q ? q.chat.length + q.threads.filter((m) => m.state === 'queued').length : 0
    }
  },
  ensureChat: async (projectId) => {
    if (!chat.chatStatus(projectId).connected) await chat.openChat(findProject(projectId))
  },
  // Like the ↑ button: out of the list, then to the orchestrator (sent by Evani.App, not typed by you).
  send: async (projectId, step, text) => {
    const images = stepPicturesFor(projectId, step) // its pictures go too (unreadable: not sent, it stays open)
    markSent(projectId, step.id)
    chat.sendMessage(findProject(projectId), text, images, { auto: true })
  },
  // Stop now: the turn and its workers.
  interrupt: (projectId) => chat.pauseAllChats([projectId]),
  lastReply: (projectId) => chat.lastReply(projectId),
  runsSince: (projectId, since) => getActivity(projectId).runs.filter((r) => r.startedAt >= since),
  returnStep: (projectId, stepId) => void returnToList(projectId, stepId),
  permissionsWaiting: (projectId) => [...(prompts.get(projectId)?.values() ?? [])],
  declinePermissions: (projectId, reason) => {
    for (const id of chat.releasePermissions(reason, [projectId])) toolGate.finish(id)
  },
  // Your safety level and guide (safety.ts).
  safety: () => safetyLevel(),
  allowPermission: (projectId, id) => chat.answerPermission(projectId, id, true, undefined, 'app'),
  safetyGuideNote: (projectId) => safetyGuideNote(projectId),
  uncommitted: async (projectId) => {
    const project = projectOf(projectId)
    if (!project) return undefined
    try {
      const { git, prefix } = await repo(project.path)
      return (await git.status(prefix ? ['--', prefix] : [])).files.length
    } catch {
      return undefined
    }
  },
  setGate: (projectId, on) => burnGate.set(projectId, on),
  notice: (projectId, text, tone) => chat.postNotice(projectId, text, tone),
  notify,
  emit: (views: BurnView[]) => {
    if (ui && !ui.isDestroyed()) ui.send('burn:update', views)
  },
  load,
  save,
  log: (line) => console.log(`[burn] ${line}`)
})

// A burn run is going on in the project (Automatic accounts leave it where you put it: accountAuto.ts).
export const burning = (projectId: string): boolean => controller.isActive(projectId)

// What happens in the burning projects. Chrome on a local page (a dev server) is fine; on a real site it isn't.
burnGate.setChromeUrl(chromeTargetUrl)
burnGate.onBlocked((projectId, agent, block, detail) => controller.noteBlocked(projectId, agent, block, detail))
chat.onTurnEnd((projectId, outcome) => {
  if (controller.isActive(projectId)) controller.noteTurnEnd(projectId, outcome)
})
chat.onChatReady((projectId) => {
  if (controller.isActive(projectId)) void controller.advance(projectId)
})

// Keep the burning projects' usage readings fresh (getUsage asks at most as often as usage.ts allows).
let lastUsageAsk = 0
setInterval(() => {
  const burning = controller.views().filter((v) => v.phase !== 'ended')
  if (!burning.length) return
  if (Date.now() - lastUsageAsk > 60_000) {
    lastUsageAsk = Date.now()
    for (const account of new Set(burning.map((v) => v.account))) void getUsage(account).catch(() => {})
  }
  void controller.tick()
}, TICK_MS).unref()

// ---- The window's requests ----

export function registerBurn(handle: (channel: string, fn: (...args: any[]) => unknown) => void): void {
  handle('burn:list', () => controller.views())
  handle('burn:preview', async (projectId: string, account?: string) => {
    const project = findProject(String(projectId))
    // Fresh readings for the dialog (every account you could pick) when they can be had, else the latest.
    const ids = new Set([accountOf(project), ...listAccounts(false).map((a) => a.id)])
    await Promise.race([Promise.all([...ids].map((id) => getUsage(id).catch(() => null))), new Promise((r) => setTimeout(r, 4000))])
    return controller.preview(project.id, typeof account === 'string' && account ? account : undefined)
  })
  handle('burn:start', (projectId: string, account?: string) => controller.start(findProject(String(projectId)).id, typeof account === 'string' && account ? account : undefined))
  handle('burn:stop', async (projectId: string, mode: 'after-step' | 'now') => {
    const id = String(projectId)
    const run = controller.views().find((v) => v.projectId === id && v.phase !== 'ended')
    const step = run?.current ? run.steps.find((s) => s.stepId === run.current) : undefined
    const view = await controller.stop(id, mode === 'now' ? 'now' : 'after-step')
    // Stopped straight away: offer to remove what that step did (stopWork.ts), from its start.
    // (While paused, Stop ends the pause too.)
    if (mode === 'now' && (step || workPauseOf(id))) void stopWork(id, step ? { since: step.startedAt } : {}).catch((e) => console.log(`[burn] ${(e as Error).message}`))
    return view
  })
  // Pause / Resume the run together with the project's work (workPause.ts).
  handle('burn:pause', async (projectId: string) => {
    await pauseWork(findProject(String(projectId)).id)
    return controller.views()
  })
  handle('burn:resume', async (projectId: string) => {
    await resumeWork(findProject(String(projectId)).id)
    return controller.views()
  })
  handle('burn:dismiss', (projectId: string) => {
    controller.dismiss(String(projectId))
    return controller.views()
  })
}

// ---- Pause and Resume (workPause.ts) ----
// Pausing the project's work (Burn mode's Pause, the chat's, Threads', EVANI AI's)
// pauses the run with it, at its current step; Resume carries on from there.
// Stop while paused ends the run.
onWorkPause((projectId, event) => {
  if (!controller.isActive(projectId)) return
  if (event === 'paused') controller.pause(projectId)
  else if (event === 'resumed') controller.resume(projectId)
  else void controller.stop(projectId, 'now')
})

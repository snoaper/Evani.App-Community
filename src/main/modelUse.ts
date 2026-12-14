// The paid-model gate in the running app (modelUseCore.ts has the rules, src/shared/modelUse.ts the card):
//   request_model_use / model_use_catalog (modelUseTool.ts) -> the card with the user's other questions
//   and a notification; only the user's own click approves (never an automatic, EVANI AI or phone answer);
//   Approve is refused while the credits don't cover the estimate (the card offers Buy credits).
//   cloud_media_start (cloudMedia.ts) and run_worker_on_account with cloud_model (workerAccount.ts) use up
//   a grant through modelUseCaller.ts's paidGate.
//   A thread's end (its run ended, or the project's chat closed) expires its grants and closes its cards.
// Registered from index.ts. Grants live in memory only: a restart closes everything.

import { randomUUID } from 'node:crypto'
import { askMaxWaitMinutes } from '../shared/askUser'
import { awayOf } from '../shared/away'
import { creditText } from '../shared/modelUse'
import { getState } from './store'
import * as chat from './chat'
import { getActivity, onActivityChange, onHookEvent } from './activity'
import { onAttentionAnswer, onAttentionCheck, raiseAttention, settleAttention } from './askUserControl'
import { onReleaseAskWaits } from './askUserTool'
import { queue } from './queueControl'
import { getClient } from './evaniPlatform'
import { evaniCloudConnections } from './evaniCloudConnection'
import { ownerWordFor } from './ownerGrants'
import { createModelUse, isModelUseKey, mediaOptionEstimate, modelUseAnswerOf, type CatalogModel, type ModelUseEstimator } from './modelUseCore'
import { noteCaller, setLiveRunCheck, setPaidGate } from './modelUseCaller'
import { setModelUseHandlers } from './modelUseTool'
import { cloudCreditsAdded } from './cloudCredits'
import { evaniDailyStop, noteEvaniWallet } from './evaniDailyCredits'
import { setCloudMediaPreferences } from './cloudMediaTool'
import { cloudMediaPreferredOf } from '../shared/cloudMediaPreference'

type ManagedModel = NonNullable<ReturnType<typeof evaniCloudConnections>> extends { management(): Promise<infer M> } ? M extends { models: (infer X)[] } ? X : never : never

function priceText(m: ManagedModel): string | undefined {
  if (m.price) return `${m.price.maximum ? 'up to ' : ''}${creditText(m.price.credits)} credits per ${m.price.unit === 'second' ? 'second' : 'use'}`
  const t = m.tokenPrice
  if (t) return `${creditText(t.inputCreditsPerMillion)} credits per million words read and ${creditText(t.outputCreditsPerMillion)} per million written (roughly)`
  return undefined
}

async function catalog(): Promise<CatalogModel[]> {
  const connections = evaniCloudConnections()
  if (!connections) return []
  const view = await connections.management()
  return view.models.map((m) => {
    const price = priceText(m)
    return { id: m.id, label: m.label, role: m.role, state: m.state, active: m.active, mode: m.mode, capabilities: m.capabilities, ...(price ? { price } : {}) }
  })
}

async function balance(): Promise<number | null> {
  const status = await getClient().cloudStatus()
  noteEvaniWallet(status) // today's Evani credit spend, for the optional daily limit (evaniDailyCredits.ts)
  const n = status?.wallet?.state === 'available' ? status.wallet.availableCredits : null
  return typeof n === 'number' && Number.isFinite(n) ? n : null
}

const threadTitle = (projectId: string, agentId: string) =>
  agentId === 'orchestrator' ? 'Orchestrator' : getActivity(projectId).runs.find((r) => r.id === agentId)?.task || 'A thread'

export const modelUse = createModelUse({
  models: catalog,
  balance,
  dailyLimitStop: () => evaniDailyStop(),
  raise: (item) => !!raiseAttention(item),
  close: (key, why) => void settleAttention((r) => r.key === key, why),
  notify: (projectId, agentId, key, title, body) =>
    void raiseAttention({ source: 'modeluse', key, projectId, agentId, thread: threadTitle(projectId, agentId), fyi: true, original: { question: title, reason: body, impact: 'Nothing; this is just so you know what it really cost.' } }),
  tell: (projectId, agentId, text) => {
    if (agentId === 'orchestrator') queue.send(projectId, text, [], 'steer')
    else void queue.sendToThread(projectId, agentId, text, 'steer').catch(() => {})
  },
  threadTitle,
  away: () => awayOf(getState().settings).on,
  waitMs: () => askMaxWaitMinutes(getState().settings) * 60_000,
  preferred: () => cloudMediaPreferredOf(getState().settings.cloudMediaPreferred),
  // Stage 6 T4: the owner's own typed message named one of the offered models (tools.ownerWord; shadow notes it only).
  ownerWord: (projectId, agentId, options) => {
    for (const [option, o] of options.entries()) {
      const said = ownerWordFor(projectId, agentId, 'request_model_use', {}, { claim: { action: 'use-paid-model', target: `${o.modelId} ${o.label}`, credits: o.estimateCredits } })
      if (said) return { option, line: said.line }
    }
    return null
  },
  later: (ms, fn) => {
    const t = setTimeout(fn, ms)
    return () => clearTimeout(t)
  },
  newId: randomUUID,
  now: Date.now
})

// Evani.App's own quote for a media option (modelUseCore.ts's mediaOptionEstimate: it follows the settings
// the agent named), shown next to the agent's estimate; the balance check uses the larger.
export function setModelUseEstimator(fn: ModelUseEstimator | undefined): void {
  modelUse.setEstimator(fn)
}
setModelUseEstimator(mediaOptionEstimate)

setPaidGate(modelUse)
// cloud_media_models marks the user's preferred model per kind of output.
setCloudMediaPreferences(() => cloudMediaPreferredOf(getState().settings.cloudMediaPreferred))
setLiveRunCheck((projectId, runId) => getActivity(projectId).runs.some((r) => r.id === runId && !r.endedAt))
setModelUseHandlers({
  request: (projectId, agentId, args, signal) => modelUse.request(projectId, agentId, args, signal),
  mine: (projectId, agentId) => modelUse.mine(projectId, agentId),
  catalog,
  balance: () => balance().catch(() => null),
  preferences: () => ({ preferred: cloudMediaPreferredOf(getState().settings.cloudMediaPreferred), cloudFirst: cloudCreditsAdded() })
})

onHookEvent((project, event, _activity, input) => {
  if (event === 'PreToolUse') noteCaller(project.id, input)
})

// Only the user's own click on the card: never an automatic, EVANI AI, away or agent answer (modelUseAnswerOf).
onAttentionAnswer('modeluse', (r) => {
  if (r.fyi) return 'app' // a heads-up (the real cost): nothing to decide
  const a = modelUseAnswerOf(r)
  modelUse.answered(r.key, a.option, a.byUser)
  return 'app'
})

// Approve is taken only while the credits cover that option's estimate (the card stays open otherwise).
onAttentionCheck('modeluse', (r, option) => (r.fyi || !isModelUseKey(r.key) ? null : modelUse.precheck(r.key, option)))

// Paused or stopped work: waiting calls return now ("no answer yet"); the cards stay open.
chat.onReleasePermissions((projectIds, agentId) => {
  modelUse.release(projectIds, agentId)
  return []
})
onReleaseAskWaits((projectIds) => modelUse.release(projectIds))

// A thread's end: its unused grants expire and its open requests close.
onActivityChange((projectId, activity) => {
  for (const agentId of modelUse.holders(projectId)) {
    if (agentId === 'orchestrator') continue
    const run = activity.runs.find((r) => r.id === agentId)
    if (run?.endedAt) modelUse.threadEnded(projectId, agentId)
  }
}, 'model use')
chat.onChatEnded((projectId) => modelUse.threadEnded(projectId, 'orchestrator'))

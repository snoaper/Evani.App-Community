// The buttons on the safety-check card (src/shared/safeguardBlock.ts,
// SafeguardCard.tsx), and trying again by itself before the card shows
// (src/shared/safeguardRetry.ts).
//   Start a new session   a fresh conversation for the project on the same
//                         account, seeded with the visible messages so far
//                         (text only, never thinking) minus the stopped one.
//                         The old conversation stays in the Transcript.
//   Switch model          the running orchestrator uses the model you picked.
//   Automatic tries       (Settings > Chat & agents, on unless turned off) up to
//                         three quiet fresh starts for one request, with the
//                         stopped message sent again unchanged: the same model,
//                         then Opus 5.5, then the next model that's on
//                         (safeguardRetry.ts). Through: one small "Retried on …"
//                         note and the chat stays on that model. All stopped:
//                         the card, saying so, with each try in its Details.

import { randomUUID } from 'node:crypto'
import type { AppState, ChatState } from '../shared/types'
import { SUGGEST_MODELS, WORKER_MODEL_INFO, type WorkerModel } from '../shared/workers'
import { safeguardFreshSeed, switchedText, type SafeguardCard } from '../shared/safeguardBlock'
import { isOwnRequest, safeguardRetryOn } from '../shared/safeguardRetry'
import { RESEND_ACTION } from '../shared/noticeSource'
import { createSafeguardRetry } from './safeguardRetryCore'
import * as chat from './chat'
import { modelSwitchNote } from '../shared/cacheAware'
import { automaticModels, currentList } from '../shared/modelToggles'
import { builtinCatalog, catalogModelName } from '../shared/modelCatalog'
import { accountOf, findSessionFile, projectsDirFor, recentExchanges } from './accountDirs'
import { pausedWhy } from './pauseFlags'
import { findProject, getState, setProjectSession } from './store'

const starting = new Set<string>()

// Why a fresh start can't go ahead now (null: it can).
function blockedNow(projectId: string): string | null {
  if (starting.has(projectId)) return 'A new session is already starting.'
  const status = chat.chatStatus(projectId)
  if (status.busy || status.compacting) return 'The agent is working; try again once this turn has finished.'
  const workers = chat.liveTasks(projectId).length
  if (workers) return `${workers === 1 ? 'An agent is' : `${workers} agents are`} still working. Try again once ${workers === 1 ? 'it has' : 'they have'} finished.`
  const paused = pausedWhy(projectId)
  if (paused) return `Work is paused (${paused}).`
  return null
}

// A new conversation on the same account (Manual or Automatic assignment is left as it is);
// `then` sends its first message. The visible messages so far go to `seed`.
// `model`: the new session runs on it (an automatic try); `note`: a notice first, if any.
async function freshStart(projectId: string, then: (exchanges: { role: 'user' | 'assistant'; text: string }[]) => void, note?: string, model?: string): Promise<void> {
  const why = blockedNow(projectId)
  if (why) throw new Error(why)
  starting.add(projectId)
  try {
    const project = findProject(projectId)
    const old = project.sessionId
    const file = old ? findSessionFile(projectsDirFor(accountOf(project)), project.path, old) : null
    const exchanges = file ? recentExchanges(file) : []
    chat.forgetChat(projectId)
    setProjectSession(projectId, randomUUID())
    try {
      await chat.openChat(findProject(projectId))
    } catch (e) {
      chat.forgetChat(projectId)
      if (old) setProjectSession(projectId, old)
      await chat.openChat(findProject(projectId)).catch(() => {})
      throw new Error(`Couldn’t start the new session: ${(e as Error).message}`)
    }
    // The model is kept for the new session even before it's running (it starts on it).
    if (model) await chat.setChatModel(projectId, model).catch((e) => console.log(`[safeguard] ${projectId}: model for the new session: ${(e as Error).message}`))
    if (note) chat.postNotice(projectId, note)
    then(exchanges)
  } finally {
    starting.delete(projectId)
  }
}

export async function freshAfterSafeguard(projectId: string): Promise<{ chat: ChatState; state: AppState }> {
  await freshStart(
    projectId,
    (exchanges) => {
      const seed = safeguardFreshSeed(exchanges)
      chat.sendMessage(findProject(projectId), seed.text, [], { auto: true, shown: seed.shown, continueWorkerModelJob: true })
    },
    'Started a new session after the safety check. The previous conversation is in the Transcript.'
  )
  return { chat: await chat.openChat(findProject(projectId)), state: getState() }
}

const ID = /^(req|msg)_[A-Za-z0-9]{8,64}$/

export async function switchModelAfterSafeguard(projectId: string, card: SafeguardCard, model: WorkerModel): Promise<void> {
  // The chat switch offers Opus, Sonnet and Haiku (a chat's own picker has every model).
  if (!SUGGEST_MODELS.includes(model)) throw new Error('Pick one of the listed models.')
  const when = await chat.setChatModel(projectId, WORKER_MODEL_INFO[model].id)
  // Where the stop came from: what the card was given, never what the page sent back.
  const source = chat.cardSource(projectId, String(card.id))
  const clean: SafeguardCard = {
    id: String(card.id),
    state: 'switched',
    switchedTo: model,
    ...(source ? { source } : {}),
    ...(card.requestId && ID.test(card.requestId) ? { requestId: card.requestId } : {}),
    ...(card.messageId && ID.test(card.messageId) ? { messageId: card.messageId } : {}),
    ...(typeof card.category === 'string' && /^[a-z][a-z0-9_-]{1,40}$/i.test(card.category) ? { category: card.category } : {}),
    // The tries so far stay in its Details (only their plain fields, checked).
    ...(Array.isArray(card.attempts)
      ? {
          attempts: card.attempts.slice(0, 8).map((a) => ({
            ...(typeof a?.model === 'string' ? { model: a.model.slice(0, 60) } : {}),
            ...(a?.requestId && ID.test(a.requestId) ? { requestId: a.requestId } : {}),
            ...(a?.messageId && ID.test(a.messageId) ? { messageId: a.messageId } : {}),
            ...(typeof a?.category === 'string' && /^[a-z][a-z0-9_-]{1,40}$/i.test(a.category) ? { category: a.category } : {})
          }))
        }
      : {})
  }
  chat.postItem(projectId, { kind: 'safeguard', id: clean.id, card: clean })
  // Mid-reply it waits for the reply to end, so that reply keeps its prompt cache (shared/cacheAware.ts).
  chat.postNotice(projectId, when === 'later' ? modelSwitchNote('later') : when === 'now' ? `${switchedText(model)} ${modelSwitchNote('now')}` : switchedText(model), 'info', undefined, {
    source,
    // Switching never sends the stopped message again: it goes again only when you send it.
    next: RESEND_ACTION
  })
}

// ---- Trying again by itself (safeguardRetryCore.ts) ----

const retry = createSafeguardRetry<chat.SendOptions>({
  on: () => safeguardRetryOn(getState().settings),
  workersLive: (projectId) => chat.liveTasks(projectId).length,
  paused: (projectId) => pausedWhy(projectId),
  lastSentId: (projectId) => chat.userMessages(projectId).at(-1)?.itemId,
  stops: (projectId) => chat.chatStops(projectId),
  blockedNow,
  schedule: (ms, fn) => void setTimeout(fn, ms),
  // Claude's own models that are on (Automatic), never one you turned off or keep for your own picks.
  enabledModels: () => automaticModels((currentList() ?? builtinCatalog()).models).map((m) => m.id),
  modelName: (id) => (currentList() ?? builtinCatalog()).models.find((m) => m.id === id)?.name ?? catalogModelName(id),
  freshStart,
  send: (projectId, text, images, options) => chat.sendMessage(findProject(projectId), text, images, options),
  showCard: (projectId, block, fallback, attempts, source) => chat.showSafeguardCard(projectId, block, fallback, attempts, source),
  notice: (projectId, text, detail, extra) => chat.postNotice(projectId, text, 'info', detail, extra),
  log: (line) => console.log(`[safeguard] ${line}`)
})

// The chat asks when a turn is stopped: true if a try is on its way.
chat.onSafeguardStop((projectId, stop) => retry.stopped(projectId, stop))
// A try's turn ended well.
chat.onSafeguardRecovered((projectId, o) => retry.recovered(projectId, o))
// A new message of yours: a new request with its own three tries.
chat.onMessageSent((projectId, _text, options) => {
  if (isOwnRequest(options as { auto?: boolean; safeguardAttempt?: number })) retry.newRequest(projectId)
})

// Wires keeping orchestrator conversations short (src/shared/autoTidy.ts) to
// the real chats:
//   - auto-tidy: after each turn that ends normally, a few seconds later, if
//     the conversation is past its threshold and everything is quiet, it's
//     compacted (shrinkControl.compactOne, the same as before a pause) with
//     COMPACT_FOCUS; the chat says "Tidied the conversation: 412k → 38k tokens"
//     (contextInfo.ts, expectTidy).
//   - "New conversation with handoff" (freshConversationCore.ts).

import { randomUUID } from 'node:crypto'
import type { AppState } from '../shared/types'
import { HANDOFF_NOTE_REQUEST, HANDOFF_SHOWN, TIDYING_NOTICE, cacheIsHot, normalizeTidyPercent, tidyDecision, tidyPercentOf } from '../shared/autoTidy'
import { COMPACT_FOCUS } from '../shared/handoffNote'
import * as chat from './chat'
import { expectTidy, getContextInfo } from './contextInfo'
import { pausedWhy } from './pauseFlags'
import { getQueues } from './queueControl'
import { compactOne } from './shrinkControl'
import { findProject, getState, setProjectSession, updateState } from './store'
import { freshBlocker, freshStatus, startFreshConversation, type FreshDeps, type FreshFailure } from './freshConversationCore'
import { nextTurnEnd, reportsPending } from './turnEvents'
import { closeAsks, pendingAsks, removeAsks, restoreAsks } from './askUserControl'
import { claudeHeldBy, withdrawClaudeDispatch } from './accountAuto'
import { withdrawOtherDispatch } from './orchestratorOutbox'
import { holdsOrchestrator } from '../shared/chatSendGate'
import { CARRIED_WAIT_TEXT, CARRIED_WHY, type FreshHandoffResult, type HandoffQuestion } from '../shared/handoffReasons'
import type { AskRequest } from '../shared/askUser'

const SETTLE_MS = 4000 // after a turn ends: let queued messages and worker notices go first
const NOTE_TIMEOUT_MS = 4 * 60 * 1000

// ---- Auto-tidy ----

const lastTidy = new Map<string, number>()
const timers = new Map<string, ReturnType<typeof setTimeout>>()
const running = new Set<string>()

chat.onReplyDone((projectId) => {
  clearTimeout(timers.get(projectId))
  timers.set(
    projectId,
    setTimeout(() => {
      timers.delete(projectId)
      void maybeTidy(projectId).catch(() => {})
    }, SETTLE_MS)
  )
})

async function maybeTidy(projectId: string): Promise<void> {
  if (running.has(projectId)) return
  const project = getState().projects.find((p) => p.id === projectId)
  if (!project) return
  // Codex manages its own limit unless this project has an explicit threshold. No
  // guessed cache expiry or implicit extra request from the Claude default.
  const percent = project.chatAccount ? normalizeTidyPercent(project.tidyPercent) : tidyPercentOf(getState().settings, project)
  if (!percent) return
  const account = project.chatAccount
  const codex = account ? chat.codexChatContext(projectId) : undefined
  const info = project.chatAccount ? null : await getContextInfo(project).catch(() => null)
  const window = info?.window ?? codex?.window
  const used = info?.compacted?.post ?? info?.used ?? codex?.used
  if (!window || used === undefined || findProject(projectId).chatAccount !== account) return
  const status = chat.chatStatus(projectId)
  const now = Date.now()
  const decision = tidyDecision({
    percent,
    used,
    window,
    connected: status.connected && !status.starting,
    busy: status.busy,
    compacting: status.compacting || !!info?.compacting,
    cacheHot: info ? cacheIsHot(info, now) : 'native',
    paused: pausedWhy(projectId),
    reportsPending: reportsPending(projectId),
    queued: getQueues()[projectId]?.chat.length ?? 0,
    lastTidyAt: lastTidy.get(projectId),
    now
  })
  if (!decision.tidy) return
  running.add(projectId)
  lastTidy.set(projectId, now) // a failed try counts too: no retrying every turn
  try {
    if (codex) {
      await chat.compactChat(projectId, '', { quiet: true })
      return
    }
    expectTidy(projectId)
    const sizes = await compactOne(projectId, COMPACT_FOCUS, { wait: false, quiet: true, notice: TIDYING_NOTICE })
    if (!sizes) expectTidy(projectId, false)
  } catch {
    if (!codex) expectTidy(projectId, false)
  } finally {
    running.delete(projectId)
  }
}

// A project's own threshold (0: off; null: follow Settings).
export function setProjectTidyPercent(projectId: string, value: number | null): AppState {
  const clean = value === null ? undefined : normalizeTidyPercent(value)
  return updateState((s) => {
    const p = s.projects.find((x) => x.id === projectId)
    if (!p) return
    if (clean === undefined) delete p.tidyPercent
    else p.tidyPercent = clean
  })
}

// ---- New conversation with handoff ----

const switching = new Set<string>()
// The note request, however it ends (a carry-over adds its questions): a held copy is found by its start.
const isNoteRequest = (text: string): boolean => text.startsWith(HANDOFF_NOTE_REQUEST)

// The orchestrator's own open questions and permissions: they hold every message to it (shared/chatSendGate.ts).
function openQuestions(projectId: string): HandoffQuestion[] {
  return pendingAsks(projectId)
    .filter(holdsOrchestrator)
    .map((r) => ({
      id: r.id,
      question: (r.question || r.original?.question || 'a question').trim(),
      // An ask_user card can be carried over; a permission prompt or a blocked step stops the orchestrator mid-step.
      carriable: (r.source || 'ask') === 'ask',
      ...(r.blocking ? { waiting: true } : {})
    }))
}

function freshDeps(projectId: string): FreshDeps {
  const project = findProject(projectId)
  const account = project.chatAccount
  const provider = project.chatProvider
  const withdraw = account || provider ? withdrawOtherDispatch : withdrawClaudeDispatch
  const sessionId = () => {
    const p = findProject(projectId)
    return account ? p.codexSessionIds?.[account] : p.sessionId
  }
  return {
    status: () => freshStatus(chat.chatStatus(projectId), running.has(projectId)),
    workersRunning: () => chat.liveTasks(projectId).length,
    paused: () => pausedWhy(projectId),
    heldBy: () => claudeHeldBy(projectId),
    openQuestions: () => openQuestions(projectId),
    closeQuestions: (ids) => closeAsks((r) => r.projectId === projectId && ids.includes(r.id), CARRIED_WHY, CARRIED_WAIT_TEXT),
    // Back as they were, still waiting for you (their calls ended, so an answer goes as a message).
    restoreQuestions: (closed) => {
      const items = (closed as AskRequest[]).map((r) => ({ ...r, state: 'pending' as const, resolvedWhy: undefined, answeredAt: undefined }))
      const ids = new Set(items.map((r) => r.id))
      removeAsks((r) => ids.has(r.id))
      restoreAsks(items)
    },
    turnEnd: (ms) => nextTurnEnd(projectId, ms),
    sessionId,
    askNote: async (request, o) => {
      // An earlier try's request still held (it never went): taken back, so it can't go later or block this one.
      withdraw(projectId, isNoteRequest)
      const before = chat.lastReply(projectId)?.id
      const ended = nextTurnEnd(projectId, NOTE_TIMEOUT_MS)
      chat.sendMessage(findProject(projectId), request, [], { auto: true, shown: HANDOFF_SHOWN, continueWorkerModelJob: true, goesFirst: true, ...(o?.pastQuestions ? { pastQuestions: true } : {}) })
      const outcome = await ended
      if (outcome === 'timeout') {
        // Never sent (something held it all along): taken back, and nothing to stop.
        const held = withdraw(projectId, (t) => t === request)
        if (held.length) return { text: null, held: held[0].reason ?? '' }
        await chat.interrupt(projectId, 'app').catch(() => {})
      }
      const reply = chat.lastReply(projectId)
      return { text: outcome === 'ok' && reply && reply.id !== before ? reply.text : null, outcome }
    },
    newSessionId: randomUUID,
    switchTo: async (sessionId) => {
      const current = findProject(projectId)
      if (current.chatAccount !== account || current.chatProvider !== provider) throw new Error('The active chat account changed.')
      if (account) {
        const from = current.codexSessionIds?.[account]
        if (!from) throw new Error('There is no saved Codex conversation to hand off.')
        return chat.freshCodexChat(projectId, account, from)
      }
      const old = findProject(projectId).sessionId
      chat.forgetChat(projectId)
      setProjectSession(projectId, sessionId)
      try {
        await chat.openChat(findProject(projectId))
      } catch (e) {
        // Back to the old conversation.
        chat.forgetChat(projectId)
        if (old) setProjectSession(projectId, old)
        await chat.openChat(findProject(projectId)).catch(() => {})
        throw e
      }
    },
    // The new conversation's first message goes first, past any question still open (its card closes right after).
    seed: (text, shown) => chat.sendMessage(findProject(projectId), text, [], { auto: true, shown, continueWorkerModelJob: true, goesFirst: true, pastQuestions: true })
  }
}

// The dialog's check as it opens: what would stop it now (an open question first), or null. Nothing is sent.
export function newConversationBlocker(projectId: string): FreshFailure | null {
  return freshBlocker(freshDeps(projectId))
}

export async function newConversationWithHandoff(projectId: string, o: { carryOver?: boolean } = {}): Promise<FreshHandoffResult> {
  if (switching.has(projectId)) throw new Error('A new conversation is already being started.')
  switching.add(projectId)
  try {
    const result = await startFreshConversation(freshDeps(projectId), o)
    // The dialog shows why, in its own words (shared/handoffReasons.ts), with the questions for its buttons.
    if (!result.ok) return result
    lastTidy.delete(projectId)
    chat.postNotice(
      projectId,
      `Started a new conversation from the handoff note. The previous one is in the Transcript.${result.carried ? ` ${result.carried === 1 ? 'The open question was' : `${result.carried} open questions were`} carried over, so ${result.carried === 1 ? 'it' : 'they'}'ll be asked again here.` : ''}`
    )
    return { ok: true, chat: await chat.openChat(findProject(projectId)), state: getState() }
  } finally {
    switching.delete(projectId)
  }
}

// Evani.App's own messages for an OpenAI (Codex) or own-model orchestrator: worker reports, hand-over notices,
// help and thread-check notices, agent messages. Like a Claude orchestrator's (accountAuto.ts dispatchController),
// each is kept on disk until the orchestrator has read it, goes when its chat is open and free, survives a stop and
// a restart, and goes together with others waiting for the same task. The same core decides (claudeDispatchCore.ts);
// there is no account placement here, so a message always stays on the chat's own account. The owner's own messages
// keep their direct path (they show and send at once, as typed).
import { createHash, randomUUID } from 'node:crypto'
import * as chat from './chat'
import { createClaudeDispatch } from './claudeDispatchCore'
import { getState, getThreadMarks, updateState } from './store'
import { getActivity } from './activity'
import { pendingAsks } from './askUserControl'
import { cardHolds, chatSendWait } from '../shared/chatSendGate'
import { noteHandoverNotice, setHandoverNoticeSeed } from '../shared/handoverNotice'
import type { ClaudePendingDispatch } from '../shared/claudePlacement'
import { outboxDelivered, outboxExpired, outboxHeld, outboxLost } from './outboxEvents'
import { getProviderCredential } from './providerAccounts'
import { findCodexRolloutSoon, hasCodexDeliveryReceipt } from './codexTranscriptCore'

const handoverOf = (row: ClaudePendingDispatch) => typeof row.options?.handoverOf === 'string' ? row.options.handoverOf : undefined
let outbox: ReturnType<typeof createClaudeDispatch> | undefined
function controller(): ReturnType<typeof createClaudeDispatch> {
  return outbox ??= createClaudeDispatch({
    load: () => getState().appOutbox ?? [],
    recoveryFacts: id => ({ runs: getActivity(id).runs, marks: getThreadMarks(id) }),
    save: rows => { updateState(s => { s.appOutbox = rows }) },
    current: row => {
      const p = getState().projects.find(p => p.id === row.job.project)
      if (!p || !p.chatAccount && !p.chatProvider) return undefined // gone, or back on Claude (handOff)
      const status = chat.chatStatus(p.id)
      // As for a Claude orchestrator (accountAuto.ts): a helper's request (pastQuestions) goes past its own open question.
      const askOpen = cardHolds(row.options, pendingAsks(p.id))
      const wait = chatSendWait({ busy: status.busy, starting: status.starting, stopped: status.retryStopped, compacting: status.compacting, switching: false, usagePausing: false, askOpen })
      const account = p.chatAccount || p.chatProvider!
      return { owner: `${p.id}:${account}`, account, open: status.open, safe: !wait, why: wait?.why, model: row.job.model, stop: chat.chatStops(p.id) }
    },
    refresh: async () => {},
    reserve: job => ({ account: job.current }),
    release: () => {},
    started: () => {},
    move: async () => { throw new Error('An OpenAI or own-model chat does not move account here.') },
    send: row => {
      const p = getState().projects.find(p => p.id === row.job.project)
      if (!p) throw new Error('Its project is gone, so this message was not sent.')
      chat.sendAdmittedOther(p, row.text, row.images ?? [], { ...row.options as chat.SendOptions, ...(row.sentAs ? { deliveryId: row.sentAs } : {}) })
    },
    // Waiting for its turn is silent (the chat shows it is busy); only a message that won't go by itself is said.
    held: (row, reason) => { outboxHeld({ project: row.job.project, options: row.options }, reason); if (row.state === 'uncertain') chat.postNotice(row.job.project, reason, 'error') },
    delivered: row => { outboxDelivered({ project: row.job.project, options: row.options }); const of = handoverOf(row); if (of) noteHandoverNotice(row.job.project, of, 'delivered') },
    lost: (row, why) => { outboxLost({ project: row.job.project, options: row.options }, why); const of = handoverOf(row); if (of) noteHandoverNotice(row.job.project, of, 'lost', why) },
    uncertainReason: 'Evani restarted before it could confirm delivery of one of its own messages to this chat. The message is held to avoid repeating work.',
    inConversation: async (row) => {
      const project = getState().projects.find((item) => item.id === row.job.project)
      const account = row.job.current
      if (!project || !row.sentAs || project.chatAccount !== account) return undefined
      const threadId = project.codexSessionIds?.[account]
      const startedAt = project.codexSessionStartedAt?.[account]
      if (!threadId || !startedAt) return undefined
      const credential = getProviderCredential(account)
      if (credential.method !== 'subscription') return undefined
      const file = await findCodexRolloutSoon({ home: credential.codexHome, startedAt, projectPath: project.path, threadId })
      // Absence is inconclusive, particularly for an older runtime or a partially flushed transcript.
      return file && await hasCodexDeliveryReceipt(file, threadId, row.sentAs) ? true : undefined
    },
    // A thread-check notice that ran out unsent (outboxEvents.ts): its threads may be named again, freshly.
    expired: row => outboxExpired({ project: row.job.project, options: row.options }),
    // Back on Claude: the Claude outbox takes it (chat.sendMessage routes it there).
    handOff: row => {
      const p = getState().projects.find(p => p.id === row.job.project)
      if (!p || p.chatAccount || p.chatProvider) return false
      const { deliveryId: _, ...options } = row.options as chat.SendOptions
      chat.sendMessage(p, row.text, row.images ?? [], options)
      return true
    },
    later: project => { setTimeout(() => void outbox?.drain(project), 3000).unref?.() },
    newId: randomUUID
  })
}

// A timed-out handoff note must not be sent later into a different conversation.
export function withdrawOtherDispatch(projectId: string, pick: (text: string) => boolean): { reason?: string }[] {
  if (!getState().appOutbox?.some(r => r.job.project === projectId)) return []
  return controller().withdraw(projectId, row => pick(row.text)).map(r => ({ ...(r.reason ? { reason: r.reason } : {}) }))
}

chat.onOtherDispatch((p, text, images, options) => {
  // The same notice waiting twice goes once (as for a Claude orchestrator).
  const id = options.submissionId ? `chat:${options.submissionId}` : `outbox:auto:${p.id}:${p.activeWorkerModelJob || ''}:${createHash('sha256').update(text).digest('hex')}`
  const account = p.chatAccount || p.chatProvider || 'own'
  void controller().enqueue({ job: { id, project: p.id, owner: `${p.id}:${account}`, model: '', current: account, estimate: 0, automatic: false }, text, images, options: { ...options }, state: 'pending', stop: chat.chatStops(p.id) })
})
chat.onInputsTaken((project, ids) => { outbox?.taken(project, ids) })
chat.onTurnEnd((project, outcome) => {
  outbox?.ended(project, outcome)
  setTimeout(() => void outbox?.drain(project), 0).unref?.()
})
chat.onChatReady(project => {
  if (getState().appOutbox?.some(r => r.job.project === project)) void controller().drain(project)
})
// After a restart, a hand-over notice still saved here is 'waiting' (its thread isn't marked handed on yet).
setHandoverNoticeSeed(() => (getState().appOutbox ?? []).filter(r => r.state !== 'uncertain' && handoverOf(r)).map(r => ({ projectId: r.job.project, runId: handoverOf(r)! })))

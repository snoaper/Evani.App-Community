import { getState, findProject } from './store'
import { effectiveClaudeModel } from './modelFallbackNow'
import { accountOf } from './accountDirs'
import { autoPauseOf } from '../shared/shrink'
import { codexCapacity } from '../shared/codexUsage'
import { freeRoomFirst } from '../shared/workerSpend'
import { codexAccountReading } from '../shared/providers'
import { headroom, rankAccounts, usedPercent } from '../shared/accountPolicy'
import * as chat from './chat'
import { toolGate } from './toolGate'

export async function codexContinuationAccount(current: string, model?: string): Promise<string> {
  const a = await import('./providerAccounts'), pause = autoPauseOf(getState().settings), limit = pause.enabled ? pause.percent : 100
  // credits: whether an account on its credits counts. Credits are money (ASK-27): a continuation goes to included plan
  // room first, on this account or another; only with none anywhere does it stay on credits, and then the worker spend
  // check (workerSpendGate.ts, in runCodexWorker) asks for the owner's Yes before anything is spent.
  const fits = (id: string, credits: boolean) => {
    const account = a.listProviderAccounts().find(x => x.id === id)
    const state = account ? codexCapacity(account.usage, Date.now()).state : 'unknown'
    if (!account || account.provider !== 'openai' || account.method !== 'subscription' || account.status !== 'connected'
      || (state !== 'plan' && state !== 'credits') || model && !a.codexModelsFor(id).some(m => m.id === model)) return false
    // Credits the account holds have no plan percentage: they are room (the owner, 2026-11-14, QQ-07), but paid room.
    if (state === 'credits') return credits
    const reading = codexAccountReading(account, Date.now())
    return (usedPercent(reading) ?? 100) + 3 <= limit && (headroom(reading) ?? 0) >= 3
  }
  await a.readCodexUsage(current, true)
  if (fits(current, false)) return current // keep the existing context; do not balance a resumed turn
  const automatic = getState().settings.accountMode === 'automatic'
  const alternatives = automatic ? a.listProviderAccounts().filter(x => x.id !== current && x.provider === 'openai' && x.method === 'subscription' && x.status === 'connected') : []
  if (alternatives.length) await Promise.all(alternatives.map(x => a.readCodexUsage(x.id).catch(() => {})))
  const best = (credits: boolean) => rankAccounts(a.listProviderAccounts().filter(x => alternatives.some(y => y.id === x.id) && fits(x.id, credits)).map(x => codexAccountReading(x, Date.now())), true)[0]?.id
  const picked = freeRoomFirst(current, fits, best)
  if (picked) return picked
  throw Error('No OpenAI account has confirmed room for this continuation. Its saved context and queued work are kept.')
}

// Called before opening a paused orchestrator. Claude's dispatch admission then copies its
// conversation if it needs to move; Codex must choose before opening its account-specific thread.
export async function prepareOrchestratorResume(project: string): Promise<void> {
  const p = findProject(project)
  if (p.chatProvider) return
  if (!p.chatAccount) {
    const c = await import('./claudePlacement')
    await c.refreshClaudePlacement()
    const model = effectiveClaudeModel(chat.chatModel(project) || p.chatModel || 'claude-opus-5-5')
    const selected = c.placeClaude({ ...c.placementJob(p, `chat:resume:${project}`, model, 2), continuing: true }, false, !!p.chatModelUserSelected)
    if ('hold' in selected) {
      c.explainClaudeHold(project, `resume:${project}`, selected.hold, 'resume')
      throw Error(selected.hold)
    }
    if (selected.account !== accountOf(p)) {
      if (chat.chatStatus(project).busy || toolGate.inFlight([project]).length) return // the queued dispatch moves at its safe boundary
      await (await import('./accounts')).switchProjectAccount(project, selected.account, 'move', false, undefined, { preserveModel: model, ownSessionKept: true })
    }
    return
  }
  const next = await codexContinuationAccount(p.chatAccount, p.chatCodexModel)
  if (next !== p.chatAccount) {
    if (chat.chatStatus(project).busy || toolGate.inFlight([project]).length) return
    await (await import('./codexChatControl')).setProjectChatAccount(project, next, { preserveConversation: true })
  }
}

import type { AppState } from '../shared/types'
import { getState, updateState, findProject } from './store'
import { listProviderAccounts, codexModelsFor, readCodexUsage } from './providerAccounts'
import { openAiUnusable, workerModelProblem } from '../shared/projectAccounts'
import { defaultCodexModel } from '../shared/providers'
import * as chat from './chat'
import { chatEngineChoice } from '../shared/chatEngine'
import { migrateChatOrchestrator, rememberChatOrchestrator, selectAccountOrchestrator, orchestratorKey } from '../shared/accountOrchestrator'
import { applyOrchestratorDefault } from '../shared/modelDefaults'
import { getProviderModelGroups } from './providerModelSettings'
import { getProviderCredential } from './providerAccounts'
import { copyCodexConversation } from './codexAccountContinuationCore'
import { saveCodexThread } from '../shared/codexConversation'

export async function setProjectChatAccount(projectId: string, account: string | null, options: { preserveConversation?: boolean } = {}): Promise<AppState> {
  const project = findProject(projectId)
  if ((project.chatAccount ?? null) === account) return getState()
  if (account) await readCodexUsage(account, true)
  const selected = account ? listProviderAccounts().find((a) => a.id === account && a.provider === 'openai') : undefined
  if (account && !selected) throw new Error('That OpenAI account is no longer available.')
  if (selected) { const why = openAiUnusable(selected); if (why) throw new Error(why) }
  const model = selected ? options.preserveConversation && project.chatCodexModel || defaultCodexModel(codexModelsFor(selected.id))?.id : undefined
  if (options.preserveConversation && selected && model && !codexModelsFor(selected.id).some(m => m.id === model)) throw Error('The next account cannot resume the saved model. Work remains queued.')
  let carried: { id: string; startedAt: number } | undefined
  const from = project.chatAccount, threadId = from && project.codexSessionIds?.[from]
  if (options.preserveConversation && from && account && threadId) {
    const status = chat.chatStatus(projectId)
    if (status.busy || status.compacting) throw Error('The conversation is still working; its account will move at a safe point.')
    if (!(await chat.closeChatAndWait(projectId, 15_000))) throw Error('The old conversation has not closed. No second copy was started.')
    const old = getProviderCredential(from), next = getProviderCredential(account)
    if (old.method !== 'subscription' || next.method !== 'subscription') throw Error('Conversation continuation needs two subscription accounts.')
    const startedAt = project.codexSessionStartedAt?.[from] ?? Date.now()
    const projectPath = project.path
    const current = () => {
      const live = findProject(projectId)
      const status = chat.chatStatus(projectId)
      return live.chatAccount === from && live.path === projectPath && live.codexSessionIds?.[from] === threadId &&
        !status.connected && !status.busy && !status.starting && !status.compacting
    }
    await copyCodexConversation({ fromHome: old.codexHome, toHome: next.codexHome, projectPath, threadId, startedAt, current })
    if (!current()) throw new Error('The active conversation changed. Its account was left alone.')
    carried = { id: threadId, startedAt }
  }
  const next = { ...project }
  const savedChoice = from ? project.chatOrchestrators?.[orchestratorKey('openai', from)] : undefined
  const savedUserSelection = savedChoice?.userSelected ?? !!project.chatModelUserSelected
  const preserveChoice = (p: typeof project) => {
    if (!options.preserveConversation || !account || !model) return
    p.chatOrchestrators = { ...p.chatOrchestrators, [orchestratorKey('openai', account)]: { ...savedChoice, model, userSelected: savedUserSelection } }
    p.chatCodexModel = model
    p.chatModelUserSelected = savedUserSelection
  }
  migrateChatOrchestrator(next)
  Object.assign(next, chatEngineChoice(next, account, model))
  applyOrchestratorDefault(next, getState().settings, getProviderModelGroups())
  preserveChoice(next)
  // One synchronous switch before reopening: a message typed during startup
  // goes into the new inbox. The visible chat and Claude session are retained.
  chat.markEngineSwitch(projectId, selected ? `${selected.label} · ${model ?? 'Codex'}` : `${project.accountId ?? 'Claude'} · Claude`)
  chat.stopChat(projectId)
  const state = updateState((s) => {
    const p = s.projects.find((p) => p.id === projectId)!
    p.chatOrchestrators = next.chatOrchestrators
    Object.assign(p, chatEngineChoice(p, account, model))
    if (account && carried) {
      saveCodexThread(p, account, p.codexSessionIds?.[account], carried.id, carried.startedAt)
    }
    applyOrchestratorDefault(p, s.settings, getProviderModelGroups())
    preserveChoice(p)
    p.workerModelUserSelected = false
  })
  await chat.openChat(state.projects.find((p) => p.id === projectId)!, undefined, { start: true })
  return state
}

export function setProjectChatCodexModel(projectId: string, model: string): AppState {
  const project = findProject(projectId)
  if (!project.chatAccount) throw new Error('This project is not on OpenAI.')
  const why = workerModelProblem(model, codexModelsFor(project.chatAccount), 'This OpenAI account')
  if (why) throw new Error(why)
  selectAccountOrchestrator(getState().settings, getProviderModelGroups(), 'openai', project.chatAccount, model)
  const state = updateState((s) => { const p = s.projects.find((p) => p.id === projectId)!; p.chatCodexModel = model; rememberChatOrchestrator(p, model) })
  chat.setCodexChatModel(projectId, model)
  return state
}

export function registerCodexChat(handle: (channel: string, fn: (...args: any[]) => any) => void): void {
  handle('project:setChatAccount', (projectId: string, account: string | null) => setProjectChatAccount(String(projectId), account ? String(account) : null))
  handle('project:setChatCodexModel', (projectId: string, model: string) => setProjectChatCodexModel(String(projectId), String(model)))
}

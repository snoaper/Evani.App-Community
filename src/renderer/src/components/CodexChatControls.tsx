import type { AppState, ChatEffort, Project } from '../../../shared/types'
import type { ProviderAccountInfo } from '../../../shared/providers'
import { codexModelOptionName } from '../../../shared/providers'
import { availableModels, togglesOf } from '../../../shared/modelToggles'
import { api, errorText } from '../util'
import type { Settings } from '../../../shared/types'
import { accountOrchestratorDefault, migrateChatOrchestrator, orchestratorKey, resolveOrchestrator } from '../../../shared/accountOrchestrator'
import { providerModelGroups } from '../../../shared/providerModelSettings'

export function CodexChatControls({ project, account, effort, settings, onStateChange, onError }: { project: Project; account: ProviderAccountInfo; effort: ChatEffort; settings?: Settings; onStateChange: (state: AppState) => void; onError: (error: string) => void }) {
  const models = availableModels(account.models ?? [], togglesOf(settings))
  const policy = settings || { orchestratorEffort: effort } as Settings
  const groups = providerModelGroups({ source: 'builtin', models: [] }, [], [account], [])
  const savedProject = { ...project }
  migrateChatOrchestrator(savedProject)
  const chatPick = savedProject.chatOrchestrators?.[orchestratorKey('openai', account.id)]
  const savedModel = (chatPick?.userSelected ? chatPick.model : undefined)
    ?? (groups[0] ? accountOrchestratorDefault(policy, groups[0], groups)?.model : undefined) ?? chatPick?.model
  let model: string | undefined = savedModel, effectiveEffort: string | undefined, problem = ''
  try {
    const route = resolveOrchestrator(policy, project, groups)
    // Keep a missing saved choice visible so choosing even the sole available
    // replacement fires change and persists user intent instead of showing a fallback as saved.
    model = route.note && savedModel ? savedModel : route.model
    effectiveEffort = model === route.model ? route.effort : undefined
    problem = route.note || ''
  } catch (e) { problem = errorText(e) }
  return <>
    <select className="bare-select model-select" data-test="orchestrator-codex-model" value={model ?? ''} disabled={!models.length}
      title={problem || `The chat orchestrator and prompt-engineer model on ${account.label}`}
      onChange={async (e) => { try { onStateChange(await api.setProjectChatCodexModel(project.id, e.target.value)) } catch (err) { onError(errorText(err)) } }}>
      {!model && <option value="">{problem || 'Check account for models'}</option>}
      {model && !models.some(m => m.id === model) && <option value={model} disabled>{account.models?.find(m => m.id === model)?.name || model} ({account.modelsStatus === 'error' || account.modelsStatus === 'unknown' ? 'availability not confirmed' : 'unavailable'})</option>}
      {models.map((m) => <option key={m.id} value={m.id}>{codexModelOptionName(m)}</option>)}
    </select>
    <select className="bare-select effort-select" data-test="orchestrator-codex-effort" value={effectiveEffort || ''} disabled={!effectiveEffort}
      onChange={async (e) => { try { onStateChange(await api.setEffort(project.id, e.target.value as ChatEffort)) } catch (err) { onError(errorText(err)) } }} title="The orchestrator reasoning effort">
      {!effectiveEffort && <option value="">No effort setting</option>}
      {(models.find((m) => m.id === model)?.efforts ?? []).map((e) => <option key={e} value={e}>{e}</option>)}
    </select>
    {(account.modelsStatus === 'error' || account.modelsStatus === 'unknown') && <span role="status" className="muted small">Model discovery {account.modelsStatus === 'error' ? 'failed' : 'pending'}; refresh this account’s models in Settings. Saved choices are preserved.</span>}
  </>
}

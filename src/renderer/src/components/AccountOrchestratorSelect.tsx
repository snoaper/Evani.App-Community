import { useState } from 'react'
import type { AppState, Project, Settings } from '../../../shared/types'
import type { ProviderModelGroup } from '../../../shared/providerModelSettings'
import { accountOrchestratorDefault, claudeBundleOrchestrator, claudeDefaultModel, resolveOrchestrator } from '../../../shared/accountOrchestrator'
import { middleOrchestratorEffort } from '../../../shared/orchestratorDefaults'
import { accountModelToggles, allowedModelEffort, availableModels, togglesOf } from '../../../shared/modelToggles'
import { api, errorText } from '../util'

const levelName = (e: string) => e[0].toUpperCase() + e.slice(1)

// The Claude bundle's one starting model and effort, for every Claude account (Settings.claudeOrchestrator;
// src/shared/accountOrchestrator.ts). "Default" comes first: Evani.App's usual pick among the models that are on.
function ClaudeBundleOrchestratorSelect({ group, groups, settings, onChange }: { group: ProviderModelGroup; groups: ProviderModelGroup[]; settings: Settings; onChange?: (state: AppState) => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const toggles = accountModelToggles(togglesOf(settings), group.modelModes, group.disabledModelEfforts)
  const models = availableModels(group.models, toggles)
  const chosen = claudeBundleOrchestrator(settings, groups)
  const fallback = claudeDefaultModel(settings, group)
  const model = chosen.model ?? ''
  const row = chosen.model ? models.find(m => m.id === chosen.model) : fallback && models.find(m => m.id === fallback.id)
  const levels = row?.efforts ?? []
  const effort = chosen.effort && levels.includes(chosen.effort) ? chosen.effort : ''
  const defaultEffort = row ? middleOrchestratorEffort(row, toggles) : undefined
  const runs = row && chosen.effort && !effort ? allowedModelEffort(row, chosen.effort, toggles) : undefined
  const save = async (nextModel: string, nextEffort?: string) => {
    setBusy(true); setError('')
    try { onChange?.(await api.setDefaultOrchestrator(group.id, nextModel, 'claude', nextEffort)) }
    catch (e) { setError(errorText(e)) } finally { setBusy(false) }
  }
  return <div className="account-orchestrator" data-test="account-orchestrator">
    <div className="account-orchestrator-controls">
      <strong>Starting model for new chats</strong>
      <label><span>Model</span>
        <select aria-label="Orchestrator model for all your Claude accounts" data-test="account-orchestrator-model" value={model} disabled={busy || !models.length}
          onChange={e => save(e.target.value)}>
          <option value="">{fallback ? `Default (${fallback.name})` : 'Default'}</option>
          {model && !models.some(m => m.id === model) && <option value={model} disabled>{group.models.find(m => m.id === model)?.name || model} (switched off)</option>}
          {models.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
        </select>
      </label>
      <label><span>Effort</span>
        <select aria-label="Orchestrator effort for all your Claude accounts" data-test="account-orchestrator-effort" value={effort} disabled={busy || !row || !levels.length}
          onChange={e => save(model, e.target.value)}>
          <option value="">{!levels.length ? 'No effort setting' : defaultEffort ? `Default (${levelName(defaultEffort)})` : 'Default'}</option>
          {levels.map(e => <option key={e} value={e}>{levelName(e)}</option>)}
        </select>
      </label>
    </div>
    <div className="muted small">Used when a project hasn’t picked its own model. Changes save straight away.</div>
    {model && !row && <div className="muted small" role="status">That model is switched off below, so new chats can’t start on it. Pick another, or Default.</div>}
    {runs && runs !== chosen.effort && <div className="muted small" role="status">This model doesn’t offer {levelName(chosen.effort!)}; it uses {levelName(runs)}.</div>}
    {error && <div className="error-line" role="alert">{error}</div>}
  </div>
}

export default function AccountOrchestratorSelect({ group, groups, settings, onChange }: { group: ProviderModelGroup; groups: ProviderModelGroup[]; settings: Settings; onChange?: (state: AppState) => void }) {
  // Called directly (both use the same hooks in the same order; a block's engine never changes).
  const props = { group, groups, settings, onChange }
  return (group.engine || 'claude') === 'claude' && !group.managedCloud ? ClaudeBundleOrchestratorSelect(props) : AccountOwnOrchestratorSelect(props)
}

// One OpenAI account or model connection's own starting model: each discovers its own list of models.
function AccountOwnOrchestratorSelect({ group, groups, settings, onChange }: { group: ProviderModelGroup; groups: ProviderModelGroup[]; settings: Settings; onChange?: (state: AppState) => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const models = availableModels(group.models, accountModelToggles(togglesOf(settings), group.modelModes, group.disabledModelEfforts))
  const saved = accountOrchestratorDefault(settings, group, groups)
  let model = saved?.model || '', effort = saved?.effort || '', status = ''
  try {
    const project = group.engine === 'openai' ? { chatAccount: group.id } : group.engine === 'custom' ? { chatProvider: group.id } : { accountId: group.id }
    const route = resolveOrchestrator(settings, project as Project, groups)
    model = saved?.model || route.model
    effort = route.effort || ''
    status = route.note || ''
  } catch (e) { status = errorText(e) }
  const selected = models.find(m => m.id === model)
  const levels = selected?.efforts || []
  if (!levels.includes(effort)) effort = ''
  const save = async (nextModel: string, nextEffort?: string) => {
    setBusy(true); setError('')
    try { const state = await api.setDefaultOrchestrator(group.id, nextModel, group.engine || 'claude', nextEffort); onChange?.(state) }
    catch (e) { setError(errorText(e)) } finally { setBusy(false) }
  }
  return <div className="account-orchestrator" data-test="account-orchestrator">
    <div className="account-orchestrator-controls">
    <strong>Starting model for new chats</strong>
    <label><span>Model</span>
      <select aria-label={`Orchestrator model for ${group.account}`} data-test="account-orchestrator-model" value={model} disabled={busy || group.eligible === false || !models.length}
        onChange={e => save(e.target.value)}>
        {!model && <option value="">Choose an available model</option>}
        {model && !selected && <option value={model} disabled>{group.models.find(m => m.id === model)?.name || model} (unavailable)</option>}
        {models.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
      </select>
    </label>
    <label><span>Effort</span>
      <select aria-label={`Orchestrator effort for ${group.account}`} data-test="account-orchestrator-effort" value={effort} disabled={busy || group.eligible === false || !selected || !levels.length}
        onChange={e => save(model, e.target.value)}>
        {!effort && <option value="">{selected && !levels.length ? 'No effort setting' : 'No enabled effort'}</option>}
        {levels.map(e => <option key={e} value={e}>{levelName(e)}</option>)}
      </select>
    </label>
    </div>
    <div className="muted small">Every enabled language model can orchestrate. This is only the starting choice for this account; each project's own model choice takes precedence. Changes save straight away.</div>
    {group.eligible === false && <div className="muted small" role="status">This connection cannot currently run an orchestrator.</div>}
    {status && <div className="muted small" role="status">{status}</div>}
    {error && <div className="error-line" role="alert">{error}</div>}
  </div>
}

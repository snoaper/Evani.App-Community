import { listAccounts } from './accounts'
import { getCatalog, refreshCatalog, setOrchestratorGroups } from './modelCatalog'
import { listProviderAccounts, onCodexModelsRead, readCodexUsage, refreshCodexModels } from './providerAccounts'
import { listModelProviders, refreshModelProviderList } from './modelProviders'
import { getState, updateState } from './store'
import { getActivity } from './activity'
import { workerByName, workerRunOf } from '../shared/workers'
import { changedModelSettings, configuredModelUses, providerModelGroups, withCloudChoices, withModelUsage } from '../shared/providerModelSettings'
import { changedModelMode, newModelsOff } from '../shared/modelDefaults'
import { modelMode, togglesOf } from '../shared/modelToggles'
import { codexRefreshNote } from './codexModelsRefreshCore'
import { initializeAccountOrchestrators, selectAccountOrchestrator, selectClaudeOrchestrator, type OrchestratorEngine } from '../shared/accountOrchestrator'
import { evaniCloudConnections } from './evaniCloudConnection'

setOrchestratorGroups(getProviderModelGroups)

// A model an OpenAI account lists for the first time starts Off (shared/modelDefaults.ts newModelsOff).
onCodexModelsRead((id, models, earlier) => {
  const ids = models.map((m) => m.id)
  if (!newModelsOff(getState().settings, id, ids, earlier)) return
  updateState((s) => {
    const r = newModelsOff(s.settings, id, ids, earlier)
    if (r) Object.assign(s.settings, r.patch)
  })
})

export function getProviderModelGroups() {
  const state = getState()
  const groups = providerModelGroups(getCatalog(), listAccounts(false), listProviderAccounts(), listModelProviders())
  const settings = { ...state.settings, accountOrchestrators: { ...state.settings.accountOrchestrators } }
  initializeAccountOrchestrators(settings, groups)
  // Saved once: other accounts' first choices, and the Claude bundle's one choice carried over from its accounts.
  const bundleChanged = JSON.stringify(settings.claudeOrchestrator) !== JSON.stringify(state.settings.claudeOrchestrator)
  if (bundleChanged || JSON.stringify(settings.accountOrchestrators) !== JSON.stringify(state.settings.accountOrchestrators)) updateState(s => {
    s.settings.accountOrchestrators = settings.accountOrchestrators
    if (settings.claudeOrchestrator) s.settings.claudeOrchestrator = settings.claudeOrchestrator
  })
  return groups
}

// Only the Settings list needs labels for every project and running
// worker. Resolving a chat model must not open other projects' histories.
function groupsWithUsage() {
  const groups = getProviderModelGroups()
  const state = getState()
  const uses = configuredModelUses(state.settings, state.projects, groups)
  for (const p of state.projects) for (const r of getActivity(p.id).runs) {
    if (r.endedAt) continue
    const worker = workerByName(r.worker)
    const model = r.codexModel || r.model || (worker ? workerRunOf(worker).model : undefined)
    if (model) uses.push({ model, label: `${p.name}: ${r.task || r.worker}` })
  }
  return withModelUsage(groups, uses)
}

export function registerProviderModelSettings(handle: (channel: string, fn: (...args: any[]) => unknown) => void): void {
  const settingsGroups = () => withCloudChoices(groupsWithUsage(), evaniCloudConnections()?.cachedManagement())
  handle('models:groups', () => {
    for (const a of listProviderAccounts()) if (a.status === 'connected' && !a.models?.length) void readCodexUsage(a.id).catch(() => {})
    return settingsGroups()
  })
  handle('models:setMode', async (id: string, mode: unknown) => {
    const groups = getProviderModelGroups()
    if (groups.some(g => g.modelModes && Object.hasOwn(g.modelModes, String(id)))) {
      await evaniCloudConnections()!.setMode(String(id), mode)
      return getState()
    }
    const patch = changedModelMode(getState().settings, groups, String(id), mode)
    return updateState((s) => Object.assign(s.settings, patch))
  })
  handle('models:setDefaultOrchestrator', (providerId: string, model: string, engine?: OrchestratorEngine, effort?: string) => {
    const groups = getProviderModelGroups()
    // Claude: one choice for every Claude account of the bundle ('' = Default), whichever account asked.
    if ((engine ?? groups.find(g => g.id === providerId)?.engine) === 'claude') {
      const pick = selectClaudeOrchestrator(getState().settings, groups, model ?? '', effort)
      return updateState((s) => { s.settings.claudeOrchestrator = pick })
    }
    const matches = groups.filter(g => g.id === providerId && (!engine || g.engine === engine))
    if (matches.length !== 1) throw new Error('Choose the account’s orchestrator in Settings > Accounts.')
    const picks = selectAccountOrchestrator(getState().settings, groups, matches[0].engine || 'claude', providerId, model, effort)
    return updateState((s) => { s.settings.accountOrchestrators = picks })
  })
  handle('models:refreshGroup', async (id: string, engine?: OrchestratorEngine) => {
    const matches = getProviderModelGroups().filter((g) => g.id === id && (!engine || g.engine === engine))
    if (matches.length !== 1) throw new Error('That connection is unavailable or ambiguous. Choose its account in Settings.')
    const group = matches[0]
    let refreshNote: string | undefined
    if (group.engine === 'openai') {
      // Updates an out-of-date Codex first (OpenAI hides its newest models from it), then reads the list.
      const { ready, installed, latest, updatedTo, updateError, fresh } = await refreshCodexModels(id)
      if (!ready) throw new Error(`Could not refresh this account’s model list. Saved choices and the last successful list are preserved.${updateError ? ` Codex is also out of date, and updating it didn’t work: ${updateError}` : ''}`)
      const toggles = togglesOf(getState().settings)
      refreshNote = codexRefreshNote({ installed, latest, updatedTo, updateError, newModels: fresh.map((m) => m.name), newOff: fresh.every((m) => modelMode(m.id, toggles) === 'off') })
    }
    else if (group.managedCloud) {
      const state = await evaniCloudConnections()?.management()
      refreshNote = state?.message
    }
    else if (group.engine === 'custom') refreshModelProviderList()
    else {
      const result = await refreshCatalog()
      if (!result.ok) throw new Error(result.error || 'Could not refresh models. Showing the last list.')
    }
    const groups = settingsGroups()
    return refreshNote ? groups.map((g) => (g.id === id && g.engine === group.engine ? { ...g, refreshNote } : g)) : groups
  })
  handle('models:toggleProvider', async (kind: 'model' | 'effort' | 'modelEffort', key: string, on: boolean) => {
    const groups = getProviderModelGroups()
    if (kind === 'effort') throw new Error('Change effort on the model row in Settings.')
    if (kind !== 'model' && kind !== 'modelEffort') throw new Error('Unknown model setting.')
    const [id, effort] = kind === 'model' ? [String(key), ''] : JSON.parse(String(key)) as [string, string]
    if (groups.some(g => g.modelModes && Object.hasOwn(g.modelModes, id))) {
      const cloud = evaniCloudConnections()!
      if (kind === 'model') await cloud.setMode(id, on ? 'auto' : 'off')
      else await cloud.setEffort(id, effort, !!on)
      return getState()
    }
    const patch = kind === 'model' ? changedModelMode(getState().settings, groups, String(key), on ? 'auto' : 'off') : changedModelSettings(getState().settings, groups, kind, String(key), !!on)
    return updateState((s) => {
      Object.assign(s.settings, patch)
    })
  })
}

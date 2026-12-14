import type { Project, Settings } from './types'
import type { ProviderModelGroup } from './providerModelSettings'
import { isModelMode, togglesOf } from './modelToggles'
import { migrateChatOrchestrator, resolveOrchestrator } from './accountOrchestrator'

// Preserve unknown records and all unrelated fields. Repeated migration is a no-op.
export function migrateModelSettings(settings: Settings): void {
  if (settings.modelModes && typeof settings.modelModes === 'object' && !Array.isArray(settings.modelModes)) {
    const modes = { ...settings.modelModes }
    for (const [id, mode] of Object.entries(modes)) if (typeof mode === 'boolean') modes[id] = mode ? 'auto' : 'off'
    settings.modelModes = modes
  }
}

export function changedModelMode(settings: Settings, groups: readonly ProviderModelGroup[], id: string, mode: unknown): Partial<Settings> {
  if (!isModelMode(mode)) throw new Error('Choose Off, Auto or Manual.')
  if (!groups.some((g) => g.models.some((m) => m.id === id))) throw new Error('Refresh the model list before changing this model.')
  const records = settings.modelModes && typeof settings.modelModes === 'object' && !Array.isArray(settings.modelModes) ? settings.modelModes : {}
  const modelModes = { ...records, [id]: mode }
  const before = togglesOf(settings).offModels
  const disabledModels = mode === 'off' ? [...new Set([...before, id])] : before.filter((m) => m !== id)
  return { modelModes, disabledModels, modelSettingsVersion: 2 }
}

// A model an OpenAI account lists for the first time starts Off, like the other unused ones, until
// someone picks Auto or Manual for it. Saved choices are never changed: only a model with no saved
// mode is switched off. The first list ever seen for an account is just remembered (nothing is
// switched off then), unless a list read earlier in this run is given as `earlier`.
// Returns the settings to save, or null when nothing changes.
export function newModelsOff(settings: Settings, accountId: string, listed: readonly string[], earlier?: readonly string[]): { patch: Partial<Settings>; off: string[] } | null {
  if (!accountId || !listed.length) return null
  const records = settings.knownProviderModels && typeof settings.knownProviderModels === 'object' && !Array.isArray(settings.knownProviderModels) ? settings.knownProviderModels : {}
  const known = Array.isArray(records[accountId]) ? records[accountId].filter((id) => typeof id === 'string') : undefined
  const base = known ?? (earlier?.length ? earlier : undefined)
  const modes = settings.modelModes && typeof settings.modelModes === 'object' && !Array.isArray(settings.modelModes) ? settings.modelModes : {}
  const disabled = Array.isArray(settings.disabledModels) ? settings.disabledModels : []
  const off = base ? [...new Set(listed.filter((id) => !base.includes(id) && !Object.hasOwn(modes, id) && !disabled.includes(id)))] : []
  const nextKnown = [...new Set([...(known ?? []), ...listed])].slice(-300)
  if (!off.length && known && nextKnown.length === known.length && nextKnown.every((id, i) => id === known[i])) return null
  const patch: Partial<Settings> = { knownProviderModels: { ...records, [accountId]: nextKnown } }
  if (off.length) Object.assign(patch, { modelModes: { ...modes, ...Object.fromEntries(off.map((id) => [id, 'off' as const])) }, disabledModels: [...new Set([...disabled, ...off])], modelSettingsVersion: 2 })
  return { patch, off }
}

// Synchronize compatibility fields from the active account/chat before opening it.
export function applyOrchestratorDefault(project: Project, settings: Settings, groups: readonly ProviderModelGroup[]): void {
  migrateChatOrchestrator(project)
  const pick = resolveOrchestrator(settings, project, groups)
  if (pick.engine === 'codex') project.chatCodexModel = pick.model
  else if (pick.engine === 'own') project.chatProviderModel = pick.model
  else project.chatModel = pick.model
  project.orchestratorDefaultApplied = true
  project.chatModelUserSelected = !!pick.userSelected
}

export function userWorkerModel(project: Project, worker: string, model: string, account?: string): boolean {
  const choices = project.activeWorkerModelJob ? project.workerModelJobs?.[project.activeWorkerModelJob] : undefined
  return !!choices?.some((p) => (!p.worker || p.worker === worker) && p.model === model && p.account === (account || project.accountId || 'default'))
}

// The most recent matching assignment replaces the whole pair, including a
// move to a different account or to a model without effort settings.
export function confirmedCodexChoice(project: Project, worker: string, account: string) {
  const choices = project.activeWorkerModelJob ? project.workerModelJobs?.[project.activeWorkerModelJob] : undefined
  const pick = choices?.findLast((c) => !c.worker || c.worker === worker)
  return pick?.account === account ? { model: pick.model, effort: pick.codexEffort } : undefined
}

export function userWorkerAccount(project: Project, worker: string): string | undefined {
  const choices = project.activeWorkerModelJob ? project.workerAccountJobs?.[project.activeWorkerModelJob] : undefined
  return choices?.findLast((choice) => !choice.worker || choice.worker === worker)?.account
}

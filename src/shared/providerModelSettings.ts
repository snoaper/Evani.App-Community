// Provider-neutral Settings rows. Lists are supplied by discovery/configuration;
// this module never guesses which models a provider offers.
import type { Project, Settings } from './types'
import type { CatalogList } from './modelCatalog'
import { accountEntries } from './aiAccounts'
import { DEFAULT_CHAT_MODEL } from './modelCatalog'
import type { ProviderAccountInfo } from './providers'
import { defaultCodexModel } from './providers'
import type { ModelProviderView } from './modelProviders'
import type { CloudModelManagement } from './evaniCloud'
import { providerUnusable } from './modelProviders'
import { availableModels, modelEffortOn, togglesOf } from './modelToggles'
import { activeOrchestratorAccount, orchestratorKey, resolveOrchestrator } from './accountOrchestrator'

export interface ProviderModelRow { id: string; name: string; efforts: string[]; inUse: string[]; tier?: 'cheap' | 'standard' | 'strong' }
export interface ProviderModelGroup { id: string; name: string; account: string; engine?: 'claude' | 'openai' | 'custom'; managedCloud?: true; eligible?: boolean; defaultModel?: string; models: ProviderModelRow[]; modelsStatus?: 'ready' | 'error' | 'unknown'; aliases?: string[]; aliasModels?: Record<string, string>; inactiveModels?: string[]; modelModes?: Record<string, import('./modelToggles').ModelMode>; disabledModelEfforts?: Record<string, string[]>
  // OpenAI: a standing plain line while this computer's Codex is out of date; refreshNote: what the last Refresh models found.
  modelsNote?: string; refreshNote?: string }
export interface ModelUse { model: string; label: string }

// Only Settings gets the full list. Routing and the chat picker still see
// exclusively active, verified workers from the connection's provider view.
export function withCloudChoices(groups: ProviderModelGroup[], catalogue?: CloudModelManagement): ProviderModelGroup[] {
  if (!catalogue?.signedIn) return groups
  const choices = catalogue.models.filter(m => m.role === 'worker' && m.state === 'ready' &&
    m.capabilities.includes('language') && m.capabilities.includes('orchestration'))
  return groups.map(g => {
    if (!g.managedCloud) return g
    const models = choices.map(m => ({ id: m.id, name: m.label, efforts: m.supportedEfforts ?? [],
      inUse: g.models.find(row => row.id === m.id)?.inUse ?? [] }))
    return { ...g, models, modelModes: Object.fromEntries(choices.map(m => [m.id, m.mode])),
      disabledModelEfforts: Object.fromEntries(choices.map(m => [m.id, m.disabledEfforts ?? []])) }
  })
}

// Display labels for Settings only. Index once, even when a model is on
// multiple accounts, preserving first use order and removing duplicates.
export function withModelUsage(groups: ProviderModelGroup[], uses: readonly ModelUse[]): ProviderModelGroup[] {
  const labels = new Map<string, Set<string>>()
  for (const { model, label } of uses) {
    let rows = labels.get(model)
    if (!rows) labels.set(model, rows = new Set())
    rows.add(label)
  }
  return groups.map(g => ({ ...g, models: g.models.map(m => ({ ...m, inUse: [...(labels.get(m.id) ?? [])] })) }))
}

export function providerModelGroups(claude: CatalogList, accounts: readonly { id: string; label?: string; status?: string }[], openai: readonly ProviderAccountInfo[], own: readonly ModelProviderView[], uses: readonly ModelUse[] = []): ProviderModelGroup[] {
  const rows = (models: readonly { id: string; name: string; efforts?: readonly string[] }[]): ProviderModelRow[] => models.map((m) => ({ ...m, efforts: [...(m.efforts ?? [])], inUse: [] }))
  const groups = [
    ...accountEntries(accounts, openai).map((entry) => {
      const a = entry.account
      return entry.provider === 'claude'
        ? { id: a.id, name: 'Claude', engine: 'claude' as const, eligible: entry.account.status !== 'signed-out' && entry.account.status !== 'signing-in', account: a.label || 'Account 1', defaultModel: DEFAULT_CHAT_MODEL, models: rows(claude.models) }
        : { id: a.id, name: 'OpenAI', engine: 'openai' as const, eligible: entry.account.method === 'subscription' && entry.account.status === 'connected', account: a.label || 'OpenAI', defaultModel: defaultCodexModel(entry.account.models)?.id, models: rows(newestFirst(entry.account.models ?? [])), modelsStatus: entry.account.modelsStatus ?? (entry.account.models ? 'ready' : 'unknown'), ...(entry.account.codexOutdated ? { modelsNote: entry.account.codexOutdated } : {}) }
    }),
    ...own.map((p) => ({ id: p.id, name: p.name, managedCloud: p.managedCloud, aliases: p.aliases, aliasModels: p.aliasModels, inactiveModels: p.inactiveModels, modelModes: p.modelModes, disabledModelEfforts: p.disabledModelEfforts, engine: 'custom' as const, eligible: !p.chatOnly, account: p.badge, models: rows(p.models.filter(id => !p.caps || !providerUnusable(p, id)).map((id) => ({ id, name: p.modelLabels?.[id] || id, efforts: p.modelEfforts?.[id] }))) }))
  ]
  return uses.length ? withModelUsage(groups, uses) : groups
}

// OpenAI's models, newest version first ("gpt-6.2-sol" before "gpt-6.1-terra" before "gpt-5.6-sol"), read from
// the number in each id; models of the same version keep Codex's own order, and ids without a number go last.
export function newestFirst<M extends { id: string }>(models: readonly M[]): M[] {
  const version = (id: string): number[] | null => { const m = /(\d+(?:\.\d+)*)/.exec(id); return m ? m[1].split('.').map(Number) : null }
  const cmp = (a: number[] | null, b: number[] | null): number => {
    if (!a || !b) return a ? -1 : b ? 1 : 0
    for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (b[i] ?? 0) - (a[i] ?? 0)
    return 0
  }
  return models.map((m, i) => ({ m, i, v: version(m.id) })).sort((x, y) => cmp(x.v, y.v) || x.i - y.i).map((x) => x.m)
}

export function configuredModelUses(settings: Settings, projects: readonly Project[], groups: readonly ProviderModelGroup[]): ModelUse[] {
  const first = (id?: string) => { const g = groups.find((g) => g.id === id); return g?.defaultModel || g?.models[0]?.id }
  const chatModel = (p: Project) => {
    try { return resolveOrchestrator(settings, p, groups).model }
    catch {
      const { engine, account } = activeOrchestratorAccount(p)
      return p.chatOrchestrators?.[orchestratorKey(engine, account)]?.model
        // Claude accounts share one starting model (Settings.claudeOrchestrator); others keep their own.
        || (engine === 'claude' ? settings.claudeOrchestrator?.model : settings.accountOrchestrators?.[orchestratorKey(engine, account)]?.model)
        || (p.chatAccount ? p.chatCodexModel : p.chatProvider ? p.chatProviderModel : p.chatModel)
    }
  }
  return projects.flatMap((p) => [
    { model: chatModel(p), label: `${p.name} chat` },
    ...(p.workerAccount ? [{ model: p.workerModel || first(p.workerAccount), label: `${p.name} workers` }] : [])
  ]).filter((u): u is ModelUse => !!u.model)
}

// Freeze implicit defaults before disabling them. The explicit choice is kept on disk
// until its owner changes it; new projects and new choices use the enabled list.
export function retainConfiguredModels(settings: Settings, projects: Project[], groups: readonly ProviderModelGroup[], disabled: string): void {
  const first = (id?: string) => { const g = groups.find((g) => g.id === id); return g?.defaultModel || g?.models[0]?.id }
  for (const p of projects) {
    if (!p.chatAccount && !p.chatProvider && (settings.orchestratorModel || DEFAULT_CHAT_MODEL) === disabled) p.retainedChatModel = disabled
    if (p.chatAccount && !p.chatCodexModel && first(p.chatAccount) === disabled) p.chatCodexModel = disabled
    if (p.chatProvider && !p.chatProviderModel && first(p.chatProvider) === disabled) p.chatProviderModel = disabled
    if (p.workerAccount && !p.workerModel && first(p.workerAccount) === disabled) p.workerModel = disabled
  }
}

export function changedModelSettings(settings: Settings, groups: readonly ProviderModelGroup[], kind: 'model' | 'modelEffort', key: string, on: boolean): Partial<Settings> {
  const t = togglesOf(settings)
  const models = groups.flatMap((g) => g.models)
  if (kind === 'model') {
    if (!models.some((m) => m.id === key)) throw new Error('Refresh the model list before changing this model.')
    const offModels = on ? t.offModels.filter((id) => id !== key) : [...new Set([...t.offModels, key])]
    if (!on && !availableModels(models, { ...t, offModels }).length) throw new Error('At least one model stays on.')
    return { disabledModels: offModels, modelSettingsVersion: settings.modelSettingsVersion === 2 ? 2 : 1 }
  }
  const [id, effort] = JSON.parse(key) as [string, string]
  // The local switch is shared by model id, but accounts can expose different
  // subsets of levels. Only catalogues offering this level are affected.
  const affected = models.filter(m => m.id === id && m.efforts.includes(effort))
  if (!affected.length) throw new Error('That effort is not offered by this model.')
  const off = new Set(t.offModelEfforts?.[id] ?? [])
  if (on) off.delete(effort)
  else off.add(effort)
  const offModelEfforts = { ...t.offModelEfforts, [id]: [...off] }
  if (!on && affected.some(m => !m.efforts.some(e => modelEffortOn({ ...t, offModelEfforts }, id, e)))) throw new Error('At least one effort level stays on for this model on each account.')
  // Enabling an old global effort switch migrates that level to model-specific
  // switches, retaining every other model's previous setting.
  const disabledEfforts = on ? t.offEfforts.filter((e) => e !== effort) : t.offEfforts
  if (on && t.offEfforts.includes(effort as never)) {
    for (const other of models) if (other.id !== id && other.efforts.includes(effort)) offModelEfforts[other.id] = [...new Set([...(offModelEfforts[other.id] ?? []), effort])]
  }
  return { disabledModelEfforts: offModelEfforts, disabledEfforts, modelSettingsVersion: settings.modelSettingsVersion === 2 ? 2 : 1 }
}

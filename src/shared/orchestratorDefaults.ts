import type { ProviderModelGroup, ProviderModelRow } from './providerModelSettings'
import { accountModelToggles, automaticModels, modelEffortOn, togglesOf, type ModelToggles } from './modelToggles'
import type { Settings } from './types'

// Known provider families are ordered tiers, not price estimates. Prefer the
// newest standard family, then cheap, then strong; never trust API list order.
export function orchestratorTier(engine: ProviderModelGroup['engine'], id: string): ProviderModelRow['tier'] {
  const family = engine === 'claude' ? /(?:^|-)(haiku|sonnet|opus|fable)(?:-|$)/i : engine === 'openai' ? /(?:^|[-_.])(mini|nano|small|lite|spark|flash|luna|sol|astra)(?:[-_.]|$)/i : undefined
  const match = family?.exec(id)?.[1]?.toLowerCase()
  return match ? ['sonnet', 'sol'].includes(match) ? 'standard' : ['opus', 'fable', 'astra'].includes(match) ? 'strong' : 'cheap' : undefined
}

const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0
export function middleOrchestratorModel(group: ProviderModelGroup, settings: Settings): ProviderModelRow | undefined {
  if (group.eligible === false) return undefined
  const toggles = accountModelToggles(togglesOf(settings), group.modelModes, group.disabledModelEfforts)
  const models = automaticModels(group.models, toggles).filter(m => !m.efforts.length || !!middleOrchestratorEffort(m, toggles))
  for (const tier of ['standard', 'cheap', 'strong'] as const) {
    const known = models.filter(m => (m.tier ?? orchestratorTier(group.engine, m.id)) === tier)
    if (known.length) return known.sort((a, b) => {
      const av = a.id.match(/\d+/g)?.map(Number) ?? [], bv = b.id.match(/\d+/g)?.map(Number) ?? []
      for (let i = 0; i < Math.max(av.length, bv.length); i++) if ((bv[i] ?? 0) !== (av[i] ?? 0)) return (bv[i] ?? 0) - (av[i] ?? 0)
      return byId(a, b)
    })[0]
  }
  // Unknown catalogs have no reliable tier/pricing metadata. Use the lower
  // middle of eligible IDs in stable lexical order, not the provider's first row.
  return models.sort(byId)[Math.floor((models.length - 1) / 2)]
}

export function middleOrchestratorEffort(model: { id: string; efforts?: readonly string[] }, toggles: ModelToggles): string | undefined {
  const order = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
  const levels = (model.efforts ?? []).filter(e => modelEffortOn(toggles, model.id, e))
  if (levels.includes('medium')) return 'medium'
  // Maximum and persistent runs require an explicit choice.
  const middle = levels.filter(e => e !== 'max' && e !== 'ultra' && e !== 'persistent')
  const sorted = middle.sort((a, b) => {
    const ai = order.indexOf(a), bi = order.indexOf(b)
    return (ai < 0 ? order.length : ai) - (bi < 0 ? order.length : bi) || (a < b ? -1 : a > b ? 1 : 0)
  })
  return sorted[Math.floor((sorted.length - 1) / 2)]
}

import type { ModelProviderView } from './modelProviders'
import { accountModelToggles, currentToggles, modelAllowed } from './modelToggles'

// Picker-only identities: reuse the existing owner/model binding IDs. No account,
// credential, wallet or policy is duplicated, and ordinary providers stay intact.
export function cloudModelAccountViews(providers: readonly ModelProviderView[]): ModelProviderView[] {
  return providers.flatMap(p => {
    if (!p.managedCloud) return [p]
    const policy = accountModelToggles(currentToggles(), p.modelModes, p.disabledModelEfforts)
    return p.models.filter(model => modelAllowed(model, true, policy)).flatMap(model => {
      const id = Object.entries(p.aliasModels ?? {}).find(([alias, value]) => value === model && p.aliases?.includes(alias))?.[0]
      if (!id) return []
      return [{ ...p, id, cloudParentId: p.id, name: p.modelLabels?.[model] || model, models: [model],
        caps: p.modelCaps?.[model] ?? p.caps, aliases: [], aliasModels: {}, inactiveModels: [] }]
    })
  })
}

export function chosenCloudModelAccount(providers: readonly ModelProviderView[], chosen: string): ModelProviderView | undefined {
  const cloud = providers.find(p => p.managedCloud && (p.id === chosen || p.aliases?.includes(chosen)))
  if (!cloud) return undefined
  const pick = cloudModelAccountViews([cloud]).find(p => p.id === chosen)
  if (!pick || pick.chatOnly || pick.models.length !== 1) throw Error('Choose an enabled Evani Cloud model in the Account list. The Cloud-wide default cannot select a model for this job.')
  return pick
}

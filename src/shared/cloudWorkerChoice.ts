import type { CloudModelManagement } from './evaniCloud'
import type { ModelProviderView } from './modelProviders'

// A model's Auto setting grants automatic use within the signed-in Evani account;
// it never counts as a user's explicit choice of a Manual model. `allowManual`: the user
// approved this one use of a Manual model on the paid-model card (src/main/modelUseCore.ts).
export function cloudWorkerChoice(modelId: string, state: CloudModelManagement, providers: ModelProviderView[], allowManual = false) {
  const model = state.models.find(m => m.id === modelId)
  if (!state.signedIn || !model || model.role !== 'worker' || model.state !== 'ready' || !model.active || (model.mode !== 'auto' && !(allowManual && model.mode === 'manual')) ||
      !model.capabilities.includes('orchestration')) throw Error('Choose an available Auto Cloud model. Off models cannot run; a Manual model needs the user’s approval first (request_model_use).')
  const accounts = providers.filter(p => !p.chatOnly && p.models.includes(modelId))
  if (accounts.length !== 1) throw Error('The Cloud model account could not be confirmed. Refresh Models and try again.')
  return { account: accounts[0].id, model: modelId }
}

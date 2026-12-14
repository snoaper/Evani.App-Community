import type { Project, Settings } from './types'
import type { ProviderModelGroup } from './providerModelSettings'
import type { EngineerEffort } from './promptEngineer'
import { resolveOrchestrator, type OrchestratorRoute } from './accountOrchestrator'

export type EngineerRoute = OrchestratorRoute

// Old request fields are accepted for compatibility, but never override the chat.
export function resolveEngineerRoute(settings: Settings, project: Project | undefined, groups: readonly ProviderModelGroup[], _run?: { model: string; effort: EngineerEffort; providerId?: string }, liveModel?: string, liveUserModel?: string): EngineerRoute {
  return resolveOrchestrator(settings, project, groups, { model: liveModel, userModel: liveUserModel })
}

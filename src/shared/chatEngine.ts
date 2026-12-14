import type { Project } from './types'

// Engine choice changes routing only. Each engine's conversation id remains
// in its original field/account, including through a JSON persistence round trip.
export function chatEngineChoice(project: Project, account: string | null, model?: string): Partial<Project> {
  return {
    chatAccount: account ?? undefined,
    chatCodexModel: account ? model ?? project.chatCodexModel : project.chatCodexModel,
    chatProvider: undefined,
    chatProviderModel: undefined,
    workerAccount: account ?? undefined,
    workerModel: account ? model : undefined
  }
}

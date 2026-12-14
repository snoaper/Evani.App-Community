import type { ModelRequest } from './runModelCore'
import type { OrchestratorRoute } from '../shared/accountOrchestrator'

export type QuestionMode = 'text' | 'read'

// Keep these options on the host. A caller supplies only the question and its
// scope, never CLI flags, a session to resume, a workspace path or a tool list.
export function workspaceQuestionRequest(
  project: { id: string; path: string },
  mode: QuestionMode,
  input: string,
  signal: AbortSignal,
  route?: OrchestratorRoute,
  selectedModel?: string
): ModelRequest {
  if (mode !== 'text' && mode !== 'read') throw Error('Choose a temporary question or a read-only investigation.')
  if (!input.trim() || input.length > 32_000) throw Error('Enter a question of up to 32,000 characters.')
  const model = route?.model ?? selectedModel
  if (model && (/^[-\s]/.test(model) || /[\r\n\0"&|<>^%!]/.test(model))) throw Error('Invalid model identifier.')
  const args = [
    '--print', '--safe-mode', '--restricted', '--no-session-persistence', '--strict-mcp-config',
    '--permission-mode', 'dontAsk', '--tools', mode === 'read' ? 'Read,Grep,Glob' : ''
  ]
  if (model) args.push('--model', model)
  if (route?.effort) args.push('--effort', route.effort)
  return {
    kind: mode === 'read' ? 'Read-only investigation' : 'Temporary question',
    projectId: project.id, cwd: project.path, timeoutMs: 120_000, signal, input, args,
    investigation: mode === 'read', readFallback: 'refuse', keepModel: !!model,
    ...(route ? { route } : {}),
    ...(route?.userSelected ? { userModel: route.model } : {}),
    ...(route?.engine === 'codex' ? { plan: { model, effort: route.effort ?? null } } : {})
  }
}

// One live question per project. An old dialog closing after a switch cannot
// stop another window's newer question.
export function createWorkspaceQuestions() {
  const active = new Map<string, { id: string; controller: AbortController }>()
  return {
    async ask(projectId: string, id: string, run: (signal: AbortSignal) => Promise<string>): Promise<string> {
      if (active.has(projectId)) throw Error('A temporary question is already running in this project.')
      const controller = new AbortController()
      active.set(projectId, { id, controller })
      try {
        const answer = await run(controller.signal)
        if (controller.signal.aborted) throw Error('Question stopped.')
        if (!answer.trim()) throw Error('The model returned an empty answer.')
        return answer
      } finally {
        active.delete(projectId)
      }
    },
    cancel(projectId: string, id: string) {
      const entry = active.get(projectId)
      if (entry?.id === id) entry.controller.abort()
    }
  }
}

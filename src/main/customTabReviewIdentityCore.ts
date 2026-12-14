// No fallback to an assumed Orchestrator. A Claude hook must match the exact
// session, tool-use id and arguments; OpenAI supplies its bound transport nonce.
import { randomUUID } from 'node:crypto'
import { TAB_IMPORT_FULL_TOOL } from '../shared/customTabSharing'

export function createTabReviewIdentity(current: (projectId: string) => { claudeSession?: string; claudeRun?: string; codex?: string }) {
  const boot = randomUUID()
  const calls = new Map<string, { projectId: string; identity: string; args: string }>()
  const identity = (projectId: string) => {
    const c = current(projectId)
    return c.codex ?? (c.claudeSession ? `claude:${boot}:${c.claudeRun ?? ''}:${c.claudeSession}` : undefined)
  }
  return {
    identity,
    note(projectId: string, input: Record<string, unknown>) {
      const c = current(projectId)
      if (input.tool_name !== TAB_IMPORT_FULL_TOOL || typeof input.tool_use_id !== 'string' || input.tool_use_id.length > 200 || (input.agent_id && input.agent_id !== 'orchestrator') || !c.claudeSession || c.codex || input.session_id !== c.claudeSession) return
      calls.set(input.tool_use_id, { projectId, identity: identity(projectId)!, args: JSON.stringify(input.tool_input ?? {}) })
      while (calls.size > 200) calls.delete(calls.keys().next().value!)
    },
    caller(projectId: string, args: unknown, extra: unknown): { projectId: string; identity: string } {
      const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta
      const bound = current(projectId).codex
      if (bound && meta?.['evani/importOrchestrator'] === bound) return { projectId, identity: bound }
      const id = meta?.['claudecode/toolUseId'], call = typeof id === 'string' ? calls.get(id) : undefined
      if (typeof id === 'string') calls.delete(id)
      if (!call || call.projectId !== projectId || call.identity !== identity(projectId) || call.args !== JSON.stringify(args ?? {})) throw new Error('Only the authenticated project Orchestrator assigned this import review can answer it.')
      return { projectId, identity: call.identity }
    }
  }
}

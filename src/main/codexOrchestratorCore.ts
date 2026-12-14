// Runs the very same hook table as Claude; only protocol names are adapted.
import type { Options, CanUseTool } from '@anthropic-ai/claude-agent-sdk'
import type { PermissionModeName } from '../shared/types'
import { gateCode } from './toolGate'
import { plainlyReadOnlyStep } from '../shared/readOnlyCommand'
import { isDeepStrictEqual } from 'node:util'

// A refused tool call's result for a Codex chat: the reason word for word, as a Claude session gets
// it; one of the pause gate's own also carries its code (machine-readable, toolGate.ts gateCode),
// e.g. "update-wait" while Evani.App waits to restart for its update.
export function refusalResult(text: string): { content: unknown[]; isError: true; structuredContent?: Record<string, unknown> } {
  const code = gateCode(text)
  return { content: [{ type: 'text', text }], isError: true, ...(code ? { structuredContent: { refused: { code, reason: text } } } : {}) }
}

// A tool result with a note added (once; none: as it was).
export function withNote<T extends { content: unknown[] }>(r: T, note: string | null): T {
  if (!note || r.content.some((c: any) => c?.type === 'text' && c.text === note)) return r
  return { ...r, content: [...r.content, { type: 'text', text: note }] }
}

// Codex commands can hide writes in scripts. In Plan mode, hold commands as
// well as patches and worker launches; reads through dedicated tools still work.
export function codexPlanStepDenied(mode: PermissionModeName | undefined, tool: string): boolean {
  return mode === 'plan' && /^(?:Bash|PowerShell|Write|Edit|MultiEdit|NotebookEdit|apply_patch|mcp__vibedeck__run_worker(?:_on_account)?)$/.test(tool)
}

// Additional card for a direct native step inside Codex's protected profile.
// False leaves all normal safety-list, hook and spending decisions in place.
export function directStepNeedsCard(mode: PermissionModeName | undefined, step: { tool_name: string; tool_input: unknown }): boolean {
  if (mode === 'bypassPermissions' || plainlyReadOnlyStep(step)) return false
  return mode !== 'acceptEdits' || !['Edit', 'Write', 'MultiEdit'].includes(step.tool_name)
}

export async function chatHookAnswer(hooks: NonNullable<Options['hooks']>, input: any, signal: AbortSignal): Promise<{ deny?: string; ask?: string }> {
  let ask: string | undefined
  const event = String(input.hook_event_name)
  const matchers = hooks[event as keyof typeof hooks] ?? []
  for (const matcher of matchers) {
    if (signal.aborted) return { deny: 'This step was cancelled.' }
    if (matcher.matcher && !new RegExp(`^(?:${matcher.matcher})$`).test(input.tool_name ?? '')) continue
    for (const callback of matcher.hooks) {
      const answer: any = await callback(input, input.tool_use_id, { signal })
      const out = answer?.hookSpecificOutput
      if (out?.permissionDecision === 'deny' || answer?.decision === 'block') return { deny: out?.permissionDecisionReason ?? answer?.reason ?? 'Evani.App refused this step.' }
      if (out?.permissionDecision === 'ask') ask = out.permissionDecisionReason || 'This step needs your approval.'
    }
  }
  return ask ? { ask } : {}
}

export async function chatStepAllowed(
  hooks: NonNullable<Options['hooks']>,
  canUseTool: CanUseTool,
  input: any,
  signal: AbortSignal,
  ask = false,
  ordinaryPermission?: CanUseTool
): Promise<boolean> {
  return (await chatStepDecision(hooks, canUseTool, input, signal, ask, ordinaryPermission)).allowed
}

// The same, with why it was refused: a hook's own reason (the update pause's, word for word, as a
// Claude session gets it), the card's answer, or that it was cancelled. `why` is unset when allowed.
export async function chatStepDecision(
  hooks: NonNullable<Options['hooks']>,
  canUseTool: CanUseTool,
  input: any,
  signal: AbortSignal,
  ask = false,
  ordinaryPermission?: CanUseTool
): Promise<{ allowed: boolean; why?: string; updatedInput?: Record<string, unknown> }> {
  // activity.ts keeps the Claude session id from hook events. A Codex thread
  // has its own saved id: never let it replace that Claude session.
  const step = { ...input, session_id: undefined, agent_id: undefined }
  const answer = await chatHookAnswer(hooks, step, signal)
  if (answer.deny) return { allowed: false, why: answer.deny }
  if (signal.aborted) return { allowed: false, why: 'This step was cancelled.' }
  if (!answer.ask && !ask) return { allowed: true }
  const permission = answer.ask ? canUseTool : ordinaryPermission ?? canUseTool
  const result = await permission(step.tool_name, step.tool_input, { signal, toolUseID: step.tool_use_id, requestId: step.tool_use_id })
  if (signal.aborted) return { allowed: false, why: 'This step was cancelled.' }
  if (result?.behavior === 'allow') {
    if (result.updatedInput && !isDeepStrictEqual(result.updatedInput, step.tool_input)) {
      return { allowed: true, updatedInput: result.updatedInput }
    }
    return { allowed: true }
  }
  const said = String((result as any)?.message ?? '').trim()
  return { allowed: false, why: said || 'The approval for this step was declined or cancelled.' }
}

// Only the exact app-supplied definitions may be trusted. Metadata hashes
// come from Codex itself; no approximation of its hash algorithm is needed.
export function chatHookTrustEdits(result: any, command: string, mcpPermission = false): { keyPath: string; value: unknown; mergeStrategy: 'replace' }[] {
  const entries = result?.data
  if (!Array.isArray(entries) || entries.length !== 1 || entries[0].errors?.length) throw new Error('Hook discovery failed')
  const hooks = entries[0].hooks
  const events = new Set(['preToolUse', 'postToolUse'])
  if (mcpPermission) events.add('permissionRequest')
  if (!Array.isArray(hooks) || hooks.length !== events.size) throw new Error('Unexpected hook source')
  return hooks.map((h: any) => {
    if (h.command !== command || h.handlerType !== 'command' || h.source !== 'sessionFlags' || !h.enabled || !events.delete(h.eventName) || typeof h.key !== 'string' || !h.key || typeof h.currentHash !== 'string' || !h.currentHash || h.async) throw new Error('Unexpected hook definition')
    return { keyPath: `hooks.state.${JSON.stringify(h.key)}`, value: { enabled: true, trusted_hash: h.currentHash }, mergeStrategy: 'replace' as const }
  })
}

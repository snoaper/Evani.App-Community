import { TOOL_GRANT_LABELS, type ToolGrantScope } from '../shared/permissionRegister'
import { stepCategory } from '../shared/safety'
import type { askOwnerChoiceInChat } from './chat'
import { chimpVibeAction, chimpVibePermission, readRequest, reviewedRequest } from './codexMcpReadCore'
import { redactMcpText } from './mcpFixCore'
import { perActionReason, type VerifiedToolRead } from './permissionRegisterCore'
import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk'

export interface ToolReadBinding {
  id: string
  connector?: boolean
  current: () => boolean | Promise<boolean>
}

export type ToolPermissionOptions = Parameters<CanUseTool>[2] & {
  toolReadBinding?: ToolReadBinding
}

export async function confirmToolPermission(o: {
  projectId: string
  projectPath: string
  runId: string
  ask: typeof askOwnerChoiceInChat
  binding?: ToolReadBinding
  bindingReason: string
  active: () => boolean
  restriction: () => string | null
  register?: (read: VerifiedToolRead, scope?: ToolGrantScope) => boolean
  legacyRead?: (read: VerifiedToolRead) => boolean
}, tool: string, input: Record<string, unknown>, signal: AbortSignal): Promise<boolean> {
  const { projectId, projectPath, binding, register } = o
  const active = () => !signal.aborted && o.active()
  if (!active()) return false
  const reviewed = reviewedRequest(tool, input)
  const read = binding && readRequest(projectId, projectPath, binding.id, tool, input)
  const connector = binding?.connector && chimpVibePermission(projectId, projectPath, binding.id, tool, input)
  const grant = connector || read
  const restriction = () => perActionReason({ tool, input, projectPath }) || o.restriction()
  const reason = restriction() || (!reviewed && !connector
    ? 'Evani.App could not verify this action with the supplied details'
    : !grant ? o.bindingReason : !register ? 'Evani.App cannot save approvals for this session' : null)
  const verify = connector ? chimpVibePermission : readRequest
  const stillEligible = async () => !!grant && !!binding && await binding.current() && active() && !restriction() &&
    verify(projectId, projectPath, binding.id, tool, input)?.scope === grant.scope
  const eligible = !reason && !!grant && !!register
  if (eligible) {
    if (!await stillEligible()) return false
    if (register(grant)) return true
    // Keep old grants at their original scope, even when the new card covers the connector.
    if (read && connector && register(read)) return true
    if (read && o.legacyRead?.(read)) return true
  }
  const match = /^mcp__(.+?)__(.+)$/.exec(tool)
  const server = match?.[1] ?? 'the tool'
  const action = (match?.[2] ?? tool).replace(/[_-]+/g, ' ')
  const raw = JSON.stringify(input, (key, value) => /password|secret|token|authorization|api[-_]?key|cookie/i.test(key) ? '[hidden]' : value, 2)
  let saved = false
  const result = await o.ask(projectId, {
    agentId: o.runId, userOnly: true, ownerWaits: true,
    raw: redactMcpText(`${tool}\n${raw}`),
    label: reviewed ? `${reviewed.label}?` : `Allow ${server} to run “${action}”${eligible ? '' : ' once'}?`,
    detail: eligible
      ? connector
        ? 'Always allow covers ChimpVibe reads, private draft edits and file transfers on this account and connection. Revoke it in Settings › Safety › Things you’ve allowed.'
        : 'A saved choice covers all eligible requests from this tool with the same account and connection. Revoke it in Settings › Safety › Things you’ve allowed.'
      : 'Only this request will run if you allow it.',
    step: reviewed && !perActionReason({ tool, input, projectPath })
      ? { tool, category: 'read', why: 'It only reads the information shown.' }
      : stepCategory(tool, input, projectPath),
    declineLabel: 'Don’t allow',
    allowLabel: eligible ? TOOL_GRANT_LABELS.project : 'Allow once',
    ...(eligible ? {
      onceLabel: 'Allow once',
      toolScope: {
        tool: grant.toolLabel,
        save: async (scope: ToolGrantScope, waiting: () => boolean) => {
          if (!await stillEligible() || !waiting()) return false
          saved = register(grant, scope)
          return saved
        }
      }
    } : {
      rememberUnavailable: reason ?? 'Evani.App cannot save approvals for this request'
    }),
    ...(!reviewed && !eligible && chimpVibeAction(tool)
      ? { suggest: { pick: 'decline' as const, why: 'Check the action and details before allowing it.' } }
      : reviewed ? { suggest: { pick: 'once' as const, why: 'Allow once asks again next time.' } } : {})
  }, signal)
  if (result.by !== 'user' || result.choice === 'no' || !active()) return false
  if (result.choice === 'freely') return saved
  return result.choice === 'once' && (!eligible || await stillEligible())
}

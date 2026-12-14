// Wires the key vault into agents' key_list / key_get (rules: keyVaultAgentCore.ts). The vault is
// read here, in the main process only; the card is the chat's own choice card (chat.ts
// askChoiceInChat), two buttons, and only the owner's own click allows it (userOnly).
// Who is calling: the PreToolUse hook notes key_get's tool use id -> agent (as modelUseCaller.ts does);
// a Codex run's id comes in _meta. Loaded at start-up from index.ts.

import { getActivity, onHookEvent } from './activity'
import * as chat from './chat'
import { CODEX_RUN_META } from './deviceMcpHttpCore'
import { setVaultKeySource } from './keyFolderGate'
import { giveVaultKey, vaultKeyValue, vaultKeysForAgents } from './keyVault'
import { createVaultKeyAgent } from './keyVaultAgentCore'
import { getState } from './store'
import { maskSecrets } from '../shared/keyFolder'
import { SUGGEST_WHY } from '../shared/cardSuggest'
import { stepCategory } from '../shared/safety'
import { redactSecrets } from './secretRedact'

const KEY_GET = 'mcp__vibedeck__key_get'
// key_get's tool use id -> project and agent, as the PreToolUse hook saw it (no agent id: the
// orchestrator itself; the Codex orchestrator's calls come through the same hook listeners).
const callers = new Map<string, { projectId: string; agentId: string }>()

onHookEvent((project, event, _activity, input) => {
  if (event !== 'PreToolUse' || input?.tool_name !== KEY_GET || !input.tool_use_id) return
  callers.set(String(input.tool_use_id), { projectId: project.id, agentId: input.agent_id || 'orchestrator' })
  while (callers.size > 200) callers.delete(callers.keys().next().value!)
})

// The agent behind a key_get call, or '' when it can't be told (never guessed: only a call the hook
// saw from the orchestrator counts as the orchestrator's, which gets no value).
function callerOf(projectId: string, extra: unknown): string {
  const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta
  const run = meta?.[CODEX_RUN_META]
  if (typeof run === 'string' && run && getActivity(projectId).runs.some((r) => r.id === run && !r.endedAt)) return run
  const toolUseId = meta?.['claudecode/toolUseId']
  const seen = typeof toolUseId === 'string' ? callers.get(toolUseId) : undefined
  if (!seen || seen.projectId !== projectId) return ''
  callers.delete(toolUseId as string)
  return seen.agentId
}

function askerName(projectId: string, agentId: string): string {
  if (!agentId) return 'An agent'
  if (agentId === 'orchestrator') return 'The orchestrator'
  const task = getActivity(projectId).runs.find((r) => r.id === agentId)?.task
  return task ? `The worker “${task.length > 80 ? `${task.slice(0, 79)}…` : task}”` : 'A worker'
}

const agent = createVaultKeyAgent({
  keys: vaultKeysForAgents,
  projectName: (projectId) => getState().projects.find((p) => p.id === projectId)?.name ?? '',
  askerName,
  // The reason is the agent's text: any known key and anything key-like is masked off the card.
  mask: (t) => maskSecrets(redactSecrets(t)),
  // The card waits for the owner's own click (keyVaultAgentCore.ts): "I'm away" never answers it (ownerWaits), and a
  // closed project chat is opened quietly for it, so his Allow is never lost and never asked for twice.
  ask: async (projectId, agentId, card, signal, shown) => {
    const projectPath = getState().projects.find((p) => p.id === projectId)?.path ?? ''
    const r = await chat.askOwnerChoiceInChat(
      projectId,
      {
        agentId: agentId || 'orchestrator',
        label: card.label,
        detail: card.detail,
        raw: card.raw,
        step: stepCategory(KEY_GET, {}, projectPath),
        allowLabel: card.allowLabel,
        declineLabel: card.declineLabel,
        userOnly: true,
        ownerWaits: true,
        suggest: { pick: 'decline', why: SUGGEST_WHY.key }
      },
      signal,
      shown
    )
    return { allowed: r.choice !== 'no', by: r.by }
  },
  stillOpen: (projectId, cardId) => chat.permissionWaiting(projectId, cardId),
  give: giveVaultKey,
  value: vaultKeyValue
})

setVaultKeySource({ agent, callerOf })

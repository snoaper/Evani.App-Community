// mcp_add, wired up (the rules: mcpAddCore.ts; the tool: mcpAddTool.ts; the Bible: TOOL-27). Loaded at
// start-up from index.ts. The card is the chat's own choice card (chat.ts askChoiceInChat), and only the
// owner's own click adds the server (userOnly). A key's value is read from the vault here, in the main
// process, and handed straight to `claude mcp add`; it is never logged, returned or shown.

import { getActivity, onHookEvent } from './activity'
import * as chat from './chat'

import { giveVaultKey, vaultKeysForAgents, vaultKeyValue } from './keyVault'
import { markMcpHere, mcpNameHere, remoteServerConfigHere } from './mcpShared'
import { addMcpArgs, removeMcp } from './mcp'
import { accountsArg, addedReply, claudeAddArgs, mcpAddCardOf, MCP_ADD_DECLINED, MCP_ADD_NO_CARD, MCP_ADD_NOT_BY_USER, MCP_ADD_TIMED_OUT, planMcpAdd, scrubKey, signInAccountsOf, signInRequestOf } from './mcpAddCore'
import { raiseMcpSignIn } from './mcpSignInHook'
import { listAccounts } from './accounts'
// OpenAI accounts only by id and name (codexAccountFolders.ts), never a key or a sign-in.
import { openAiAccountNames } from './codexAccountFolders'
import { MCP_ADD_TOOL_FULL_NAME, setMcpAddDesk, type ToolResult } from './mcpAddTool'
import { getState } from './store'
import { maskSecrets } from '../shared/keyFolder'
import { redactSecrets } from './secretRedact'
import { headless } from './health'
import type { VaultKeyInfo } from './keyVaultAgentCore'

const CARD_TIMEOUT_MS = 10 * 60_000

// mcp_add's tool use id -> the agent that called it, as the PreToolUse hook saw it (as keyVaultAgent.ts does).
const callers = new Map<string, { projectId: string; agentId: string }>()
onHookEvent((project, event, _activity, input) => {
  if (event !== 'PreToolUse' || input?.tool_name !== MCP_ADD_TOOL_FULL_NAME || !input.tool_use_id) return
  callers.set(String(input.tool_use_id), { projectId: project.id, agentId: input.agent_id || 'orchestrator' })
  while (callers.size > 200) callers.delete(callers.keys().next().value!)
})

function callerOf(projectId: string, extra: unknown): string {
  const id = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta?.['claudecode/toolUseId']
  const seen = typeof id === 'string' ? callers.get(id) : undefined
  if (!seen || seen.projectId !== projectId) return ''
  callers.delete(id as string)
  return seen.agentId
}

function askerName(projectId: string, agentId: string): string {
  if (!agentId) return 'A helper'
  if (agentId === 'orchestrator') return 'The orchestrator'
  const task = getActivity(projectId).runs.find((r) => r.id === agentId)?.task
  return task ? `The worker “${task.length > 80 ? `${task.slice(0, 79)}…` : task}”` : 'A worker'
}

const reply = (text: string, isError = false): ToolResult => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) })

// The usage accounts mcp_add's `accounts` names, by the names the rest of Evani.App takes (matchAccountName): the Claude
// accounts and the OpenAI ones ("#3 OpenAI", "OpenAI 3", a badge, an id). An OpenAI account that signs in with a key has
// no Codex folder to sign a server in (mcpAddCore.ts signInAccountsOf says so).
function resolveSignInAccounts(names: readonly string[]): { ids: string[] } | { error: string } {
  if (!names.length) return { ids: [] }
  // None readable: only the Claude accounts can be named then.
  return signInAccountsOf(names, [
    ...listAccounts(false).map((a) => ({ id: a.id, label: a.label, isDefault: a.isDefault, provider: 'claude', ...(a.email ? { email: a.email } : {}) })),
    ...openAiAccountNames()
  ])
}
const mask = (t: string) => maskSecrets(redactSecrets(t))
const SUGGEST = 'It connects this project to another service. Add it only if you pasted this instruction yourself, from a site you trust.'

setMcpAddDesk({
  async add(projectId, args, extra) {
    const project = getState().projects.find((p) => p.id === projectId)
    if (!project) return reply('That project isn’t open in Evani.App.', true)
    // Already here, sign_in "browser": raise the sign-in card for the usage accounts (TOOL-37) instead of re-adding it.
    const nameArg = String((args as { name?: unknown } | null)?.name ?? '').trim()
    const existing = nameArg ? remoteServerConfigHere(project, nameArg) : undefined
    const signIn = signInRequestOf(args, typeof existing?.url === 'string' ? existing.url : undefined)
    if (signIn) {
      const named = resolveSignInAccounts(signIn.accounts)
      if ('error' in named) return reply(named.error, true)
      const agentId = callerOf(project.id, extra)
      const r = raiseMcpSignIn(project.id, signIn.name, { accounts: named.ids, asker: askerName(project.id, agentId), agentId: agentId || 'orchestrator' })
      return reply(r.text, !r.ok)
    }
    if (!String((args as { url?: unknown } | null)?.url ?? '').trim())
      return reply(nameArg ? `This project has no server named "${nameArg}" reached by address, so it can't be signed in. To add it, give its address (url).` : 'Give the server’s name and address.', true)
    const planned = planMcpAdd(args, vaultKeysForAgents(project.id))
    if ('error' in planned) return reply(planned.error, true)
    // Accounts named with a new server signed in by browser: checked now, signed in on them once it is added.
    const signInOn = planned.plan.signIn === 'browser' ? resolveSignInAccounts(accountsArg(args)) : { ids: [] as string[] }
    if ('error' in signInOn) return reply(signInOn.error, true)
    const plan = { ...planned.plan, provider: mask(planned.plan.provider) }
    const agentId = callerOf(project.id, extra)
    const replaces = mcpNameHere(project.id, plan.name) ?? undefined
    const card = mcpAddCardOf(plan, project.name, askerName(project.id, agentId), { replaces })

    const stop = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      stop.abort()
    }, CARD_TIMEOUT_MS)
    const signal = (extra as { signal?: unknown } | undefined)?.signal
    const onAbort = () => stop.abort()
    if (signal instanceof AbortSignal) signal.addEventListener('abort', onAbort, { once: true })
    let answer: { choice: string; by: 'user' | 'app' }
    try {
      answer = await chat.askChoiceInChat(
        project.id,
        {
          agentId: agentId || 'orchestrator',
          label: card.label,
          detail: card.detail,
          raw: card.raw,
          step: { tool: MCP_ADD_TOOL_FULL_NAME, category: 'outside', why: 'it adds an MCP server to Claude Code’s settings for this project' },
          allowLabel: card.allowLabel,
          declineLabel: card.declineLabel,
          userOnly: true,
          suggest: { pick: 'decline', why: SUGGEST }
        },
        stop.signal
      )
    } catch {
      return reply(MCP_ADD_NO_CARD, true)
    } finally {
      clearTimeout(timer)
      if (signal instanceof AbortSignal) signal.removeEventListener('abort', onAbort)
    }
    if (timedOut) return reply(MCP_ADD_TIMED_OUT, true)
    if (answer.choice === 'no') return reply(answer.by === 'user' ? MCP_ADD_DECLINED : MCP_ADD_NOT_BY_USER, true)
    if (answer.by !== 'user') return reply(MCP_ADD_NOT_BY_USER, true)

    let keyValue: string | undefined
    try {
      if (plan.key) {
        if (!plan.key.given) giveVaultKey(project.id, plan.key.id)
        keyValue = vaultKeyValue(project.id, plan.key.id)
      }
      if (replaces === 'here') await removeMcp(project.path, plan.name, 'local').catch(() => '')
      await addMcpArgs(project.path, claudeAddArgs(plan, keyValue))
      markMcpHere(project.id, plan.name)
    } catch (e) {
      return reply(`The server couldn’t be added: ${mask(scrubKey((e as Error).message, keyValue))}`, true)
    }
    if (!signInOn.ids.length) return reply(addedReply(plan, project.name))
    const signInCard = raiseMcpSignIn(project.id, plan.name, { accounts: signInOn.ids, asker: askerName(project.id, agentId), agentId: agentId || 'orchestrator' })
    return reply(`${addedReply(plan, project.name)} ${signInCard.text}`)
  }
})

// ---- Test instances only (headless, VIBEDECK_CHAT_TEST=1): scripts/mcp-add-card-check.mjs ----
// Posts mcp_add's card from made-up arguments and a made-up key list, exactly as the tool words it. Its
// answer is only recorded: nothing is added, no key is read and `claude` never runs.
if (headless && process.env.VIBEDECK_CHAT_TEST === '1') {
  const answers: { name: string; choice: string; by: string }[] = []
  ;(globalThis as any).__vibedeckMcpAddTest = {
    card: (projectId: string, args: unknown, keys: VaultKeyInfo[] = []) => {
      const project = getState().projects.find((p) => p.id === projectId)
      if (!project) return { error: 'no project' }
      const planned = planMcpAdd(args, keys)
      if ('error' in planned) return planned
      const card = mcpAddCardOf(planned.plan, project.name, 'The worker “Set up ChimpVibe”')
      void chat
        .askChoiceInChat(project.id, {
          agentId: 'orchestrator',
          label: card.label,
          detail: card.detail,
          raw: card.raw,
          step: { tool: MCP_ADD_TOOL_FULL_NAME, category: 'outside', why: 'it adds an MCP server to Claude Code’s settings for this project' },
          allowLabel: card.allowLabel,
          declineLabel: card.declineLabel,
          userOnly: true,
          suggest: { pick: 'decline', why: SUGGEST }
        })
        .then((r) => answers.push({ name: planned.plan.name, choice: r.choice, by: r.by }))
      return { card }
    },
    answers: () => answers.slice()
  }
}

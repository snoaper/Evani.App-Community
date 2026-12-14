// Every other Evani.App tool a Claude worker gets, for Codex workers (OpenAI's Codex CLI): the
// project's `vibedeck` tools, served on the Codex run's tools endpoint (deviceMcpHttpCore.ts
// SharedToolDesk) from the very definitions the Claude sessions get (orchestrator.ts
// projectVibedeckTools, update.ts vibedeckServerTools). No second copy: the name, description,
// input and handler are the ones a Claude worker calls.
//
// One call by a Codex worker run goes through what a Claude worker's call to the same tool goes
// through (orchestrator.ts hooks and allowedTools, chat.ts canUseTool), with the run as the caller:
//   1. paused: Evani.App pausing, or this job paused (toolGate.ts), as for the run's other steps;
//   2. the PreToolUse checks that apply to these tools: the data folder (dataGuard.ts), the keys
//      folder (keyFolderGate.ts), Burn mode (burnGate.ts) and hidden tabs (tabAccessTool.ts tabGuard,
//      which also notes who called request_tab). A refusal is the step's answer;
//   3. the Allow card, when a Claude worker's step would get one: a check above asked, or the tool
//      isn't one that runs without a card (orchestrator.ts allowedVibedeckTools: evani_download and
//      evani_fork ask). The project chat's own canUseTool shows it (chat.ts askChatPermission): the
//      same card, Bypass rule, key card and thread name. With no chat open, it's refused with the
//      hand-back, since there's nowhere to ask;
//   4. the step is told to the hook listeners (activity.ts tellHookListeners) under a tool_use_id of
//      its own, so the tools that look their caller up by it (ask_user, mail, the Evani library,
//      custom tabs ...) know it's this run, then the definition's handler runs with that id.
// Codex's own hook also checks the call first (codexGuard.ts, under the Claude name: codexGuardCore.ts
// codexMcpName), so a step it refuses never gets here.
//
// Electron side (it reads the live project and chat); the endpoint's logic and its tests: deviceMcpHttpCore.ts.

import { z } from 'zod'
import { CODEX_TOOL_DISCOVERY_NOTE, SHARED_TOOL_GUIDE } from '../shared/sharedToolGuide'
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { gamePolicyHook } from './gameEnginePolicyRuntime'
import { allowedVibedeckTools, coreFields, projectVibedeckTools, workerRuleTexts } from './orchestrator'
import { setCodexBibleTexts } from './bibleWords'
import type { RuleSession } from '../shared/rulebook'
import { coreLine, renderCoreRules } from '../shared/bible/render'
import { bibleById } from '../shared/bible/index'
import { codexIdentity, codexRunsOn, codexTaskLine } from '../shared/bible/codex'
import { CODEX_OUTWARD_CARD_NOTE, CODEX_OUTWARD_RULE, codexLimitsTexts, codexSandboxMode, codexTempSet } from './codexRunCore'
import { vibedeckServerTools } from './update'
import { getActivity, tellHookListeners } from './activity'
import { bindLaunchPadBash } from './launchPadGrant'
import { releaseChecksPass, supportsLaunchPadCodexBash } from './launchPadBashCore'
import { askFirstRun } from './askFirstRuns'
import { safetyListCheck } from './procOwner'
import { OWNER_RETRY_ANSWER_MS } from './procOwnerCore'
import { fileDeskCodexHook } from './fileDeskEntry'
import { journalHook } from './workJournal'
import { dataGuardHook } from './dataGuard'
import { keyDecisionForStepAsync, keyGuardHookAsync } from './keyFolderGate'
import { burnGate } from './burnGate'
import { ceoHoldStepFor, ceoOnForJob, moneyGuardHook } from './moneyGuard'
import { isDeepStrictEqual } from 'node:util'
import { tabGuard } from './tabAccessTool'
import { toolGate } from './toolGate'
import { askChatPermission, postNotice } from './chat'
import { getState } from './store'
import { codexPauseWords, noteCodexMessageShadow } from './codexHelperLive'
import { codexChainChecks, codexDeskCheck } from './gateChain'
import { deskDrives, stepRan } from './cardDesk'
import { CODEX_RUN_META, CODEX_TOOLS_SERVER, setSharedToolDesk, type SharedToolDesk, type SharedToolResult } from './deviceMcpHttpCore'
import type { Project } from '../shared/types'
import { ASK_TOOL_FULL_NAME } from './askUserCore'
import { ASK_ORCHESTRATOR_FULL_NAME } from '../shared/askOrchestrator'
import { MAIL_PROMPT_NOTE, askPromptNote } from '../shared/workerToolNotes'
import { budgetPercentOf, resourceRule } from '../shared/resourceBudget'
import { gpuRuleNow } from './gpuPickNow'
import { runLowPath } from './runLow'
import { EVANI_PROMPT_NOTE } from './evaniToolsCore'
import { EVANI_REUSE_WORKER_RULE } from '../shared/evaniReuse'
import { EVANI_DEV_GAME_CODEX_RULE } from '../shared/evaniDevGames'
import { REAL_INPUT_PROMPT_NOTE } from '../shared/realInput'
import { FIX_DONT_ASK_PROMPT_NOTE, LAYOUT_WIDTHS_NOTE } from '../shared/fixDontAsk'
import { KEY_LIST_FIRST_NOTE, KEY_REQUEST_RULE } from '../shared/keyListFirst'
import { TAB_ACCESS_PROMPT_NOTE } from '../shared/tabTools'
import { CUSTOM_TAB_PROMPT_NOTE } from '../shared/customTabs'
import { LOCAL_TOOLS_PROMPT_NOTE } from './videoClipTool'
import { DISK_PROMPT_NOTE } from '../shared/diskRetention'
import { cloudFirstNote } from './cloudCredits'
import { desktopTools, desktopReady, desktopPromptNote, releaseDesktopRun } from './desktopTool'
import { agentHubInput } from './agentHubTool'
import { HUB_CODEX_NOTE, HUB_WORKER_NOTE } from '../shared/agentHub'

export const OWN_TOOL_PREFIX = 'mcp__vibedeck__'

// No chat to show the card in (the project's chat hasn't started since Evani.App opened).
export const NO_CARD_HAND_BACK =
  'This step needs the user’s OK on a card, and Evani.App can’t show one for it right now, so it was not run. Don’t try another way round it. ' +
  'If the task needs it, finish the rest and say in your report exactly what this step is and why, so the orchestrator can do it or ask the user.'

const refused = (text: string): SharedToolResult => ({ content: [{ type: 'text', text }], isError: true })

// A hook's answer: a refusal reason, "ask", or nothing.
function decisionOf(answer: unknown): { deny: string } | 'ask' | null {
  const out = (answer as any)?.hookSpecificOutput
  if (out?.permissionDecision === 'deny') return { deny: String(out.permissionDecisionReason ?? '').trim() || 'Evani.App refused this step.' }
  if (out?.permissionDecision === 'ask') return 'ask'
  if ((answer as any)?.decision === 'block') return { deny: String((answer as any)?.reason ?? '') || 'Evani.App refused this step.' }
  return null
}

let calls = 0

export async function codexSharedCall(project: Project, runId: string, def: SdkMcpToolDefinition<any>, args: Record<string, unknown>, signal: AbortSignal, server: 'vibedeck' | 'desktop' = 'vibedeck', askPermission = askChatPermission): Promise<SharedToolResult> {
  // 1. Paused: as the run's other steps (codexGuard.ts), in the same words (Stage 6 T9: codexHelperLive.ts).
  const pausedNow = codexPauseWords(project.id, runId)
  if (pausedNow) return refused(pausedNow)
  if (signal.aborted) return refused('This tool call was cancelled.')
  const toolName = `mcp__${server}__${def.name}`
  const toolUseId = `codex-${runId}-${++calls}`
  const input = { hook_event_name: 'PreToolUse', session_id: `codex-${runId}`, tool_name: toolName, tool_input: args, tool_use_id: toolUseId, agent_id: runId, cwd: project.path }
  // CEO mode's money block (OWN-13, moneyGuard.ts): a step that would spend money is refused before anything else.
  const money = decisionOf(moneyGuardHook(project.id, input, project.path))
  if (money && money !== 'ask') return refused(money.deny)
  // 2. The PreToolUse checks; any refusal stands, an ask goes to the card. Stage 6 T2: while the one chain of checks
  // drives (gateChain.ts), the whole chain a Claude worker's step passes, in its order; today's five otherwise.
  const hidden = tabGuard(project.id).hooks[0]
  const paused = () => codexPauseWords(project.id, runId)
  const today = async (step: typeof input) => [gamePolicyHook(project.id, step), dataGuardHook(project.id, step, project.path), await keyGuardHookAsync(project.id, step, project.path), burnGate.hook(project.id, step), await hidden(step as any, toolUseId, { signal })]
  const { answers, drove } = await codexDeskCheck(project, runId, input, () => today(input), { signal, paused })
  // The money block's hook also asks for a step that pushes to GitHub or changes a git remote in CEO mode (pushGuard.ts).
  let asks = money === 'ask'
  for (const a of answers) {
    const d = decisionOf(a)
    if (d === 'ask') asks = true
    else if (d) return refused(d.deny)
  }
  // 4 (who calls, before the card as in a Claude session: its hooks run before canUseTool). The chain did it in its order.
  if (!drove) tellHookListeners(project, input)
  // 3. The Allow card, where a Claude worker's step would get one.
  if (asks || !allowedVibedeckTools().includes(toolName)) {
    const ask = askPermission(project.id, toolName, args, { agentID: runId, toolUseID: toolUseId, signal })
    if (!ask) return refused(NO_CARD_HAND_BACK)
    const answer = await ask
    if (answer.behavior !== 'allow') return refused(answer.message || 'The user declined this.')
    if (answer.updatedInput && !isDeepStrictEqual(args, answer.updatedInput)) {
      const parsed = z.object(def.inputSchema).safeParse(answer.updatedInput)
      if (!parsed.success) return refused('The approved tool input does not match its schema; the step was not run.')
      args = parsed.data
      const changed = { ...input, tool_input: args }
      const held = decisionOf(moneyGuardHook(project.id, changed, project.path))
      if (held) return refused(held === 'ask' ? 'The changed input needs a fresh approval; the step was not run.' : held.deny)
      const checks = (await codexDeskCheck(project, runId, changed, () => today(changed), { signal, paused })).answers
      for (const check of checks) { const decision = decisionOf(check); if (decision) return refused(decision === 'ask' ? 'The changed input needs a fresh approval; the step was not run.' : decision.deny) }
    }
  }
  if (signal.aborted) return refused('This tool call was cancelled.')
  const out = await def.handler(args, { _meta: { 'claudecode/toolUseId': toolUseId, [CODEX_RUN_META]: runId }, signal })
  // The card desk (Stage 6 T3): an allowed outward step that ran is recorded done for its job (never raised again).
  if (!out?.isError) stepRan(project.id, runId, toolName, args)
  const content = Array.isArray(out?.content) ? [...out.content] : []
  // A Codex run gets no hook-added context, so messages from other agents come with its next result (agentHub.ts).
  const messages = agentHubInput(project.id, runId, 'result')
  if (messages) content.push({ type: 'text', text: messages })
  noteCodexMessageShadow(!!messages)
  // The Evani Bible's details just in time (bible/details.ts): a Codex run has no step hook, so the full words of the rules a
  // tool call touches (a key, a card, a review, a publish...) come with its result, once per rule and run.
  const detail = bibleDetailFor(project.id, { tool_name: toolName, tool_input: args, agent_id: runId, session_id: runId })
  if (detail) content.push({ type: 'text', text: forCodex(detail) })
  // ... and, while Evani.App waits to restart for its update, the pause's state (toolGate.ts pauseNote).
  const pauseNote = toolGate.pauseNote(project.id, 'worker')
  if (pauseNote) content.push({ type: 'text', text: pauseNote })
  return { content, ...(out?.isError ? { isError: true } : {}),
    ...(out?.structuredContent ? { structuredContent: out.structuredContent } : {}) }
}

// The tools a Claude worker in this project gets now (the orchestrator's run_worker_on_account and
// the exceptions are taken out by the endpoint: deviceMcpHttpCore.ts sharedForCodex).
export function workerVibedeckTools(project: Project): SdkMcpToolDefinition<any>[] {
  return vibedeckServerTools(project, projectVibedeckTools(project))
}

const liveProject = (projectId: string): Project | undefined => getState().projects.find((p) => p.id === projectId)

// The MCP request is transport. Check the actual Bash action as a worker step, including
// the real safety list. The host command cannot borrow the CLI's sandbox exception.
export function codexReleaseBash(p: Project, runId: string, account: string, model: string, env: NodeJS.ProcessEnv, stopped: AbortSignal) {
  if (!supportsLaunchPadCodexBash(model)) return null
  const paused = () => codexPauseWords(p.id, runId)
  const active = () => {
    const run = getActivity(p.id).runs.find(r => r.id === runId)
    return !stopped.aborted && liveProject(p.id)?.path === p.path && run?.codexModel === model && run.account === account &&
      !run.tabHelper && !paused() && !askFirstRun(p.id, runId)
  }
  return bindLaunchPadBash(p.id, runId, p.path, env, {
    active, stopped,
    guard: async (command, signal) => {
      const step = { hook_event_name: 'PreToolUse', session_id: 'codex-' + runId, tool_use_id: 'codex-' + runId + '-' + ++calls,
        agent_id: runId, tool_name: 'Bash', tool_input: { command }, cwd: p.path }
      if (decisionOf(moneyGuardHook(p.id, step, p.path)) || toolGate.buildHoldFor(p.id, runId, step)) return false
      const checks = codexChainChecks(p, {
        runId, paused, sandboxed: () => false,
        folders: () => [p.path, ...(liveProject(p.id)?.allowedPaths ?? [])],
        safetyList: (tool, input, o) => safetyListCheck(runId, tool, input, p.path, o?.retry ? OWNER_RETRY_ANSWER_MS : undefined)
      })
      if (!await releaseChecksPass(checks, step, signal)) return false
      const key = await keyDecisionForStepAsync(p.id, step.tool_use_id, 'Bash', step.tool_input, p.path)
      if (key.ask || !active() || (ceoOnForJob(p.id, runId) && ceoHoldStepFor('Bash', step.tool_input, p.path, p.id))) return false
      tellHookListeners(p, step)
      journalHook(p, step)
      fileDeskCodexHook(p, runId, step)
      return true
    },
    notice: (message, error) => postNotice(p.id, message, error ? 'error' : 'info'),
    completed: command => stepRan(p.id, runId, 'Bash', { command })
  })
}

export const codexSharedDesk: SharedToolDesk = {
  definitions: (projectId) => {
    const p = liveProject(projectId)
    return p ? workerVibedeckTools(p) : []
  },
  call: async (projectId, runId, def, args, signal) => {
    const p = liveProject(projectId)
    if (!p) return refused('This project is no longer in Evani.App, so the step was not run.')
    return codexSharedCall(p, runId, def, args, signal)
  }
}

// The same desktop definitions and handler, under their original mcp__desktop__ names.
// Permission checking remains the project chat's own; app approvals live in desktopControlCore.
export const codexDesktopDesk: SharedToolDesk = {
  definitions: (projectId) => {
    const p = liveProject(projectId)
    return p && desktopReady() ? desktopTools(p) : []
  },
  call: async (projectId, runId, def, args, signal) => {
    const p = liveProject(projectId)
    if (!p) return refused('This project is no longer in Evani.App, so the step was not run.')
    return codexSharedCall(p, runId, def, args, signal, 'desktop')
  },
  end: releaseDesktopRun
}

// ---- The brief ----

// How the Codex brief names Evani.App's tools: on its `evani` server (deviceMcpHttpCore.ts CODEX_TOOLS_SERVER).
const forCodex = (note: string): string => note.split(OWN_TOOL_PREFIX).join(`mcp__${CODEX_TOOLS_SERVER}__`)

import { CODEX_ASK_WAIT_NOTE, CODEX_ASK_ORCHESTRATOR_NOTE, CODEX_RUNTIME_ASK_ORCHESTRATOR_NOTE } from '../shared/bible/codex' // words: the Evani Bible
import { bibleDetailFor } from './bibleDetails'
export { CODEX_ASK_WAIT_NOTE, CODEX_ASK_ORCHESTRATOR_NOTE, CODEX_RUNTIME_ASK_ORCHESTRATOR_NOTE }


// Stage 6 T9: on the long-lived runtime messages reach a helper while it works (at its next step), so its ask_orchestrator
// needn't wait, as a Claude worker's doesn't.

// ---- Stage 6 T7: an OpenAI helper's rules from the one rulebook (src/shared/rulebook.ts) ----

// What a Codex helper run can do (codex exec today): no messages mid-run, no background commands, no Grep/Glob/Read,
// apply_patch, its own project rules to read, and its cards raised itself only once the card desk drives (T3).
// `runtime` (Stage 6 T9): it runs on the long-lived runtime, where messages reach it mid-run (steered at its next step).
export function codexRuleSession(o: { tools: boolean; review: boolean; sandboxed: boolean; platform?: string; runtime?: boolean }): RuleSession {
  return {
    engine: 'codex', role: 'helper', steer: !!o.runtime, background: false, searchTools: false, stepDescriptions: false, readsClaudeMd: false,
    patchTool: true, ownCards: deskDrives(), evaniTools: o.tools, review: o.review,
    shell: o.sandboxed ? 'sandbox' : codexSandboxMode(o.platform) === 'danger-full-access' ? 'free' : 'hooked', claudeBundle: false, chrome: false
  }
}

// The Codex runtime's own words, over the words every engine shares (orchestrator.ts workerRuleTexts).
// `folder`: where its commands run (the project, or the task's own copy, Stage 5b C5): its temp folder is that folder's.
export function codexRuleTexts(project: Project, s: RuleSession, folder = project.path): Record<string, string> {
  const limits = codexLimitsTexts(folder)
  return {
    ...workerRuleTexts(project),
    // ASK-25 is a Claude helper's: a Codex worker is never on Bypass, so its publish step still asks (codexGuardCore.ts).
    'publish-switch': '',
    'outward-by-card': CODEX_OUTWARD_RULE + (s.evaniTools ? CODEX_OUTWARD_CARD_NOTE : ''),
    'ask-wait': CODEX_ASK_WAIT_NOTE,
    'ask-orchestrator-waits': CODEX_ASK_ORCHESTRATOR_NOTE,
    // Stage 6 T9: on the long-lived runtime messages reach it mid-run, so its ask_orchestrator needn't wait (CODEX-07).
    ...(s.steer ? { 'ask-orchestrator': CODEX_RUNTIME_ASK_ORCHESTRATOR_NOTE } : {}),
    'sandbox-limits': limits.sandbox,
    'free-limits': limits.free,
    discovery: CODEX_TOOL_DISCOVERY_NOTE,
    // Without the launch tool among its own, it asks the orchestrator to launch a game (TOOL-20).
    'evani-dev-games': EVANI_DEV_GAME_CODEX_RULE
  }
}

/** An OpenAI helper's rules as core lines (the Evani Bible's renderer), with Evani.App's tools named as Codex sees them. */
export function codexCoreRulesText(project: Project, s: RuleSession, folder = project.path): string {
  const fields = { ...coreFields(project, 'codex'), folder, tempSet: '`' + codexTempSet(folder) + '`' }
  return forCodex(renderCoreRules(s, codexRuleTexts(project, s, folder), fields).text)
}

/**
 * An OpenAI helper's brief when Evani.App doesn't seal its start packet (tools.startPacket off or shadow): who it is and what
 * it runs on, its rules from the renderer, the brief's own lines (CODEX-08), then its task. With the packet on, the rules
 * and the sealed packet (workerAccount.ts codexPacket).
 */
export function codexBrief(project: Project, s: RuleSession, o: { worker: string; task: string; prompt: string; folder: string; model?: string; effort?: string; account?: string }): string {
  const own = bibleById('CODEX-08')
  return [
    codexIdentity(o.worker, o.folder),
    ...(o.model ? [codexRunsOn(o.model, o.effort, o.account)] : []),
    codexCoreRulesText(project, s, o.folder),
    ...(own ? [coreLine(own, {})] : []),
    '',
    codexTaskLine(o.task),
    '',
    o.prompt
  ].join('\n')
}

// index.ts, at start.
export function registerCodexSharedTools(): void {
  // rules_read and the rule ids know an OpenAI helper's own rule texts (bibleWords.ts).
  setCodexBibleTexts((p) => {
    const t = codexRuleTexts(p, codexRuleSession({ tools: true, review: true, sandboxed: true }))
    return { 'ask-wait': t['ask-wait'], 'ask-orchestrator-waits': t['ask-orchestrator-waits'], 'sandbox-limits': t['sandbox-limits'], 'free-limits': t['free-limits'] }
  })
  setSharedToolDesk(codexSharedDesk)
  setSharedToolDesk(codexDesktopDesk, 'desktop')
}

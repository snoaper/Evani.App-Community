// Production bindings for the app-server runtime. No Claude credentials or
// environment are forwarded to Codex. Every step uses the shared hook table.
import { ORCH_CODEX_IDENTITY, ORCH_CODEX_START, ORCH_ENGINE_LINES, orchRosterLine } from '../shared/bible/orchestration' // words: the Evani Bible
import { ORCH_CODEX_READ_RULES } from '../shared/bible/codex' // words: the Evani Bible
import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk'
import { randomUUID } from 'node:crypto'
import type { ChatItem, Project } from '../shared/types'
import { pickCodexModel } from './codexRunCore'
import { getProviderCredential, codexModelsFor, listProviderAccounts, readCodexUsage, codexProgramAt } from './providerAccounts'
import { codexVersion, prepareCodexHome, setUpCodexGuard } from './codexGuard'
import { CodexChatRuntime, CODEX_CHAT_CLI_VERSION, CODEX_CHAT_CLI_VERSIONS, CodexAuthError, unusedCodexSession } from './codexChatRuntimeCore'
import { observeRuntime } from './workerMonitorCore'
import { codexDeviceTools } from './deviceMcpHttp'
import { codexStdioServerConfig } from './deviceMcpHttpCore'
import { confirmCodexMcp, prepareCodexProjectMcp } from './codexProjectMcp'
import { sharedProjectMcp } from './mcpShared'
import { bindCodexOrchestratorTools } from './codexOrchestratorTools'
import { codexOrchestratorInstructions, orchestratorHooks, orchestratorPrompt, startingMode } from './orchestrator'
import { startPacketMode } from './startPacketMode'
import { chatHookAnswer, chatStepDecision, codexPlanStepDenied, directStepNeedsCard } from './codexOrchestratorCore'
import { toolGate, gateCode, markGatedInCall } from './toolGate'
import { SAFETY_LIST_SILENT, codexFolderLockHook, deny, refusalOf as guardRefusal } from './codexGuardCore'
import { syncPublishAnswer } from './syncPublishGuard'
import { projectStep } from './directProjectWorkCore'
import { bypassAsksOf, bypassHookAnswer } from '../shared/bypass'
import { ownedSpawn, safetyListCheck } from './procOwner'
import { OWNER_RETRY_ANSWER_MS } from './procOwnerCore'
import { plainlyReadOnlyStep } from '../shared/readOnlyCommand'
import { killTree } from './killTree'
import { askUserTool } from './askUserTool'
import { NATIVE_QUESTION_META } from '../shared/decisionRule'
import { xShareMcpServers } from './xShare'
import { getState } from './store'
import { askOwnerChoiceInChat, chatPermissionMode, codexReadAllowed, toolReadAllowed } from './chat'
import { workerPolicyOf, rosterFor } from '../shared/workers'
import { logAppError } from './health'
import { requireModelAllowed } from '../shared/modelToggles'
import { openAiUnusable } from '../shared/projectAccounts'
import { usagePauses } from './usagePauseControl'
import { resolveOrchestrator } from '../shared/accountOrchestrator'
import { getProviderModelGroups } from './providerModelSettings'
import { orchestratorDenialFor } from './orchestratorExecutionCore'
import { CODEX_TOOL_DISCOVERY_NOTE } from '../shared/sharedToolGuide'
import { timeCodexChatEvent, timeRunEngine } from './timeSplit'
import { chatItemForImage } from './generatedImagesCore'
import { keepResultImages } from './chatImages'

export async function openCodexChat(project: Project, canUseTool: CanUseTool, summary: string, signal: AbortSignal, ordinaryPermission = canUseTool, history: readonly ChatItem[] = [], beforeFirstTurn?: (threadId: string, createdAt: number) => void): Promise<{ runtime: CodexChatRuntime; model: string; end: () => Promise<void> }> {
  const account = project.chatAccount!
  const selected=listProviderAccounts().find(a=>a.id===account)
  if(selected?.method==='subscription'&&selected.status==='signed-out')throw new CodexAuthError()
  const credential = getProviderCredential(account)
  if (credential.method !== 'subscription') throw new Error('Choose an OpenAI account signed in with ChatGPT under Settings › Accounts.')
  // Model discovery and workers already use the preferred CLI. Use it for chat too whenever
  // its app-server contract is verified. Older verified copies are a fallback for other installations.
  let exe = credential.codexPath
  let version = await codexVersion(exe)
  const preferredIndex = CODEX_CHAT_CLI_VERSIONS.indexOf(version?.join('.') ?? '')
  const newer = preferredIndex < 0 ? CODEX_CHAT_CLI_VERSIONS : CODEX_CHAT_CLI_VERSIONS.slice(0, preferredIndex)
  for (const audited of newer) {
    const checked = await codexProgramAt(audited)
    if (!checked) continue
    const checkedVersion = await codexVersion(checked)
    if (checkedVersion?.join('.') !== audited) continue
    exe = checked
    version = checkedVersion
    break
  }
  if (!version || !CODEX_CHAT_CLI_VERSIONS.includes(version.join('.'))) throw new Error(`OpenAI chat needs a verified Codex version. Install Codex ${CODEX_CHAT_CLI_VERSION} and retry.`)
  const problem = prepareCodexHome(credential.codexHome)
  if (problem) throw new Error('The OpenAI account folder could not be prepared. No work was started.')
  const launch = sharedProjectMcp(project)
  const [, connectors] = await Promise.all([
    readCodexUsage(account),
    prepareCodexProjectMcp(launch, exe, credential.codexHome, project.path)
  ])
  const validateCapacity = () => {
    const a = listProviderAccounts().find((a) => a.id === account)
    if(a?.method==='subscription'&&a.status==='signed-out')throw new CodexAuthError()
    const why = !a ? 'The selected OpenAI account is no longer available.' : usagePauses().some((v) => v.account === account) ? 'This account is paused.' : openAiUnusable(a, true)
    if (why) throw new Error(why)
  }
  validateCapacity()
  const models = codexModelsFor(account)
  const route = resolveOrchestrator(getState().settings, project, getProviderModelGroups())
  const picked = pickCodexModel(models, route.model, 'This OpenAI account', route.userSelected)
  if ('error' in picked) throw new Error(picked.error)
  const model = picked.model
  const session = `orchestrator-${project.id}-${randomUUID()}`
  const hooks = orchestratorHooks(project)
  const live = () => getState().projects.find((p) => p.id === project.id) ?? project
  const mode = () => chatPermissionMode(project.id) ?? startingMode(live())
  const folderLock = codexFolderLockHook({ projectPath: project.path, folders: () => [project.path, ...(live().allowedPaths ?? [])] })
  const bypass = () => mode() === 'bypassPermissions' ? bypassAsksOf(getState().settings) : undefined
  // Why a step is refused (null: it may run). The pause gate's and the hooks' own reasons are passed
  // on word for word (as a Claude session gets them), never replaced by a generic line.
  const GENERIC = 'Evani.App refused this step or its approval was cancelled. Do not try another way around it.'
  const refusalOf = async (input: any, forceAsk = false, checkSignal = signal): Promise<string | null> => {
    if (checkSignal.aborted) return 'This step was cancelled.'
    const closed = toolGate.closedReason(project.id)
    if (closed) return closed
    // A launch through Evani.App's own tool is gated again in that call (codexOrchestratorTools.ts):
    // the update wait's launch rules act there, once (toolGate.ts GATED_IN_CALL).
    const step = markGatedInCall({ ...input, agent_id: undefined, session_id: undefined })
    const delegation = await orchestratorDenialFor(project.id, String(step.tool_name ?? ''), step.tool_input, undefined, { cwd: step.cwd })
    if (delegation) return delegation
    if (codexPlanStepDenied(mode(), step.tool_name)) return 'Plan mode holds worker launches and file changes. Switch modes when you want to execute the plan.'
    if (projectStep(step.tool_name)) {
      const held = guardRefusal(await folderLock(step)) ?? guardRefusal(await syncPublishAnswer(project.id, step, project.path))
      if (held) return held
      // The protected profile never escalates native commands. Enforce the
      // chat's permission picker at the hook before a sandboxed step runs.
      forceAsk ||= directStepNeedsCard(mode(), step)
    }
    let safety = await safetyListCheck(session, step.tool_name, step.tool_input, project.path)
    // A busy PC kept the list from answering (report e7a9a230): a plainly read-only step isn't held for it; any other
    // is asked once more with a longer wait, and if it still can't be checked it is refused for the timeout only.
    if (safety === 'no-answer') safety = plainlyReadOnlyStep(step) ? null : await safetyListCheck(session, step.tool_name, step.tool_input, project.path, OWNER_RETRY_ANSWER_MS)
    if (safety === 'no-answer') return SAFETY_LIST_SILENT
    // Safety-list hard refusals always stand. An ask uses the existing card.
    if ((safety === 'off' && process.platform === 'win32') || (safety && typeof safety === 'object' && safety.action === 'block')) return GENERIC
    const asks = bypass()
    const gate = bypassHookAnswer('bypassPermissions', step.tool_name, step.tool_input, project.path, asks ?? { publish: true, spend: true })
    const required = (typeof safety === 'object' && safety?.action === 'ask') || gate.hookSpecificOutput?.permissionDecision === 'ask'
    const decision = await chatStepDecision(hooks, canUseTool, step, checkSignal, forceAsk || required, asks && !required ? ordinaryPermission : undefined)
    if (!decision.allowed) return decision.why ? `${decision.why}${gateCode(decision.why) ? '' : ' Do not try another way around it.'}` : GENERIC
    // The native approval protocol can only accept or reject the original
    // operation. A rewritten approval cannot authorize the original command.
    if (decision.updatedInput) return 'The approved step was changed. The original was not run.'
    if (checkSignal.aborted) return 'This step was cancelled.'
    return toolGate.closedReason(project.id)
  }
  const check = async (input: any, forceAsk = false, checkSignal = signal): Promise<boolean> => !(await refusalOf(input, forceAsk, checkSignal))
  const setup = await setUpCodexGuard(project, session, { ...credential.env, VIBEDECK_PROJECT_ID: project.id }, { exe, version }, {
    ...(connectors.approvalServers.length ? { external: {
      servers: connectors.approvalServers,
      ask: (tool, input, requestSignal) => confirmCodexMcp({
        projectId: project.id, projectPath: project.path, runId: 'orchestrator',
        servers: connectors.approvalServers, launch, ask: askOwnerChoiceInChat,
        binding: connectors.binding, register: toolReadAllowed, legacyRead: codexReadAllowed,
        bypass,
        live: () => {
          const current = getState().projects.find(p => p.id === project.id && p.path === project.path)
          return current?.chatAccount === account && !toolGate.closedReason(project.id) ? sharedProjectMcp(current) : null
        }
      }, tool, input, AbortSignal.any([signal, requestSignal]))
    } } : {}),
    chat: {
      pre: [async (input) => {
        const why = await orchestratorDenialFor(project.id, String(input.tool_name ?? ''), input.tool_input, undefined, { cwd: input.cwd, bound: session })
        if (why) return deny(why)
        const refused = await refusalOf(input)
        return refused ? deny(refused) : {}
      }],
      post: [async (input) => { await chatHookAnswer(orchestratorHooks(live()), { ...input, agent_id: undefined, session_id: undefined }, signal); return {} }]
    }
  })
  if ('error' in setup) throw new Error(setup.error)
  const guard = setup.guard
  if (signal.aborted) { await guard.end(); throw new Error('The chat start was cancelled.') }
  const unbind = bindCodexOrchestratorTools(project, canUseTool, signal, ordinaryPermission, session)
  const tools = await codexDeviceTools(project.id, session, 'orchestrator')
  if (!tools) { unbind(); await guard.end(); throw new Error('OpenAI chat could not connect to Evani.App’s tools. No work was started.') }
  let ended = false
  const end = async () => { if (ended) return; ended = true; unbind(); tools.end(); await guard.end() }
  try {
    const current = resolveOrchestrator(getState().settings, live(), getProviderModelGroups())
    if (current.engine !== route.engine || current.account !== route.account || current.model !== route.model || current.effort !== route.effort) throw new Error('The chat’s orchestrator changed during startup. Start it again to use the current choice.')
    requireModelAllowed(model.id, current.userSelected)
    validateCapacity()
  }
  catch (e) { await end(); throw e }
  const effort = route.effort
  const xShare = xShareMcpServers(project)['x-share']
  const xArgs = xShare && 'command' in xShare ? codexStdioServerConfig('x-share', xShare) : []
  const runtime = new CodexChatRuntime({
    observe: observeRuntime(project.id, 'orchestrator'),
    log: (line) => logAppError('codex chat protocol', line),
    cwd: project.path,
    model: model.id,
    cliVersion: version.join('.'),
    effort,
    // A picture ChatGPT made: copied into the project's generated-images/ and shown in the chat (generatedImagesCore.ts).
    image: (item) => chatItemForImage({ projectPath: live().path, codexHome: credential.codexHome, cwd: project.path, item }),
    toolImages: keepResultImages,
    validateTurn: () => {
      const a = listProviderAccounts().find((a) => a.id === account)
      if (a?.status !== 'connected' || usagePauses().some((v) => v.account === account)) throw new Error('This OpenAI account is unavailable or paused.')
      const current = live()
      const pick = resolveOrchestrator(getState().settings, current, getProviderModelGroups())
      if (pick.engine !== 'codex' || pick.account !== account) throw new Error('This chat’s active account changed. Restart the chat on its current account.')
      requireModelAllowed(pick.model, pick.userSelected)
      return { model: pick.model, effort: pick.effort }
    },
    threadId: project.codexSessionIds?.[account],
    hasHistory: history.length > 0,
    unusedSession: unusedCodexSession(history, project.codexSessionStartedAt?.[account]),
    beforeFirstTurn,
    hookCommand: guard.hookCommand,
    mcpPermissionHook: connectors.approvalServers.length > 0,
    protectedProfile: !!guard.sandbox?.length,
    checkEvent: (method, params) => {
      // "Where time goes": the chat's turns and AI stretches (its steps are timed by its step hooks).
      timeCodexChatEvent(project.id, method, params)
      if (method === 'turn/started') timeRunEngine(project.id, null, 'codex', model.id)
      if (method !== 'item/started' && method !== 'item/completed') return true
      const type = params.item?.type === 'commandExecution' ? 'command_execution' : params.item?.type === 'fileChange' ? 'file_change' : params.item?.type
      return !guard.watch({ type: method === 'item/started' ? 'item.started' : 'item.completed', item: { ...params.item, type } })
    },
    // Stage 6 T7 (tools.startPacket on): the same body every orchestrator gets, with this engine's start words, then the
    // lines only this engine has from the one rulebook (src/shared/rulebook.ts ORCHESTRATOR_RULES, each with its reason).
    // One prompt for every orchestrator (the Evani Bible, piece 6): the same rules, with this engine's own lines in it.
    instructions: codexOrchestratorInstructions(project, summary, CODEX_TOOL_DISCOVERY_NOTE),
    freshInstructions: () => codexOrchestratorInstructions(live(), '', CODEX_TOOL_DISCOVERY_NOTE),
    start: () => ownedSpawn(exe, [...guard.args, ...tools.args, ...xArgs, ...connectors.args, ...(guard.sandbox ?? []), '-c', 'cli_auth_credentials_store="file"', 'app-server'], { cwd: project.path, env: { ...guard.env, ...tools.env, ...connectors.env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }, { name: `${project.name} · orchestrator`, project: project.path, projectId: project.id, account: listProviderAccounts().find((a) => a.id === account)?.label ?? 'OpenAI', provider: 'codex', kind: 'orchestrator' }, { belowNormal: true }),
    retireForRecovery: async (child) => {
      if (child.exitCode != null || child.signalCode != null) return true
      const stopped = await killTree(child.pid)
      return stopped || child.exitCode != null || child.signalCode != null
    },
    stop: (child) => { if (child.pid) killTree(child.pid); void end() },
    approve: (tool, input, id, requestSignal) => check({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: id, cwd: project.path }, true, AbortSignal.any([signal, requestSignal])),
    ask: async (questions, requestSignal) => {
      const answers: Record<string, { answers: string[] }> = {}
      for (const raw of questions) {
        const q = raw as { id?: string; question?: string; options?: { label: string }[] }
        if (!q.id || !q.question) throw new Error('Unsupported question')
        const result = await askUserTool(project).handler({ question: q.question, reason: 'The orchestrator needs your decision to continue.', impact_if_unanswered: 'This part of the work waits for your answer.', ...(q.options?.length ? { options: q.options.map((o) => o.label) } : {}), wait: true }, { signal: AbortSignal.any([signal, requestSignal]), _meta: { [NATIVE_QUESTION_META]: true } })
        answers[q.id] = { answers: result.content.filter((c) => c.type === 'text').map((c: any) => c.text) }
      }
      return answers
    }
  })
  signal.addEventListener('abort', () => runtime.close(), { once: true })
  return { runtime, model: model.id, end }
}

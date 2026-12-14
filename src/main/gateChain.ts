// One chain of checks, wired to the app (Stage 6 T2; the order, the role step, the refusal bound and the shadow
// comparison are in gateChainCore.ts). Each engine's adapter hands the chain its steps:
//   - Claude Code sessions (Claude, Evani Cloud, local models; orchestrator and helpers): orchestratorHooks gives
//     claudePreToolUse its PreToolUse checks by chain id, and the chain runs them as one hook, in CHAIN's order;
//   - an OpenAI helper's shell commands, patches and other steps (the Codex guard endpoint, codexGuard.ts) and its
//     Evani tool calls (the tools endpoint's shared desk, codexSharedTools.ts): codexChainChecks, the same list with
//     the same hook functions, plus the checks a Claude session gets at its permission step (the safety list, the
//     folder lock, publishing live and payments), which a Codex step has no other place for;
//   - the OpenAI orchestrator: its role step through orchestratorDenialFor (the endpoint and its chat's own steps),
//     and the same orchestratorHooks table it already runs on its steps.
// Switches (live, every step): tools.sharedSet and tools.gateChain (featureFlags.ts), both shadow by default. Off:
// today's checks only. Shadow: today's checks drive; for every OpenAI helper step and every orchestrator role
// question the chain decides beside them (decision-only checks), and a difference goes to logs/tools-shadow.jsonl.
// On: the chain drives; today's lists only stand by (T13 removes them).

import { fileDeskCodexCheck } from './fileDeskEntry'
import type { HookCallbackMatcher } from '@anthropic-ai/claude-agent-sdk'
import { workspaceStepStart } from './workspaceRouter'
import type { Project } from '../shared/types'
import type { FlagMode } from '../shared/featureFlags'
import { switchMode, tripSwitch } from './featureFlags'
import {
  CHAIN_BUDGET_MS, CHAIN_IDS, DELEGATE, RefusalBook, boundRefusal, chainDef, chainHookAnswer, chainMode, chainTimeoutSec, handOffNote,
  orchestratorRoleDenial, readHookAnswer, runChain, shadowDifference,
  type ChainCaller, type ChainCheck, type ChainCheckId, type ChainResult, type ChainStep
} from './gateChainCore'
import { noteChainDifference, noteDirectDifference } from '../shared/toolsShadow'
import { DIRECT_EDIT, DIRECT_SHELL, directDifference, notesFilesOf, orchestratorDirectDenial, type DirectContext } from './orchestratorDirectCore'
import { directMode, directShadows } from './orchestratorDirectMode'
import { STILL_WAITING } from './cardDeskCore'
import { noteDesk, type DeskAnswer } from './cardDesk'
import path from 'node:path'
import { setOwnFolders, setRoleStep } from './orchestratorExecutionCore'
import { orchestratorMemoryDir } from './stuckWork'
import { sharedReadOk } from './collabReadCore'
import { findProject, getState } from './store'
import { ownerMarkGuard } from '../shared/ownerWord'
import { cmdStartHook } from './cmdStartGuard'
import { dataGuardHook } from './dataGuard'
import { appKillHook } from './appKillGuard'
import { pollLoopDenial } from '../shared/workHabits'
import { keyGuardHookAsync, keysFolder } from './keyFolderGate'
import { browserLaunchHook } from './browserLaunchGuard'
import { DEVICE_ADB_HOOK_TIMEOUT_S, deviceAdbHook } from './devicesTool'
import { getActivity, setOwnNotesFolder, tellHookListeners } from './activity'
import { agentHubSendMessage } from './agentHubTool'
import { gamePolicyHook } from './gameEnginePolicyRuntime'
import { researchBashGuard } from './researchTool'
import { burnGate } from './burnGate'
import { realInputGuard } from './realInputGate'
import { realInputKind } from '../shared/realInput'
import { addinPreToolHook } from './addinHooks'
import { qqPreToolHook } from './qqLoop'
import { conceptReviewHook } from './conceptReview'
import { rootCauseDesk } from './rootCauseCore'
import { workerAccountGuard } from './workerAccountTool'
import { webSearchDenial } from '../shared/webSearch'
import { tabGuard } from './tabAccessTool'
import { tabToolDenial } from '../shared/tabTools'
import { hiddenTabsFor } from '../shared/projectTabs'
import { notInstalledTabs } from '../shared/tabCatalog'
import { labsOff } from '../shared/collab'
import {
  PAUSED_REASON, codexFolderLockHook, codexPausedHook, codexSafetyListHook, codexSpendOrLiveHook, codexSubAgentHook, deny,
  type GuardHook, type SafetyListAnswer, type SafetyListAsk
} from './codexGuardCore'

import { computerQueueCodexStep } from './computerQueue'
import { QUEUE_MATCHER } from '../shared/computerQueue'

const log = (line: string) => console.log(`[gate chain] ${line}`)

// ---- The switch ----

let override: FlagMode | null = null
/** Tests: the chain's mode without the switches' files (null: read the switches). */
export function setGateChainModeOverride(mode: FlagMode | null): void {
  override = mode
}
export function gateChainMode(): FlagMode {
  if (override) return override
  try {
    return chainMode(switchMode('tools.sharedSet'), switchMode('tools.gateChain'))
  } catch {
    return 'off'
  }
}
export const chainDrives = (): boolean => gateChainMode() === 'on'
const chainShadows = (): boolean => gateChainMode() === 'shadow'

// ---- What every engine shares: the refusal bound, the budget watch, the hand-off note ----

export const refusalBook = new RefusalBook()

// The watch (stage6-tools.md 8.1): the chain's own decisions over budget on most of the recent steps switches it off.
const recent: boolean[] = []
const HELD: ReadonlySet<ChainCheckId> = new Set(['realInput', 'deviceLock', 'safetyList', 'hubSend', 'bookkeeping', 'messagesIn', 'journal', 'fileRecord', 'addins', 'qq', 'rootCause', 'account', 'pause', 'chrome', 'workHabits', 'fanOut', 'computerQueue'])
/** The time the chain's own decision checks took (the ones that hold for a card, a device or another process aside). */
export const decisionMs = (r: Pick<ChainResult, 'timings'>): number => r.timings.filter((t) => !HELD.has(t.id)).reduce((a, t) => a + t.ms, 0)
function watchBudget(r: ChainResult): void {
  recent.push(decisionMs(r) > CHAIN_BUDGET_MS)
  if (recent.length > 100) recent.shift()
  if (recent.length === 100 && recent.filter(Boolean).length >= 50) {
    recent.length = 0
    tripSwitch('tools.gateChain', `its checks took over ${CHAIN_BUDGET_MS} ms on most of the last 100 steps`)
  }
}

// A helper's step refused the same way twice: its orchestrator is told once, as a message (the message hub).
let notifier: ((projectId: string, from: string, text: string) => void) | null = (projectId, from, text) => { void agentHubSendMessage(projectId, from, 'orchestrator', text) }
export function setHandOffNotifier(fn: ((projectId: string, from: string, text: string) => void) | null): void {
  notifier = fn
}
function afterChain(r: ChainResult, step: ChainStep, caller: ChainCaller): ChainResult {
  const b = boundRefusal(refusalBook, r, step, caller, Date.now())
  if (b.notify && caller.agentId) {
    try { notifier?.(caller.projectId, caller.agentId, handOffNote(taskOf(caller.projectId, caller.agentId), step.tool_name, b.notify)) } catch { /* the answer stands */ }
  }
  if (b.handedOff) log(`${caller.projectId}/${caller.agentId ?? 'orchestrator'}: a third identical refusal of ${step.tool_name} (${r.by}) handed off`)
  watchBudget(r)
  return b
}
let taskLookup: ((projectId: string, agentId: string) => string | undefined) | null = (projectId, agentId) => getActivity(projectId).runs.find((r) => r.id === agentId)?.task
export function setTaskLookup(fn: typeof taskLookup): void {
  taskLookup = fn
}
const taskOf = (projectId: string, agentId: string): string => {
  try { return taskLookup?.(projectId, agentId) ?? agentId } catch { return agentId }
}

// ---- The orchestrator's role step (every engine) ----

// Stage 6 T5 (orchestratorDirectCore.ts): with tools.orchestratorDirect on, the role policy by class decides, whether or
// not the chain drives the rest; in its shadow it is worked out beside whichever answer decides, and a difference noted.
const keysDirNow = (): string | undefined => { try { return keysFolder() || undefined } catch { return undefined } }
const directContext = (project: Project | undefined, originalRequest: string | undefined, cwd: string | undefined): DirectContext => ({
  originalRequest, ...(project ? { memoryDir: orchestratorMemoryDir(project), notes: notesFilesOf(project.path) } : {}), cwd: cwd || project?.path, keysDir: keysDirNow()
})
function noteDirect(tool: string, today: string | null, direct: string | null): void {
  const line = directDifference('any', tool, today === null ? 'allow' : 'deny', direct === null ? 'allow' : 'deny')
  if (line) noteDirectDifference(line)
}

setRoleStep({
  decide(projectId, tool, input, originalRequest, cwd, bound, projectWork) {
    const direct = directMode()
    if (direct !== 'on' && !chainDrives()) return undefined
    const project = projectId ? findProject(projectId) : undefined
    const ctx = directContext(project, originalRequest, cwd)
    let why: string | null
    if (direct === 'on') why = orchestratorDirectDenial(tool, input, ctx)
    else {
      why = orchestratorRoleDenial(tool, input, { originalRequest, memoryDir: ctx.memoryDir, cwd: ctx.cwd, sharedRead: !!projectId && sharedReadOk(projectId, tool, input, cwd) })
      if (direct === 'shadow') try { noteDirect(tool, why, orchestratorDirectDenial(tool, input, ctx)) } catch { /* the shadow never changes the answer */ }
    }
    // A verified project step changes only delegation. Keys, memory and the
    // other role refusals still stand, before all the remaining checks.
    if (projectWork && (why === DIRECT_EDIT || why === DIRECT_SHELL || why === DELEGATE)) return null
    // The refusal bound (TOOLS-035) is the chain's: it counts only while the chain drives.
    if (!why || bound === undefined || !projectId || !chainDrives()) return why
    const r: ChainResult = { decision: 'deny', by: 'role', reason: why, context: [], ms: 0, timings: [], skipped: [] }
    return afterChain(r, { tool_name: tool, tool_input: input }, { projectId, role: 'orchestrator', engine: 'codex', session: bound }).reason ?? why
  },
  observe(projectId, tool, input, originalRequest, cwd, today) {
    const chainShadow = chainShadows()
    const directShadow = directShadows()
    if (!chainShadow && !directShadow) return
    const project = projectId ? findProject(projectId) : undefined
    const ctx = directContext(project, originalRequest, cwd)
    if (directShadow) noteDirect(tool, today, orchestratorDirectDenial(tool, input, ctx))
    if (!chainShadow) return
    const chain = orchestratorRoleDenial(tool, input, { originalRequest, memoryDir: ctx.memoryDir, cwd: ctx.cwd, sharedRead: !!projectId && sharedReadOk(projectId, tool, input, cwd) })
    if ((chain === null) === (today === null)) return
    const line = shadowDifference('claude-code', 'orchestrator', tool, { decision: today ? 'deny' : 'allow', ...(today ? { by: 'role' } : {}) }, { decision: chain ? 'deny' : 'allow', ...(chain ? { by: 'role' as const } : {}), context: [], ms: 0, timings: [], skipped: [] })
    if (line) noteChainDifference({ ...line, engine: 'any' })
  }
})

// The orchestrator's own Claude folder (its transcripts, and its memory folder for notes), the same in every switch mode
// (orchestratorExecutionCore.ts ownFolderStep): today's role step reads it here; the chain and T5 read memoryDir above.
setOwnFolders((projectId, cwd) => {
  const project = findProject(projectId)
  if (!project) return null
  const memoryDir = orchestratorMemoryDir(project)
  return { memoryDir, claudeDir: path.dirname(memoryDir), cwd: cwd || project.path }
})

// The orchestrator's own memory folder is its own for the folder lock too (activity.ts), in every switch mode: its notes
// never raise a folder-access card (2026-10-30: before, only while the chain drove or T5 was on).
setOwnNotesFolder((project, agentId) => (!agentId ? orchestratorMemoryDir(project) : null))

// ---- Claude Code sessions ----

export interface ClaudeChainEntry {
  id: ChainCheckId
  matcher: HookCallbackMatcher
}

const runMatcher = (m: HookCallbackMatcher) => async (step: ChainStep, signal?: AbortSignal): Promise<object> => {
  // A matcher's own hooks run one after another; the first refusal (or ask) is its answer, contexts gather.
  const contexts: string[] = []
  let asked: object | null = null
  let allowed: object | null = null
  for (const h of m.hooks) {
    const a = await h(step as any, step.tool_use_id, { signal: signal ?? new AbortController().signal })
    const r = readHookAnswer(a)
    if (r.deny) return a as object
    if (r.context) contexts.push(r.context)
    if (r.ask && !asked) asked = a as object
    if (r.allow || r.updatedInput) allowed = a as object
  }
  if (asked) return asked
  if (allowed) return allowed
  return contexts.length ? { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: contexts.join('\n\n') } } : {}
}

/** The chain's checks for a Claude Code session, from its PreToolUse matchers by chain id (in CHAIN's order). */
export function claudeChainChecks(entries: readonly ClaudeChainEntry[]): ChainCheck[] {
  const missing = entries.filter((e) => !CHAIN_IDS.includes(e.id))
  if (missing.length) throw new Error(`not in the chain: ${missing.map((e) => e.id).join(', ')}`)
  const order = (id: ChainCheckId) => CHAIN_IDS.indexOf(id)
  return [...entries].sort((a, b) => order(a.id) - order(b.id)).map((e) => ({
    id: e.id,
    ...(e.matcher.matcher ? { matcher: e.matcher.matcher } : {}),
    run: runMatcher(e.matcher),
    ...(e.matcher.timeout ? { timeoutSec: e.matcher.timeout } : {})
  }))
}

/**
 * A Claude Code session's PreToolUse list. Today's matchers stay exactly as they are and run while the chain doesn't
 * drive; the chain's one matcher runs while it does (read on every step, so a running session follows the switch).
 * `who`: the caller for the refusal bound (helper or orchestrator), from the hook envelope only.
 */
export function claudePreToolUse(entries: readonly ClaudeChainEntry[], who: (input: ChainStep) => ChainCaller): HookCallbackMatcher[] {
  const checks = claudeChainChecks(entries)
  const today = entries.map(({ matcher }) => ({
    ...matcher,
    hooks: matcher.hooks.map((h) => (async (input: any, id: any, o: any) => (chainDrives() ? {} : h(input, id, o))) as typeof h)
  }))
  const chain: HookCallbackMatcher = {
    timeout: chainTimeoutSec(checks),
    hooks: [async (input: any, _id, o) => {
      if (!chainDrives() || input?.hook_event_name !== 'PreToolUse') return {}
      const step = input as ChainStep
      const r = afterChain(await runChain(checks, step, { signal: o?.signal }), step, who(step))
      return chainHookAnswer(r) as any
    }]
  }
  return [...today, chain]
}

// ---- OpenAI (Codex) helpers ----

export interface CodexChainDeps {
  runId: string
  safetyList: SafetyListAsk
  folders: () => readonly string[]
  sandboxed: () => boolean
  paused: () => string | null
  platform?: string
  // The tools endpoint's shared desk (an Evani tool call): its bookkeeping tells the hook listeners who calls; the checks
  // with effects that the run's own hook already took for this call (the real-input card, the add-ins' step log and
  // handover, QQloop's step count) aren't taken twice.
  desk?: boolean
  subAgents?: boolean
  // Stage 6 T3: the card desk's card for a step a check asks about (cardDesk.ts codexStepCard), read on each step; null
  // while the desk doesn't drive (then the ask is today's hand-back, codexGuardCore.ts refusalOf).
  card?: () => ((step: { tool_name: string; tool_input: unknown; tool_use_id?: string }, signal?: AbortSignal) => Promise<DeskAnswer | 'waiting'>) | null
}

/** The chain's checks for an OpenAI helper's step, in CHAIN's order: the same hook functions a Claude session runs. */
export function codexChainChecks(project: Project, d: CodexChainDeps): ChainCheck[] {
  const p = project
  const live = () => getState().projects.find((x) => x.id === p.id) ?? p
  const asRun = (s: ChainStep) => ({ ...s, agent_id: d.runId })
  const hidden = tabGuard(p.id)
  const real = realInputGuard(p.id)
  const account = workerAccountGuard(p)
  const g = (h: GuardHook) => (s: ChainStep) => h(s)
  const checks: ChainCheck[] = [
    { id: 'role', run: g(codexSubAgentHook({ on: d.subAgents })) },
    { id: 'ownerMark', run: (s) => { const why = ownerMarkGuard(String(s.tool_name ?? ''), s.tool_input); return why ? deny(why) : {} } },
    { id: 'cmdStart', matcher: 'Bash', run: (s) => cmdStartHook(s) },
    { id: 'privateData', run: (s) => dataGuardHook(p.id, s, p.path) },
    { id: 'appKill', matcher: 'Bash|PowerShell|Monitor', run: (s) => appKillHook(s) },
    // Sleep and poll loops, with Codex's right way (one foreground run); the step clock is Codex's own event stream.
    { id: 'workHabits', run: (s) => { const why = pollLoopDenial(String(s.tool_name ?? ''), s.tool_input, 'codex'); return why ? deny(why) : {} }, shadow: (s) => { const why = pollLoopDenial(String(s.tool_name ?? ''), s.tool_input, 'codex'); return why ? deny(why) : {} } },
    { id: 'keysFolder', run: (s) => keyGuardHookAsync(p.id, s, p.path) },
    { id: 'browserLaunch', matcher: 'Bash|PowerShell|Monitor', run: (s) => browserLaunchHook(s) },
    { id: 'deviceLock', matcher: 'Bash|PowerShell', timeoutSec: DEVICE_ADB_HOOK_TIMEOUT_S, run: (s) => deviceAdbHook(p.id, s) },
    ...(d.desk ? [{ id: 'bookkeeping' as const, run: (s: ChainStep) => { tellHookListeners(live(), asRun(s) as any); return {} } }] : []),
    { id: 'gamePolicy', run: (s) => gamePolicyHook(p.id, asRun(s)) },
    { id: 'research', matcher: 'Bash|mcp__vibedeck__research_save', run: (s) => researchBashGuard(asRun(s), p.id) },
    { id: 'burn', run: (s) => burnGate.hook(p.id, s) },
    { id: 'publishLive', run: g(codexSpendOrLiveHook(p.path)) },
    // The owner's real mouse and keyboard: the same card and session rule as a Claude step (in the shadow: would it ask).
    { id: 'realInput', ...(real.timeout ? { timeoutSec: real.timeout } : {}), run: (s, signal) => real.hooks[0](asRun(s) as any, s.tool_use_id, { signal: signal ?? new AbortController().signal }), shadow: (s) => (realInputKind(s.tool_name, s.tool_input) ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } } : {}) },
    { id: 'safetyList', run: g(codexSafetyListHook({ safetyList: d.safetyList, projectPath: p.path, platform: d.platform, sandboxed: d.sandboxed })) },
    { id: 'folderLock', run: g(codexFolderLockHook({ folders: d.folders, projectPath: p.path, platform: d.platform })) },
    // The shared file record (Stage 5b C2, files.reserve on): an edit of a file another task has reserved is refused with
    // who has it, and the first edit of a free file the helper read reserves it. Its recording stays in the guard's
    // "allowed" and "post" hooks. It reserves (an effect), so the chain's shadow skips it, as it does on Claude's side.
    { id: 'fileRecord', matcher: 'Edit|Write|MultiEdit|NotebookEdit', run: (s) => fileDeskCodexCheck(live(), d.runId, s) },
    // The add-ins: a model switch's handover at its next safe step, and the engine-neutral step log (addinHooks.ts toolLog).
    { id: 'addins', run: (s) => addinPreToolHook(live(), asRun(s)) },
    { id: 'qq', run: (s) => qqPreToolHook({ id: p.id, path: p.path }, s) },
    { id: 'concept', matcher: 'Agent|Task', run: (s) => conceptReviewHook(p.id, s) },
    { id: 'rootCause', matcher: 'Edit|Write|MultiEdit|NotebookEdit', run: (s) => rootCauseDesk()?.editGate(p.id, asRun(s)) ?? {} },
    { id: 'account', ...(account.matcher ? { matcher: account.matcher } : {}), run: (s, signal) => account.hooks[0](asRun(s) as any, s.tool_use_id, { signal: signal ?? new AbortController().signal }) },
    { id: 'webSearch', run: (s) => webSearchDenial(getState().settings, s) },
    { id: 'hiddenTabs', run: (s, signal) => hidden.hooks[0](s as any, s.tool_use_id, { signal: signal ?? new AbortController().signal }), shadow: (s) => tabToolDenial(hiddenTabsFor(live(), getState().settings), s, notInstalledTabs(getState().settings), labsOff(getState().settings)) },
    // A heavy command starts now or is told its place in the computer queue (computerQueue.ts; never on the desk's calls).
    { id: 'computerQueue', matcher: QUEUE_MATCHER, run: (s) => computerQueueCodexStep(p.id, d.runId, s) },
    { id: 'pause', run: g(codexPausedHook(d.paused)) },
    { id: 'workspace', matcher: 'Bash|PowerShell', timeoutSec: 60, run: (s) => workspaceStepStart(p, asRun(s)) }
  ]
  return d.desk ? checks.filter((c) => !DESK_SKIPS.has(c.id)) : checks
}
const DESK_SKIPS: ReadonlySet<ChainCheckId> = new Set(['realInput', 'addins', 'qq'])

/**
 * One safety-list answer per step for today's list and the chain's shadow alike (the list is another process: it is
 * never asked twice about one step). Recent answers only.
 */
export function onceSafetyList(fn: SafetyListAsk): SafetyListAsk {
  const memo = new Map<string, { at: number; v: Promise<SafetyListAnswer> }>()
  return (tool, input, o) => {
    const now = Date.now()
    // Its second ask after no answer (codexSafetyListHook's retry) is its own: once per step too.
    const k = `${o?.retry ? 'retry\u0000' : ''}${tool}\u0000${JSON.stringify(input ?? null)}`
    const hit = memo.get(k)
    if (hit && now - hit.at < 5_000) return hit.v
    const v = fn(tool, input, o)
    memo.set(k, { at: now, v })
    if (memo.size > 64) memo.delete(memo.keys().next().value as string)
    return v
  }
}

/** The caller of an OpenAI helper's step. */
const codexHelper = (projectId: string, runId: string): ChainCaller => ({ projectId, role: 'helper', engine: 'codex', agentId: runId })

/** Today's guard answer for a step: its hooks in order, the first refusal or ask as it is. */
async function todayAnswer(hooks: readonly GuardHook[], step: ChainStep): Promise<unknown> {
  for (const h of hooks) {
    const a = await h(step)
    const r = readHookAnswer(a)
    if (r.deny || r.ask) return a
  }
  return {}
}
const decided = (a: unknown): Pick<ChainResult, 'decision' | 'by'> => {
  const r = readHookAnswer(a)
  return { decision: r.deny ? 'deny' : r.ask ? 'ask' : 'allow' }
}

/**
 * The Codex guard endpoint's PreToolUse check for a worker run: one hook that runs today's list (off, shadow) or the
 * chain (on). In the shadow the chain's decision-only checks decide beside today's list, and a difference is noted.
 */
export function codexWorkerPre(project: Project, today: readonly GuardHook[], d: CodexChainDeps): GuardHook {
  const checks = codexChainChecks(project, d)
  const caller = codexHelper(project.id, d.runId)
  return async (s: any) => onTheDesk(await decide(s as ChainStep), s as ChainStep, d)
  async function decide(step: ChainStep): Promise<unknown> {
    if (chainDrives()) return chainHookAnswer(afterChain(await runChain(checks, step), step, caller))
    const old = await todayAnswer(today, step)
    if (chainShadows()) {
      try {
        const r = await runChain(checks, step, { shadow: true })
        const line = shadowDifference('codex', 'helper', String(step.tool_name ?? ''), decided(old), r)
        if (line) noteChainDifference(line)
      } catch { /* the shadow never changes the answer */ }
    }
    return old
  }
}

/**
 * Stage 6 T3: a step a check asked about goes to the card desk's card and waits for the owner's answer (the same card a
 * Claude helper's step gets), never handed back. Allowed: the step runs; refused: the owner's words; past the wait: it
 * is told it waits for the owner (the card stays up as the task's wait). With the desk not driving: today's answer.
 */
async function onTheDesk(answer: unknown, step: ChainStep, d: CodexChainDeps): Promise<unknown> {
  if (!readHookAnswer(answer).ask) return answer
  const card = d.card?.() ?? null
  if (!card) {
    noteDesk('codex', 'helper', String(step.tool_name ?? ''), 'hand-back', 'card')
    return answer
  }
  const context = (answer as any)?.hookSpecificOutput?.additionalContext
  const out = await card({ tool_name: step.tool_name, tool_input: step.tool_input, tool_use_id: step.tool_use_id })
  if (out === 'waiting') return deny(STILL_WAITING)
  if (out.behavior === 'allow') return context ? { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: context } } : {}
  return deny(out.message || 'The owner declined this.')
}

/**
 * An OpenAI helper's Evani tool call at the tools endpoint's shared desk (codexSharedCall): today's five checks while
 * the chain doesn't drive (with the chain's decision beside them in the shadow), the whole chain when it does.
 * The answer as a hook answer (deny, ask or {}); `today` is the old checks' answers in order.
 */
export async function codexDeskCheck(project: Project, runId: string, step: ChainStep, today: () => Promise<unknown[]>, o: { signal?: AbortSignal; paused: () => string | null }): Promise<{ answers: unknown[]; drove: boolean }> {
  const checks = codexChainChecks(project, {
    runId, desk: true, paused: o.paused,
    // The run's own hook asked the safety list about this call already (it sees every step); the desk doesn't ask twice.
    safetyList: async () => null, folders: () => [project.path, ...(project.allowedPaths ?? [])], sandboxed: () => true
  })
  if (chainDrives()) {
    const r = afterChain(await runChain(checks, step, { signal: o.signal }), step, codexHelper(project.id, runId))
    return { answers: [chainHookAnswer(r)], drove: true }
  }
  const answers = await today()
  if (chainShadows()) {
    try {
      const r = await runChain(checks, step, { shadow: true, signal: o.signal })
      const first = answers.find((a) => { const x = readHookAnswer(a); return x.deny || x.ask })
      const line = shadowDifference('codex', 'helper', step.tool_name, decided(first ?? {}), r)
      if (line) noteChainDifference(line)
    } catch { /* the shadow never changes the answer */ }
  }
  return { answers, drove: false }
}

export { PAUSED_REASON, chainDef }

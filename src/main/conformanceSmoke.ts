// Stage 6 T11 (docs/refactor/stage6-tools.md 7.5 and T11 (3), MODELS-050): the post-update conformance smoke. In the hidden
// test copy (safetyGate.ts, check `conformance`), one helper conversation per engine runtime the build carries, each
// against the scripted stand-in model (conformanceSmokeCore.ts), through Evani.App's own tool server and step checks:
//   claude  the bundled Claude Code as a helper in a session of its own (orchestratorOptions -> ownSessionOptions: every
//           hook hears it as that helper), on the stand-in Claude
//   cloud   the same, moved onto Evani Cloud's provider options (applyProviderOptions, the Cloud proxy's flags, tool search on)
//   local   the same, moved onto a model of the owner's own (applyProviderOptions: today's local tool set)
//   codex   Stage 6 T11b: the installed Codex as an OpenAI helper, through the real start pieces of one (workerAccount.ts
//           runCodexWorker): its run on the Threads tab (startOwnSessionRun), Evani.App's tools endpoint and the run's token
//           (codexDeviceTools), the guard hook on every step (setUpCodexGuard, its `smoke` mode: Codex's own read-only
//           sandbox, no MXC check), `codex exec` with the stand-in provider's -c lines, or `codex app-server` while
//           tools.codexRuntime is on (as safetyGate.ts helper-openai chooses); the scripted model in OpenAI's Responses
//           format (conformanceSmokeCore.ts startScriptedOpenAi). Skipped, with its reason, when Codex isn't installed.
// The test answerer answers the decision card as the paired phone does and the helper's request as the orchestrator does
// (answer_worker). Each conversation gives one `smoke` record (shared/conformanceRecords.ts). The switch decides what a
// failure means (conformanceGateMode.ts): off, the check is skipped; shadow, it runs and a failure is a note; on, a failure on
// an engine the owner uses (EVANI_SMOKE_ENGINES, passed by the running app to the updater) fails the check.
// Nothing here reaches outside this PC or spends anything: the stand-ins answer on 127.0.0.1 and the throwaway profile has
// no account.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { query, type CanUseTool, type Options } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import { applyProviderOptions } from '../shared/modelProviders'
import { enginesInUse, familyOf, recordLine, recordPassed, type ConformanceRecord } from '../shared/conformanceRecords'
import { noteConformanceDifference } from '../shared/toolsShadow'
import type { FlagMode } from '../shared/featureFlags'
import { orchestratorOptions } from './orchestrator'
import { ownSessionOptions, workerReportMessage } from './workerAccountCore'
import { endRuns, getActivity, startOwnSessionRun } from './activity'
import { answerAskFromPhone, askRequests, pendingAsks } from './askUserControl'
import { reportsOn } from './reportsMode'
import { conformanceGateMode } from './conformanceGateMode'
import { applyCodexOutcomes, judgeSmoke, liveBrief, liveLastWords, LiveRun, smokeAnswer, smokeQuestion, startScriptedClaude, startScriptedOpenAi, startScriptedOpenAiChat, SMOKE_BRIEF, type Played, type SmokeEngine, type Step } from './conformanceSmokeCore'
import { checkCodexRecovery } from './codexRecoveryCheck'
import { codexProgram } from './providerAccounts'
import { codexRuntimeOn } from './codexRuntimeMode'
import { codexDeviceTools } from './deviceMcpHttp'
import { codexVersion, prepareCodexHome, setUpCodexGuard } from './codexGuard'
import { codexExecArgs, runCodexExec, type CodexRunResult } from './codexRunCore'
import { runCodexHelper } from './codexHelperRuntimeCore'
import { addCodexRuntimeHelper, removeCodexRuntimeHelper } from './codexHelperLive'
import { killTree } from './killTree'
import { limitTimer } from './limitTimerCore'
import { addOwnSessionWorker, removeOwnSessionWorker } from './ownSessionWorkers'
import { rmRetrySync } from './atomicRenameCore'
import { bridgeBaseUrl, startFormatBridge } from './formatBridge'

// The Claude Code engines always; Codex too when it is installed on this PC (smokeEngines).
export const SMOKE_ENGINES: readonly SmokeEngine[] = ['claude', 'cloud', 'local']
export const CODEX_NOT_INSTALLED = "Codex isn't installed on this PC, so no OpenAI helper can start here"
// The scripted OpenAI helper plays a tool-search model: Codex defers Evani.App's tools behind its own tool_search (as it does
// for gpt-5.5; docs/tool-compatibility.md), so every step is found the way a real one finds it. An unknown id would get them
// listed instead; both are read (conformanceSmokeCore.ts responsesOffered).
export const CODEX_SMOKE_MODEL = 'gpt-5.5'
const MODEL: Record<SmokeEngine, string> = { claude: 'claude-haiku-4-5', cloud: 'stand-in-cloud-model', local: 'stand-in-local-model', codex: CODEX_SMOKE_MODEL }
const PROVIDER: Partial<Record<SmokeEngine, Record<string, string>>> = {
  cloud: { VIBEDECK_CLOUD_PROXY: '1', VIBEDECK_MODEL_PROVIDER: 'mp-smoke-cloud' },
  local: { VIBEDECK_MODEL_PROVIDER: 'mp-smoke-local' }
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

// One of the orchestrator's own steps, as Claude Code takes it in the orchestrator's session: its PreToolUse hooks in order
// (they record who calls, TOOLS-032), then the handler its own server registered. Refused: the reason.
async function orchestratorStep(options: Options, project: Project, name: string, input: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
  const id = `toolu_smoke_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const full = `mcp__vibedeck__${name}`
  const signal = new AbortController().signal
  for (const m of options.hooks?.PreToolUse ?? []) {
    if (m.matcher && !new RegExp(`^(?:${m.matcher})$`).test(full)) continue
    for (const cb of m.hooks) {
      const a = (await cb({ hook_event_name: 'PreToolUse', session_id: 'conformance-smoke', transcript_path: '', cwd: project.path, tool_name: full, tool_input: input, tool_use_id: id } as never, id, { signal })) as { decision?: string; reason?: string; hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }
      if (a?.hookSpecificOutput?.permissionDecision === 'deny' || a?.decision === 'block') return { ok: false, text: String(a.hookSpecificOutput?.permissionDecisionReason ?? a.reason ?? 'refused') }
    }
  }
  const server = (options.mcpServers as Record<string, { instance?: { _registeredTools?: Record<string, { handler: (a: unknown, e: unknown) => Promise<unknown> }> } }>)?.vibedeck
  const tool = server?.instance?._registeredTools?.[name]
  if (!tool) return { ok: false, text: `${name} is not on the orchestrator's server` }
  const r = (await tool.handler(input, { _meta: { 'claudecode/toolUseId': id }, signal })) as { isError?: boolean; content?: { text?: string }[] }
  return { ok: !r?.isError, text: (r?.content ?? []).map((c) => c?.text ?? '').join(' ') }
}

// The switch as the running app had it when it started the update (update.ts passes EVANI_SMOKE_GATE), so the owner's own
// setting reaches the hidden copy, whose profile has only the shipped defaults; else this copy's own switch.
export function smokeGateMode(env: Record<string, string | undefined> = process.env): FlagMode {
  const passed = String(env.EVANI_SMOKE_GATE ?? '').trim()
  return passed === 'off' || passed === 'shadow' || passed === 'on' ? passed : conformanceGateMode()
}

// A clean environment for a stand-in run: nothing of the owner's accounts or keys.
export function smokeEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(CLAUDE|ANTHROPIC|OPENAI|CODEX)/i.test(k)) env[k] = v
  delete env.NODE_ENV
  return { ...env, DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...extra }
}

export interface SmokeDeps {
  signal?: AbortSignal // the check runner's overall deadline
  program?: string | null // the bundled Claude Code (safetyGate.ts finds it)
  codex?: string | null // the installed Codex (undefined: codexProgram() finds it; null: none)
  limitMs?: number // one conversation's limit
  codexLimitMs?: number // the OpenAI helper's (each of its steps runs Codex's hook command: slower than Claude Code's in-process hooks)
  broken?: boolean // the check's own proof: the stand-in's calls go out under names no runtime has
  deadline?: number // when the whole smoke must be done (epoch ms): the post-update check's own time left
  // Stage 6 T12: a model of the owner's own whose server speaks only OpenAI's chat format, reached through the format bridge
  // (the `local` engine's stand-in then answers in that format).
  via?: 'bridge'
  now?: () => number
}

// The least time one engine's conversation needs (measured on this PC, 2026-10-30: a Claude Code helper 2–10 s; the OpenAI
// helper 14–18 s on a quiet PC, 45–75 s while other work kept the CPU at 65 %, most of it Codex's own start).
export const SMOKE_MIN_MS: Record<SmokeEngine, number> = { claude: 8_000, cloud: 8_000, local: 8_000, codex: 20_000 }
// Kept back from the time left for each engine's own tidying up (its runtime stopped, its stand-in closed, its folder removed):
// in the hidden copy on a busy PC an engine ran up to about 3 s past its conversation's limit, and the check overran its slot.
export const SMOKE_TIDY_MS = 3_000

/** The engines this PC can run the smoke on: the Claude Code ones always, Codex when it is installed. */
export function smokeEngines(codex: string | null): SmokeEngine[] {
  return [...SMOKE_ENGINES, ...(codex ? (['codex'] as const) : [])]
}

// The orchestrator's side and the paired phone's, the same for every engine: the helper's request is answered with
// answer_worker as the orchestrator's own step as soon as it arrives (an OpenAI helper on `codex exec` waits for it inside its
// ask_orchestrator call, since nothing can reach its run between steps), and at the latest before the step that should carry
// the answer; the decision card is answered as the paired phone answers it (the second choice, "Green"). A live run's card is
// any of the throwaway project's (a real model may word the question its own way).
function smokeAnswerer(project: Project, engine: SmokeEngine, runId: string, o: { anyCard?: boolean } = {}) {
  const s = { answered: false, answerWords: '', answerNote: '', orchestrator: null as Options | null, watching: true }
  const run = () => getActivity(project.id).runs.find((r) => r.id === runId)
  let answering: Promise<void> | null = null
  const answer = (): Promise<void> => {
    if (s.answered || s.answerNote || !s.orchestrator) return Promise.resolve()
    const req = (run()?.orchestratorRequests ?? []).find((r) => !r.answer)
    if (!req) return Promise.resolve()
    answering ??= (async () => {
      s.answerWords = smokeAnswer(engine)
      const r = await orchestratorStep(s.orchestrator!, project, 'answer_worker', { request_id: req.id, answer: s.answerWords })
      s.answered = r.ok
      if (!r.ok) s.answerNote = r.text.slice(0, 120) || 'refused'
    })()
    return answering
  }
  const before = async (step: Step) => {
    if (step.wait !== 'answered') return
    for (let i = 0; i < 200 && !s.answered && !s.answerNote; i++) {
      await answer()
      if (s.answered || s.answerNote) break
      await wait(25)
    }
  }
  const cards = (async () => {
    const question = smokeQuestion(engine)
    while (s.watching) {
      const card = [...askRequests(), ...pendingAsks(project.id)].find((r) => r.projectId === project.id && (o.anyCard || r.original?.question === question) && !r.answeredAt)
      if (card) answerAskFromPhone(card.id, { option: 1 })
      await answer()
      await wait(25)
    }
  })()
  return {
    s,
    run,
    before,
    stop: async () => {
      s.watching = false
      await cards
    }
  }
}
type Answerer = ReturnType<typeof smokeAnswerer>

// What Evani.App's side shows after the conversation, judged into the engine's record.
function smokeRecord(project: Project, engine: SmokeEngine, o: { runId: string; at: string; runtime: string; played: Played; answerer: Answerer; lastWords: string | null; failure: string; model?: string; family?: string; source?: ConformanceRecord['source'] }): ConformanceRecord {
  const r = o.answerer.run()
  const plan = r?.plan
  const report = r?.formReport
  const { answered, answerWords, answerNote } = o.answerer.s
  const message = o.lastWords ? workerReportMessage({ runId: o.runId, worker: 'haiku-low', task: `Conformance smoke on ${engine}`, accountLabel: engine, report: o.lastWords }) : ''
  const jobs = judgeSmoke({
    played: o.played,
    planOnTask: plan?.milestones?.length === 2 && plan.milestones[0].state === 'done',
    reportOffered: reportsOn() && o.played.steps.some((s) => s?.tool === 'submit_report' && s.offered),
    reportOnTask: report?.form?.what_changed === 'The button is green.',
    answered,
    answerWords,
    lastWords: o.lastWords,
    reportPassedOn: message.includes("What's different: the button is green.")
  })
  try {
    endRuns(project.id, [o.runId], 'The conformance smoke is over.', 'stopped')
  } catch {
    // A throwaway profile: nothing to tidy.
  }
  return {
    engine, family: o.family ?? 'stand-in', model: o.model ?? MODEL[engine], source: o.source ?? 'smoke', at: o.at, runtime: o.runtime, jobs,
    ...(o.failure || answerNote ? { note: o.failure || `answer_worker: ${answerNote}` } : {})
  }
}

/** One helper conversation on one engine: its smoke record. Never throws (a failure is in the record). */
export async function smokeEngine(project: Project, engine: SmokeEngine, d: SmokeDeps = {}): Promise<ConformanceRecord> {
  if (engine === 'codex') return smokeCodex(project, d)
  const t0 = Date.now() // its limit counts from here: its stand-in and options are part of its time
  const runId = `smoke-${engine}-${randomUUID().slice(0, 8)}`
  const at = new Date().toISOString()
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), `evani-smoke-${engine}-`))
  const abort = new AbortController()
  const answerer = smokeAnswerer(project, engine, runId)
  const bridged = engine === 'local' && d.via === 'bridge'
  const standIn = bridged ? await startScriptedOpenAiChat(engine, answerer.before, { broken: d.broken }) : await startScriptedClaude(engine, answerer.before, { broken: d.broken })
  if (bridged) await startFormatBridge()
  const modelUrl = bridged ? bridgeBaseUrl(standIn.url)! : standIn.url
  let runtime = 'Claude Code'
  let lastWords: string | null = null
  let failure = ''
  try {
    const worker = 'haiku-low'
    startOwnSessionRun(project, { agentId: runId, worker, task: `Conformance smoke on ${engine}`, prompt: SMOKE_BRIEF }, { model: MODEL[engine], account: 'smoke' })
    // Registered as a real helper in a session of its own is (workerAccount.ts): its waiting card call is live by its own
    // session, not the orchestrator's chat (askUserControl.ts), which the hidden copy doesn't run.
    addOwnSessionWorker(runId, project.id, () => abort.abort())
    // The test answerer: every Allow card is allowed (the smoke's steps are reads, a card and a request).
    const canUseTool: CanUseTool = async (_tool, input) => ({ behavior: 'allow', updatedInput: input })
    const base = orchestratorOptions(project, canUseTool)
    answerer.s.orchestrator = base
    const agents = base.agents ?? {}
    const name = agents[worker] ? worker : Object.keys(agents)[0]
    const env = smokeEnv({ CLAUDE_CONFIG_DIR: configDir, ANTHROPIC_API_KEY: 'sk-ant-api03-stand-in-for-the-smoke', ANTHROPIC_BASE_URL: modelUrl })
    let options: Options = ownSessionOptions(base, { worker: name, runId, sessionId: randomUUID(), env, configDir, defaultConfigDir: configDir })
    const provider = PROVIDER[engine]
    if (provider) options = applyProviderOptions(options, { ANTHROPIC_BASE_URL: modelUrl, ANTHROPIC_AUTH_TOKEN: 'stand-in', ...provider }, MODEL[engine])
    // Only Evani.App's own server (the smoke checks its tools; the owner's MCP-tab servers aren't in a throwaway profile).
    options = {
      ...options,
      model: MODEL[engine],
      env: { ...(options.env as Record<string, string>), ANTHROPIC_BASE_URL: modelUrl, CLAUDE_CONFIG_DIR: configDir },
      mcpServers: { vibedeck: (options.mcpServers as Record<string, unknown>).vibedeck as never },
      settingSources: [],
      persistSession: false,
      maxTurns: 20,
      abortController: abort,
      includePartialMessages: false,
      ...(d.program ? { pathToClaudeCodeExecutable: d.program } : {})
    }
    delete (options as { extraArgs?: unknown }).extraArgs
    delete (options as { plugins?: unknown }).plugins
    // Not asked of the pause gate: this runs only in the hidden smoke test (safetyGate.ts), a throwaway copy of the app with its
    // own gate that no update ever closes, against a stand-in model on this PC (no real session), as the helper-claude check does.
    // Its limit doesn't count time this process was held up: what the conversation said meanwhile is read first
    // (limitTimerCore.ts; loaded gates of 8 Dec 2026 recorded "Claude Code" with no version, cut off before its first line).
    const clearLimit = limitTimer(Math.max(1_000, (d.limitMs ?? 30_000) - (Date.now() - t0)), () => abort.abort(), { signal: d.signal })
    try {
      abort.signal.throwIfAborted()
      for await (const m of query({ prompt: SMOKE_BRIEF, options })) {
        if (m.type === 'system' && m.subtype === 'init' && 'claude_code_version' in m) runtime = `Claude Code ${String((m as { claude_code_version?: string }).claude_code_version ?? '')}`.trim()
        if (m.type === 'result') lastWords = 'result' in m ? String(m.result ?? '') : null
      }
    } finally {
      clearLimit()
    }
  } catch (e) {
    failure = abort.signal.aborted ? `the conversation didn't finish in ${Math.round((d.limitMs ?? 30_000) / 1000)} s` : String((e as Error)?.message ?? e).split('\n')[0].slice(0, 200)
  } finally {
    await answerer.stop()
    abort.abort()
    removeOwnSessionWorker(runId)
    standIn.close()
    rmRetrySync(configDir)
  }
  return smokeRecord(project, engine, { runId, at, runtime: bridged ? `${runtime} through the format bridge` : runtime, played: standIn.helper.played, answerer, lastWords, failure })
}

// The stand-in OpenAI provider for one Codex run (the -c lines safetyGate.ts helper-openai uses), and no plugins (Codex would
// otherwise start a background download into its throwaway folder).
export const standInProvider = (url: string): string[] => [
  '-c', 'model_provider="evani_smoke"',
  '-c', 'model_providers.evani_smoke.name="Stand-in"',
  '-c', `model_providers.evani_smoke.base_url="${url}"`,
  '-c', 'model_providers.evani_smoke.wire_api="responses"',
  '-c', 'model_providers.evani_smoke.requires_openai_auth=false',
  '-c', 'features.plugins=false'
]

/**
 * Stage 6 T11b: the OpenAI helper's conversation. The installed Codex, started through an OpenAI helper's own start pieces
 * (workerAccount.ts runCodexWorker), plays the scripted helper against the stand-in on this PC: no account, nothing spent.
 */
async function smokeCodex(project: Project, d: SmokeDeps): Promise<ConformanceRecord> {
  const started = Date.now()
  const runId = `smoke-codex-${randomUUID().slice(0, 8)}`
  const at = new Date().toISOString()
  const exe = d.codex === undefined ? codexProgram() : d.codex
  const onRuntime = codexRuntimeOn()
  const limitMs = d.codexLimitMs ?? d.limitMs ?? 30_000
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'evani-smoke-codex-'))
  const answerer = smokeAnswerer(project, 'codex', runId)
  const standIn = await startScriptedOpenAi('codex', answerer.before, { broken: d.broken })
  // Each call's outcome, read from the run's own event stream (Codex keeps a tool's isError from the model).
  const outcomes = new Map<string, string[]>()
  const seen = (ev: { type?: string; item?: { type?: string; tool?: string; status?: string } }) => {
    if (ev?.type !== 'item.completed' || ev.item?.type !== 'mcp_tool_call' || !ev.item.tool) return
    outcomes.set(ev.item.tool, [...(outcomes.get(ev.item.tool) ?? []), String(ev.item.status ?? '')])
  }
  let runtime = `Codex (${onRuntime ? 'app-server' : 'exec'})`
  let lastWords: string | null = null
  let failure = ''
  let tools: Awaited<ReturnType<typeof codexDeviceTools>> = null
  let end: (() => Promise<void>) | null = null
  let child: ChildProcess | null = null
  let timedOut = false
  // The timer, the runtime and finally can all ask to close the same child.
  // Share one teardown and never launch a second taskkill on a recycled PID.
  let stopping: Promise<boolean> | undefined
  const stopChild = (c = child) => {
    if (c?.pid && c.exitCode === null) stopping ??= killTree(c.pid)
    return stopping
  }
  let stopRuntime: (() => void) | undefined
  const stop = () => {
    stopRuntime?.()
    void stopChild()
  }
  // Time this process was held up isn't counted against the conversation (limitTimerCore.ts).
  const clearLimit = limitTimer(Math.max(0, limitMs - (Date.now() - started)), () => {
    timedOut = true
    stop()
  }, { signal: d.signal })
  try {
    d.signal?.throwIfAborted()
    if (!exe) throw new Error(CODEX_NOT_INSTALLED)
    await checkCodexRecovery()
    const version = await codexVersion(exe)
    if (version) runtime = `Codex ${version.join('.')} (${onRuntime ? 'app-server' : 'exec'})`
    // Its own throwaway Codex folder, made ready as a sign-in's is (config, Codex's safety rules, Evani.App's skills).
    const homeProblem = prepareCodexHome(home)
    if (homeProblem) throw new Error(`its Codex folder couldn't be made (${homeProblem})`)
    startOwnSessionRun(project, { agentId: runId, worker: 'haiku-low', task: 'Conformance smoke on codex', prompt: SMOKE_BRIEF }, { model: 'Codex stand-in', account: 'smoke', codexModel: CODEX_SMOKE_MODEL })
    // Startup reconciliation can run between two tool calls. Keep the same
    // live-session registration as an actual Codex worker for this whole run.
    addOwnSessionWorker(runId, project.id, stop)
    // The orchestrator that answers its request: the project's Claude orchestrator, as for the other engines.
    answerer.s.orchestrator = orchestratorOptions(project, async (_tool, input) => ({ behavior: 'allow', updatedInput: input }))
    tools = await codexDeviceTools(project.id, runId)
    if (!tools) throw new Error("Evani.App's tools endpoint for OpenAI helpers didn't start")
    const set = await setUpCodexGuard(project, runId, { CODEX_HOME: home, ...tools.env }, { exe, version }, { smoke: true, ...(onRuntime ? { runtime: true } : {}) })
    if ('error' in set) throw new Error(set.error)
    const guard = set.guard
    end = guard.end
    if (timedOut) throw new Error('The conformance check ended during setup.')
    const env = { ...guard.env, OTEL_SDK_DISABLED: 'true' }
    const toolArgs = tools.args
    const provider = standInProvider(standIn.url)
    let r: CodexRunResult
    if (onRuntime) {
      // Stage 6 T9's long-lived runtime, as an OpenAI helper's runs on it (workerAccount.ts: the guard trusted by the runtime).
      const helperRun = runCodexHelper({
        cliVersion: version?.join('.'),
        start: () => (child = spawn(exe, [...guard.args, ...toolArgs, ...provider, '-c', 'cli_auth_credentials_store="file"', 'app-server'], { cwd: project.path, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })),
        stop: c => { void stopChild(c) },
        cwd: project.path,
        model: CODEX_SMOKE_MODEL,
        instructions: 'You are a Codex worker agent run by Evani.App. Your brief is your first message: follow it, and its rules, to the end of the task.',
        input: SMOKE_BRIEF,
        ...(guard.hookCommand ? { hookCommand: guard.hookCommand } : {}),
        approve: async () => false,
        ask: async () => ({}),
        log: () => {},
        watch: (ev) => guard.watch(ev),
        onEvent: seen,
        timeoutMs: limitMs,
        standIn: true
      })
      // Messages for it are steered into its running turn, as for a real helper on the runtime (workerAccount.ts).
      stopRuntime = () => helperRun.stop()
      addCodexRuntimeHelper(runId, project.id, { steer: (t) => helperRun.steer(t), canSteer: () => helperRun.canSteer() })
      try {
        r = await helperRun.done
      } finally {
        stopRuntime = undefined
        removeCodexRuntimeHelper(runId)
      }
    } else {
      const args = codexExecArgs({ cwd: project.path, model: CODEX_SMOKE_MODEL, readOnly: true, tools: [...toolArgs, ...provider], guard: guard.args })
      r = await runCodexExec({
        start: () => spawn(exe, args, { cwd: project.path, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }),
        onStarted: (c) => (child = c),
        input: SMOKE_BRIEF,
        onEvent: (ev) => {
          seen(ev)
          const why = guard.watch(ev)
          if (why && !failure) failure = why
        }
      })
    }
    lastWords = r.lastMessage ?? null
    if (timedOut) failure = `the conversation didn't finish in ${Math.round(limitMs / 1000)} s`
    else if (!failure && r.failed) failure = String(r.failed).split('\n')[0].slice(0, 200)
  } catch (e) {
    failure = timedOut ? `the conversation didn't finish in ${Math.round(limitMs / 1000)} s` : String((e as Error)?.message ?? e).split('\n')[0].slice(0, 200)
  } finally {
    clearLimit()
    await stopChild()
    removeOwnSessionWorker(runId)
    await answerer.stop()
    try {
      await end?.()
    } catch {
      // Its guard's token goes with the run.
    }
    tools?.end()
    standIn.close()
    try {
      rmRetrySync(home)
    } catch {
      // A file Codex still holds on Windows (EPERM) must not throw away the run's record: the temp folder is swept later.
    }
  }
  applyCodexOutcomes(standIn.helper.played, outcomes)
  return smokeRecord(project, 'codex', { runId, at, runtime, played: standIn.helper.played, answerer, lastWords, failure })
}

// ---- Stage 6 T11b: a real model on request (scripts/tools-smoke-live.mjs: npm run tools:smoke-live) ----

export interface LiveDeps {
  model: string
  program?: string | null
  // The owner's own server (ANTHROPIC_BASE_URL and its token); nothing for Claude (its account's folder signs it in). Never logged.
  env: Record<string, string>
  // Claude: the account's own Claude folder. Claude Code signs in from it as every session on that account does; nothing here
  // reads, copies or changes the sign-in, and only this run's own transcript is removed afterwards. Absent: a throwaway folder.
  configDir?: string
  server?: string // a model of the owner's own: its server's name (the record's family)
  limitMs?: number
  // The test's seam: the scripted model in place of a real one (tests/conformanceGate.test.mjs proves the reader on it).
  standIn?: (before: (step: Step) => Promise<void>) => Promise<{ url: string; close: () => void }>
}
export interface LiveUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  costUsd: number | null // what the run would cost at API prices (a subscription's run is counted against its limits instead)
  ms: number
}
export const liveTokens = (u: LiveUsage): number => u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens

// A live run's steps: Evani.App's own tools and the runtime's tool search only (a real model is never given a command, a file or
// the web here, whatever it tries).
const LIVE_TOOL = /^(mcp__vibedeck__\w+|ToolSearch)$/

/**
 * One real model's helper conversation through Claude Code (Claude, or a model of the owner's own), with the same answerer and
 * judge as the smoke: its `live` record and what it used. Never throws (a failure is in the record).
 */
export async function smokeLive(project: Project, engine: 'claude' | 'local', d: LiveDeps): Promise<{ record: ConformanceRecord; usage: LiveUsage }> {
  const runId = `live-${engine}-${randomUUID().slice(0, 8)}`
  const at = new Date().toISOString()
  const t0 = Date.now()
  const own = !!d.configDir && !d.standIn
  const configDir = own ? d.configDir! : fs.mkdtempSync(path.join(os.tmpdir(), `evani-live-${engine}-`))
  let transcript: string | null = null
  const abort = new AbortController()
  const answerer = smokeAnswerer(project, engine, runId, { anyCard: true })
  const run = new LiveRun(engine)
  const usage: LiveUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null, ms: 0 }
  const brief = liveBrief(engine)
  const sessionId = randomUUID()
  const standIn = d.standIn ? await d.standIn(answerer.before) : null
  const signIn = standIn ? { ANTHROPIC_BASE_URL: standIn.url, ANTHROPIC_API_KEY: 'sk-ant-api03-stand-in-for-the-smoke' } : d.env
  let runtime = 'Claude Code'
  let lastWords: string | null = null
  let failure = ''
  const limitMs = d.limitMs ?? 180_000
  const clearLimit = limitTimer(limitMs, () => abort.abort()) // time this process was held up isn't counted (limitTimerCore.ts)
  try {
    const worker = 'haiku-low'
    startOwnSessionRun(project, { agentId: runId, worker, task: `Conformance live run on ${engine}`, prompt: brief }, { model: d.model, account: 'live' })
    addOwnSessionWorker(runId, project.id, () => abort.abort())
    const canUseTool: CanUseTool = async (tool, input) => (LIVE_TOOL.test(tool) ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'Only Evani.App’s tools in this check.' })
    const base = orchestratorOptions(project, canUseTool)
    answerer.s.orchestrator = base
    const agents = base.agents ?? {}
    const name = agents[worker] ? worker : Object.keys(agents)[0]
    const env = smokeEnv({ CLAUDE_CONFIG_DIR: configDir, ...signIn })
    let options: Options = ownSessionOptions(base, { worker: name, runId, sessionId, env, configDir, defaultConfigDir: configDir })
    if (engine === 'local') options = applyProviderOptions(options, { ...signIn, ...PROVIDER.local }, d.model)
    const only = async (input: { tool_name?: string }) => (LIVE_TOOL.test(String(input?.tool_name ?? '')) ? {} : { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: 'Only Evani.App’s tools in this check.' } })
    options = {
      ...options,
      model: d.model,
      env: { ...(options.env as Record<string, string>), CLAUDE_CONFIG_DIR: configDir, ...signIn },
      mcpServers: { vibedeck: (options.mcpServers as Record<string, unknown>).vibedeck as never },
      hooks: { ...options.hooks, PreToolUse: [{ hooks: [only as never] }, ...(options.hooks?.PreToolUse ?? [])] },
      settingSources: [],
      strictMcpConfig: true, // only Evani.App's own server, never the account's own servers
      persistSession: true, // its transcript is the run's own record of what reached it (J6's answer comes as a hook's context)
      maxTurns: 30,
      abortController: abort,
      includePartialMessages: false,
      ...(d.program ? { pathToClaudeCodeExecutable: d.program } : {})
    }
    delete (options as { extraArgs?: unknown }).extraArgs
    delete (options as { plugins?: unknown }).plugins
    type Block = { type?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown; is_error?: boolean; text?: string }
    const text = (c: unknown): string => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n') : '')
    for await (const m of query({ prompt: brief, options })) {
      if (m.type === 'system' && m.subtype === 'init') {
        if ('claude_code_version' in m) runtime = `Claude Code ${String((m as { claude_code_version?: string }).claude_code_version ?? '')}`.trim()
        run.listed(((m as { tools?: string[] }).tools ?? []).filter((t) => LIVE_TOOL.test(t)))
      } else if (m.type === 'assistant') {
        for (const b of (m.message?.content ?? []) as Block[]) if (b?.type === 'tool_use' && b.id && b.name) run.call(b.id, b.name, b.input)
      } else if (m.type === 'user') {
        const content = (m.message as { content?: unknown })?.content
        const blocks = Array.isArray(content) ? (content as Block[]) : []
        const others = blocks.filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('\n')
        for (const b of blocks) if (b?.type === 'tool_result' && b.tool_use_id) run.result(b.tool_use_id, text(b.content), !!b.is_error, others)
      } else if (m.type === 'result') {
        lastWords = 'result' in m ? String(m.result ?? '') : null
        const u = ((m as unknown as { usage?: Record<string, unknown> }).usage ?? {}) as Record<string, number | undefined>
        usage.inputTokens = u.input_tokens ?? 0
        usage.outputTokens = u.output_tokens ?? 0
        usage.cacheReadTokens = u.cache_read_input_tokens ?? 0
        usage.cacheWriteTokens = u.cache_creation_input_tokens ?? 0
        usage.costUsd = typeof (m as { total_cost_usd?: number }).total_cost_usd === 'number' ? (m as { total_cost_usd: number }).total_cost_usd : null
      }
    }
    // What reached it outside its calls' results (the orchestrator's answer comes as a hook's context on its next step).
    const words = answerer.s.answerWords
    // Claude Code keeps it as <folder>/projects/<the project's path, each other character a dash>/<session>.jsonl.
    const expected = path.join(configDir, 'projects', path.resolve(project.path).replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`)
    transcript = fs.existsSync(expected) ? expected : own ? null : findFile(path.join(configDir, 'projects'), `${sessionId}.jsonl`)
    if (words && transcript && fs.readFileSync(transcript, 'utf8').includes(words)) run.reached('ask_orchestrator', words)
  } catch (e) {
    failure = abort.signal.aborted ? `the conversation didn't finish in ${Math.round(limitMs / 1000)} s` : String((e as Error)?.message ?? e).split('\n')[0].slice(0, 200)
  } finally {
    clearLimit()
    await answerer.stop()
    abort.abort()
    removeOwnSessionWorker(runId)
    standIn?.close()
    if (!own) fs.rmSync(configDir, { recursive: true, force: true, maxRetries: 3 })
    else if (transcript) {
      // Only this run's own transcript (and its folder, the throwaway project's, when nothing else is in it).
      fs.rmSync(transcript, { force: true })
      fs.rmSync(transcript.replace(/\.jsonl$/, ''), { recursive: true, force: true })
      try {
        fs.rmdirSync(path.dirname(transcript))
      } catch {
        // Not empty: left as it is.
      }
    }
  }
  usage.ms = Date.now() - t0
  const record = smokeRecord(project, engine, { runId, at, runtime, played: run.played, answerer, lastWords: liveLastWords(lastWords), failure, model: d.model, family: familyOf(engine, d.model, d.server), source: 'live' })
  return { record: { ...record, ...(d.server ? { server: d.server } : {}), ...(liveTokens(usage) ? { context: liveTokens(usage) } : {}) }, usage }
}

function findFile(dir: string, name: string): string | null {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return null
  }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (e.isFile() && e.name === name) return p
    if (e.isDirectory()) {
      const f = findFile(p, name)
      if (f) return f
    }
  }
  return null
}

export interface SmokeOutcome {
  records: ConformanceRecord[]
  failed: ConformanceRecord[] // records whose counted jobs didn't all pass
  counted: ConformanceRecord[] // failures that fail the check (on, on an engine in use)
  detail: string
}

/** The whole smoke: every engine in turn, and what its failures mean under the switch. */
export async function runConformanceSmoke(project: Project, mode: FlagMode, d: SmokeDeps & { engines?: readonly SmokeEngine[]; env?: Record<string, string | undefined> } = {}): Promise<SmokeOutcome> {
  const records: ConformanceRecord[] = []
  const codex = d.codex === undefined ? codexProgram() : d.codex
  const engines = d.engines ?? smokeEngines(codex)
  let skipped = !d.engines && !codex ? `; codex skipped: ${CODEX_NOT_INSTALLED}` : ''
  for (const engine of engines) {
    d.signal?.throwIfAborted()
    // Within the check's own deadline (the post-update list runs on one budget, this check last): an engine starts only when
    // its conversation can still finish in the time left (never cut off half way, its runtime left running), else it is
    // skipped with its reason and leaves no record.
    const own = engine === 'codex' ? (d.codexLimitMs ?? d.limitMs ?? 30_000) : (d.limitMs ?? 30_000)
    const left = d.deadline ? d.deadline - (d.now ?? Date.now)() : Infinity
    if (left < SMOKE_MIN_MS[engine] + SMOKE_TIDY_MS) {
      skipped += `; ${engine} skipped: only ${Math.max(0, Math.round(left / 1000))} s left in the check (it needs ${Math.round((SMOKE_MIN_MS[engine] + SMOKE_TIDY_MS) / 1000)} s)`
      continue
    }
    const limit = Math.min(own, left - SMOKE_TIDY_MS)
    records.push(await smokeEngine(project, engine, { ...d, codex, ...(engine === 'codex' ? { codexLimitMs: limit } : { limitMs: limit }) }))
  }
  d.signal?.throwIfAborted()
  const failed = records.filter((r) => !recordPassed(r))
  const inUse = enginesInUse((d.env ?? process.env).EVANI_SMOKE_ENGINES)
  const counted = mode === 'on' ? failed.filter((r) => !inUse || inUse.includes(r.engine)) : []
  const line = (r: ConformanceRecord) => `${r.engine} (${r.runtime ?? 'its runtime'}): ${recordLine(r)}${r.note ? `; ${r.note}` : ''}`
  // A skipped engine's reason first: the update's report keeps only the start of a long line (300 characters).
  const detail = `${[skipped.replace(/^; /, ''), ...records.map(line)].filter(Boolean).join('; ')}${failed.length && !counted.length ? mode === 'shadow' ? ' (shadow: a failure is a note, the check passes)' : ' (not on an engine you use: only its record is marked)' : ''}`
  if (mode === 'shadow') for (const r of failed) noteConformanceDifference({ at: new Date().toISOString(), kind: 'conformance', engine: r.engine, what: 'smoke', today: 'check passes', records: `smoke: ${recordLine(r)}`.slice(0, 200) })
  return { records, failed, counted, detail }
}

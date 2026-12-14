// Stage 6 T9: an OpenAI helper's run on the long-lived Codex runtime (docs/refactor/stage6-tools.md 4.3), the same
// runtime the OpenAI chat uses (`codex app-server`, codexChatRuntimeCore.ts CodexChatRuntime): one OpenAI runtime
// instead of two. One process per helper run, its own CODEX_HOME, the same guard hook and sandbox as `codex exec`.
//
//   start     thread/start (or thread/resume of its saved thread: the same conversation), then one turn with its brief
//             (on a resume: the carry-on note), approval_policy "never" inside its sandbox, as `codex exec` ran it.
//   steer     a message while it works (the hub, the owner's thread box, the orchestrator's answers): turn/steer into
//             the running turn, so it is there at the model's next step. Only while a turn runs; otherwise the message
//             waits where it was (its next result, or the carry-on turn).
//   pause     while Evani.App's gate is closed for this run (the update pause, a usage pause, your pause of the
//             project or of this job), its next step is refused by its guard with the words a Claude helper gets
//             (toolGate.ts), so it ends its turn with one line; a turn that hasn't ended once no step has been in
//             flight for PAUSE_SETTLE_MS is interrupted (turn/interrupt). Either way the run ends PAUSED, not finished:
//             its thread id is kept and it carries on in the same conversation (thread/resume) when the pause lets go.
//             A pause that lets go before any step was refused changes nothing: the run carries straight on.
//   stop      the process is ended (Stop, a breach of the guard): its result says stopped.
//   held      the runtime held the run: an unknown message from this Codex version (cause 'protocol': the switch trips
//             off and later starts use `codex exec`), its account out of usage (cause 'usage': a usage wait), its sign-in
//             gone (a sign-in wait), or its process gone after it started (crashed: picked back up by Stage 5's resume
//             engine from its checkpoint, in the same conversation).
//
// Its events reach the run's watchers in `codex exec`'s shape (execEventOf), so the stall watch, "Where time goes", the
// prompt stages, the game policy and the guard's own watch read them unchanged. Pure: no Electron, accounts or process
// globals; tests drive it with a stand-in app-server (tests/codexHelperRuntime.test.mjs).

import type { ChildProcess } from 'node:child_process'
import { CodexChatRuntime, type CodexChatInput, type CodexChatRuntimeDeps } from './codexChatRuntimeCore'
import { applyCodexEvent, newCodexRunState, type CodexRunResult } from './codexRunCore'

// A paused turn that hasn't ended this long after its last step (refused, or finished) is interrupted.
export const PAUSE_SETTLE_MS = 30_000
const POLL_MS = 1000

// app-server item types in `codex exec --json`'s words.
const ITEM_TYPES: Record<string, string> = {
  agentMessage: 'agent_message',
  commandExecution: 'command_execution',
  fileChange: 'file_change',
  mcpToolCall: 'mcp_tool_call',
  webSearch: 'web_search',
  error: 'error',
  reasoning: 'reasoning',
  userMessage: 'user_message',
  // A picture Codex made (savedPath and the rest kept as they are): the run saves it into the project
  // (workerAccount.ts, src/main/generatedImagesCore.ts). `codex exec` itself reports none.
  imageGeneration: 'image_generation'
}
// The items that are a step (a command, an edit, a tool call): one in flight keeps a pause from interrupting.
const STEP_ITEMS = new Set(['commandExecution', 'fileChange', 'mcpToolCall'])

/** One app-server item in `codex exec --json`'s shape (null: not an item). */
export function execItemOf(item: any): any | null {
  if (!item || typeof item !== 'object' || typeof item.type !== 'string') return null
  const out: any = { ...item, type: ITEM_TYPES[item.type] ?? item.type }
  if (item.type === 'commandExecution') {
    if (item.aggregatedOutput !== undefined) out.aggregated_output = item.aggregatedOutput
    if (item.exitCode !== undefined) out.exit_code = item.exitCode
  }
  return out
}

/** One app-server notification as the `codex exec --json` event the run's watchers read (null: none). */
export function execEventOf(method: string, p: any): any | null {
  switch (method) {
    case 'turn/started':
      return { type: 'turn.started' }
    case 'turn/completed': {
      const status = p?.turn?.status
      if (status === 'failed') return { type: 'turn.failed', error: { message: String(p?.turn?.error?.message ?? 'Codex stopped with an error') } }
      return { type: 'turn.completed', ...(status === 'interrupted' ? { interrupted: true } : {}) }
    }
    case 'item/started':
    case 'item/completed': {
      const item = execItemOf(p?.item)
      return item ? { type: method === 'item/started' ? 'item.started' : 'item.completed', item } : null
    }
    default:
      return null
  }
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
// thread/tokenUsage/updated's running total, in CodexRunState's words.
function usageOf(p: any): CodexRunResult['usage'] | null {
  const t = p?.tokenUsage?.total ?? p?.tokenUsage
  if (!t || typeof t !== 'object') return null
  return { input: num(t.inputTokens ?? t.input_tokens), cached: num(t.cachedInputTokens ?? t.cached_input_tokens), output: num(t.outputTokens ?? t.output_tokens) }
}

export interface CodexHelperRunDeps {
  cliVersion?: string
  start: () => ChildProcess // `codex … app-server` in its CODEX_HOME (tests: a stand-in)
  stop: (child: ChildProcess) => void // ends it and everything it started (its process tree)
  cwd: string
  model: string
  effort?: string
  instructions: string // developerInstructions (the brief itself is the first turn's input, as on `codex exec`)
  input: string // the first turn: its brief, or on a resume the carry-on note
  images?: readonly string[] // pictures as files, with the first turn
  threadId?: string // carry on this saved conversation (thread/resume)
  // After a restart (helperHost.ts): `start` returns its app-server, still running on the helper host; its events so far
  // are replayed. No brief is sent and nothing is started: it follows the running turn to its end.
  attach?: { threadId: string }
  hookCommand?: string // the guard hook, trusted as the OpenAI chat trusts its own
  mcpPermissionHook?: boolean
  filmSession?: boolean // read-only native tools, exact model and subscription allowance only
  protectedProfile?: boolean // its commands run in Codex's Windows sandbox (MXC)
  config?: Record<string, unknown>
  approve: CodexChatRuntimeDeps['approve'] // Codex's own approval request: the same card desk
  ask: CodexChatRuntimeDeps['ask'] // Codex's own question: the same ask_user
  validateTurn?: CodexChatRuntimeDeps['validateTurn']
  observe?: CodexChatRuntimeDeps['observe']
  log: (line: string) => void // protocol labels only
  // Why Evani.App's gate is closed for this run now (its reason, word for word), or null: read every poll.
  pausedWhy?: () => string | null
  // Its guard refused a step for the pause (codexHelperLive.ts): it was paused at a safe point, not finished.
  refusedByPause?: () => boolean
  // A command or edit that ran without the guard's check (codexGuardCore.ts createCodexGuardWatch): its words, once.
  watch?: (ev: any) => string | null
  onStarted?: (child: ChildProcess) => void
  onThread?: (threadId: string) => void
  onTokenTotal?: (tokens: number) => void
  onEvent?: (ev: any) => void // every event in `codex exec`'s shape
  onStep?: (step: { now?: string; files?: string[] }) => void
  timeoutMs?: number
  settleMs?: number
  pollMs?: number
  now?: () => number
  standIn?: boolean // Stage 6 T11b: the post-update smoke's scripted model on this PC (codexChatRuntimeCore.ts standIn)
}

export interface CodexHelperResult extends CodexRunResult {
  paused?: string // the pause's reason: it stopped at a safe step while Evani.App's gate was closed for it (not finished)
  held?: { reason: string; cause?: 'protocol' | 'usage'; signedOut?: boolean } // the runtime held it
  crashed?: boolean // its runtime went away after it started (not stopped, not paused, not held for a cause)
  breach?: string // a step ran without the guard's check: it was stopped
  interrupted?: boolean // Evani.App interrupted its turn (the pause's settle)
  steered: number // messages steered into its turns
}

export interface CodexHelperRun {
  done: Promise<CodexHelperResult>
  // A message into its running turn (true: sent now; false: no turn is running, so it waits where it was).
  steer(text: string): boolean
  canSteer(): boolean // a turn runs now and it isn't pausing or stopping
  pause(why?: string): void // as if the gate closed for it now
  stop(): void
  inFlight(): number // steps running now
  threadId(): string | undefined
}

/** Run one OpenAI helper on the long-lived runtime. Never throws: a failure is in its result. */
export function runCodexHelper(d: CodexHelperRunDeps): CodexHelperRun {
  const state = newCodexRunState()
  const now = d.now ?? Date.now
  const settleMs = d.settleMs ?? PAUSE_SETTLE_MS
  const refused = () => {
    try {
      return !!d.refusedByPause?.()
    } catch {
      return false
    }
  }
  const pausedWhy = () => {
    try {
      return d.pausedWhy?.() ?? null
    } catch {
      return null
    }
  }
  const open = new Set<string>() // step items started and not completed
  let child: ChildProcess | null = null
  let pausing: string | null = null
  let pauseAt = 0
  let lastStepAt = 0
  let interrupted = false
  let stopping = false
  let ready = false
  let breach: string | null = null
  let held: CodexHelperResult['held']
  let steered = 0
  let steerN = 0
  let sentBrief = !!d.attach
  // Attached: an earlier turn's end read in the replay isn't its end; the replay's own end decides.
  let replaying = !!d.attach
  const runtime = new CodexChatRuntime({
    observe: d.observe,
    start: () => {
      child = d.start()
      d.onStarted?.(child)
      if (d.attach)
        (child as unknown as NodeJS.EventEmitter).once('replay-done', () =>
          // After the replayed lines already on their way are read.
          setImmediate(() => {
            replaying = false
            if (runtime.idle()) runtime.close()
          })
        )
      return child
    },
    stop: (c) => d.stop(c),
    cwd: d.cwd,
    model: d.model,
    cliVersion: d.cliVersion,
    ...(d.effort ? { effort: d.effort } : {}),
    instructions: d.instructions,
    ...(d.threadId ? { threadId: d.threadId } : {}),
    ...(d.attach ? { attach: d.attach } : {}),
    hasHistory: true, // a helper has no chat to fill
    ...(d.hookCommand ? { hookCommand: d.hookCommand } : {}),
    mcpPermissionHook: d.mcpPermissionHook,
    filmSession: d.filmSession,
    ...(d.protectedProfile ? { protectedProfile: true } : {}),
    ...(d.config ? { config: d.config } : {}),
    approvalPolicy: 'never',
    ...(d.validateTurn ? { validateTurn: d.validateTurn } : {}),
    log: d.log,
    approve: d.approve,
    ask: d.ask,
    ...(d.timeoutMs ? { timeoutMs: d.timeoutMs } : {}),
    ...(d.now ? { now: d.now } : {}),
    ...(d.standIn ? { standIn: true } : {}),
    // Every notification and request of its thread, before the runtime acts on it: the steps in flight, its events for
    // the watchers in exec's shape, and the guard's watch (false holds the run: a step ran unchecked).
    checkEvent: (method, p) => {
      if (method === 'thread/tokenUsage/updated') {
        const u = usageOf(p)
        if (u) {
          state.usage = u
          d.onTokenTotal?.(u.input + u.output)
        }
        return true
      }
      const item = p?.item
      if ((method === 'item/started' || method === 'item/completed') && item && STEP_ITEMS.has(item.type) && typeof item.id === 'string') {
        if (method === 'item/started') open.add(item.id)
        else open.delete(item.id)
        lastStepAt = now()
      }
      const ev = execEventOf(method, p)
      if (!ev) return true
      emit(ev)
      if (!breach && d.watch) {
        const why = d.watch(ev)
        if (why) {
          breach = why
          return false
        }
      }
      return true
    }
  })

  function emit(ev: any): void {
    try {
      d.onEvent?.(ev)
    } catch {
      // A watcher's problem never stops the run.
    }
    const step = applyCodexEvent(state, ev)
    if (step) {
      try {
        d.onStep?.(step)
      } catch {
        // As above.
      }
    }
  }

  const textInput = (text: string, images: readonly string[] = []): CodexChatInput['input'] => [
    { type: 'text', text },
    ...images.map((path) => ({ type: 'localImage' as const, path }))
  ]

  function pause(why?: string): void {
    if (pausing || stopping) return
    pausing = why ?? pausedWhy() ?? 'Evani.App paused this work.'
    pauseAt = now()
  }

  // The pause's settle: a paused turn with no step in flight that hasn't ended interrupts at a safe step. A pause that
  // lets go before any step was refused or the turn interrupted changes nothing.
  const poll = setInterval(() => {
    if (stopping) return
    const why = pausedWhy()
    if (!pausing) {
      if (why) pause(why)
      return
    }
    if (!why && !interrupted && !refused()) {
      pausing = null
      return
    }
    if (interrupted || open.size || !runtime.turnActive()) return
    if (now() - Math.max(pauseAt, lastStepAt) < settleMs) return
    interrupted = true
    runtime.interrupt().catch(() => {
      // Its turn ended meanwhile, or the runtime closed: either way it is at rest.
    })
  }, d.pollMs ?? POLL_MS)
  poll.unref?.()

  const done = (async (): Promise<CodexHelperResult> => {
    try {
      for await (const ev of runtime.start()) {
        if (ev.kind === 'ready') {
          ready = true
          state.threadId = ev.threadId
          try {
            d.onThread?.(ev.threadId)
          } catch {
            // The run's own record of its thread: best effort.
          }
          emit({ type: 'thread.started', thread_id: ev.threadId })
          if (!sentBrief) {
            sentBrief = true
            // Paused before its first turn (the gate closed while it started): no turn starts; it carries on later.
            const why = pausing ?? pausedWhy()
            if (why) {
              pause(why)
              runtime.close()
              continue
            }
            runtime.send({ id: 'brief', input: textInput(d.input, d.images ?? []) })
          }
        } else if (ev.kind === 'done') {
          // A message steered as its turn ended starts its next turn (the runtime sends what it holds): carry on until
          // nothing is running, starting or waiting.
          if (!replaying && runtime.idle()) runtime.close()
        } else if (ev.kind === 'held') {
          if (!breach) held = { reason: ev.reason, ...(ev.cause ? { cause: ev.cause } : {}), ...(ev.signedOut ? { signedOut: true } : {}) }
        }
      }
    } catch (e) {
      held ??= { reason: `OpenAI helper runtime stopped: ${(e as Error).message}` }
    } finally {
      clearInterval(poll)
      runtime.close()
    }
    const beforeFirstTurn = !!pausing && state.turns === 0 && !state.lastMessage && !state.steps
    const paused = !stopping && !breach && !!pausing && (interrupted || refused() || beforeFirstTurn) ? pausing : undefined
    // A runtime hold that is only its process ending after Evani.App closed it is no failure.
    const realHold = held && !stopping && !paused ? held : undefined
    // Its process went away after it started, with no cause of its own: a crash, picked back up from its checkpoint.
    const crashed = !!realHold && ready && !realHold.cause && !realHold.signedOut
    const failed = breach ?? (paused ? undefined : realHold ? realHold.reason : state.failed)
    return {
      ...state,
      ...(failed ? { failed } : { failed: undefined }),
      exitCode: null,
      stopped: stopping && !breach,
      ...(paused ? { paused } : {}),
      ...(realHold ? { held: realHold } : {}),
      ...(crashed ? { crashed: true } : {}),
      ...(breach ? { breach } : {}),
      ...(interrupted ? { interrupted: true } : {}),
      steered
    }
  })()

  return {
    done,
    steer(text) {
      if (stopping || pausing || !runtime.turnActive() || !String(text ?? '').trim()) return false
      try {
        runtime.send({ id: `steer-${++steerN}`, input: textInput(text) })
        steered++
        return true
      } catch {
        return false
      }
    },
    canSteer: () => !stopping && !pausing && runtime.turnActive(),
    pause,
    stop() {
      stopping = true
      runtime.close()
    },
    inFlight: () => open.size,
    threadId: () => state.threadId ?? runtime.threadId()
  }
}

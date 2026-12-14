// Wires the worker-to-orchestrator support desk (askOrchestratorCore.ts; docs/ask-orchestrator.md) to
// the real threads: who calls (the PreToolUse hook), the orchestrator's chat (a check-in, the same path
// Evani.App's own thread checks take: auto, never "you wrote"), when it is free (the queue), the
// thread's timeline (activity.ts) and a log of ids and lengths. No model calls while anyone waits.

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { app } from 'electron'
import { getActivity, onHookEvent, updateExternalRun } from './activity'
import { checkIn, noteToOrchestrator } from './workerResume'
import { canSendNow, onQueueReady } from './queueControl'
import { onReleaseAskWaits } from './askUserTool'
import { setOrchestratorDesk } from './askOrchestratorTool'
import { CODEX_RUN_META } from './deviceMcpHttpCore'
import { codexRuntimeOn } from './codexRuntimeMode'
import { onCodexRuntime } from './codexHelperLive'
import { createOrchestratorCallers, createOrchestratorDesk } from './askOrchestratorCore'
import { carriesOnFrom, threadOf } from '../shared/threadChain'
import { isMessageId, wantsHub } from '../shared/agentHub'
import { agentHubAnswer, agentHubCall } from './agentHubTool'
import { setHandOffAsk } from './capabilityStart'
import { addCardTie, setUnclearRoute } from './unclearRoute'
import { writeFileAtomicSync } from './atomicWriteCore'
import { replayedCaller } from './qqCallWatchCore'
import { onWorkerRequestLost, onWorkerRequestRead, onWorkerRequestWaiting } from './outboxEvents'

const callers = createOrchestratorCallers()

const runOf = (projectId: string, runId: string) => getActivity(projectId).runs.find((r) => r.id === runId)

let logDir: string | null = null
function auditLine(line: Record<string, unknown>): void {
  try {
    logDir ??= path.join(app.getPath('userData'), 'logs')
    const dir = logDir
    void fs.promises
      .mkdir(dir, { recursive: true })
      .then(() => fs.promises.appendFile(path.join(dir, 'orchestrator-requests.jsonl'), JSON.stringify(line) + '\n'))
      .catch(() => {})
  } catch {
    // No log: the request still goes.
  }
}

// Helpers' requests and unread answers survive a restart (userData/orchestrator-requests.json): an answer to a request
// made before it still reaches its helper, or says plainly that the helper ended and where its work went.
let dataDir: string | null = null
const saveFile = (): string => path.join((dataDir ??= app.getPath('userData')), 'orchestrator-requests.json')
let saveTimer: ReturnType<typeof setTimeout> | null = null
function saveSoon(): void {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    try { writeFileAtomicSync(saveFile(), JSON.stringify(desk.snapshot())) } catch { /* best effort; the requests are still in memory */ }
  }, 250)
  saveTimer.unref?.()
}
const quoted = (t: string) => `"${t.length > 60 ? `${t.slice(0, 59)}…` : t}"`

const desk = createOrchestratorDesk({
  now: Date.now,
  later: (ms, fn) => {
    const timer = setTimeout(fn, ms)
    return () => clearTimeout(timer)
  },
  idle: canSendNow,
  // A helper's request goes past the orchestrator's own open question (pastQuestions: owner's report 2026-11-20, req-b1da9edf
  // waited 3 hours behind one), and its outbox reports back by its id (workerRequest, outboxEvents.ts).
  send: async (projectId, runId, text, shown, id) => {
    const run = runOf(projectId, runId)
    if (!run) throw Error('the worker is gone')
    await checkIn(projectId, run, text, shown, run.id, { pastQuestions: true, workerRequest: id })
  },
  // Its worker ended before it was sent: the orchestrator still gets it, as Evani.App's note (never dropped unread).
  sendEnded: (projectId, _runId, text, shown, id) => noteToOrchestrator(projectId, text, shown, { pastQuestions: true, workerRequest: id }),
  run: (projectId, runId) => {
    const run = runOf(projectId, runId)
    return run ? { title: run.task, worker: run.worker, ended: !!run.endedAt, handedOver: !!run.handedOver || run.switchTo?.phase === 'handedOver' } : null
  },
  record: (projectId, runId, entries) => updateExternalRun(projectId, runId, { orchestratorRequests: entries }),
  audit: auditLine,
  newId: () => `req-${randomUUID().slice(0, 8)}`,
  // The thread's latest worker, when it carries on this ended (or handed-over) one and is still running.
  successor: (projectId, runId) => {
    const runs = getActivity(projectId).runs
    const run = runs.find((r) => r.id === runId)
    if (!run || !(run.endedAt || run.handedOver || run.switchTo?.phase === 'handedOver')) return null
    const head = threadOf(runs, runId)?.head
    return head && head.id !== runId && !head.endedAt && carriesOnFrom(runs, head.id, runId) ? head.id : null
  },
  changed: saveSoon,
  afterEnd: (projectId, runId) => {
    const run = runOf(projectId, runId)
    if (!run) return 'Its thread is no longer there.'
    return run.end?.kind === 'stopped' ? `It was stopped; its thread ${quoted(run.task)} shows how far it got.` : `Its work and report are in its thread ${quoted(run.task)}.`
  }
})

// ASK-17: a helper's still-unclear ask_user question goes to the orchestrator first (askUserControl.ts).
setUnclearRoute((projectId, runId, message, o) => desk.askUnclear(projectId, runId, message, o))
// ASK-17: the orchestrator's card for one of those questions (ask_user's request_id): its answer goes back word for word.
addCardTie(desk.tie)
// Requests from before a restart.
try {
  const file = saveFile()
  if (fs.existsSync(file)) desk.load(JSON.parse(fs.readFileSync(file, 'utf8')))
} catch {
  // A damaged copy: start empty (new requests still work).
}

const toolUseIdOf = (extra: any): unknown => extra?._meta?.['claudecode/toolUseId']
const codexRunOf = (extra: any): string | null => (typeof extra?._meta?.[CODEX_RUN_META] === 'string' ? extra._meta[CODEX_RUN_META] : null)

setOrchestratorDesk({
  ask: (project, args, extra: any) => {
    // A call a taken-back helper made before a restart, asked again of this window: its replayed conversation names it.
    const who = callers.who(project.id, toolUseIdOf(extra)) ?? (replayedCaller(project.id, toolUseIdOf(extra)) || null)
    const codex = codexRunOf(extra)
    // A Codex run's id comes with its authenticated call; it must agree with the hook's caller.
    // to / reply_to / action / a message_id: the message hub between agents (agentHub.ts); without
    // them it is the support desk, exactly as before.
    if (wantsHub(args)) return agentHubCall(project.id, codex && who !== codex ? null : who, args, extra?.signal)
    if (codex && who !== codex) return desk.ask(project.id, null, args)
    // Stage 6 T9: a Codex run on the long-lived runtime is sent its answer mid-run (codexHelperLive.ts), so it needn't wait.
    return desk.ask(project.id, who, args, { codex: !!codex && !(codexRuntimeOn() && onCodexRuntime(codex)), signal: extra?.signal })
  },
  answer: (project, args, extra: any) => {
    // A Codex run is never the orchestrator.
    const caller = codexRunOf(extra) ? null : callers.who(project.id, toolUseIdOf(extra))
    // A message_id from "[Agent message]": the orchestrator's reply goes through the hub.
    if (isMessageId((args as { request_id?: unknown } | null)?.request_id)) return agentHubAnswer(project.id, caller === 'orchestrator' ? caller : null, args)
    return desk.answer(project.id, caller, args)
  },
  replyInput: (projectId, agentId) => desk.takeReplies(projectId, agentId),
  askAs: (projectId, runId, message) => desk.ask(projectId, runId, { message })
})

// Stage 6 T6 (capabilityStart.ts hand_off): a step no allowed model can do goes to the orchestrator once, as the helper's
// own request (it may ask the owner one short decision).
setHandOffAsk((projectId, runId, message) => desk.ask(projectId, runId, { message }))

onHookEvent((project, event, _activity, input) => {
  if (event === 'PreToolUse') return callers.note(project.id, input)
  if (event === 'SubagentStop' && input?.agent_id) desk.workerEnded(project.id, String(input.agent_id))
})

// The orchestrator is free again: the next queued request goes.
onQueueReady((projectId) => void desk.pump(projectId))

// What the orchestrator's outbox did with a request (outboxEvents.ts): why it still waits, read, or lost (queued again).
onWorkerRequestWaiting((projectId, id, why) => desk.outbox.waiting(projectId, id, why ?? 'it waits in the orchestrator’s outbox'))
onWorkerRequestRead((projectId, id) => desk.outbox.read(projectId, id))
onWorkerRequestLost((projectId, id, why) => desk.outbox.lost(projectId, id, why ?? 'the outbox gave up on it'))

// Restart & update, or a usage pause: waiting calls return now.
onReleaseAskWaits((projectIds) => desk.releaseAll(projectIds))

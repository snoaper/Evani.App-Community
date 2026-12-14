// Stage 5 S4, wired to the running app (the rules: src/shared/jobResume.ts; the engine: src/main/jobResumeCore.ts).
//
// Behind Stage 2's switch jobs.resume (src/main/jobResumeMode.ts; "shadow" by default):
//   off     today's paths only: the resume runner messages the orchestrator, the update's resume plan asks it to
//           SendMessage or start fresh workers, the thread tools climb their ladder.
//   shadow  at every pick-up point the engine works out what it would do (which checkpoint, which way, what it would
//           send) beside what today's path did, and the two are compared (jobs/<project>/shadow.json `resume`, a counts
//           line in logs/job-shadow.jsonl when they change). Nothing it decides is acted on.
//   on      Evani.App picks the job back up itself, as the same job from its last checkpoint: the resume runner's tries
//           (real failures only), the update's resume plan, the start-up pick-up (no 24 h limit, no "session is gone"),
//           Try again, the orchestrator's job_resume, thread_restart and thread_repair all go through resumeTask; a wait
//           whose answer can no longer arrive (its chat was replaced, its process is gone) is found and the job picked
//           back up; the orchestrator is told as information, never asked to start a fresh worker.
//
// Its own watch trips the switch off: a resume that left two live helpers on one task (design 10.1).

import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import type { AgentRun, Project } from '../shared/types'
import type { Checkpoint, JobEvent } from '../shared/jobCore'
import { AFTER_TEXT, aliveFrom, compareResume, DEAD_GRACE_MS, DEAD_TEXT, deadWait, outwardDone, type DeadWhy, type ResumeShadowRow, type ResumeWhy, type TodayAction } from '../shared/jobResume'
import { createResumeEngine, locate, type ResumeOutcome } from './jobResumeCore'
import { bindQueueResume, bindResumeEngine, noteCarried, type QueuedResume } from './jobResumeHook'
import { resumeMessage, RESUMED_LABEL } from './pause'
import { resumeMode, resumeTripped } from './jobResumeMode'
import { jobCheckpointsOf, jobPassNow, jobRecordsOf, recordJobEvent, setShadowReportExtras } from './jobShadow'
import { endRuns, getActivity } from './activity'
import * as chat from './chat'
import { findProject, getState } from './store'
import { ownSessionWorkers } from './ownSessionWorkers'
import { runTranscriptFile } from './transcript'
import { readLastWords, readOriginalBrief } from './pausedWorkersCore'
import { taskBriefOf } from './taskBriefs'
import { startPacketMode } from './startPacketMode'
import { briefOf } from '../shared/startPacket'
import { askRequests, pendingAsks, settleAttention } from './askUserControl'
import { toolGate } from './toolGate'
import { usagePauseOf } from './usagePauseControl'
import { isSideBySide } from './sideBySide'
import { greetingOnly, GREETING_NO_WORK } from '../shared/conversationIntent'
import { rosterFor, workerPolicyOf, workerRunOf } from '../shared/workers'
import { tripSwitch } from './featureFlags'
import { withQQSeed } from './qqLoopCore'
import { qqConsentId } from './qqConsent'
import { healthLog } from './freezeWatch'
import { headless } from './health'
import { heldByStop } from '../shared/stopHold'

const log = (line: string) => console.log(`[resume engine] ${line}`)
const projectOf = (projectId: string): Project | undefined => getState().projects.find((p) => p.id === projectId)
const runsOf = (projectId: string): readonly AgentRun[] => getActivity(projectId).runs
// Still not stopped (src/shared/stopHold.ts): a Stop while its conversation is being continued ends the carry-on.
const notStoppedNow = (projectId: string, runId: string) => (): boolean => !heldByStop(runsOf(projectId).find((r) => r.id === runId))
const isCodexRun = (r: AgentRun) => !!r.codexThreadId || !!r.codexModel || /^codex\b/i.test(r.model ?? '')

// ---- Is its helper's process running? ----

// An own session: while its process runs. A helper inside the orchestrator's session: while that session (the one that
// started it, or later) runs; a session started after the helper's last step is a new process, and the helper went with
// the old one (an account move or a new conversation replaced the chat: the live case of 2026-10-28).
export function processAlive(projectId: string, run: AgentRun): boolean {
  return aliveFrom({
    inOwnSessions: ownSessionWorkers(projectId).includes(run.id),
    ownKind: !!run.workerSessionId || isCodexRun(run) || !!run.modelProvider,
    liveTask: chat.liveAgentTasks(projectId).includes(run.id),
    sessionStartedAt: chat.chatSessionStartedAt(projectId),
    ...(run.lastAt ? { lastAt: run.lastAt } : {}),
    startedAt: run.startedAt
  })
}

// Its open cards (not heads-ups, not ready/report/failed notes), and whether each can still reach its waiting step.
function cardsOf(projectId: string, runId: string) {
  return pendingAsks(projectId).filter((q) => q.agentId === runId && !q.fyi && !['ready', 'report', 'failed'].includes(q.source ?? 'ask'))
}
const permissionItemOf = (key: string | undefined): string | null => /^permission:[^:]+:(.+)$/.exec(key ?? '')?.[1] ?? null
function cardAnswerable(projectId: string, runId: string): boolean | null {
  const cards = cardsOf(projectId, runId)
  const items = cards.map((c) => (c.source === 'permission' ? permissionItemOf(c.key) : null)).filter((x): x is string => !!x)
  if (!items.length) return cards.length ? true : null
  return items.every((id) => chat.permissionWaiting(projectId, id))
}

// ---- The engine ----

function modelOf(projectId: string, run: AgentRun): string | undefined {
  if (run.model) return run.model
  const p = projectOf(projectId)
  const w = rosterFor(workerPolicyOf(p)).find((x) => x.name === run.worker)
  return w ? workerRunOf(w).model : undefined
}

// The task's own brief: its first helper's first message (a resume packet before it is unwrapped to the brief it held).
function ownBrief(text: string | null): string | null {
  if (!text) return null
  if (!/^\s*\[Evani\.App: job J\d+/.test(text)) return text
  const inner = /The task's own brief:\n"""\n([\s\S]*?)\n"""/.exec(text)
  return inner ? inner[1] : null
}
function rootOf(projectId: string, run: AgentRun): AgentRun {
  const runs = runsOf(projectId)
  let r = run
  const seen = new Set<string>([r.id])
  for (let prev = r.continues ? runs.find((x) => x.id === r.continues) : undefined; prev && !seen.has(prev.id) && seen.size < 50; prev = r.continues ? runs.find((x) => x.id === r.continues) : undefined) {
    seen.add(prev.id)
    r = prev
  }
  return r
}
const transcriptOf = (projectId: string, run: AgentRun): string | null => {
  const p = projectOf(projectId)
  try { return p ? runTranscriptFile(p, run)?.file ?? null : null } catch { return null }
}

const isUsageHold = (message: string) => /usage limit|No account in your Claude bundle|Checking availability|waits for the reset|near its usage limit|rate.?limit/i.test(message)

// ---- Test copies (headless, VIBEDECK_CHAT_TEST=1: scripts/resume-crash-check.mjs) ----
// No real session ever starts: a continued conversation or a new helper is made up from the same hook events a real
// one gives (its start, one step, its report), and each is written to logs/resume-test.jsonl for the check to read.
const TEST = headless && process.env.VIBEDECK_CHAT_TEST === '1'
function testLog(line: Record<string, unknown>): void {
  try {
    const dir = path.join(app.getPath('userData'), 'logs')
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'resume-test.jsonl'), JSON.stringify({ at: Date.now(), ...line }) + '\n')
  } catch { /* the check reads what is there */ }
}
let testSeq = 0
async function simulated(projectId: string, run: AgentRun, how: 'conversation' | 'new-agent', text: string): Promise<string> {
  const { handleHook, startOwnSessionRun } = await import('./activity')
  const project = findProject(projectId)
  const id = how === 'conversation' ? run.id : `${run.id.slice(0, 6)}s4r${++testSeq}`
  testLog({ kind: how, projectId, from: run.id, agentId: id, takingOver: /taking over a task/i.test(text), chars: text.length, head: text.slice(0, 160) })
  if (how === 'new-agent') startOwnSessionRun(project, { agentId: id, worker: run.worker, task: run.task, prompt: text }, { continues: run.id, continuesWhy: 'picked back up', workerSessionId: `s4-${id}`, submittedRequest: run.submittedRequest ?? null, workerModelJob: run.workerModelJob })
  else handleHook(project, { hook_event_name: 'SubagentStart', agent_id: id, agent_type: run.worker })
  setTimeout(() => {
    handleHook(project, { hook_event_name: 'PreToolUse', agent_id: id, tool_name: 'Read', tool_input: { file_path: path.join(project.path, 'README.md') } })
    setTimeout(() => endRuns(projectId, [id], 'Done: carried on from its checkpoint and finished.', null), 800)
  }, 500)
  return id
}

let engine: ReturnType<typeof createResumeEngine> | null = null
function getEngine() {
  engine ??= createResumeEngine({
    mode: () => resumeMode(),
    now: () => Date.now(),
    jobs: (projectId) => jobRecordsOf(projectId),
    checkpoints: (projectId, jobId) => jobCheckpointsOf(projectId, jobId),
    record: (projectId, e: JobEvent) => recordJobEvent(projectId, e),
    placeNow: (projectId) => jobPassNow(projectId),
    runs: runsOf,
    alive: (projectId, runId) => {
      const run = runsOf(projectId).find((r) => r.id === runId)
      return !!run && (ownSessionWorkers(projectId).includes(run.id) || (!run.endedAt && processAlive(projectId, run)))
    },
    inCall: (projectId, runId) => cardsOf(projectId, runId).some((q) => q.blocking),
    conversation: (projectId, run) => {
      if (run.codexThreadId) return { exists: true, transcript: null }
      const file = transcriptOf(projectId, run)
      return { exists: !!file, transcript: file }
    },
    canContinue: (run) => !run.modelProvider?.managedCloud && (!isCodexRun(run) || !!run.codexThreadId),
    brief: (projectId, run) => {
      const root = rootOf(projectId, run)
      // Stage 6 T7 (tools.startPacket not off): the task's brief as Evani.App kept it at its first start, whether or not a
      // transcript is still there (an OpenAI helper has none; transcripts age out); else the first transcript's, as today.
      const kept = startPacketMode() === 'off' ? null : taskBriefOf(projectId, run.start?.root ?? root.id)?.brief ?? null
      if (kept) return kept
      const file = transcriptOf(projectId, root) ?? (root === run ? null : transcriptOf(projectId, run))
      return file ? ownBrief(briefOf(readOriginalBrief(file))) : null
    },
    last: (projectId, run) => {
      const file = transcriptOf(projectId, run)
      return file ? readLastWords(file) : run.summary ?? null
    },
    // A builder whose review loop was open: its open issues and last summary go with it (QQ-104, as today's fresh worker).
    extra: (projectId, run) => (run.qq && qqConsentId(projectId, run.id, run.qqTaskId) ? (withQQSeed('', run.qq, run.summary) ?? '').trim() || null : null),
    outward: (projectId, agentIds, cps: readonly Checkpoint[]) => outwardDone(askRequests().filter((a) => a.projectId === projectId), agentIds, cps),
    held(projectId, run, why) {
      if (isSideBySide()) return "A side-by-side copy never picks up the main app's work."
      if (run.archived) return 'It was archived: restore it first.'
      if (heldByStop(run)) return 'It was stopped on purpose.'
      if ((run.paused || toolGate.jobPaused(run.id)) && why !== 'paused') return 'It is paused: it picks up from its checkpoint on Resume.'
      if (toolGate.isClosedFor(projectId)) return "Evani.App's own pause holds it: it picks up when the pause ends."
      if (usagePauseOf(projectId) && why !== 'usage') return 'A usage pause holds this project: it picks up when usage is back.'
      if (run.submittedRequest && greetingOnly(run.submittedRequest.text)) return GREETING_NO_WORK
      if (why !== 'answer' && why !== 'dead-wait' && cardsOf(projectId, run.id).length) return `Waiting for the existing action: ${cardsOf(projectId, run.id)[0].original.question.slice(0, 300)}`
      return null
    },
    async confirmEnd(projectId, run) {
      if (ownSessionWorkers(projectId).includes(run.id) || run.modelProvider || isCodexRun(run)) return
      const m = await import('./claudePlacement')
      // Its process is gone (Evani.App started again, or the watch found it gone): that is the evidence its end needed.
      if (m.claudeContinuationState(run.id) === 'unconfirmed') m.confirmClaudeContinuation(run.id)
    },
    async deliverInCall(projectId, runId, text) {
      const { queue } = await import('./queueControl')
      await queue.sendToThread(projectId, runId, text, 'steer')
      return true
    },
    async continueConversation(projectId, run, text) {
      if (TEST) { await simulated(projectId, run, 'conversation', text); return }
      if (isCodexRun(run)) {
        const { resumeCodexHelper } = await import('./workerAccount')
        return resumeCodexHelper(findProject(projectId), run, text, [], notStoppedNow(projectId, run.id))
      }
      const { resumeClaudeHelper } = await import('./threadDirect')
      const model = modelOf(projectId, run)
      const live = runsOf(projectId).find((r) => r.id === run.id) ?? run
      if (model && !live.model) live.model = model // its worker type's model, so its conversation continues on it
      await resumeClaudeHelper(projectId, live, text, notStoppedNow(projectId, run.id), true, { checkpointFromRecord: true })
    },
    async startNewAgent(projectId, run, brief, why) {
      if (TEST) return simulated(projectId, run, 'new-agent', brief)
      const { startFreshRepair } = await import('./threadDirect')
      return startFreshRepair(projectId, run.id, brief, `picked back up after ${AFTER_TEXT[why]}`)
    },
    isHoldError: isUsageHold,
    log
  })
  return engine
}

// ---- The watch ----

function trip(why: string): void {
  healthLog('jobs-resume-off', { why })
  resumeTripped()
  try { tripSwitch('jobs.resume', why) } catch { /* the switch file can't be written: the log has it */ }
}
// After a resume that acted: never two live helpers on one task (one copy of a task, WORKERS-013).
function checkOneCopy(projectId: string, out: ResumeOutcome): void {
  if (!out.ok || !('acted' in out) || !out.acted) return
  const jobs = jobRecordsOf(projectId)
  if (!jobs) return
  const t = jobs.flatMap((j) => j.tasks).find((x) => x.id === out.decision.task.id)
  const ids = new Set([...(t?.agents.map((a) => a.id) ?? []), out.agentId, out.decision.run.id])
  const live = runsOf(projectId).filter((r) => ids.has(r.id) && !r.endedAt && processAlive(projectId, r))
  if (live.length > 1) trip(`a resume left ${live.length} live helpers on one task (J${out.decision.job.no}·T${out.decision.task.no})`)
}

export async function resumeTask(projectId: string, runId: string, why: ResumeWhy, o: Parameters<ReturnType<typeof createResumeEngine>['resumeTask']>[3] = {}): Promise<ResumeOutcome> {
  const out = await getEngine().resumeTask(projectId, runId, why, o)
  if (out.ok && 'acted' in out && out.acted) {
    // A new helper took it on: the old run's end is settled now (its link is set by the start, a moment later).
    if (out.agentId !== out.decision.run.id) setTimeout(() => noteCarried(projectId, out.decision.run.id), 500).unref?.()
    setTimeout(() => checkOneCopy(projectId, out), 15_000).unref?.()
  }
  return out
}

// ---- The shadow comparison ----

const rows = new Map<string, ResumeShadowRow[]>() // projectId → the newest comparisons (at most 100)
const counted = new Map<string, string>() // projectId → the counts last logged
function countsOf(list: readonly ResumeShadowRow[]) {
  return { agree: list.filter((r) => r.verdict === 'agree').length, expected: list.filter((r) => r.verdict === 'expected').length, unexpected: list.filter((r) => r.verdict === 'unexpected').length }
}
function appendLog(line: Record<string, unknown>): void {
  try {
    const dir = path.join(app.getPath('userData'), 'logs')
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'job-shadow.jsonl'), JSON.stringify(line) + '\n')
  } catch { /* logging must never be the thing that fails */ }
}
// What today's path did at a pick-up point, beside what the engine would do (job numbers and fixed labels only).
export async function noteToday(projectId: string, runId: string, why: ResumeWhy, today: TodayAction): Promise<void> {
  if (resumeMode() === 'off') return
  const dec = await getEngine().preview(projectId, runId, why).catch(() => null)
  const s4: ResumeShadowRow['s4'] = dec ? dec.path : 'not-in-record'
  const v = compareResume(today, s4)
  const row: ResumeShadowRow = { jobNo: dec?.job.no ?? 0, taskNo: dec?.task.no ?? 0, why, today, s4, steppedBack: !!dec?.picked.suspect, ...v }
  const list = [...(rows.get(projectId) ?? []), row].slice(-100)
  rows.set(projectId, list)
  const c = countsOf(list)
  const k = JSON.stringify(c)
  if (counted.get(projectId) !== k) {
    counted.set(projectId, k)
    appendLog({ at: new Date().toISOString(), kind: 'resume', projectId, ...c })
    if (v.verdict === 'unexpected') healthLog('jobs-resume-unexpected', { projectId, job: row.jobNo, s4, today })
  }
}
export const resumeShadowRows = (projectId: string): readonly ResumeShadowRow[] => rows.get(projectId) ?? []

// ---- A wait that can no longer be answered, or a helper whose process is gone (the live case of 2026-10-28) ----

const deadSince = new Map<string, number>() // projectId|runId → when it was first seen so
const deadNoted = new Set<string>() // shadow: each frozen helper compared once
export function deadFacts(projectId: string, run: AgentRun) {
  const cards = cardsOf(projectId, run.id)
  const status = chat.chatStatus(projectId)
  return {
    ended: !!run.endedAt,
    paused: !!run.paused || toolGate.jobPaused(run.id) || toolGate.isClosedFor(projectId) || !!usagePauseOf(projectId),
    waitingOnCard: cards.length > 0 || getActivity(projectId).waiting.some((w) => w.agentId === run.id),
    cardAnswerable: cardAnswerable(projectId, run.id),
    processAlive: processAlive(projectId, run),
    chatStarting: status.starting
  }
}
// The ones only an ask_user question of yours holds keep waiting for your answer (it reaches the job when you answer: the
// wait desk and the engine's "answer"); a permission whose step is gone, or nothing at all, is picked back up now.
async function settleDead(projectId: string, run: AgentRun, why: DeadWhy): Promise<void> {
  const text = DEAD_TEXT[why]
  log(`${run.task} (${run.id}): ${text}`)
  const steps = chat.releasePermissions(text, [projectId], run.id)
  const questions = cardsOf(projectId, run.id).filter((q) => q.source !== 'permission')
  void settleAttention((r) => r.projectId === projectId && r.agentId === run.id && r.state === 'pending' && r.source === 'permission', text)
  endRuns(projectId, [run.id], '', 'lost')
  if (questions.length) return // it waits for your answer; its end leaves the task waiting (design 2.5)
  const out = await resumeTask(projectId, run.id, 'dead-wait')
  if (!out.ok) log(`${run.id}: not picked back up yet (${out.why}); the resume runner's tries take it from here`)
  if (steps.length) log(`${run.id}: released ${steps.length} step${steps.length === 1 ? '' : 's'} nothing could answer`)
}
export function deadSweep(now = Date.now()): number {
  const mode = resumeMode()
  if (mode === 'off' || isSideBySide()) return 0
  let acted = 0
  for (const p of getState().projects) {
    let runs: readonly AgentRun[]
    try { runs = getActivity(p.id).runs } catch { continue }
    for (const run of runs) {
      const k = `${p.id}|${run.id}`
      if (run.endedAt || run.archived || run.sessionId || run.worker === 'app-studio') { deadSince.delete(k); continue }
      const why = deadWait(deadFacts(p.id, run))
      if (!why) { deadSince.delete(k); continue }
      const first = deadSince.get(k) ?? now
      deadSince.set(k, first)
      if (now - first < DEAD_GRACE_MS) continue
      deadSince.delete(k)
      if (mode === 'shadow') {
        if (!deadNoted.has(k)) { deadNoted.add(k); void noteToday(p.id, run.id, 'dead-wait', 'none') }
        continue
      }
      acted++
      void settleDead(p.id, run, why).catch((e) => log(`${run.id}: ${(e as Error).message}`))
    }
  }
  return acted
}

// ---- After a restart or a pause: the workers Evani.App picks back up itself (pausedWorkers.ts) ----

const PAUSE_LOOK_MS = 5_000
const PAUSE_LOOKS = 120 // at most 10 minutes for the pause to let go; after that today's path (the orchestrator)
// Once Evani.App's own pause has let go (the update's resume finished opening the gate), pick it back up. If the engine
// can't (no route for its kind, not in the record), its orchestrator is told the old way, for that one worker.
export function queueResume(projectId: string, runId: string, why: ResumeWhy, o: QueuedResume): void {
  const go = async (looks: number): Promise<void> => {
    const { pauseState } = await import('./pauseControl')
    if ((pauseState().phase !== 'none' || toolGate.isClosedFor(projectId)) && looks < PAUSE_LOOKS) {
      setTimeout(() => void go(looks + 1).catch((e) => log(`${runId}: ${(e as Error).message}`)), PAUSE_LOOK_MS).unref?.()
      return
    }
    const out = await resumeTask(projectId, runId, why, o.answer ? { answer: o.answer } : {})
    if (out.ok || (!out.ok && (out.code === 'busy' || out.code === 'usage'))) {
      if (!out.ok && out.code === 'usage') log(`${runId}: waits for usage; the resume runner picks it up when there is room`)
      return
    }
    log(`${runId}: Evani.App couldn't pick it back up itself (${out.why}); its orchestrator carries it on`)
    if (!o.fallback || out.code === 'held') return
    const text = resumeMessage({ projectId, orchestratorWasBusy: false, interrupted: [{ id: runId, worker: o.fallback.worker, task: o.fallback.task, ...(o.fallback.continuation ? { continuation: o.fallback.continuation } : {}) }] }, RESUMED_LABEL, why === 'quit' ? 'shutdown' : why === 'usage' ? 'usage' : why === 'paused' ? 'user' : 'update')
    if (!text) return
    if (!chat.chatStatus(projectId).open) await chat.openChat(findProject(projectId))
    chat.sendMessage(findProject(projectId), text, [], { auto: true, continueWorkerModelJob: true })
  }
  setTimeout(() => void go(0).catch((e) => log(`${runId}: ${(e as Error).message}`)), 3_000).unref?.()
}

// ---- Set-up ----

export function setupJobResume(): void {
  const e = getEngine()
  bindResumeEngine((projectId, runId, why, o) => resumeTask(projectId, runId, why, o), (projectId, run) => e.knows(projectId, run), (projectId, runId, why, today) => void noteToday(projectId, runId, why, today))
  bindQueueResume(queueResume)
  setShadowReportExtras((projectId) => {
    const list = rows.get(projectId)
    return list?.length ? { resume: { ...countsOf(list), rows: list.slice(-30) } } : undefined
  })
  // Headless smoke copies never act on their own; chat test copies do (their sessions are stand-ins).
  if (headless && process.env.VIBEDECK_CHAT_TEST !== '1') return
  const t = setInterval(() => {
    try { deadSweep() } catch (err) { healthLog('jobs-resume-sweep', { error: String(err).slice(0, 300) }) }
    // WORKERS-107: owner's messages waiting on a passing problem (offline, usage, signed out) try again by themselves.
    if (resumeMode() === 'on') void import('./queueControl').then(({ queue }) => { for (const p of getState().projects) queue.retryWaiting(p.id) }).catch(() => {})
  }, 30_000)
  t.unref?.()
}

// Tests: the engine and its pieces.
export const resumeEngineForTests = () => getEngine()
export { locate }

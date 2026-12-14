// What happens to worker agents when Evani.App pauses work (Restart & update,
// Pause all and quit, the usage pause), and how they carry on afterwards.
//
// Why this is needed: Claude Code counts a background agent stopped through
// the SDK (Query.stopTask), or one still running when its orchestrator's turn
// is interrupted (Evani.App has no per-thread stop button, so Claude Code stops
// every background agent on an interrupt), as stopped *by the user*. It writes
// "stoppedByUser": true into the agent's metadata file
// (<transcripts>/<session>/subagents/agent-<id>.meta.json), and from then on
// SendMessage refuses to resume it: "was stopped by the user and won't be
// resumed. Treat its work as cancelled". Pauses used to stop workers exactly
// that way, so paused work could never be picked up again. Now:
//
//   1. A pause never stops a worker itself. The tool gate refuses its next
//      step and it ends its turn by itself (a normal end: SendMessage resumes
//      it later, its whole context intact); the safe point waits for that.
//      Force stops only the shell steps still running (stopPlan), never the
//      workers, and leaves a turn alone while its workers still run. Closing
//      Claude Code (quitting for the update) doesn't mark a worker either.
//      scripts/pause-resume-check.mjs checks all of this against the real
//      Claude Code, with a fake API.
//   2. Before the resume message, Evani.App clears that marker from the workers
//      it paused (it stopped them, not you) and checks each one's transcript
//      is there (checkWorker).
//   3. A worker that still can't be resumed gets a continuation instead: a
//      fresh worker of the same type, given the original brief and told where
//      the old one got to (continuationPrompt). If SendMessage refuses one
//      anyway, the hook adds the same continuation to the refusal
//      (pausedWorkers.ts, refusalContext).
//
// Plain logic over files (node:fs only, no Electron), so tests/pausedWorkers.test.mjs runs it.

import fs from 'node:fs'
import path from 'node:path'
import type { PausePurpose } from '../shared/types'
import { attrText as attr, carryOnBlock } from '../shared/handoffNote'
import { unwrapParts } from '../shared/briefUnwrap'

// ---- Stopping work for a pause ----

// A background task as Claude Code reports it (task_started): a worker agent,
// a shell command (a Bash or PowerShell step, foreground or background), or
// something else (a workflow, a watcher…).
export type TaskKind = 'agent' | 'shell' | 'other'

export function taskKind(m: { task_type?: string; subagent_type?: string }): TaskKind {
  const type = String(m.task_type ?? '')
  if (/agent|teammate/i.test(type) || (!type && m.subagent_type)) return 'agent'
  if (/bash|shell|powershell/i.test(type)) return 'shell'
  return 'other'
}

// What to stop in one orchestrator. `keepAgents` (pauses): stop only the
// shell steps, and interrupt the orchestrator's turn only once none of its
// workers is running (an interrupt would stop them as if you had). Otherwise
// (Burn mode's "Stop now"): the turn and every task.
export function stopPlan(o: { busy: boolean; tasks: Iterable<[string, TaskKind]>; keepAgents: boolean }): { interrupt: boolean; stop: string[] } {
  const tasks = [...o.tasks]
  if (!o.keepAgents) return { interrupt: o.busy, stop: tasks.map(([id]) => id) }
  const agents = tasks.some(([, kind]) => kind === 'agent')
  return { interrupt: o.busy && !agents, stop: tasks.filter(([, kind]) => kind === 'shell').map(([id]) => id) }
}

// ---- After the restart: can each paused worker be resumed? ----

// A worker's metadata file sits next to its transcript.
export const metaFileOf = (transcript: string) => transcript.replace(/\.jsonl$/, '.meta.json')

export type MarkerResult = 'none' | 'cleared' | 'missing' | 'failed'

// Take Claude Code's "stopped by the user" marker off a worker Evani.App paused.
// 'none': it had none; 'missing': no metadata file; 'failed': unreadable or unwritable.
export function clearStopMarker(metaFile: string): MarkerResult {
  let meta: Record<string, unknown>
  try {
    meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'failed'
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return 'failed'
  if (!('stoppedByUser' in meta) && !('userStopCount' in meta)) return 'none'
  const { stoppedByUser: _s, userStopCount: _c, ...rest } = meta
  try {
    // Write then rename, so Claude Code never reads half a file.
    const temp = `${metaFile}.vibedeck-tmp`
    fs.writeFileSync(temp, JSON.stringify(rest))
    fs.renameSync(temp, metaFile)
    const check = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
    return check?.stoppedByUser ? 'failed' : 'cleared'
  } catch {
    return 'failed'
  }
}

const HEAD_BYTES = 512 * 1024
const TAIL_BYTES = 512 * 1024

function readChunk(file: string, from: 'head' | 'tail', bytes: number): string {
  const fd = fs.openSync(file, 'r')
  try {
    const size = fs.fstatSync(fd).size
    const length = Math.min(size, bytes)
    const buffer = Buffer.alloc(length)
    fs.readSync(fd, buffer, 0, length, from === 'head' ? 0 : size - length)
    return buffer.toString('utf8')
  } finally {
    fs.closeSync(fd)
  }
}

const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

const parse = (line: string): any => {
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}

// The task the worker was given: the first message of its transcript.
export function readOriginalBrief(transcript: string): string | null {
  let head: string
  try {
    head = readChunk(transcript, 'head', HEAD_BYTES)
  } catch {
    return null
  }
  for (const line of head.split('\n')) {
    const e = parse(line)
    if (e?.type !== 'user' || e.message?.role !== 'user') continue
    const text = textOf(e.message.content).trim()
    if (text) return text
  }
  return null
}

const MAX_LAST = 1500

// What the worker last said before it stopped (its last reply text), if anything.
export function readLastWords(transcript: string): string | null {
  let tail: string
  try {
    tail = readChunk(transcript, 'tail', TAIL_BYTES)
  } catch {
    return null
  }
  const lines = tail.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const e = parse(lines[i])
    if (e?.type !== 'assistant') continue
    const text = textOf(e.message?.content).trim()
    if (text) return text.length > MAX_LAST ? `…${text.slice(-MAX_LAST)}` : text
  }
  return null
}

export interface WorkerCheck {
  resumable: boolean // SendMessage can pick it up with its context
  marker: MarkerResult | 'skipped' // what clearing the stop marker did
  transcript: string | null
  brief: string | null // the original task, for a continuation
  last: string | null // its last words, for a continuation
}

// A paused worker after the restart: clear Evani.App's stop marker, then decide.
// `transcript`: its file if found (transcript.ts agentFile), else null.
export function checkWorker(transcript: string | null): WorkerCheck {
  if (!transcript || !fs.existsSync(transcript)) return { resumable: false, marker: 'skipped', transcript: null, brief: null, last: null }
  const marker = clearStopMarker(metaFileOf(transcript))
  if (marker !== 'failed') return { resumable: true, marker, transcript, brief: null, last: null }
  return { resumable: false, marker, transcript, brief: readOriginalBrief(transcript), last: readLastWords(transcript) }
}

// A worker in a session of its own (run_worker_on_account, a Codex helper) is never reached by its orchestrator's
// SendMessage, and keeps its transcript as <session>.jsonl, not <session>/subagents/agent-<id>.jsonl (the go-live check
// of 2026-10-28: "no transcript found" for all 7 paused workers, whose transcripts were on disk). Its brief and last
// words come from its own file.
export function checkOwnSession(transcript: string | null): WorkerCheck {
  const file = transcript && fs.existsSync(transcript) ? transcript : null
  return { resumable: false, marker: 'skipped', transcript: file, brief: file ? readOriginalBrief(file) : null, last: file ? readLastWords(file) : null }
}

// Stage 5 S4: who carries a paused worker on after the restart.
//   send-message   its orchestrator's SendMessage, with its context intact (a worker inside the orchestrator's session
//                  whose transcript can be resumed): the same conversation
//   note           a fresh worker from its handoff note, through the orchestrator (today's path, switch off)
//   continuation   a fresh worker from a continuation brief, through the orchestrator (today's path, switch off)
//   engine         Evani.App itself (jobs.resume on): its own conversation, else a new helper for the same task from the
//                  job's last checkpoint; the orchestrator is only told
export type PausedRoute = 'send-message' | 'note' | 'continuation' | 'engine'
export function routePaused(a: { note?: string }, run: { workerSessionId?: string; codexThreadId?: string; codexModel?: string } | undefined, check: Pick<WorkerCheck, 'resumable'>, engineOn: boolean): PausedRoute {
  const own = !!run?.workerSessionId || !!run?.codexThreadId || !!run?.codexModel
  if (engineOn) return !a.note && check.resumable && !own && !!run ? 'send-message' : 'engine'
  if (a.note) return 'note'
  return check.resumable ? 'send-message' : 'continuation'
}

// ---- A fresh worker that carries on where a paused one got to ----

const WHEN: Record<PausePurpose, string> = {
  update: 'restarted for an update',
  shutdown: 'was closed',
  usage: 'paused work for the plan usage limit',
  user: "paused work at the user's request"
}

export function continuationPrompt(o: { task: string; brief: string | null; last: string | null; transcript: string | null; source?: PausePurpose; progress?: string }): string {
  const { brief, links } = o.brief ? unwrapParts(o.brief) : { brief: o.brief, links: [] as string[] }
  const lines = [
    `You are taking over a task another worker started ("${o.task}"). Evani.App stopped that worker part-way when it ${WHEN[o.source ?? 'update']}, ` +
      'and it could not be resumed, so you carry on from where it got to.',
    "Its work so far is already in the project folder, including changes that aren't committed: keep them, and never revert, reset or discard them. " +
      'First check where it got to (for example git status and git diff, and the files it was working on), then finish the task without redoing what is done.'
  ]
  if (o.transcript) lines.push(`Its full transcript (one JSON object per line) is at ${o.transcript}; read the end of it if you need more detail.`)
  if (o.progress) lines.push(o.progress)
  if (o.last) {
    // Keep both ends (the next step is often last). The full record remains available.
    const last = o.progress && o.transcript && o.last.length > 650 ? o.last.slice(0, 120) + '\n… [see transcript] …\n' + o.last.slice(-400) : o.last
    lines.push(`Its last message before it stopped:\n"""\n${last}\n"""`)
  }
  lines.push(
    brief
      ? `The original task, word for word:\n"""\n${brief}\n"""`
      : "The original task's full text isn't available here: the orchestrator gave it in its Agent call for that worker."
  )
  lines.push(...links) // earlier thread-link lines stay (the chain is read from them)
  return lines.join('\n\n')
}

// ---- When SendMessage refuses a paused worker anyway ----

// Claude Code's refusal for a worker it thinks you stopped.
export const isStoppedRefusal = (text: string) => /stopped by the user and won.?t be resumed/i.test(text)

// The text of a SendMessage result (an object, a string, or blocks).
export function responseText(response: unknown): string {
  if (typeof response === 'string') return response
  if (Array.isArray(response)) return response.map(responseText).join('\n')
  if (response && typeof response === 'object') {
    const r = response as Record<string, unknown>
    return [r.message, r.error, r.text, r.content].map((v) => (v === undefined ? '' : responseText(v))).join('\n')
  }
  return ''
}


// Added to a refused SendMessage for a worker Evani.App paused: it wasn't you
// who stopped it, and here is how to carry it on.
export function refusalContext(w: { id: string; worker: string; task: string; prompt: string }): string {
  return (
    `Evani.App: ${w.id} was paused by Evani.App itself (for its update or close, or a pause the user will resume), not stopped by the user, so its work is NOT cancelled. ` +
    `It can't be resumed, so carry it on now with a fresh worker: call the Agent tool with subagent_type "${w.worker}", ` +
    `description "${attr(w.task)}", and the text inside the <continue> tags below, word for word, as its prompt. Then carry on as usual.\n` +
    carryOnBlock({ worker: w.worker, task: w.task, previousId: w.id }, w.prompt)
  )
}

// A worker Evani.App paused and asked an orchestrator to carry on.
export interface PausedWorker {
  projectId: string
  worker: string
  task: string
  source: PausePurpose
  transcript: string | null
  at?: number // when Evani.App asked its orchestrator to carry it on (ms)
}

// Is a worker Evani.App paused still held by that pause? Only until it is carrying on again:
// once it takes a step after the resume (`lastAt`), or ends after it, the pause is over (a stale
// flag would make its later blocks look like "stopped or paused" for the rest of the session).
export function stillPaused(w: PausedWorker | undefined, run?: { lastAt?: number; endedAt?: number } | null): boolean {
  if (!w) return false
  if (!run || w.at === undefined) return true
  return !((run.lastAt ?? 0) > w.at || (run.endedAt ?? 0) > w.at)
}

// The reply to a PostToolUse / PostToolUseFailure hook event in `projectId`:
// when it's SendMessage being refused for a worker Evani.App paused, the
// continuation as added context; otherwise nothing.
export function refusedResumeReply(projectId: string, input: any, paused: (agentId: string) => PausedWorker | undefined): object {
  const event = input?.hook_event_name
  if (input?.tool_name !== 'SendMessage' || (event !== 'PostToolUse' && event !== 'PostToolUseFailure')) return {}
  const text = event === 'PostToolUseFailure' ? String(input.error ?? '') : responseText(input.tool_response)
  if (!isStoppedRefusal(text)) return {}
  const named = String(input.tool_input?.to ?? input.tool_input?.recipient ?? '')
  const id = paused(named) ? named : (text.match(/Agent (\S+) was stopped by the user/)?.[1] ?? '')
  const w = id ? paused(id) : undefined
  if (!w || w.projectId !== projectId) return {}
  const prompt = continuationPrompt({
    task: w.task,
    brief: w.transcript ? readOriginalBrief(w.transcript) : null,
    last: w.transcript ? readLastWords(w.transcript) : null,
    transcript: w.transcript,
    source: w.source
  })
  return { hookSpecificOutput: { hookEventName: event, additionalContext: refusalContext({ id, worker: w.worker, task: w.task, prompt }) } }
}

// Where a worker's files are, from its transcript path (for tests and logs).
export const subagentDirOf = (transcript: string) => path.dirname(transcript)

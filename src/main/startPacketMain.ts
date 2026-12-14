// Stage 6 T7 wired to the running app: one start packet for every helper start, on every engine and start path
// (docs/refactor/stage6-tools.md 3.1). The pure parts are src/shared/startPacket.ts (the packet and its block) and
// src/shared/rulebook.ts (the rules); this file fills a packet in from the app's own records for one start:
//   - its ids, by Stage 5 S3's rule (startBinding.ts): a started run's own saved ids, else the start call's context;
//   - its job and task numbers and its place in the plan (the job store, jobShadow.ts);
//   - its own acceptance criteria (the brief's, shared/doneCheck.ts briefCriteria);
//   - on a carry-on (a handover, a switch, a resume, a fresh helper for a thread, a start that names a task): the task's
//     original brief word for word (taskBriefs.ts, else its first helper's transcript, kept from then on) and the owner's
//     request in their own words (by its id);
//   - the owner's own typed approvals in force for its job, while the owner's word drives (T4, ownerGrants.ts);
//   - the project's key names (never a value), the usage line and how its pictures arrive, when the start knows them.
//
// Every start path calls sealPacket: Claude's Agent tool (conceptReview.ts, the PreToolUse rewrite S3's ticket already
// uses), run_worker_on_account and its run_worker alias (workerAccount.ts runWorker, for Claude, Evani Cloud and models of
// the owner's own), OpenAI helpers (workerAccount.ts runCodexWorker, a hand_off and a fresh helper included), a fresh Claude
// helper for a thread and Stage 5 S4's new helper for the same task (threadDirect.ts). Off: nothing runs. Shadow: today's
// text goes, and what the packet would add is noted (its parts' names only). On: the text with its packet.

import type { Project, AgentRun } from '../shared/types'
import { buildPacket, withPacket, type PacketEngine, type StartPacket, type StartIds } from '../shared/startPacket'
import { briefCriteria } from '../shared/doneCheck'
import { bindRun, jobNumbersOf, startContext, type StartContext } from './startBinding'
import { workerByName, workerRunOf } from '../shared/workers'
import { getActivity } from './activity'
import { getState } from './store'
import { taskBriefOf, keepTaskBrief, ownWords } from './taskBriefs'
import { requestById } from './completionRequestBridge'
import { packetGrantsOf } from './startPacketGrants'
import { startPacketMode, noteStartShadow } from './startPacketMode'
import { runTranscriptFile } from './transcript'
import { readOriginalBrief } from './pausedWorkersCore'
import { carryProgress } from './leanCore'
import { redactSecrets } from './secretRedact'

export interface PacketStart {
  engine: PacketEngine
  worker: string
  title: string
  prompt: string // this start's own text
  model?: string
  effort?: string
  account?: string
  runId?: string // a run already registered (an own session, a Codex run): its saved ids
  ctx?: StartContext // an Agent start before its agent exists: the start call's context
  carriesOn?: string // the run it carries on, when the caller knows it
  keys?: readonly string[] // the key variables really in this start's environment
  usage?: string | null
  pictures?: string | null
}

// "Evani.App thread link: previous_id=…" (a carry-on brief Evani.App wrote for the orchestrator to start).
const THREAD_LINK = /(?:Evani\.App|VibeDeck) thread link: previous_id="([^"]+)"/g
function linkedRun(prompt: string): string | undefined {
  let last: string | undefined
  for (const m of prompt.matchAll(THREAD_LINK)) last = m[1]
  return last
}

// The task's original brief: kept from its first start, else its first helper's transcript (kept from now on).
function originalOf(project: Project, runs: readonly AgentRun[], root: string): string | null {
  const kept = taskBriefOf(project.id, root)
  if (kept) return kept.brief
  const first = runs.find((r) => r.id === root)
  if (!first) return null
  let words = ''
  try {
    const file = runTranscriptFile(project, first)?.file
    words = file ? ownWords(readOriginalBrief(file)) : ''
  } catch {
    words = ''
  }
  if (!words) return null
  keepTaskBrief(project.id, root, { title: first.task, brief: words, ...(first.start ? { jobId: first.start.jobId, taskId: first.start.taskId } : {}) })
  return words
}

/** The packet for one start (off: null). Never throws: a part that can't be filled in is left out. */
export function packetFor(project: Project, o: PacketStart): StartPacket | null {
  if (startPacketMode() === 'off') return null
  const runs = getActivity(project.id).runs
  const run = o.runId ? runs.find((r) => r.id === o.runId) : undefined
  const before = o.carriesOn ?? run?.continues ?? linkedRun(o.prompt)
  let ids: StartIds | undefined = run?.start
  if (!ids && o.ctx) {
    try {
      const fake = { id: `packet-${o.ctx.ticket}`, worker: o.worker, task: o.title, steps: 0, startedAt: Date.now(), ...(before ? { continues: before } : {}) } as AgentRun
      ids = bindRun(project.id, fake, runs, { ctx: o.ctx, bound: 'order' })?.ids
    } catch {
      ids = undefined
    }
  }
  const self = run?.id ?? (o.ctx ? `packet-${o.ctx.ticket}` : '')
  const root = ids?.root
  const carries = !!before || (!!root && root !== self)
  const from = before ?? root ?? ''
  const { numbers, place } = ids ? jobNumbersOf(project.id, ids.jobId, ids.taskId) : {}
  // The owner's request: by the start's own ids, else by the helper it carries on (its saved ids, else its request).
  let request: string | undefined
  let progress = ''
  if (carries) {
    const prev = before ? runs.find((r) => r.id === before) : undefined
    // A quoted thread link alone cannot authorize attaching another run's files.
    if (prev && ids && prev.start?.taskId === ids.taskId && prev.start.jobId === ids.jobId &&
        (prev.endedAt || prev.paused || prev.handedOver)) {
      progress = carryProgress(prev)
    }
    const id = ids?.request?.submissionId ?? prev?.start?.request?.submissionId ?? prev?.submittedRequest?.submissionId
    try { request = (id ? requestById(project.id, id)?.request.text : undefined) ?? (prev?.submittedRequest?.submissionId === id ? prev?.submittedRequest?.text : undefined) } catch { request = undefined }
  }
  let original: string | null = null
  if (carries) {
    const rootRun = root ?? (before ? (runs.find((r) => r.id === before)?.start?.root ?? before) : undefined)
    if (rootRun) original = originalOf(project, runs, rootRun)
  }
  const grants = ids ? packetGrantsOf(project.id, ids.jobKey) : []
  return buildPacket({
    who: { worker: o.worker, engine: o.engine, ...(o.model ? { model: o.model } : {}), ...(o.effort ? { effort: o.effort } : {}), ...(o.account ? { account: o.account } : {}) },
    title: o.title,
    brief: o.prompt,
    ids: ids ?? null,
    numbers: numbers ?? null,
    place: place ?? null,
    carryOn: carries && from ? { from, original: original ? redactSecrets(original) : null,
      request: request ? redactSecrets(request) : null, ...(progress && !o.prompt.includes(progress) ? { progress } : {}) } : null,
    grants,
    keys: o.keys ?? [],
    usage: o.usage ?? null,
    pictures: o.pictures ?? null,
    criteria: briefCriteria
  })
}

// The packet's parts beyond today's start text, by name (the shadow's note).
function partsOf(p: StartPacket): string[] {
  return [
    p.ids ? 'ids' : '',
    p.criteria.length ? 'criteria' : '',
    p.carryOn?.original ? 'original brief' : '',
    p.carryOn?.request ? 'owner request' : '',
    p.grants.length ? 'grants' : '',
    p.keys.length ? 'keys' : ''
  ].filter(Boolean)
}

/**
 * Claude's Agent tool (conceptReview.ts, the orchestrator's own launch at PreToolUse): its prompt with the packet, before
 * its agent exists, from the start call's context (the same ids its SubagentStart then records). A worker's own helper
 * (agent_id set) and a resume are left as they are.
 */
export function sealAgentPrompt(projectId: string, input: { tool_use_id?: unknown; agent_id?: unknown; tool_input?: Record<string, unknown> }, prompt: string): string {
  if (startPacketMode() === 'off' || input.agent_id || input.tool_input?.resume) return prompt
  try {
    const project = getState().projects.find((x) => x.id === projectId)
    if (!project) return prompt
    const ti = input.tool_input ?? {}
    const worker = String(ti.subagent_type ?? '')
    const def = workerByName(worker)
    const model = typeof ti.model === 'string' && ti.model ? ti.model : def ? workerRunOf(def).model : undefined
    const ctx = startContext(project.id, { callId: String(input.tool_use_id ?? ''), prompt: String(ti.prompt ?? '') }, getActivity(project.id).runs, false)
    return sealPacket(project, { engine: 'claude-code', worker, title: String(ti.description ?? '').trim() || 'Task', prompt, ...(model ? { model } : {}), ...(ctx ? { ctx } : {}) })
  } catch {
    return prompt
  }
}

/**
 * This start's first message: on, its own text with the packet (once); shadow and off, its own text as today (shadow:
 * the parts the packet would add are noted, names only). Never throws.
 */
export function sealPacket(project: Project, o: PacketStart): string {
  try {
    const p = packetFor(project, o)
    if (!p) return o.prompt
    if (startPacketMode() !== 'on') { noteStartShadow(o.engine, partsOf(p)); return o.prompt }
    return withPacket(o.prompt, p)
  } catch {
    return o.prompt
  }
}

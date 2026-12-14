// The orchestrator's thread repair tools (thread_archive, thread_restore, thread_edit,
// thread_restart, thread_repair, and ORCH-29's gate_recheck and thread_fix_state) for each project's in-process `vibedeck` MCP server
// (orchestrator.ts). The rules and words live in threadRepairCore.ts, wired up by threadRepair.ts,
// which registers itself here; this file stays light so orchestrator.ts can import it without an
// import cycle (like threadTidyTool.ts). Bound to the calling project: its own threads only.

import { QUIET_STALL } from '../shared/bible/orchestration' // words: the Evani Bible
import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import { resumeOn } from './jobResumeMode'
import {
  JOB_RESUME_DESCRIPTION,
  JOB_RESUME_NAME,
  REPAIR_TOOL_NAMES,
  THREAD_ARCHIVE_DESCRIPTION,
  THREAD_PAUSE_DESCRIPTION,
  THREAD_RESUME_DESCRIPTION,
  THREAD_EDIT_DESCRIPTION,
  THREAD_REPAIR_DESCRIPTION,
  THREAD_RESTART_DESCRIPTION,
  THREAD_RESTORE_DESCRIPTION,
  type EditInput,
  type RestartKind
} from './threadRepairCore'
import { GATE_RECHECK_DESCRIPTION, THREAD_FIX_STATE_DESCRIPTION, UNSTICK_TOOL_NAMES } from './orchestratorUnstickCore'

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }
export type RepairAnswer = { text: string; isError: boolean }

export interface ThreadRepairDesk {
  archive(projectId: string, ids: string[], reason: string, ownerWords?: string): Promise<RepairAnswer>
  // ORCH-36: one thread paused or resumed (an owner's pause only with his own words, checked by Evani.App).
  pauseThread?(projectId: string, id: string, reason: string): Promise<RepairAnswer>
  resumeThread?(projectId: string, id: string, ownerWords?: string): Promise<RepairAnswer>
  restore(projectId: string, id: string): Promise<RepairAnswer>
  edit(projectId: string, id: string, input: EditInput): Promise<RepairAnswer>
  restart(projectId: string, id: string, kind: RestartKind, step?: number, o?: { fresh?: boolean; note?: string }): Promise<RepairAnswer>
  // Stage 5 S4 (jobs.resume on): job_resume.
  resume?(projectId: string, id: string, o: { fresh?: boolean; note?: string }): Promise<RepairAnswer>
  // ORCH-29: gate_recheck and thread_fix_state (orchestratorUnstick.ts, threadRepair.ts).
  recheck?(projectId: string, id: string, reason: string): Promise<RepairAnswer>
  fixState?(projectId: string, id: string, reason: string): Promise<RepairAnswer>
}

let desk: ThreadRepairDesk | null = null
export function setThreadRepairDesk(d: ThreadRepairDesk | null): void {
  desk = d
}
// thread_fix_state's own check, for Evani.App's own callers (a custom tab's replaced helper: customTabs.ts closeAgent).
export const fixThreadState = (projectId: string, id: string, reason: string): Promise<RepairAnswer> | null => desk?.fixState?.(projectId, id, reason) ?? null

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })
const unavailable = text('Thread repair is not available right now.', true)
const id = z.string().min(1).max(200).describe('A thread id from list_threads (any worker of the thread works)')

export const repairShapes = {
  archive: {
    ids: z.array(z.string().min(1).max(200)).min(1).max(50).describe('Thread ids from list_threads'),
    reason: z.string().min(3).max(200).describe('A short plain reason, logged on the thread, e.g. "Finished; report covers the work"'),
    owner_words: z.string().min(2).max(400).optional().describe("Only for a thread the owner paused: his own words asking for it, quoted exactly from his message in this project or his answer on a card (or that card's id). Evani.App checks them; an agent's words never count")
  },
  pause: { id, reason: z.string().min(3).max(200).describe('Why, in one plain line shown on the thread, e.g. "The owner asked to pause it" or "Load census: the PC is over budget"') },
  resume: { id, owner_words: z.string().min(2).max(400).optional().describe("Only for a thread the owner paused: his own words asking for it, quoted exactly from his message in this project or his answer on a card (or that card's id). Evani.App checks them; an agent's words never count") },
  restore: { id },
  edit: {
    id,
    title: z.string().min(1).max(200).optional().describe('A clearer title for the thread'),
    group_title: z.string().min(1).max(200).optional().describe('A clearer heading for the thread\'s whole group in the Threads tab: about four to six plain words in sentence case (e.g. "Faster, fail-safe app updates"). Works from any thread in the group; nothing moves. A shorter heading is accepted.'),
    steps: z
      .array(z.object({ step: z.number().int().min(1).max(50).describe('1-based plan step number'), state: z.enum(['done', 'skipped']) }))
      .max(50)
      .optional()
      .describe('Plan steps to tick off, when the work is shown done'),
    delivered: z
      .string()
      .min(8)
      .max(300)
      .optional()
      .describe('Record a confirmed delivery for a finished thread with its final report (delivery unconfirmed, partly delivered, waiting for other work, unfinished, or its delivery stage blocked): one plain sentence on how you checked its work is done, e.g. "Read its report and ran the tests: all pass"'),
    evidence: z
      .string()
      .min(8)
      .max(300)
      .optional()
      .describe('Needed to tick off a step marked blocked: one plain sentence on how you saw it done or not needed, e.g. "The file it waited for is in place and the build passes"'),
    cant_fix: z
      .string()
      .min(8)
      .max(300)
      .optional()
      .describe("On its own: you can't fix this thread. One plain reason. Rung 3 of the repair ladder (after thread_repair or thread_restart, then thread_restart fresh): Evani.App files an error report and stops the task's work, and the user gets one help card"),
    needs_user: z.boolean().optional().describe('With cant_fix: only the user can decide (a choice, a sign-in, a payment, an approval). The help card at once, without the ladder'),
    healthy: z
      .string()
      .min(8)
      .max(200)
      .optional()
      .describe('On its own: your check found this quiet running thread healthy (e.g. in a long test run or build). One plain sentence on how you checked, e.g. "Running its full test suite; output still coming". Its Stuck badge clears ' + QUIET_STALL + '; any new step clears it'),
    concept_approved: z
      .string()
      .min(8)
      .max(300)
      .optional()
      .describe("On its own: record that the owner already approved this thread's request's concept (its concept stage says \"not approved\"). One plain sentence on where, e.g. \"The owner's away answer on the concept card was Approve and build\". Give concept_card, the id of the answered card that approved it; without it, only the owner's safety guide saying not to ask about concepts counts. Concepts only: it never approves a publish or anything outward"),
    concept_card: z.string().min(1).max(200).optional().describe('With concept_approved: the id of the answered card in this project where the owner (or "I\'m away" for them) approved the concept'),
    move_out: z.string().min(8).max(300).optional().describe('On its own: move this task out of the request Evani.App filed it under, with one plain reason logged on the thread (e.g. "A Gemini review, not part of the tram-tracks fly-around work"). Every helper of the task then names the job it moves to: its request, token and QQloop. No review is passed or skipped'),
    move_to: z.string().min(1).max(200).optional().describe("With move_out: the job it belongs to, as run_worker's job names one (a J-number, a request id or a helper's thread id). Left out: a job of its own"),
    carried_on: z.string().min(1).max(200).optional().describe('On its own: the id of the thread that carries this one\'s work on (from list_threads), for a helper that handed over whose fresh worker Evani.App did not link. This thread then reads "Carried on by …" and raises no alarms, and restarts, messages and answers for it go to that thread')
  },
  restart: {
    id,
    fresh: z.boolean().optional().describe('Rung 2 of the repair ladder, after its own worker retried (rung 1): close the stuck worker and start a fresh worker of the same kind that carries the task on. Needs note'),
    note: z.string().min(12).max(600).optional().describe('With fresh: what failed and where to carry on from, in plain words. The fresh worker reads it first'),
    owner_card: z.string().min(1).max(200).optional().describe("The id of the owner's own answered card in this project that chose a model for this waiting task (e.g. he answered \"Switch to Opus\", or \"Keep waiting for Fable\"). Evani.App reads the card itself: its answer must name the model (or say to keep it). The task's own pick-up then carries on in the same thread on that model, now when it has room (never a copy), or stays on its model when he kept it. Your own words never count"),
    model: z.string().min(1).max(80).optional().describe('With owner_card: the model the owner chose (opus, sonnet, or the task\'s own model to keep it). Left out: the one his answer names')
  },
  repair: { id, step: z.number().int().min(1).max(50).optional().describe('Optional 1-based plan step to re-run (an open step; while it runs, a step it marked blocked). Default: the next open or blocked step') },
  // ORCH-29: a thread and a one-line reason, nothing else: no command, no state to set, no review or approval to give.
  recheck: { id, reason: z.string().min(3).max(200).describe('A short plain reason, logged on the thread, e.g. "Gate refuses on a one-off test run that has since passed"') },
  fixState: { id, reason: z.string().min(3).max(200).describe('A short plain reason, logged on the thread, e.g. "Stopped an hour ago but still shown as Working"') },
  jobResume: {
    id: z.string().min(1).max(200).describe('The task to pick back up: a thread id from list_threads (any helper of it), or its job and task number (J12·T2)'),
    fresh: z.boolean().optional().describe('Start a new helper of the same type for the same task, even if its own conversation could continue'),
    note: z.string().min(3).max(600).optional().describe('What to tell it, in plain words: what changed, where to carry on from')
  }
}

const answer = (r: RepairAnswer): ToolResult => text(r.text, r.isError)

// The Threads row's Nudge / Restart (threadCheckNow.ts): the very same desk call as thread_repair and
// thread_restart, with the same refusals.
export async function repairFromRow(projectId: string, id: string, kind: RestartKind): Promise<RepairAnswer> {
  return desk ? desk.restart(projectId, id, kind) : { text: 'Thread repair is not available right now.', isError: true }
}

export function threadRepairTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    tool(REPAIR_TOOL_NAMES.archive, THREAD_ARCHIVE_DESCRIPTION, repairShapes.archive, async (a) => (desk ? answer(await desk.archive(project.id, a.ids, a.reason, a.owner_words)) : unavailable)),
    tool(REPAIR_TOOL_NAMES.pause, THREAD_PAUSE_DESCRIPTION, repairShapes.pause, async (a) => (desk?.pauseThread ? answer(await desk.pauseThread(project.id, a.id, a.reason)) : unavailable)),
    tool(REPAIR_TOOL_NAMES.resume, THREAD_RESUME_DESCRIPTION, repairShapes.resume, async (a) => (desk?.resumeThread ? answer(await desk.resumeThread(project.id, a.id, a.owner_words)) : unavailable)),
    tool(REPAIR_TOOL_NAMES.restore, THREAD_RESTORE_DESCRIPTION, repairShapes.restore, async (a) => (desk ? answer(await desk.restore(project.id, a.id)) : unavailable)),
    tool(REPAIR_TOOL_NAMES.edit, THREAD_EDIT_DESCRIPTION, repairShapes.edit, async (a) =>
      desk
        ? answer(
            await desk.edit(project.id, a.id, {
              ...(a.title ? { title: a.title } : {}),
              ...(a.group_title ? { group_title: a.group_title } : {}),
              ...(a.steps ? { steps: a.steps } : {}),
              ...(a.delivered !== undefined ? { delivered: a.delivered } : {}),
              ...(a.evidence !== undefined ? { evidence: a.evidence } : {}),
              ...(a.cant_fix !== undefined ? { cant_fix: a.cant_fix } : {}),
              ...(a.needs_user ? { needs_user: true } : {}),
              ...(a.healthy !== undefined ? { healthy: a.healthy } : {}),
              ...(a.concept_approved !== undefined ? { concept_approved: a.concept_approved } : {}),
              ...(a.concept_card !== undefined ? { concept_card: a.concept_card } : {}),
              ...(a.carried_on !== undefined ? { carried_on: a.carried_on } : {}),
              ...(a.move_out !== undefined ? { move_out: a.move_out } : {}),
              ...(a.move_to !== undefined ? { move_to: a.move_to } : {})
            })
          )
        : unavailable
    ),
    tool(REPAIR_TOOL_NAMES.restart, THREAD_RESTART_DESCRIPTION, repairShapes.restart, async (a) => a.owner_card
      // The owner's own card choice of model for a waiting task (ownerModelSwitch.ts): checked against the card, then its one pick-up carries it.
      ? answer(await (await import('./ownerModelSwitch')).ownerModelSwitch(project.id, a.id, a.owner_card, a.model))
      : (desk ? answer(await desk.restart(project.id, a.id, 'restart', undefined, { ...(a.fresh ? { fresh: true } : {}), ...(a.note !== undefined ? { note: a.note } : {}) })) : unavailable)),
    tool(REPAIR_TOOL_NAMES.repair, THREAD_REPAIR_DESCRIPTION, repairShapes.repair, async (a) => (desk ? answer(await desk.restart(project.id, a.id, 'repair', a.step)) : unavailable)),
    tool(UNSTICK_TOOL_NAMES.recheck, GATE_RECHECK_DESCRIPTION, repairShapes.recheck, async (a) => (desk?.recheck ? answer(await desk.recheck(project.id, a.id, a.reason)) : unavailable)),
    tool(UNSTICK_TOOL_NAMES.fixState, THREAD_FIX_STATE_DESCRIPTION, repairShapes.fixState, async (a) => (desk?.fixState ? answer(await desk.fixState(project.id, a.id, a.reason)) : unavailable)),
    // Stage 5 S4: offered while jobs.resume is on (the tool list's `job_resume`, planned until then).
    ...(resumeOn()
      ? [tool(JOB_RESUME_NAME, JOB_RESUME_DESCRIPTION, repairShapes.jobResume, async (a) => (desk?.resume ? answer(await desk.resume(project.id, a.id, { ...(a.fresh ? { fresh: true } : {}), ...(a.note !== undefined ? { note: a.note } : {}) })) : unavailable))]
      : [])
  ]
}

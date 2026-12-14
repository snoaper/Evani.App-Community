// schedule_create: a helper makes one of Evani.App's own schedules (the owner's rule of 2026-11-03: see TOOL-23).
// Not a second scheduler: the call goes through EVANI AI's
// create_schedule rules (src/shared/tessSchedule.ts buildScheduleFromTess: the same repeats, times, checks and defaults)
// into the one scheduler and its schedules.json (scheduler.ts upsert), so it shows in the Schedules window and runs
// like any other schedule: its runs reach the orchestrator labelled with their maker (src/shared/schedule.ts
// scheduledMessage), and it keeps running after that helper has finished.
//
// Electron-free and SDK-free (zod only), so it runs in Node tests (tests/helperScheduleTool.test.mjs). scheduleTool.ts
// makes the SDK definition; scheduleControl.ts registers the handler (with the scheduler, the threads and the chat notice).
//
// Who called: a Claude Code session's PreToolUse hook names the agent for each tool-use id; an OpenAI helper's run id comes
// with its authenticated call (deviceMcpHttpCore.ts CODEX_RUN_META). Never the arguments. The orchestrator hands this
// step to a helper (ORCH-01): its own call is refused, as for the plan tools.

import { z } from 'zod'
import type { Schedule, ScheduleInput, ScheduleMaker } from '../shared/types'
import { buildScheduleFromTess, TESS_REPEATS } from '../shared/tessSchedule'
import { describeTrigger, formatWhen } from '../shared/schedule'

export const SCHEDULE_TOOL = 'schedule_create'
// On the no-card list (orchestrator.ts allowedVibedeckTools): like EVANI AI's own create_schedule it is reversible
// (the owner switches it off or deletes it in Schedules) and raises no extra card.
export const SCHEDULE_TOOL_FULL_NAMES: readonly string[] = [`mcp__vibedeck__${SCHEDULE_TOOL}`]

export const SCHEDULE_TOOL_DESCRIPTION =
  "Make one of Evani.App's own schedules for this project: at the time you set, Evani.App sends your prompt to this project's orchestrator chat " +
  '(with a note that you made it), and the orchestrator carries it out as a normal request, also after you have finished. ' +
  'Use it when the user asks for something to happen later or regularly (e.g. "every day at 08:15 check the tester feedback"); not for waiting on your own work. ' +
  'It is saved and shown in Schedules, where the user can change, pause or delete it; it waits for the project to be idle, runs once later if Evani.App ' +
  'was closed at the time, and tells the user when a run finishes. Times are local to this PC. Write the prompt as a complete, self-contained instruction ' +
  'for the orchestrator (it will not have your context). Use this instead of CronCreate (gone when your session ends), Windows Task Scheduler or cloud routines.'

export const scheduleToolShape = {
  prompt: z.string().describe('What to send to the orchestrator each time: a clear, self-contained instruction.'),
  repeat: z.enum(TESS_REPEATS).describe('How often: once, daily, weekdays (Mon-Fri), weekly (on days), or hours (every N hours).'),
  time: z.string().optional().describe('Local time, e.g. "09:00", "9am", "21:30". Needed except for hours.'),
  days: z.array(z.string()).optional().describe('For weekly: day names, e.g. ["monday", "thursday"].'),
  date: z.string().optional().describe('For once: YYYY-MM-DD, "today" or "tomorrow" (default: the next time that clock time comes round).'),
  every: z.number().optional().describe('For hours: every how many hours (1 to 168).'),
  name: z.string().optional().describe('A short name for the schedule (default: from the prompt).')
}

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }
const result = (text: string, isError = false): ToolResult => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) })

export interface ScheduleCaller {
  runId: string
  title: string
  engine?: ScheduleMaker['engine']
}

export interface ScheduleToolDeps {
  now(): number
  // The helper behind the call (its thread in Threads), or null: not a helper of this project (the orchestrator, or a
  // run Evani.App doesn't know).
  caller(projectId: string, runId: string | null): ScheduleCaller | null
  schedules(): Schedule[]
  // Saves it through the one scheduler (scheduler.ts upsert) and returns the saved schedule.
  create(input: ScheduleInput, madeBy: ScheduleMaker): Schedule | undefined
  notice?(projectId: string, text: string): void // one line in the project's chat
  refusal: string // the orchestrator's own call: hand it to a helper (ORCH-01)
}

const flat = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t
}

const same = (a: ScheduleInput, b: ScheduleInput) => a.projectId === b.projectId && a.prompt.trim() === b.prompt.trim() && JSON.stringify(a.trigger) === JSON.stringify(b.trigger)

export function createScheduleToolHandler(d: ScheduleToolDeps) {
  return function handle(projectId: string, runId: string | null, args: unknown): ToolResult {
    if (!runId || runId === 'orchestrator') return result(d.refusal, true)
    const who = d.caller(projectId, runId)
    if (!who) return result('Only a helper working in this project can make a schedule here, and Evani.App could not find your thread. Say in your report what should be scheduled, so the orchestrator can hand it on.', true)
    const now = d.now()
    const input = buildScheduleFromTess((args ?? {}) as Record<string, unknown>, projectId, now)
    if ('error' in input) return result(`Not saved: ${input.error}`, true)
    // The same prompt at the same times in this project already (a retried call): that one, not a second copy.
    const twin = d.schedules().find((s) => same(s, input))
    if (twin) return result(`Already scheduled as “${twin.name}” (id ${twin.id}, ${twin.enabled ? 'on' : 'paused'}): ${describeTrigger(twin.trigger)}${twin.nextRunAt ? `, next ${formatWhen(twin.nextRunAt, now)}` : ''}. Nothing new was saved.`)
    const madeBy: ScheduleMaker = { kind: 'helper', runId: who.runId, thread: flat(who.title, 200), ...(who.engine ? { engine: who.engine } : {}) }
    const saved = d.create(input, madeBy)
    if (!saved) return result('Not saved: Evani.App could not save the schedule. Try once more; if it fails again, say so in your report.', true)
    const when = `${describeTrigger(saved.trigger)}${saved.nextRunAt ? `, next ${formatWhen(saved.nextRunAt, now)}` : ''}`
    d.notice?.(projectId, `⏰ A helper (“${flat(who.title, 80)}”) made a schedule: “${saved.name}”, ${when}. It is in Schedules, where you can change, pause or delete it.`)
    return result(
      `Saved: “${saved.name}” (id ${saved.id}), ${when}. It is shown in Evani.App's Schedules; each run sends the prompt to this project's orchestrator chat ` +
        'with a note that you made it, and it keeps running after you finish. Tell the user it is set up, and when it first runs.'
    )
  }
}

export type ScheduleToolHandler = ReturnType<typeof createScheduleToolHandler>

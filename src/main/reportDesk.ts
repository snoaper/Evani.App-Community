// Stage 6 T10, wired to the running app: submit_report's handler (the rules: reportDeskCore.ts and src/shared/reportForm.ts;
// the definition: submitReportTool.ts), and the shadow's notes. Imported once at start-up (index.ts), like planControl.ts.
//
// Who called: a Claude Code session's PreToolUse hook names the agent for each tool-use id (as for the plan tools); an
// OpenAI helper's run id comes with its authenticated call (deviceMcpHttpCore.ts CODEX_RUN_META). Never the arguments.

import type { AgentRun } from '../shared/types'
import { proseParts, type FormReport } from '../shared/reportForm'
import { noteReportsDifference } from '../shared/toolsShadow'
import { getActivity, onHookEvent, updateExternalRun } from './activity'
import { jobRecordsLater, jobRecordsOf, recordJobEvent } from './jobShadow'
import { createCallerMap } from './planCore'
import { createReportDesk } from './reportDeskCore'
import { reportsMode } from './reportsMode'
import { setSubmitReportHandler, SUBMIT_REPORT_TOOL_FULL_NAMES } from './submitReportTool'

const callers = createCallerMap(200, SUBMIT_REPORT_TOOL_FULL_NAMES, true)
onHookEvent((project, event, _a, input) => {
  if (event === 'PreToolUse') callers.note(project.id, input)
})

const clip = (s: unknown, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t
}

// The job record: report.arrived on the task its agent is on (by id), at once.
function recordArrived(projectId: string, run: AgentRun, report: FormReport): boolean {
  // The project's jobs not read in yet (start-up): recorded once they are, never loading them here.
  if (jobRecordsLater(projectId, () => { recordArrived(projectId, run, report) })) return true
  for (const j of jobRecordsOf(projectId) ?? []) {
    const t = j.tasks.find((x) => x.agents.some((a) => a.id === run.id))
    if (!t) continue
    return recordJobEvent(projectId, { kind: 'report.arrived', at: report.at, by: `helper:${run.worker || 'helper'}`, jobId: j.id, taskId: t.id, text: `Its report arrived: “${clip(report.form.whats_different || report.form.what_changed, 160)}”`, data: { agentId: run.id, text: clip(report.text, 2000), form: true } })
  }
  return false
}

const desk = createReportDesk({
  mode: () => reportsMode(),
  now: () => Date.now(),
  run: (projectId, runId) => getActivity(projectId).runs.find((r) => r.id === runId),
  save: (projectId, runId, report) => updateExternalRun(projectId, runId, { formReport: report }),
  record: (projectId, run, report) => recordArrived(projectId, run, report)
})

const CODEX_RUN = 'evani/codexRun'
function callerOf(projectId: string, args: unknown, extra: unknown): string | null {
  const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta
  if (typeof meta?.[CODEX_RUN] === 'string') return meta[CODEX_RUN] as string
  const id = meta?.['claudecode/toolUseId']
  if (typeof id !== 'string') return null
  const who = callers.who(projectId, id, args)
  return who
}

setSubmitReportHandler((projectId, args, extra) => desk.submit(projectId, callerOf(projectId, args, extra), args))

// ---- The shadow (tools.reports shadow): what the form would have carried, for a report today's path read or sent back ----

/** The engine of a helper's run, as the shadow names it. */
export function runEngine(run: Pick<AgentRun, 'codexModel' | 'modelProvider'>): string {
  return run.codexModel ? 'codex' : run.modelProvider ? (run.modelProvider.managedCloud ? 'cloud' : 'local') : 'claude'
}

/** A fixed label for the form a prose report would have been: its parts counted, never its words. */
export function formLabel(text: string): string {
  const p = proseParts(text)
  return `form: ${p.lines} line${p.lines === 1 ? '' : 's'}, ${p.files} file${p.files === 1 ? '' : 's'}, ${p.acceptance} criteri${p.acceptance === 1 ? 'on' : 'a'}${p.decision ? ', decision' : ''}${p.checks ? ', checks' : ''}`
}

/**
 * Today's path read a helper's report as prose (`read`), or is sending it back to restate a part (`restate`): with the
 * switch in the shadow, one line in logs/tools-shadow.jsonl with what the form would have carried. Never throws.
 */
export function noteReportShadow(run: Pick<AgentRun, 'codexModel' | 'modelProvider'>, what: 'read' | 'restate', today: string, text: string): void {
  try {
    if (reportsMode() !== 'shadow') return
    noteReportsDifference({ at: new Date().toISOString(), kind: 'reports', engine: runEngine(run), what, today, form: formLabel(text) })
  } catch {
    // The shadow never gets in the way of a report.
  }
}

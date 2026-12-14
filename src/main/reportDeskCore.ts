// Stage 6 T10, the report desk (docs/refactor/stage6-tools.md 3.4 and T10): what submit_report does, on every engine.
// The caller comes from the transport (the PreToolUse hook's agent for a Claude Code session, the OpenAI run's token),
// never from the arguments (TOOLS-032). The form is read leniently (src/shared/reportForm.ts), saved on the helper's run
// the moment it arrives and recorded on its task in the job record (report.arrived) before any check runs (DELIVERY-106);
// the answer gives the helper the rendered report to end its turn with, so the orchestrator reads the same report on
// every engine. A report is never sent back for its shape: only a form with nothing in what_changed is refused, with
// what to add.
//
// Electron-free: the switch, the runs and the job record are passed in (tests/submitReport.test.mjs).

import type { AgentRun } from '../shared/types'
import type { FlagMode } from '../shared/featureFlags'
import { readReportForm, renderReport, type FormReport } from '../shared/reportForm'
import type { ToolResult } from './planCore'

export interface ReportDeskDeps {
  mode(): FlagMode
  now(): number
  run(projectId: string, runId: string): AgentRun | undefined
  save(projectId: string, runId: string, report: FormReport): void
  // The job record: report.arrived on the task its agent is on. False when the record isn't running or has no such task.
  record(projectId: string, run: AgentRun, report: FormReport): boolean
}

export const REPORT_NOT_ON =
  'submit_report isn’t switched on here yet. Write your report as your final message instead (the three plain lines, what changed, how you checked it, every file).'
export const REPORT_FOR_HELPERS =
  'submit_report is a helper’s report form. As the orchestrator, tell the owner what was done in your own reply.'
export const REPORT_UNKNOWN_CALLER =
  'Evani.App couldn’t tell which task this report belongs to, so it wasn’t saved. Write your report as your final message instead: it is read and passed on as today.'

const said = (text: string, isError = false): ToolResult => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) })

/** The answer a helper gets once its form is saved: end the turn with the rendered report (the orchestrator's copy). */
export const recordedAnswer = (text: string, onTask: boolean): string =>
  `Your report is recorded${onTask ? ' on your task' : ''}: Evani.App shows it now and passes it on. Now end your turn with exactly this report as your final message, nothing else:\n\n${text}`

export function createReportDesk(d: ReportDeskDeps) {
  return {
    /** `caller`: the agent behind the call ('orchestrator' for the orchestrator), or null when it can't be told. */
    submit(projectId: string, caller: string | null, args: unknown): ToolResult {
      if (d.mode() !== 'on') return said(REPORT_NOT_ON, true)
      if (caller === 'orchestrator') return said(REPORT_FOR_HELPERS, true)
      const run = caller ? d.run(projectId, caller) : undefined
      if (!run) return said(REPORT_UNKNOWN_CALLER, true)
      const read = readReportForm(args)
      if (!read.ok) return said(read.why, true)
      const report: FormReport = { at: d.now(), form: read.form, text: renderReport(read.form) }
      d.save(projectId, run.id, report)
      let onTask = false
      try {
        onTask = d.record(projectId, { ...run, formReport: report }, report)
      } catch {
        // The job record is never worth a lost report: it is saved on the run above.
      }
      return said(recordedAnswer(report.text, onTask))
    }
  }
}

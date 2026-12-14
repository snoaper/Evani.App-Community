// A finished worker's report, as its orchestrator gets it when the worker ran in a session
// of its own (another Claude account, or a Codex agent on an OpenAI account:
// src/main/workerAccount.ts). Framed like Claude Code's own <task-notification>: the
// task id, its status and the whole final report (cut at REPORT_LIMIT with a pointer to the
// saved full text), with a plain line saying it is a worker's report, not the user's words.
//
// The chat reads it back (parseWorkerReport) to show it as that worker's report, never as
// a bare one-line message from you: "Send to …" (handoff) and the context a new engine gets
// skip it or name it as a worker report. Pure; tests/workerReportFrame.test.mjs.

export type WorkerReportStatus = 'completed' | 'failed' | 'stopped' | 'empty'

// The most of a report the orchestrator gets in the message itself; the rest is in the saved file.
export const REPORT_LIMIT = 24_000

export interface WorkerReportInput {
  runId: string
  worker: string
  task: string
  accountLabel: string
  report: string
  failed?: string
  stopped?: boolean
  // Where the full report was saved, when it is longer than REPORT_LIMIT.
  fullReportPath?: string | null
  // The tool that started it, named in the closing line.
  tool?: string
}

export interface ParsedWorkerReport {
  runId: string
  worker: string
  account: string
  task: string
  status: WorkerReportStatus
  result: string
}

const OPEN = '<worker-report '
const attr = (s: string) => s.replace(/["\n\r<>]/g, ' ').trim()

export function workerReportStatus(o: Pick<WorkerReportInput, 'report' | 'failed' | 'stopped'>): WorkerReportStatus {
  if (o.stopped) return 'stopped'
  if (o.failed) return 'failed'
  return o.report.trim() ? 'completed' : 'empty'
}

function whereToLook(o: WorkerReportInput): string {
  return `Look at its thread "${attr(o.task)}" in the Threads tab (get_thread with id ${attr(o.runId)}) to see what it did and whether its work is finished.`
}

// The report as the orchestrator reads it: the whole of it up to REPORT_LIMIT, then where the rest is.
export function workerReportBody(o: WorkerReportInput): string {
  const report = o.report.trim()
  // Stopped: whatever it last said isn't its report (as before this frame).
  if (o.stopped) return `It was stopped before it wrote a report. ${whereToLook(o)}`
  if (!report) {
    if (o.failed) return `Its final message was empty. It stopped without a report: ${o.failed}. ${whereToLook(o)}`
    return `Its final message was empty: it ended without a report. ${whereToLook(o)}`
  }
  if (report.length <= REPORT_LIMIT) return report
  const pointer = o.fullReportPath
    ? `The full report is saved at ${o.fullReportPath}; read that file for the rest.`
    : `The rest is in its thread "${attr(o.task)}" in the Threads tab.`
  return `${report.slice(0, REPORT_LIMIT).trimEnd()}\n\n[Report cut: it is ${report.length.toLocaleString('en-GB')} characters and only the first ${REPORT_LIMIT.toLocaleString('en-GB')} are here. ${pointer}]`
}

export function formatWorkerReport(o: WorkerReportInput): string {
  const status = workerReportStatus(o)
  const ended = status === 'completed' ? 'finished' : status === 'empty' ? 'finished without a report' : status === 'stopped' ? 'was stopped' : 'failed'
  const tool = o.tool ? ` with ${o.tool}` : ''
  return [
    `${OPEN}run_id="${attr(o.runId)}" worker="${attr(o.worker)}" account="${attr(o.accountLabel)}" task="${attr(o.task).slice(0, 200)}">`,
    `<task-id>${attr(o.runId)}</task-id>`,
    `<status>${status}</status>`,
    `<summary>Worker "${attr(o.task).slice(0, 200)}" (${attr(o.worker)} on ${attr(o.accountLabel)}) ${ended}${o.failed && !o.stopped ? `: ${attr(o.failed).slice(0, 300)}` : ''}</summary>`,
    ...(o.fullReportPath && o.report.trim().length > REPORT_LIMIT ? [`<output-file>${o.fullReportPath}</output-file>`] : []),
    '<result>',
    workerReportBody(o),
    '</result>',
    '</worker-report>',
    `This is an automated worker report from Evani.App, not a message from the user: the final report of the worker you started${tool}. It ran in a session of its own on ${attr(o.accountLabel)}. ` +
      'Handle it as you would any worker’s report (never offer to send it to another project as the user’s message). To continue its work, start a fresh worker with a carry-on brief; SendMessage can’t reach it.'
  ].join('\n')
}

const unattr = (s: string) => s.trim()

// Read a worker report back (the chat, its saved history, the context for another engine).
// Older reports (before the <result> frame) still parse: their body is everything inside.
export function parseWorkerReport(text: string): ParsedWorkerReport | null {
  const start = text.indexOf(OPEN)
  if (start < 0 || text.slice(0, start).trim()) return null
  const head = /^<worker-report run_id="([^"]*)" worker="([^"]*)" account="([^"]*)" task="([^"]*)">/.exec(text.slice(start))
  if (!head) return null
  const rest = text.slice(start + head[0].length)
  const close = rest.lastIndexOf('</worker-report>')
  const inner = close >= 0 ? rest.slice(0, close) : rest
  // The report itself may quote tags: its frame is the first <result> to the last </result>.
  const open = inner.indexOf('<result>')
  const end = inner.lastIndexOf('</result>')
  const status = /<status>(completed|failed|stopped|empty)<\/status>/.exec(open >= 0 ? inner.slice(0, open) : inner)?.[1] as WorkerReportStatus | undefined
  const result = (open >= 0 && end > open ? inner.slice(open + '<result>'.length, end) : inner).trim()
  return { runId: unattr(head[1]), worker: unattr(head[2]), account: unattr(head[3]), task: unattr(head[4]), status: status ?? (result ? 'completed' : 'empty'), result }
}

// How a worker report reads as one line of context (e.g. for another engine): never as the user's.
export function workerReportContext(r: ParsedWorkerReport, max = 1600): string {
  const body = r.result.length > max ? `${r.result.slice(0, max)}…` : r.result
  return `[worker report, not from the user] ${r.worker} on ${r.account}, "${r.task}" (${r.status}): ${body}`
}

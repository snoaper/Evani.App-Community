// The computer queue's admission log (2026-10-31): one line per decision about a job, so "does the queue hold back under
// load?" can be answered from facts. File: <userData>/logs/computer-queue.log (wired in computerQueue.ts), the last
// MAX_LINES lines. Electron-free (tests/computerQueueLog.test.mjs).
//
// Line: `2026-10-31T09:15:02Z  decision  <project> | <thread> | <kind> | cpu 86% | waiting: PC busy, CPU 86% | <command>`
//   events: decision (admitted / waiting / left the line), start (when it finally started, after how long it waited),
//   end (why its slot came back, how long it ran, its exit code when known).

import fs from 'node:fs'
import path from 'node:path'

export const MAX_LINES = 500
export const LOG_FILE_NAME = 'computer-queue.log'

export interface AuditRecord {
  at: number
  ev: 'decision' | 'start' | 'end'
  project: string
  thread: string
  kind: string
  command: string
  cpu: number | null // the PC's CPU % at that moment; null: not known
  /** decision: `admitted`, `admitted (always one running)`, `waiting: <why>`, `left the line: <why>`. start: `started`. end: `ended: <why>`. */
  note: string
  waitedMs?: number // start: how long it waited
  ranMs?: number // end: how long it ran
  exitCode?: number | null // end: its exit code when known
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const flat = (s: string) => s.replace(/\s+/g, ' ').trim()
const secs = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 6_000) / 10}m` : `${Math.round(ms / 100) / 10}s`)

export function formatAuditLine(r: AuditRecord): string {
  const parts = [
    clip(flat(r.project) || '-', 30),
    clip(flat(r.thread) || '-', 50),
    r.kind,
    r.cpu === null ? 'cpu ?' : `cpu ${Math.round(r.cpu)}%`,
    r.note,
    ...(r.waitedMs !== undefined ? [`waited ${secs(r.waitedMs)}`] : []),
    ...(r.ranMs !== undefined ? [`ran ${secs(r.ranMs)}`] : []),
    ...(r.ev === 'end' ? [`exit ${r.exitCode === undefined || r.exitCode === null ? '?' : r.exitCode}`] : []),
    clip(flat(r.command), 80)
  ]
  return `${new Date(r.at).toISOString().replace(/\.\d+Z$/, 'Z')}  ${r.ev.padEnd(8)}  ${parts.join(' | ')}`
}

/** An append-only file kept to its last `max` lines (trimmed now and then, not on every line). */
export function createQueueLog(file: string, max = MAX_LINES) {
  let lines = -1 // unknown until the first append
  const count = (): number => {
    try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length } catch { return 0 }
  }
  return {
    file,
    append(line: string): void {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        if (lines < 0) lines = count()
        fs.appendFileSync(file, `${line.replace(/[\r\n]+/g, ' ')}\n`)
        lines++
        // Trim once it is 20% over, so the file isn't rewritten for every line.
        if (lines > max + Math.ceil(max / 5)) {
          const keep = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-max)
          const tmp = `${file}.${process.pid}.tmp`
          fs.writeFileSync(tmp, `${keep.join('\n')}\n`)
          fs.renameSync(tmp, file)
          lines = keep.length
        }
      } catch { /* a log never breaks the queue */ }
    },
    /** The last `n` lines, oldest first. */
    tail(n = max): string[] {
      try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-n) } catch { return [] }
    }
  }
}

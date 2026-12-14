// Your marks on finished threads ("Verified", "Resolved"), as saved in thread-marks.json in
// Evani.App's data folder (store.ts): project id -> agent id -> { mark, at }. Read back at start-up,
// so a mark (the Threads row's Mark verified or Resolved) survives a restart.
// Plain logic, no Electron (tests/threadRowModel.test.mjs).

import type { ThreadMark } from '../shared/types'

export type ThreadMarksFile = Record<string, Record<string, { mark: ThreadMark; at: number }>>

const MARKS: readonly string[] = ['verified', 'resolved']

// The saved file's text, read back: anything unreadable or unknown is dropped, never thrown.
export function parseThreadMarks(text: string | null | undefined): ThreadMarksFile {
  let raw: unknown
  try {
    raw = JSON.parse(String(text ?? ''))
  } catch {
    return {}
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: ThreadMarksFile = {}
  for (const [project, entries] of Object.entries(raw as Record<string, unknown>)) {
    if (!entries || typeof entries !== 'object') continue
    for (const [agent, e] of Object.entries(entries as Record<string, any>)) {
      if (!e || !MARKS.includes(e.mark)) continue
      ;(out[project] ??= {})[agent] = { mark: e.mark, at: Number(e.at) || 0 }
    }
  }
  return out
}

// Set (or with null, clear) one thread's mark, in place; returns the same object.
export function withThreadMark(all: ThreadMarksFile, projectId: string, agentId: string, mark: ThreadMark | null, now: number): ThreadMarksFile {
  const entries = all[projectId] ?? {}
  if (mark) entries[agentId] = { mark, at: now }
  else delete entries[agentId]
  if (Object.keys(entries).length) all[projectId] = entries
  else delete all[projectId]
  return all
}

// One project's marks: agent id -> mark.
export function marksOf(all: ThreadMarksFile, projectId: string): Record<string, ThreadMark> {
  return Object.fromEntries(Object.entries(all[projectId] ?? {}).map(([id, e]) => [id, e.mark]))
}

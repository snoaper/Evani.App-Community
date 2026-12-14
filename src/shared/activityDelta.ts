// A project's activity reaches the window as what changed, not whole (src/main/activity.ts, the
// preload's onActivity). The whole record (every thread kept, up to RUNS_KEPT, with the job record's
// views) is about 2 MB on a busy project, and it went out up to four times a second per project: the
// window's thread then spent its time reading megabytes of script, and the pointer felt heavy over it
// (the 1 Nov "mouse feels sluggish over Evani" report). Now the window gets the threads that changed,
// the order of all of them, and the other parts that changed; the preload puts the whole record back
// together, reusing the unchanged threads, so every view still gets the same full record.
//
// Electron-free: the engine side (ActivityDiffer) and the window side (applyActivityDelta) are both here.

import type { AgentRun, ProjectActivity } from './types'

export interface ActivityDelta {
  seq: number // this update's number for the project
  prev: number // the update it builds on; the window asks again for the whole record when it has another
  ids: string[] // every thread's id, in order
  runs: AgentRun[] // the threads that are new or changed
  keys: string[] // every other part the record has (so a part that's gone is dropped)
  set: Record<string, unknown> // the other parts that are new or changed
}

export type ActivitySend = { kind: 'full'; seq: number; activity: ProjectActivity } | { kind: 'delta'; delta: ActivityDelta }

const text = (v: unknown): string => {
  try {
    return JSON.stringify(v) ?? 'undefined'
  } catch {
    return String(Math.random()) // can't be compared: always sent
  }
}

interface Sent {
  seq: number
  runs: Map<string, string>
  parts: Map<string, string>
}

export class ActivityDiffer {
  private sent = new Map<string, Sent>()
  private next = 1

  // The window lost track (it reloaded, or an update didn't fit its copy): the next send is whole.
  reset(projectId: string): void {
    this.sent.delete(projectId)
  }

  forget(): void {
    this.sent.clear()
  }

  diff(projectId: string, activity: ProjectActivity): ActivitySend {
    const seq = this.next++
    const runs = new Map<string, string>()
    const changedRuns: AgentRun[] = []
    const before = this.sent.get(projectId)
    const ids: string[] = []
    let unique = true
    for (const r of activity.runs ?? []) {
      const t = text(r)
      if (runs.has(r.id)) unique = false
      runs.set(r.id, t)
      ids.push(r.id)
      if (before?.runs.get(r.id) !== t) changedRuns.push(r)
    }
    const parts = new Map<string, string>()
    const set: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(activity)) {
      if (k === 'runs' || v === undefined) continue
      const t = text(v)
      parts.set(k, t)
      if (before?.parts.get(k) !== t) set[k] = v
    }
    this.sent.set(projectId, { seq, runs, parts })
    // Whole: the first time, when thread ids repeat (they'd be ambiguous), or when most of it changed anyway.
    if (!before || !unique || changedRuns.length * 2 > Math.max(ids.length, 1)) return { kind: 'full', seq, activity }
    return { kind: 'delta', delta: { seq, prev: before.seq, ids, runs: changedRuns, keys: [...parts.keys()], set } }
  }
}

// The window's side: the whole record again, from the one it had and what changed. Unchanged threads
// and parts keep their identity (views that compare by reference skip them). null: it doesn't fit.
export function applyActivityDelta(base: ProjectActivity, d: ActivityDelta): ProjectActivity | null {
  const old = new Map<string, AgentRun>()
  for (const r of base.runs ?? []) old.set(r.id, r)
  const fresh = new Map<string, AgentRun>()
  for (const r of d.runs) fresh.set(r.id, r)
  const runs: AgentRun[] = []
  for (const id of d.ids) {
    const r = fresh.get(id) ?? old.get(id)
    if (!r) return null
    runs.push(r)
  }
  const out: Record<string, unknown> = { runs }
  const prev = base as unknown as Record<string, unknown>
  for (const k of d.keys) out[k] = k in d.set ? d.set[k] : prev[k]
  return out as unknown as ProjectActivity
}

// How the whole record now goes out, for the size check (tests/activityDelta.test.mjs).
export const deltaBytes = (s: ActivitySend): number => text(s.kind === 'full' ? s.activity : s.delta).length

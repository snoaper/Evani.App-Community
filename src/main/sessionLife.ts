// The live signs of each worker running in a session of its own (sessionLifeCore.ts), for the stall
// watch's zero-token look (threadStallCore.ts, wired in workerResume.ts) and the row's Check now.
// A leaf module: workerAccount.ts registers each session; nothing here starts or stops anything by
// itself, it only reads, and runs a session's own remedy when the stall watch asks for it.

import { idleWhat, lifeSign, REMEDY_TRIES, type LifeSign, type SessionLife, type BgProbe, type WaitedTask } from './sessionLifeCore'

export interface LiveSession {
  life: SessionLife
  probe?: BgProbe
  // What its turn ended waiting for (workerWaitCore.ts WorkerWait), empty when it isn't waiting.
  waitingOn?: () => WaitedTask[]
  // The session's own fix for what the look found: true when it was applied.
  remedy?: (sign: LifeSign) => Promise<boolean>
}

const sessions = new Map<string, LiveSession & { tries: Map<string, number> }>()
// The troubles a session's own remedy fixes at the source (workerAccount.ts remedy).
export const REMEDY_KINDS: ReadonlySet<string> = new Set(['hung', 'silent', 'overdue', 'lost-review'])

export function registerLife(runId: string, s: LiveSession): void {
  sessions.set(runId, { ...s, tries: new Map() })
}

export function unregisterLife(runId: string): void {
  sessions.delete(runId)
}

// One look now (no model call). null: no session of its own is known here.
export function lifeOf(runId: string, now = Date.now(), alive?: boolean): LifeSign | null {
  const s = sessions.get(runId)
  if (!s) return null
  const waitingOn = (s.waitingOn?.() ?? []).map((t) => {
    const state = s.probe?.state(t.id) ?? ('unknown' as const)
    return { ...t, state, ...(state === 'frozen' ? { idle: idleWhat(s.probe?.last(t.id)) } : {}) }
  })
  return lifeSign({ now, ...(alive === undefined ? {} : { alive }), life: s.life, waitingOn })
}

// Its live signs as they are now, for thread_repair's hung look (hungHelperCore.ts judgeHung). null: no session here.
export function progressOf(runId: string): { lastProgressAt: number; inTurn: boolean; openSteps: ReturnType<SessionLife['openSteps']> } | null {
  const s = sessions.get(runId)
  if (!s) return null
  return { lastProgressAt: s.life.streamAt, inTurn: s.life.inTurn, openSteps: s.life.openSteps() }
}

// A step of a worker the hooks don't hear (a Codex worker's, from its event stream): the stall watch
// (workerResume.ts sets the sink) counts it like a hook step.
let stallSink: ((projectId: string, runId: string, e: 'start' | 'post') => void) | null = null
export function setStallSink(fn: typeof stallSink): void {
  stallSink = fn
}
export function noteStallStep(projectId: string, runId: string, e: 'start' | 'post'): void {
  stallSink?.(projectId, runId, e)
}

// Its remedy for this kind of trouble, at most REMEDY_TRIES times per job. false: none left (or it
// couldn't be applied), so the stall watch's help request takes over.
// `asked`: the orchestrator asked for it by hand (thread_repair / thread_restart on a lost review call): not counted.
export async function remedyFor(runId: string, sign: LifeSign, asked = false): Promise<boolean> {
  const s = sessions.get(runId)
  // 'overdue' too (2026-10-31): the far-overdue stop was added to the look and the session's remedy, but this filter
  // still let only hung and silent through, so an overdue command was never stopped and its helper never told.
  if (!s?.remedy || !REMEDY_KINDS.has(sign.kind)) return false
  const used = s.tries.get(sign.kind) ?? 0
  if (asked) {
    try {
      return await s.remedy(sign)
    } catch {
      return false
    }
  }
  if (used >= REMEDY_TRIES) return false
  s.tries.set(sign.kind, used + 1)
  try {
    return await s.remedy(sign)
  } catch {
    return false
  }
}

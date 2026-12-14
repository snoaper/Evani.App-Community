// A thread that only waits for other work (another running or unfinished thread or worker):
// the Threads tab files it under "Waiting", not "Needs help", and nothing asks you about it.
// Event-driven and zero-token: no model calls, no timers here (pure, no Electron).
//
// Two ways a thread starts waiting (AgentRun.waitingFor, optional: older threads have none):
//   step         its worker marked a plan step blocked and named the work it waits for
//                (plan_update's waiting_for, or a confident match of its reason or report
//                against an unfinished thread's title: matchWaitTarget)
//   active-task  it ended while another task was the active one, so its automatic recovery
//                was held (workerResume.ts recoveryHold): it waits for that task's threads
// It counts as waiting only while at least one thread it waits on is unfinished. When they
// finish, the resume runner (src/main/workerEndCore.ts waitsChanged) lifts the wait and the
// thread carries on through the normal recovery. A thread waiting on one that got stuck stays
// waiting: only the stuck one goes to Needs help (one problem, asked about once).
// Tests: tests/dependencyWait.test.mjs.

import type { AgentRun } from './types'
import type { WaitFor } from './jobCore'
import { groupThreads } from './threadChain'
import { hasGivenUp, stillGoing, unfinishedPlan } from './workerEnd'
import { isTabHelper, realFailureEnd } from './tabHelper'
import { heldWait, waitLine as recordedWaitLine } from './jobWaits'

export interface WaitingFor {
  by: 'step' | 'active-task'
  ids: string[] // the threads (any of their workers' ids) it waits on
  job?: string // active-task: the task (workerModelJob) that was active
  since: number
  why?: string // step: the worker's own words
}

// The hold recoveryHold (src/main/workerResume.ts) gives when another task is the active one.
export const ACTIVE_TASK_HOLD = 'A different task is active. Resume this saved task explicitly when ready.'

// It carries on in its own saved conversation: a Claude helper in a session of its own with a saved checkpoint
// (workerResume.ts send resumes it there with resumeClaudeHelper, on whichever account of the Claude bundle has room).
// Its pick-up never goes through the orchestrator's chat, so it never touches that chat's active task.
export const continuesOwnConversation = (run: Pick<AgentRun, 'workerSessionId' | 'claudeCheckpoint' | 'modelProvider' | 'codexThreadId'>): boolean =>
  !!run.workerSessionId && !!run.claudeCheckpoint && !run.modelProvider && !run.codexThreadId

// Does "a different task is active" hold this automatic pick-up (`userJob`: the task the owner chose, workerModelJobs.ts
// userJobOf)? Only where the pick-up could be misfiled: one sent through the orchestrator's chat is filed under that
// chat's active task (workerModelJobs.ts enterWorkerModelJob), so with another task active its work could land under
// the wrong task. A helper that carries on in its own conversation keeps its own job and request (its start packet and
// binding go with it), so whatever task the owner or the orchestrator works on now never holds it (2026-10-30: a usage
// stop at a safe point was held "A different task is active" and pinged as needing help while another account had room).
export function activeTaskHolds(run: Pick<AgentRun, 'workerModelJob' | 'workerSessionId' | 'claudeCheckpoint' | 'modelProvider' | 'codexThreadId'>, userJob: string | undefined): boolean {
  if (continuesOwnConversation(run)) return false
  return !run.workerModelJob || userJob !== run.workerModelJob
}

export interface WaitInfo {
  on: AgentRun[] // the unfinished threads (their latest workers) it waits on
  titles: string[] // their titles, in plain words
  // Stage 5 S1 (jobs.waits on): a recorded wait that isn't for you (usage, the update, a review, the internet …, or
  // other work): the thread sits under Waiting with "Waiting for <what>" like any other wait (src/shared/jobWaits.ts).
  wait?: WaitFor
}

const clip = (s: unknown, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}
export const waitTitle = (run: Pick<AgentRun, 'task'>): string => clip(run.task, 80) || 'another thread'

// The one line a waiting thread's row shows.
export function waitLine(info: (Pick<WaitInfo, 'titles'> & Partial<Pick<WaitInfo, 'wait'>>) | null | undefined): string {
  if (info?.wait) return recordedWaitLine(info.wait)
  const titles = info?.titles ?? []
  if (!titles.length) return 'Waiting for other work to finish'
  return `Waiting for: ${titles[0]}${titles.length > 1 ? ` and ${titles.length - 1} more` : ''}`
}

// Is this thread (its latest worker) still unfinished, so something waiting on it keeps waiting?
// Running, paused, being picked back up, waiting itself, given up (stuck), or ended with open
// plan steps and no end record. Archived, resolved and stopped-on-purpose threads are finished.
export function unfinishedHead(r: AgentRun): boolean {
  if (r.archived || r.resolved || r.end?.kind === 'stopped') return false
  if (!r.endedAt || r.paused) return true
  // A tab's helper between rounds waits for nothing of anyone's (tabHelper.ts).
  if (isTabHelper(r) && !realFailureEnd(r)) return false
  if (stillGoing(r) || hasGivenUp(r)) return true
  return !r.end && !r.finishedElsewhere && unfinishedPlan(r.plan).length > 0
}

const hasBlockedStep = (r: AgentRun) => !!r.plan?.milestones?.some((m) => m.state === 'blocked')

// Its own wait still holds it (before looking at what it waits on).
function holds(r: AgentRun): boolean {
  const w = r.waitingFor
  if (!w || r.archived || r.paused || r.resolved) return false
  if (r.end?.kind === 'stopped' || hasGivenUp(r)) return false
  if (r.end?.kind === 'failed' && r.end.phase === 'waiting') return true
  // Running: only a step wait, while the step is still blocked.
  return !r.endedAt && !r.end && w.by === 'step' && hasBlockedStep(r)
}

export interface WaitIndex {
  // null: not waiting (no wait, nothing unfinished to wait on, or a loop of waits).
  waitOf(run: AgentRun): WaitInfo | null
  // The unfinished threads its wait names, loops or not (the runner lifts a wait only when none are left).
  targetsOf(run: AgentRun): AgentRun[]
}

export function createWaitIndex(runs: readonly AgentRun[]): WaitIndex {
  const groups = groupThreads(runs)
  const headOf = new Map<string, AgentRun>()
  for (const g of groups) for (const s of g.segments) headOf.set(s.id, g.head)
  const heads = groups.map((g) => g.head)
  const memo = new Map<string, AgentRun[]>()

  function targetsOf(run: AgentRun): AgentRun[] {
    const own = headOf.get(run.id) ?? run
    const w = own.waitingFor ?? run.waitingFor
    if (!w) return []
    const k = own.id
    if (memo.has(k)) return memo.get(k)!
    const out = new Map<string, AgentRun>()
    for (const id of w.ids ?? []) {
      const h = headOf.get(id)
      if (h && h.id !== own.id && unfinishedHead(h)) out.set(h.id, h)
    }
    if (w.by === 'active-task' && w.job) {
      for (const h of heads) if (h.id !== own.id && h.workerModelJob === w.job && unfinishedHead(h)) out.set(h.id, h)
    }
    const list = [...out.values()]
    memo.set(k, list)
    return list
  }

  const edges = (h: AgentRun): AgentRun[] => (holds(h) ? targetsOf(h) : [])
  // Does following the waits from `from` come back to `to`?
  function leadsTo(from: AgentRun, to: AgentRun): boolean {
    const seen = new Set<string>()
    const stack = [from]
    while (stack.length && seen.size < 500) {
      const at = stack.pop()!
      if (at.id === to.id) return true
      if (seen.has(at.id)) continue
      seen.add(at.id)
      stack.push(...edges(at))
    }
    return false
  }

  return {
    targetsOf,
    waitOf(run) {
      // Only a thread's latest worker waits (a fresh worker carrying it on is working).
      const head = headOf.get(run.id)
      if (head && head.id !== run.id) return null
      const own = head ?? run
      // Stage 5 S1: a recorded wait that isn't for you holds it under Waiting (a wait for you sits under Waiting for
      // you: promptGroups.ts childProgress, threadOverview.ts).
      const held = heldWait(own)
      if (held && held.for.kind !== 'you' && !own.paused) return { on: [], titles: held.for.kind === 'task' ? [held.for.title] : [], wait: held.for }
      if (!holds(own)) return null
      const on = targetsOf(own)
      if (!on.length || on.every((t) => leadsTo(t, own))) return null
      return { on, titles: on.map(waitTitle) }
    }
  }
}

// One lookup for a whole thread list (the Threads tab and list_threads call it once per render).
export const waitIndex = (runs: readonly AgentRun[]): ((run: AgentRun) => WaitInfo | null) => createWaitIndex(runs).waitOf

// ---- Which thread a blocked step waits on ----

const STOP = new Set(
  'the and for with from into onto that this its our your out off all any new add fix make run use get set end via per not but are was has have will can one two then than also more some what when where which who how only just very each into over under after before about'.split(' ')
)
const stem = (w: string) => (w.length > 5 ? w.slice(0, 5) : w)
const words = (s: string): string[] => String(s ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
const significant = (title: string): string[] => [...new Set(words(title).filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w)).map(stem))]
// The words that say a sentence is about waiting for something.
const CUE = /\b(?:wait|waits|waiting|until|once|after|depends?|depending|dependent|blocked (?:on|by)|held for|finish|finishes|finished|lands?|landed|completes?|completed)\b/i
const norm = (s: string) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase()

export interface WaitMatch {
  head: AgentRun // the thread's latest worker
  title: string
}

// `arg`: the worker's waiting_for (a thread id, any worker's, or a prefix of 8 or more
// characters; or a title). Otherwise its words, sentence by sentence: a sentence with a waiting
// cue that names at least 3 of a thread's significant title words (and at least 60% of them).
// Only unfinished threads (not its own) are candidates, and exactly one must match.
export function matchWaitTarget(o: { arg?: string | null; text?: string | null; self: string; runs: readonly AgentRun[] }): WaitMatch | null {
  const groups = groupThreads(o.runs)
  const own = groups.find((g) => g.segments.some((s) => s.id === o.self))
  const candidates = groups.filter((g) => g !== own && unfinishedHead(g.head))
  if (!candidates.length) return null
  const one = (list: typeof candidates): WaitMatch | null => (list.length === 1 ? { head: list[0].head, title: waitTitle(list[0].head) } : null)
  const arg = String(o.arg ?? '').trim()
  if (arg) {
    const byId = candidates.filter((g) => g.segments.some((s) => s.id === arg || (arg.length >= 8 && s.id.startsWith(arg))))
    if (byId.length) return one(byId)
    const a = norm(arg).replace(/^["'“”]+|["'“”]+$/g, '')
    const byTitle = candidates.filter((g) => norm(g.head.task) === a)
    if (byTitle.length) return one(byTitle)
    const loose = candidates.filter((g) => a.length >= 8 && norm(g.head.task).includes(a))
    if (loose.length) return one(loose)
    const m = byWords(candidates, [arg], false)
    if (m.length) return one(m)
  }
  const text = String(o.text ?? '')
  if (!text.trim()) return null
  return one(byWords(candidates, text.split(/(?<=[.!?;:])\s+|\n+/), true))
}

function byWords<G extends { head: AgentRun }>(candidates: readonly G[], sentences: readonly string[], cue: boolean): G[] {
  const found = new Set<G>()
  for (const sentence of sentences) {
    if (cue && !CUE.test(sentence)) continue
    const have = new Set(words(sentence).map(stem))
    for (const c of candidates) {
      const want = significant(c.head.task)
      if (want.length < 3) continue
      const n = want.filter((w) => have.has(w)).length
      if (n >= 3 && n / want.length >= 0.6) found.add(c)
    }
  }
  return [...found]
}

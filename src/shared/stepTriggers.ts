// Next steps that start by themselves: at a time, after threads finish, or after
// other next steps are done (chains: "do this, then this, then this").
//
// Each step can have one trigger (NextStep.trigger, src/shared/types.ts). The
// scheduler on the PC (src/main/stepTriggerCore.ts) sends the step to the
// orchestrator once, through the same path as the ↑ button, when it's due. This
// file is the plain part both sides share: checking what a phone or the window
// asks for, the PC's clock, how a thread or a step ended, loops, chains and the
// words each step shows. Pure: no Electron, no files (tests/stepTriggers.test.mjs).

import type { AgentRun, NextStep, StepTrigger } from './types'
import { groupThreads, threadOf } from './threadChain'

// ---- What can be asked for ----

export type TriggerInput =
  | { kind: 'time'; local: string } // "2026-10-14T15:00" on the PC's clock
  | { kind: 'threads'; threads: string[] } // thread ids (any worker of each)
  | { kind: 'steps'; steps: string[]; inOrder?: boolean } // inOrder: one after another, in this order, then this step

export type TriggerChange = { op: 'set'; trigger: TriggerInput } | { op: 'clear' } | { op: 'retry' } | { op: 'runNow' }

export const MAX_PICKS = 12
const ID = /^[A-Za-z0-9_.:@-]{1,200}$/

const idList = (v: unknown): string[] | null => {
  if (!Array.isArray(v) || v.length < 1 || v.length > MAX_PICKS) return null
  if (!v.every((x) => typeof x === 'string' && ID.test(x))) return null
  return [...new Set(v as string[])]
}

// A change exactly as allowed, or null (from the window or a paired phone: never trusted as is).
export function cleanTriggerChange(v: unknown): TriggerChange | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  if (o.op === 'clear' || o.op === 'retry' || o.op === 'runNow') return { op: o.op }
  if (o.op !== 'set' || !o.trigger || typeof o.trigger !== 'object') return null
  const t = o.trigger as Record<string, unknown>
  if (t.kind === 'time') return typeof t.local === 'string' && parseLocal(t.local) ? { op: 'set', trigger: { kind: 'time', local: t.local } } : null
  if (t.kind === 'threads') {
    const threads = idList(t.threads)
    return threads ? { op: 'set', trigger: { kind: 'threads', threads } } : null
  }
  if (t.kind === 'steps') {
    const steps = idList(t.steps)
    if (!steps || (t.inOrder !== undefined && typeof t.inOrder !== 'boolean')) return null
    return { op: 'set', trigger: { kind: 'steps', steps, ...(t.inOrder ? { inOrder: true } : {}) } }
  }
  return null
}

// ---- Time, on the PC's clock ----
// A time is kept as the wall-clock text you picked ("2026-10-14T15:00") and the
// moment that is on the PC (worked out on the PC, in its time zone), so a phone
// in another time zone still means the PC's 15:00.

const LOCAL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/

export function parseLocal(local: string): { y: number; mo: number; d: number; h: number; mi: number } | null {
  const m = LOCAL.exec(local)
  if (!m) return null
  const [y, mo, d, h, mi] = m.slice(1).map(Number)
  if (y < 2000 || y > 2200 || mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59) return null
  if (d > new Date(Date.UTC(y, mo, 0)).getUTCDate()) return null // 31 June and the like
  return { y, mo, d, h, mi }
}

// The moment on this computer's clock (call it on the PC), or null.
export function localToMs(local: string): number | null {
  const p = parseLocal(local)
  return p ? new Date(p.y, p.mo - 1, p.d, p.h, p.mi).getTime() : null
}

const two = (n: number) => String(n).padStart(2, '0')

// This computer's wall-clock text for a moment (for a picker's starting value).
export function msToLocal(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// "Tue 14 Oct, 15:00" (or "today, 15:00" / "tomorrow, 15:00" next to `todayLocal`), as picked: no time zone sums.
export function formatLocal(local: string | undefined, todayLocal?: string): string {
  const p = local ? parseLocal(local) : null
  if (!p) return 'a time'
  const time = `${two(p.h)}:${two(p.mi)}`
  const t = todayLocal ? parseLocal(todayLocal) : null
  if (t) {
    const day = Date.UTC(p.y, p.mo - 1, p.d)
    const today = Date.UTC(t.y, t.mo - 1, t.d)
    if (day === today) return `today, ${time}`
    if (day === today + 86_400_000) return `tomorrow, ${time}`
  }
  const wd = new Date(Date.UTC(p.y, p.mo - 1, p.d)).getUTCDay()
  return `${DAYS[wd]} ${p.d} ${MONTHS[p.mo - 1]}${t && t.y !== p.y ? ` ${p.y}` : ''}, ${time}`
}

// ---- How a thread ended ----
// A thread is a worker and the fresh workers that carried it on (threadChain.ts);
// its latest worker says how it stands.

export type RunLike = Pick<AgentRun, 'id' | 'task' | 'startedAt' | 'endedAt' | 'paused' | 'handedOver' | 'continues' | 'summary' | 'endedHow' | 'end' | 'finishedElsewhere'> & {
  archived?: unknown
  worker?: string
}

export type ThreadEnd = { state: 'running' } | { state: 'ok' } | { state: 'failed'; why: string } | { state: 'gone' }

const RESUMING = new Set(['scheduled', 'waitingUsage', 'resuming', 'running'])

export function threadEnd(runs: readonly RunLike[], id: string): ThreadEnd {
  const g = threadOf(runs, id)
  if (!g) return { state: 'gone' }
  const h = g.head
  if (!h.endedAt || h.paused) return { state: 'running' }
  if (h.finishedElsewhere) return { state: 'ok' }
  if (h.handedOver) return { state: 'running' } // a fresh worker carries it on
  // Being picked back up by itself (workerEnd.ts): not over yet.
  if (h.end?.kind === 'failed' && h.end.phase && RESUMING.has(h.end.phase)) return { state: 'running' }
  if (!h.endedHow && h.summary?.trim()) return { state: 'ok' }
  const why: Record<string, string> = {
    stopped: 'was stopped before it finished',
    failed: 'failed',
    lost: 'was lost before it finished',
    closed: 'stopped when its chat closed',
    interrupted: 'was cut off when Evani.App closed'
  }
  return { state: 'failed', why: (h.endedHow && why[h.endedHow]) || 'ended without finishing' }
}

// The threads you can pick: working ones first, then the latest finished, not archived.
export function pickableThreads(runs: readonly RunLike[], max = 25): { id: string; task: string; worker?: string; end: ThreadEnd; at: number }[] {
  return groupThreads(runs)
    .filter((g) => !g.head.archived)
    .map((g) => ({ id: g.id, task: g.head.task, worker: g.head.worker, end: threadEnd(runs, g.id), at: g.head.endedAt ?? g.head.startedAt }))
    .sort((a, b) => Number(b.end.state === 'running') - Number(a.end.state === 'running') || b.at - a.at)
    .slice(0, max)
}

// ---- Steps ----

export const stepDone = (s: Pick<NextStep, 'status' | 'settledAt'>): boolean => s.status === 'done' || (s.status === 'sent' && !!s.settledAt)
export const stepRunning = (s: Pick<NextStep, 'status' | 'settledAt'>): boolean => s.status === 'sent' && !s.settledAt

// Its trigger hasn't started it yet (waiting, blocked or missed): nothing else picks
// it up by itself (Burn mode, a schedule's {next step}); you still can, by hand.
export const triggerPending = (s: Pick<NextStep, 'trigger'>): boolean => !!s.trigger && s.trigger.state !== 'started'

// What a step waits for among the other steps.
export const waitsFor = (s: Pick<NextStep, 'trigger'>): string[] => (s.trigger?.kind === 'steps' ? (s.trigger.steps ?? []) : [])

// A loop among "waits for" links (ids around it, first repeated at the end), or null.
// `links`: each step's predecessors (the steps' own triggers, with changes laid over).
export function findLoop(links: ReadonlyMap<string, readonly string[]>): string[] | null {
  const state = new Map<string, 1 | 2>() // 1 on the path, 2 finished
  const path: string[] = []
  const visit = (id: string): string[] | null => {
    if (state.get(id) === 2) return null
    if (state.get(id) === 1) return [...path.slice(path.indexOf(id)), id]
    state.set(id, 1)
    path.push(id)
    for (const next of links.get(id) ?? []) {
      const loop = visit(next)
      if (loop) return loop
    }
    path.pop()
    state.set(id, 2)
    return null
  }
  for (const id of links.keys()) {
    const loop = visit(id)
    if (loop) return loop
  }
  return null
}

export const linksOf = (steps: readonly Pick<NextStep, 'id' | 'trigger'>[]): Map<string, string[]> => new Map(steps.map((s) => [s.id, waitsFor(s)]))

// Chains to show: runs of steps where each waits for exactly the one before it
// (and nothing else waits for that one). Each chain in order, two steps or more.
export function chainsOf(steps: readonly Pick<NextStep, 'id' | 'trigger'>[]): string[][] {
  const ids = new Set(steps.map((s) => s.id))
  const after = new Map<string, string[]>() // step -> steps that wait for it
  for (const s of steps) for (const p of waitsFor(s)) if (ids.has(p)) after.set(p, [...(after.get(p) ?? []), s.id])
  const byId = new Map(steps.map((s) => [s.id, s]))
  // The single next link from a step, if the chain goes on in a straight line.
  const next = (id: string): string | undefined => {
    const list = after.get(id) ?? []
    if (list.length !== 1) return undefined
    return waitsFor(byId.get(list[0])!).length === 1 ? list[0] : undefined
  }
  const hasPrev = new Set<string>()
  for (const s of steps) {
    const n = next(s.id)
    if (n) hasPrev.add(n)
  }
  const chains: string[][] = []
  const seen = new Set<string>()
  for (const s of steps) {
    if (hasPrev.has(s.id) || !next(s.id)) continue
    const chain: string[] = []
    for (let at: string | undefined = s.id; at && !seen.has(at) && chain.length < 50; at = next(at)) {
      chain.push(at)
      seen.add(at)
    }
    if (chain.length > 1) chains.push(chain)
  }
  return chains
}

// ---- How each step stands ----

export type StepPhase = 'open' | 'waiting' | 'held' | 'blocked' | 'missed' | 'queued' | 'running' | 'done' | 'dismissed' | 'gone'

export function stepPhase(s: NextStep | undefined): StepPhase {
  if (!s) return 'gone'
  if (stepDone(s)) return 'done'
  if (s.status === 'dismissed') return 'dismissed'
  if (s.status === 'sent') return s.deliveredAt ? 'running' : 'queued'
  const t = s.trigger
  if (t?.state === 'waiting') return t.heldSince ? 'held' : 'waiting'
  if (t?.state === 'blocked') return 'blocked'
  if (t?.state === 'missed') return 'missed'
  return 'open'
}

export const PHASE_LABEL: Record<StepPhase, string> = {
  open: 'Not started',
  waiting: 'Waiting',
  held: 'Due, on hold',
  blocked: 'Blocked',
  missed: 'Missed',
  queued: 'Queued',
  running: 'Running',
  done: 'Done',
  dismissed: 'Dismissed',
  gone: 'Deleted'
}

const quote = (text: string, max = 48) => `“${text.length > max ? text.slice(0, max - 1) + '…' : text}”`

// What the trigger is, in a few words: "Starts tomorrow, 15:00", "After 2 threads", "After “Add tests”".
export function triggerSummary(t: StepTrigger, steps: readonly Pick<NextStep, 'id' | 'title'>[], todayLocal?: string): string {
  if (t.kind === 'time') return `Starts ${formatLocal(t.local, todayLocal)}`
  if (t.kind === 'threads') {
    const list = t.threads ?? []
    return list.length === 1 ? `After the thread ${quote(list[0].task)}` : `After ${list.length} threads: ${list.map((x) => quote(x.task, 28)).join(', ')}`
  }
  const names = (t.steps ?? []).map((id) => steps.find((s) => s.id === id)?.title ?? 'a deleted step')
  return names.length === 1 ? `After ${quote(names[0])}` : `After ${names.length} steps: ${names.map((n) => quote(n, 28)).join(', ')}`
}

// The line under a step: what it waits for, or why it's stuck. Empty: nothing to say.
export function triggerLine(s: NextStep, steps: readonly Pick<NextStep, 'id' | 'title'>[], todayLocal?: string): string {
  const t = s.trigger
  if (!t || s.status !== 'open') return ''
  const what = triggerSummary(t, steps, todayLocal)
  switch (t.state) {
    case 'waiting':
      return t.heldSince ? `Due now. ${t.note ?? 'It starts once work carries on.'}` : `${what}${t.note ? ` · ${t.note}` : ''}`
    case 'blocked':
      return `Blocked: ${t.reason ?? 'it can’t start.'} (${what.charAt(0).toLowerCase()}${what.slice(1)})`
    case 'missed':
      return t.reason ?? `Missed: ${what.toLowerCase()}.`
    default:
      return ''
  }
}

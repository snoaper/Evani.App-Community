// One thread, several workers: when a worker hands over to a fresh one (its
// memory got long, a pause, a follow-up given to fresh hands), the fresh one
// carries on the same task. Evani.App links the new run to the one before it
// (`continues` on AgentRun) when it records the run, so the Threads tab shows
// ONE row per piece of work, with its workers ("segments") listed inside it.
//
// The link is worked out from the Agent call, deterministically (no model calls):
//   1. the carry-on tag's previous_id (<continue … previous_id="…"> or the older
//      <handoff …>), when the prompt holds the tag itself, or a brief's own link line
//      (threadLinkLine: a worker switch's brief carries it inside the text);
//   2. otherwise, when the prompt is one of Evani.App's carry-on briefs (the text
//      inside the tag, which is what the orchestrator is told to pass), the newest
//      run with the same task that has stopped and isn't carried on already.
// Pure: no Electron, no files (tests/threadChain.test.mjs).

import { isCarryOn } from './handoffNote'
import type { SubmittedRequest } from './submittedRequest'
import type { AgentUsage } from './usageCost'

// What a run needs for linking and grouping (AgentRun has all of it).
export interface ChainRun {
  id: string
  task: string
  worker?: string
  startedAt: number
  endedAt?: number
  paused?: boolean
  handedOver?: boolean
  handedOverWhy?: string // why it handed over, when Evani.App knows (e.g. "you switched it to Sonnet · medium")
  continues?: string
  continuesWhy?: string
  submittedRequest?: SubmittedRequest | null
  carriedOnBy?: { id: string }
}

// ---- Reading an Agent call's prompt ----

export interface CarryOnInfo {
  previousId?: string // the run it carries on: the outermost link (see linkIds)
  previousIds?: string[] // every run the prompt names, outermost first (earlier briefs quoted inside it)
  carryOn: boolean // the prompt is a carry-on (tag or one of Evani.App's briefs)
  why?: string // why the worker before handed over, in plain words
}

const PREVIOUS_ID = /<(?:continue|handoff)\b[^>]*\bprevious_id="([^"]+)"/g
const LEADING_TAG = /^\s*<(?:continue|handoff)\b[^>]*\bprevious_id="([^"]+)"/
// The link line inside a brief (the orchestrator passes only the text inside the tag,
// so a brief that must link reliably carries the id itself).
// Before the rename the app was called VibeDeck: older briefs say "VibeDeck thread link".
const LINK_LINE = /(?:VibeDeck|Evani\.App) thread link: previous_id="([^"]+)"/g

// The runs a prompt names, outermost first. A handover's brief quotes the original task word
// for word, and after a second handover that task is itself a brief with its own (older) link
// line; the brief's own link line comes after it. So: a tag wrapping the whole prompt, else
// the LAST link line, else the first tag; then the rest, newest-looking first.
export function linkIds(prompt: string | null | undefined): string[] {
  const text = String(prompt ?? '')
  const lines = [...text.matchAll(LINK_LINE)].map((m) => m[1])
  const tags = [...text.matchAll(PREVIOUS_ID)].map((m) => m[1])
  const outer = LEADING_TAG.exec(text)?.[1] ?? lines[lines.length - 1] ?? tags[0]
  const rest = [...lines.slice().reverse(), ...tags]
  return [...new Set([...(outer ? [outer] : []), ...rest])]
}
export const threadLinkLine = (previousId: string): string => `Evani.App thread link: previous_id="${previousId.replace(/"/g, '')}"`
// The first lines of Evani.App's carry-on briefs (leanCore.ts handoverBrief,
// pausedWorkersCore.ts continuationPrompt, shrink.ts freshWorkerBrief,
// freshHandsCore.ts freshRefusal): a prompt with one of them carries on a thread.
const BRIEF_MARKS = [/<handoff_note>/, /You are taking over a task (?:from another|another worker started)/, /Notes from the worker that did this before you/]

// Why it handed over, from the brief's own wording (first match wins).
const WHY: [RegExp, string][] = [
  [/memory got (?:very|too) long/i, 'its memory was very long'],
  [/plan usage limit/i, 'it paused for the plan usage limit'],
  [/restarted for an update|paused by an? (?:VibeDeck|Evani\.App) restart/i, 'Evani.App restarted for an update'],
  [/when it was closed/i, 'Evani.App was closed'],
  [/at the user's request/i, 'you paused it'],
  [/Notes from the worker that did this before you/, 'a follow-up went to a fresh worker']
]
// A worker switch (src/shared/workerSwitch.ts switchBrief): "you switched it to Sonnet · medium".
const SWITCHED = /The user switched this job (?:\("[^\n]*?"\) )?from .+? to (.+?), so /
export const switchedWhy = (workerLabel: string): string => `you switched it to ${workerLabel}`
export const DEFAULT_WHY = 'it carried on in a fresh worker'
export const MEMORY_WHY = 'its memory was very long'

export function carryOnInfo(prompt: string | null | undefined): CarryOnInfo {
  const text = String(prompt ?? '')
  const previousIds = linkIds(text)
  const previousId = previousIds[0]
  const carryOn = !!previousId || isCarryOn(text) || BRIEF_MARKS.some((r) => r.test(text))
  if (!carryOn) return { carryOn: false }
  const switched = SWITCHED.exec(text)?.[1]
  const why = switched ? switchedWhy(switched) : WHY.find(([r]) => r.test(text))?.[1]
  return { carryOn: true, ...(previousId ? { previousId, previousIds } : {}), ...(why ? { why } : {}) }
}

const sameTask = (a: string, b: string) => a.replace(/\s+/g, ' ').trim().toLowerCase() === b.replace(/\s+/g, ' ').trim().toLowerCase()

// The run a new one carries on, or undefined. `runs`: the project's runs as they
// are just before the new one is added.
export function pickPredecessor(o: { info: CarryOnInfo; task: string; newId: string; runs: readonly ChainRun[] }): ChainRun | undefined {
  if (!o.info.carryOn) return undefined
  const others = o.runs.filter((r) => r.id !== o.newId)
  if (o.info.previousId) {
    const named = others.find((r) => r.id === o.info.previousId)
    if (named) return named
    // The outermost run is gone (older than the runs kept): the newest one an earlier brief names.
    const older = (o.info.previousIds ?? []).map((id) => others.find((r) => r.id === id)).filter((r): r is ChainRun => !!r)
    if (older.length) return older.sort((a, b) => b.startedAt - a.startedAt)[0]
  }
  const taken = new Set(others.map((r) => r.continues).filter(Boolean))
  const stopped = (r: ChainRun) => !!r.endedAt || !!r.paused || !!r.handedOver
  return others
    .filter((r) => !taken.has(r.id) && stopped(r) && sameTask(r.task, o.task))
    .sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt))[0]
}

// The link to store on the new run (`continues`, `continuesWhy`), or {}.
export function linkFor(o: { prompt: string | null | undefined; task: string; newId: string; runs: readonly ChainRun[]; request?: SubmittedRequest | null }): { continues?: string; continuesWhy?: string } {
  const info = carryOnInfo(o.prompt)
  const before = pickPredecessor({ info, task: o.task, newId: o.newId, runs: o.runs })
  if (!before) return {}
  // An old link can be quoted again in a later brief. Once the handover
  // has been taken, another request must keep its own identity and review
  // choice. A real retry within the original request can still refer back.
  const prior = before.submittedRequest
  if (o.request && prior && (prior.submissionId !== o.request.submissionId ||
    prior.projectId !== o.request.projectId || prior.owner !== o.request.owner)) {
    const claimed = before.carriedOnBy?.id
    if ((claimed && claimed !== before.id && claimed !== o.newId) ||
      o.runs.some(run => run.id !== o.newId && run.id !== before.id && run.continues === before.id)) return {}
  }
  return { continues: before.id, continuesWhy: before.handedOverWhy || (before.handedOver ? MEMORY_WHY : (info.why ?? DEFAULT_WHY)) }
}

// ---- Grouping runs into threads ----

export interface ThreadGroup<R extends ChainRun = ChainRun> {
  id: string // the first worker's id (the thread's root)
  head: R // the latest worker: the thread's state, plan and buttons come from it
  segments: R[] // every worker, oldest first (just the head for a one-worker thread)
}

const MAX_SEGMENTS = 50

// The runs that name each run, oldest first (links to itself or to a run that's gone don't count).
function childrenOf<R extends ChainRun>(runs: readonly R[]): Map<string, R[]> {
  const ids = new Set(runs.map((r) => r.id))
  const kids = new Map<string, R[]>()
  for (const r of runs) {
    if (!r.continues || r.continues === r.id || !ids.has(r.continues)) continue
    const list = kids.get(r.continues) ?? []
    list.push(r)
    kids.set(r.continues, list)
  }
  for (const list of kids.values()) list.sort((a, b) => a.startedAt - b.startedAt)
  return kids
}

// Two runs can name the same one (a link that went to an older worker of the thread, a
// job carried on twice). The latest-started carries the thread on; an earlier one is the
// same job handed on when it had stopped by the time the next one started (then it folds
// into the thread, before it). One still running alongside it stays a row of its own.
const FOLD_SLACK_MS = 5_000
const foldsBefore = (earlier: ChainRun, later: ChainRun): boolean =>
  !!earlier.paused || (earlier.endedAt !== undefined && earlier.endedAt <= later.startedAt + FOLD_SLACK_MS)

// One group per thread, in the order of each thread's latest worker in `runs`
// (the Threads tab keeps runs newest first). Every run is in exactly one group.
// A thread is its linked runs: the first worker, then each one that carries it on, oldest
// first, with the latest worker last (the head).
// The task a saved worker is bound to, by its own trusted launch record or, when it has none of its own, the record of
// the worker it carries on: a carry-on or a fresh worker is the same task. `jobOf` names the job its request was saved
// under, the last resort for a thread started with none on record. Never inferred from its words, and it binds nothing
// new: a worker with no request anywhere in its chain stays unbound (report 0ad1b492: a fresh worker started for a
// thread whose first worker had no job on record ended "no verified original task binding", with its work done).
export interface BindingRun { id: string; continues?: string; submittedRequest?: { submissionId: string } | null; workerModelJob?: string }
export function chainBinding<R extends BindingRun>(run: R, runs: readonly R[], jobOf?: (request: NonNullable<R['submittedRequest']>) => string | undefined): { request?: NonNullable<R['submittedRequest']>; job?: string } {
  let request: NonNullable<R['submittedRequest']> | undefined
  let job: string | undefined
  const seen = new Set<string>()
  for (let at: R | undefined = run; at && !seen.has(at.id) && seen.size < 20; at = at.continues ? runs.find((r) => r.id === at!.continues) : undefined) {
    seen.add(at.id)
    const own = at.submittedRequest as NonNullable<R['submittedRequest']> | null | undefined
    // Another request further back in the chain: not this task's job any more.
    if (request && own && own.submissionId !== request.submissionId) break
    if (!request && own) request = own
    if (!job && at.workerModelJob) job = at.workerModelJob
    if (request && job) break
  }
  if (request && !job) job = jobOf?.(request)
  return { ...(request ? { request } : {}), ...(job ? { job } : {}) }
}

// The chain that speaks for a task when several chains sit in it (two runs that continued the same run, as a custom
// tab's helper woken twice: groupThreads keeps the second as a thread of its own). One answer, whatever order the chains
// come in: a head still running first, then the one started last (then the larger id). The job record follows it, and
// the comparison with today's rows reads the same head (the 9 Nov readiness review: 5555afa6 J250, J258, J260 read a
// branch's label beside another branch's state).
export function leadHead<R extends Pick<ChainRun, 'id' | 'startedAt' | 'endedAt'>>(a: R | undefined, b: R): R {
  if (!a || a === b) return b
  if (!a.endedAt !== !b.endedAt) return a.endedAt ? b : a
  if (a.startedAt !== b.startedAt) return a.startedAt > b.startedAt ? a : b
  return a.id > b.id ? a : b
}

export function groupThreads<R extends ChainRun>(runs: readonly R[]): ThreadGroup<R>[] {
  const kids = childrenOf(runs)
  // Runs that are part of the thread of the run they name (not a row's start).
  const joined = new Set<string>()
  for (const list of kids.values()) {
    list.forEach((r, i) => {
      if (i === list.length - 1 || foldsBefore(r, list[i + 1])) joined.add(r.id)
    })
  }
  const placed = new Set<string>()
  const groups: ThreadGroup<R>[] = []
  const chainFrom = (root: R): R[] => {
    const chain: R[] = []
    const walk = (r: R) => {
      if (placed.has(r.id) || chain.length >= MAX_SEGMENTS) return
      chain.push(r)
      placed.add(r.id)
      for (const k of kids.get(r.id) ?? []) if (joined.has(k.id)) walk(k)
    }
    walk(root)
    return chain
  }
  for (const r of runs) if (!joined.has(r.id) && !placed.has(r.id)) groups.push(toGroup(chainFrom(r)))
  // Anything left (a loop of links, which shouldn't happen) still shows, on its own.
  for (const r of runs) if (!placed.has(r.id)) groups.push(toGroup(chainFrom(r)))
  const order = new Map(runs.map((r, i) => [r.id, i]))
  return groups.sort((a, b) => order.get(a.head.id)! - order.get(b.head.id)!)
}

function toGroup<R extends ChainRun>(chain: R[]): ThreadGroup<R> {
  return { id: chain[0].id, head: chain[chain.length - 1], segments: chain }
}

// Runs carried on by a later worker: never a row (or a card) of their own.
export function carriedOnIds(runs: readonly ChainRun[]): Set<string> {
  const out = new Set<string>()
  for (const g of groupThreads(runs)) for (const s of g.segments) if (s !== g.head) out.add(s.id)
  // A recorded "carried on by" (src/shared/carriedOn.ts) counts too, even where the chain didn't fold it in.
  const ids = new Set(runs.map((r) => r.id))
  for (const r of runs) {
    const by = r.carriedOnBy?.id
    if (by && by !== r.id && ids.has(by)) out.add(r.id)
  }
  return out
}

// Is `ancestor` the run `id` carries on, or one before it in its thread (following the links)?
export function carriesOnFrom(runs: readonly ChainRun[], id: string, ancestor: string): boolean {
  const byId = new Map(runs.map((r) => [r.id, r]))
  const seen = new Set<string>()
  for (let at = byId.get(id)?.continues; at && !seen.has(at) && seen.size < MAX_SEGMENTS; at = byId.get(at)?.continues) {
    if (at === ancestor) return true
    seen.add(at)
  }
  return false
}

// The thread a run belongs to (its whole chain), or a one-worker group.
export function threadOf<R extends ChainRun>(runs: readonly R[], id: string): ThreadGroup<R> | undefined {
  return groupThreads(runs).find((g) => g.segments.some((s) => s.id === id))
}

// Agent id -> its thread's root id, for threads with more than one worker (Costs tab).
export function threadRoots(runs: readonly ChainRun[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const g of groupThreads(runs)) if (g.segments.length > 1) for (const s of g.segments) out[s.id] = g.id
  return out
}

// Why segment i handed over (the next one says), or '' for the last one.
export function handoverWhy(group: ThreadGroup, i: number): string {
  const next = group.segments[i + 1]
  if (!next) return ''
  const s = group.segments[i]
  return s.handedOverWhy || (s.handedOver ? MEMORY_WHY : next.continuesWhy || DEFAULT_WHY)
}

// The transcript's divider between two workers.
export const handoverLine = (workerLabel: string, why: string): string => `Handed over to ${workerLabel}${why ? `: ${why}` : ''}`

// A thread's usage: its workers' added up (undefined when none is known). Plan
// shares are added only where a worker has one.
export function combineUsage(list: readonly (AgentUsage | null | undefined)[]): AgentUsage | undefined {
  const known = list.filter((u): u is AgentUsage => !!u)
  if (known.length < 2) return known[0]
  const sum = (f: (u: AgentUsage) => number | undefined) => {
    const vals = known.map(f).filter((v): v is number => typeof v === 'number')
    return vals.length ? vals.reduce((a, b) => a + b, 0) : undefined
  }
  const tokens = { input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 }
  for (const u of known) for (const k of Object.keys(tokens) as (keyof typeof tokens)[]) tokens[k] += u.tokens[k] ?? 0
  const session = sum((u) => u.session)
  const week = sum((u) => u.week)
  return {
    tokens,
    cost: known.reduce((a, u) => a + u.cost, 0),
    messages: known.reduce((a, u) => a + u.messages, 0),
    models: [...new Set(known.flatMap((u) => u.models))],
    ...(session !== undefined ? { session } : {}),
    ...(week !== undefined ? { week } : {})
  }
}

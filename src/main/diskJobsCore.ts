// Disk clean-up's view of who still needs what was made (no Electron): is the job that made something unfinished or
// on hold, does such a job work in a folder, and was such a job working at a given moment? Read from the same facts
// as the Threads tab, but with a stricter reading than "ended" there (shared/jobEnd.ts): for Disk clean-up a job
// lets go of its files only when it is positively settled.
//
//   ended   the owner archived its thread himself, or marked it resolved; or its work is committed (or it finished
//           with nothing to review) and the app has read that this session; or its thread was tidied away after it
//           finished by itself.
//   held    paused; stopped on purpose (the owner's Stop, the orchestrator's or the app's) and not restored; titled
//           or marked "on hold"; put away before it finished. It keeps what it made until the owner says otherwise
//           (his own Archive, Resolved, or his tick in Disk clean-up). Never released by age.
//   open    everything else: working, waiting (for the owner, other work, usage, the update …), needing help,
//           handed over and carried on, ready for review or verified but not committed yet.
//
// A hand-over and its carry-on are one thread (shared/threadChain.ts), so every worker of it shares its state.
// Job notes are also held by any other thread on the same topic or request (`topic`), because follow-up jobs read them.
// Whatever can't be placed is 'unknown', and nothing with an unknown job goes by itself (diskScanCore.ts sortItems).
//
// A job is named on the record by its helper's id or by its session (scripts/fileRecord.mjs `job`: the helper's
// agent id from its step, or CLAUDE_CODE_SESSION_ID in a script's shell). Tests: tests/diskRecordPaths.test.mjs,
// tests/diskMustKeep.test.mjs. The owner's brief: "Disk clean-up rules and file tracking", safety check, 11 Nov 2026.
//
// The list of threads is not the whole story: a project keeps only its newest RUNS_KEPT threads (activity.ts
// trimRuns), whatever state the older ones are in. So Disk clean-up keeps its own small memory of what it read
// (JobsMemory, rememberJobs below; diskClean.ts saves it in the data folder): which jobs it last saw settled, and
// which threads left the list before they were settled ('left': what they made waits for a tick, since their thread
// can no longer be archived or resolved). For any moment the memory does not cover, it says so ('early').

import fs from 'node:fs'
import path from 'node:path'
import { threadStatuses, type OverviewFacts, type ThreadStatus } from '../shared/threadOverview'
import { groupThreads, type ThreadGroup } from '../shared/threadChain'
import { historyKeptFrom, promptKey } from '../shared/promptGroups'
import { topicKey } from '../shared/threadTopics'
import { stopHolds } from '../shared/workerEnd'
import type { AgentRun } from '../shared/types'
import type { JobAround, JobSeen } from './diskScanCore'

export type JobNeed = 'open' | 'held' | 'ended'

// One thread as the last reading saw it (for the memory).
export interface ThreadSeen {
  key: string // its head's id
  ids: string[] // every helper id and session id of it
  need: JobNeed
  from: number // when it was working (with the same margins as `spans`); 0 and 0: it never worked
  to: number
  running: boolean // unfinished and not ended: it is working now
}

export interface JobsSeen {
  states: Map<string, JobNeed> // by helper id and by session id: its own thread
  topics: Map<string, JobNeed> // the same ids: the least settled thread on its topic or request (its own included)
  // Where jobs that are unfinished or on hold work: their own copy of the project (`whole`: everything in it), a
  // working copy they wrote files in (`whole` too), and each file they wrote.
  folders: { path: string; whole: boolean; from?: number; to?: number }[] // (`from`, `to`: when its thread was working)
  spans: { from: number; to: number }[] // when those jobs were working
  threads?: ThreadSeen[] // every thread in the list, for the memory
  listFrom?: number // how far back the list of threads is whole (undefined: it holds every thread there ever was)
  // From the memory (withMemory), when there is one:
  left?: Set<string> // ids of threads that left the list before they were settled
  leftSpans?: { from: number; to: number }[] // when those were working
  wholeFrom?: number // before this moment a job may have worked that nothing here knows of (0: none could)
}

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
// How long after a job's last step something it started may still have been writing (a build, a render, a test run).
export const SPAN_AFTER_MS = DAY_MS

const ON_HOLD = /\bon[\s-]?hold\b/i
const says = (s: unknown): boolean => typeof s === 'string' && ON_HOLD.test(s)

// Titled or marked "on hold": in its title, its group's heading, its archive note, or a step it parked ("on hold: …").
export function onHold(head: AgentRun): boolean {
  return (
    says(head.task) ||
    says(head.topic) ||
    says(head.topicTitle) ||
    says(head.archived?.reason) ||
    says(head.archived?.label) ||
    says(head.end?.heldFor) ||
    (head.plan?.milestones ?? []).some((m) => m.state === 'blocked' && says(m.why))
  )
}

// It finished by itself (its report came, nothing ended it early, and a hand-over was carried on or finished elsewhere).
const finishedByItself = (head: AgentRun): boolean => !!head.endedAt && !head.end && (!head.handedOver || !!head.finishedElsewhere)

// Is this thread on hold ('held' above), whatever state its task is in? Asked on its own for Evani.App's task copies
// (fileDesk.ts copyOnHold): a task can end with a report while its thread is paused or titled "on hold", and its
// copy then stays like everything else such a job made (the second safety check, 11 Nov 2026, L9).
export function threadHeld(g: ThreadGroup<AgentRun>, paused: (id: string) => boolean): boolean {
  const head = g.head
  // The owner's own word ends it: his Archive click, or Resolved.
  if (head.archived?.byUser || head.resolved) return false
  if (head.neverStarted) return false // its helper never started: it made nothing
  if (stopHolds(head)) return true
  if (g.segments.some((r) => !!r.paused || paused(r.id))) return true
  if (onHold(head)) return true
  // Tidied away or archived by the orchestrator (never the owner's word): only a thread that had finished lets go.
  return !!head.archived && !finishedByItself(head)
}

// One thread (its head and every worker of it), for Disk clean-up. `status`: where the Threads tab files it.
export function threadNeed(g: ThreadGroup<AgentRun>, status: ThreadStatus | undefined, reviewsKnown: boolean, paused: (id: string) => boolean): JobNeed {
  const head = g.head
  if (threadHeld(g, paused)) return 'held'
  // Not held: the owner's own word ended it (his Archive click, or Resolved), its helper never started, or it was
  // tidied away after it had finished.
  if (head.archived?.byUser || head.resolved || head.neverStarted || head.archived) return 'ended'
  if (status === 'committed' || status === 'resolved') return reviewsKnown ? 'ended' : 'open'
  return 'open'
}

const worse = (a: JobNeed | undefined, b: JobNeed): JobNeed => (a === 'open' || b === 'open' ? 'open' : a === 'held' || b === 'held' ? 'held' : 'ended')

// `copies`: the project's working copies (git's list), so a job that wrote a file in one is known to use all of it.
// `fold`: how two paths compare on this system (lower case and one kind of slash on Windows).
export function jobsSeen(f: OverviewFacts, now: number, o: { copies?: readonly string[]; fold?: (p: string) => string; sep?: string } = {}): JobsSeen {
  const fold = o.fold ?? ((p: string) => p)
  const sep = o.sep ?? '/'
  const statuses = threadStatuses(f)
  const reviewsKnown = !!f.reviews
  const paused = (id: string): boolean => f.pausedJobs.has(id)
  const groups = groupThreads([...f.runs])
  const own = new Map<ThreadGroup<AgentRun>, JobNeed>()
  const byKey = new Map<string, JobNeed>() // topic or request -> its least settled thread
  const keysOf = (g: ThreadGroup<AgentRun>): string[] => {
    const keys = new Set<string>()
    for (const r of g.segments) {
      if (r.topic) keys.add(`t:${topicKey(r.topic)}`)
      if (r.submittedRequest) keys.add(`r:${promptKey(r.submittedRequest)}`)
    }
    return [...keys]
  }
  for (const g of groups) {
    const need = threadNeed(g, statuses.get(g.head.id)?.status, reviewsKnown, paused)
    own.set(g, need)
    for (const k of keysOf(g)) byKey.set(k, worse(byKey.get(k), need))
  }
  const states = new Map<string, JobNeed>()
  const topics = new Map<string, JobNeed>()
  const folders: JobsSeen['folders'] = []
  const spans: JobsSeen['spans'] = []
  const put = (map: Map<string, JobNeed>, id: string | undefined, need: JobNeed) => {
    if (id) map.set(id, worse(map.get(id), need))
  }
  const copies = (o.copies ?? []).map((c) => ({ path: c, key: fold(c).replace(/[\\/]+$/, '') }))
  const threads: ThreadSeen[] = []
  for (const g of groups) {
    const need = own.get(g)!
    const linked = keysOf(g).reduce<JobNeed>((n, k) => worse(n, byKey.get(k) ?? 'ended'), need)
    for (const seg of g.segments) {
      put(states, seg.id, need)
      put(states, seg.sessionId, need)
      put(topics, seg.id, linked)
      put(topics, seg.sessionId, linked)
    }
    let from = Infinity
    let last = 0
    for (const seg of g.segments) {
      from = Math.min(from, seg.startedAt || Infinity)
      last = Math.max(last, seg.lastAt ?? 0, seg.endedAt ?? 0, seg.startedAt ?? 0)
    }
    // Still running (its head has not ended): it is working now, whatever its last step's time says.
    const running = need === 'open' && !g.head.endedAt
    const span = Number.isFinite(from) ? { from: from - HOUR_MS, to: (running ? Math.max(now, last) : last) + SPAN_AFTER_MS } : { from: 0, to: 0 }
    threads.push({ key: g.head.id, ids: [...new Set(g.segments.flatMap((s) => [s.id, s.sessionId]).filter((x): x is string => !!x))], need, ...span, running })
    // What a settled thread wrote is still read while another thread on its topic or request is unfinished or held.
    if (linked === 'ended') continue
    // (Each with when its thread was working: a job of another project that wrote in a folder is asked about there.)
    const when = span.to ? { from: span.from, to: span.to } : {}
    for (const seg of g.segments) {
      if (seg.copy?.folder) folders.push({ path: seg.copy.folder, whole: true, ...when })
      for (const file of seg.files ?? []) {
        folders.push({ path: file, whole: false, ...when })
        const k = fold(file)
        const copy = copies.find((c) => k === c.key || k.startsWith(c.key + sep))
        if (copy) folders.push({ path: copy.path, whole: true, ...when })
      }
    }
    if (span.to) spans.push({ from: span.from, to: span.to })
  }
  const listFrom = historyKeptFrom(f.runs, f.historyFrom)
  return { states, topics, folders, spans, threads, ...(listFrom !== undefined ? { listFrom } : {}) }
}

// ---- The memory: what Disk clean-up knows of jobs whose threads are no longer in the list ----

export interface JobsMemory {
  since: number // when the memory began
  readAt: number // the last reading it was brought up to date from
  // Before this moment a job may have worked that the memory never saw (0: none could). When the memory begins on a
  // list that has already dropped threads, that is the moment it begins: a dropped thread may have been on hold.
  wholeFrom: number
  ended: Record<string, number> // job id (a helper's id or its session) -> when it was last seen settled
  // Threads in the list that were unfinished or on hold at the last reading, by thread.
  live: Record<string, { ids: string[]; from: number; to: number; running: boolean }>
  // Threads that left the list before they were settled: what they made is never let go by a rule.
  left: { ids: string[]; from: number; to: number; at: number }[]
}

export const MEMORY_ENDED_MAX = 20_000
export const MEMORY_LEFT_MAX = 2_000

// Bring the memory up to date from a reading of the list. Pure: the caller saves what it returns.
// `lostAt`: when the project's list of threads was last kept aside as unreadable (lostListAt below; 0: never). An
// unreadable list is carried on as an empty one, which is not "no jobs": nothing before that moment is certain.
export function rememberJobs(prev: JobsMemory | null | undefined, seen: JobsSeen, now: number, lostAt = 0): JobsMemory {
  const trimmed = seen.listFrom !== undefined
  const m: JobsMemory = prev
    ? { since: prev.since, readAt: now, wholeFrom: prev.wholeFrom, ended: { ...prev.ended }, live: {}, left: [...prev.left] }
    : { since: now, readAt: now, wholeFrom: trimmed ? now : 0, ended: {}, live: {}, left: [] }
  if (Number.isFinite(lostAt) && lostAt > m.wholeFrom) m.wholeFrom = lostAt
  // The list was cut short since the last reading by more than what that reading saw (threads came and went while
  // nothing looked): nothing before now is certain.
  if (prev && seen.listFrom !== undefined && seen.listFrom > prev.readAt) m.wholeFrom = now
  const inList = new Set<string>()
  for (const t of seen.threads ?? []) {
    for (const id of t.ids) inList.add(id)
    if (t.need === 'ended') for (const id of t.ids) m.ended[id] = now
    else {
      for (const id of t.ids) delete m.ended[id]
      m.live[t.key] = { ids: t.ids, from: t.from, to: t.to, running: t.running }
    }
  }
  // Unfinished or on hold at the last reading, and not in the list now: it left before it was settled.
  for (const [key, t] of Object.entries(prev?.live ?? {})) {
    if (m.live[key] || t.ids.some((id) => inList.has(id))) continue
    // (One that was still working may have gone on until it left.)
    m.left.push({ ids: t.ids, from: t.from, to: t.running ? Math.max(t.to, now + SPAN_AFTER_MS) : t.to, at: now })
  }
  // Bounded: the oldest settled ids go (theirs then read as "can't place", which only ever asks for a tick); past the
  // cap on threads that left, everything up to the oldest one's last work reads as not known.
  const ended = Object.entries(m.ended)
  if (ended.length > MEMORY_ENDED_MAX) m.ended = Object.fromEntries(ended.sort((a, b) => b[1] - a[1]).slice(0, MEMORY_ENDED_MAX))
  while (m.left.length > MEMORY_LEFT_MAX) m.wholeFrom = Math.max(m.wholeFrom, m.left.shift()!.to)
  return m
}

// When a project's list of threads was last lost: Evani.App keeps a list it can't read aside before it carries on
// with an empty one (atomicWriteCore.ts keepUnreadableCopy: `<project id>.json.unreadable-<when>` beside the list, in
// `dir`). The newest such copy's time, or 0. Found by the second safety check (11 Nov 2026): a list that could not be
// read counted as "no threads", so with nothing remembered yet a paused job's old files went on the owner's press.
// A damaged list is also set aside as `<project id>.json.corrupt-<when>[-n]` (activityFileCore.ts, since 12 Nov 2026).
export function lostListAt(dir: string, projectId: string): number {
  const prefixes = [`${projectId}.json.unreadable-`, `${projectId}.json.corrupt-`]
  let at = 0
  try {
    for (const n of fs.readdirSync(dir)) {
      for (const prefix of prefixes) {
        const m = n.startsWith(prefix) ? /^(\d+)(?:-\d+)?$/.exec(n.slice(prefix.length)) : null
        if (m) at = Math.max(at, Number(m[1]))
      }
    }
  } catch {
    // No such folder: nothing was ever kept aside.
  }
  return at
}

// A reading with the memory folded in: jobs last seen settled still read as settled, threads that left unsettled are
// named, and the moment before which nothing is known is carried along.
export function withMemory(seen: JobsSeen, m: JobsMemory): JobsSeen {
  const states = new Map(seen.states)
  const topics = new Map(seen.topics)
  for (const id of Object.keys(m.ended)) {
    if (!states.has(id)) states.set(id, 'ended')
    if (!topics.has(id)) topics.set(id, 'ended')
  }
  const left = new Set<string>()
  for (const t of m.left) for (const id of t.ids) if (!states.has(id)) left.add(id)
  return { ...seen, states, topics, left, leftSpans: m.left.filter((t) => t.to > 0).map((t) => ({ from: t.from, to: t.to })), wholeFrom: m.wholeFrom }
}

// Where the memories are kept: one file in Evani.App's data folder (`disk-jobs.json`), every project's in it. One
// that can't be read begins again; one that can't be saved is still used while Evani.App runs.
export function jobsMemoryStore(file: string, log?: (line: string) => void) {
  let all: Record<string, JobsMemory> | null = null
  const load = (): Record<string, JobsMemory> => {
    if (all) return all
    all = {}
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { projects?: Record<string, unknown> }
      for (const [id, m] of Object.entries(raw?.projects ?? {})) {
        const ok = memoryFrom(m)
        if (ok) all[id] = ok
      }
    } catch {
      // None yet, or not readable.
    }
    return all
  }
  return {
    get: (projectId: string): JobsMemory | null => load()[projectId] ?? null,
    set(projectId: string, m: JobsMemory): void {
      load()[projectId] = m
    },
    save(): void {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        const tmp = `${file}.tmp`
        fs.writeFileSync(tmp, JSON.stringify({ projects: load() }))
        fs.renameSync(tmp, file)
      } catch (e) {
        log?.(`disk clean-up: couldn't save what it remembers of the jobs (${(e as Error).message})`)
      }
    }
  }
}

// A memory read from a file, or null when it is not one (it then begins again, which is the careful way round).
export function memoryFrom(raw: unknown): JobsMemory | null {
  const r = raw as Partial<JobsMemory> | null
  const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
  if (!r || typeof r !== 'object' || !num(r.since) || !num(r.readAt) || !num(r.wholeFrom)) return null
  if (!r.ended || typeof r.ended !== 'object' || !r.live || typeof r.live !== 'object' || !Array.isArray(r.left)) return null
  const span = (t: unknown): boolean => !!t && Array.isArray((t as { ids?: unknown }).ids) && (t as { ids: unknown[] }).ids.every((x) => typeof x === 'string') && num((t as { from?: unknown }).from) && num((t as { to?: unknown }).to)
  if (!Object.values(r.ended).every(num) || !Object.values(r.live).every(span) || !r.left.every(span)) return null
  return { since: r.since, readAt: r.readAt, wholeFrom: r.wholeFrom, ended: r.ended, live: r.live as JobsMemory['live'], left: r.left as JobsMemory['left'] }
}

// The state of the job a record names: this project's first, else any project's (a job's id is its own everywhere).
// `topic`: the least settled thread on its topic or request instead (job notes: follow-up jobs read them).
// 'left': its thread left the list of threads before it was settled (the memory above). 'unknown': nothing knows it.
export function jobStateIn(all: ReadonlyMap<string, JobsSeen>, projectId: string, job: string, topic = false): JobSeen {
  const pick = (j: JobsSeen | undefined): JobNeed | undefined => (topic ? j?.topics : j?.states)?.get(job)
  const own = pick(all.get(projectId))
  if (own) return own
  for (const j of all.values()) {
    const s = pick(j)
    if (s) return s
  }
  for (const j of all.values()) if (j.left?.has(job)) return 'left'
  return 'unknown'
}

// A scan asks the same jobs about thousands of different paths. Build the
// lookup once per fresh snapshot. A new reading has a new folder array and
// can never inherit a previous job's decision. Mutable callers still get the
// direct comparison below.
type Fold = (p:string)=>string
interface UseIndex {
  fold: Fold
  sep: string
  paths: {key:string, from?:number, to?:number}[]
  whole: Set<string>
}
const folderIndex = new WeakMap<JobsSeen['folders'], UseIndex>()
export function indexJobUse(seen: JobsSeen, fold: Fold, sep: string): JobsSeen {
  const folders = seen.folders.map(f=>Object.freeze({...f}))
  const whole = new Set<string>()
  const paths = folders.map(f=>{
    const key=fold(f.path)
    if (f.whole) whole.add(key.endsWith(sep)?key:key+sep)
    return {key,from:f.from,to:f.to}
  }).sort((a,b)=>a.key<b.key?-1:a.key>b.key?1:0)
  Object.freeze(folders)
  folderIndex.set(folders,{fold,sep,paths,whole})
  return {...seen,folders}
}
function firstPath(paths: UseIndex['paths'], key:string): number {
  let a=0, b=paths.length
  while (a<b) {
    const mid=(a+b)>>>1
    if (paths[mid].key < key) a=mid+1
    else b=mid
  }
  return a
}

// Does a job that is unfinished or on hold work in `folder`: it is that job's own copy, the job wrote files in it,
// or it is inside a copy such a job uses?
export function jobUsesIn(all: ReadonlyMap<string, JobsSeen>, folder: string, fold: (p: string) => string, sep: string): boolean {
  const key = fold(folder)
  const inside = key.endsWith(sep) ? key : key + sep
  for (const j of all.values()) {
    const use=folderIndex.get(j.folders)
    if (use && use.fold===fold && use.sep===sep && sep.length===1) {
      if (use.paths[firstPath(use.paths,key)]?.key===key ||
          use.paths[firstPath(use.paths,inside)]?.key.startsWith(inside)) return true
      if (use.whole.size) for (let i=key.indexOf(sep); i>=0; i=key.indexOf(sep,i+1)) {
        if (use.whole.has(key.slice(0,i+1))) return true
      }
      continue
    }
    for (const f of j.folders) {
      const k = fold(f.path)
      if (k === key || k.startsWith(inside)) return true
      if (f.whole && key.startsWith(k.endsWith(sep) ? k : k + sep)) return true
    }
  }
  return false
}

// Does the project have a job that is unfinished or on hold, by its own threads as last read? Null: its jobs were not
// read (then nothing that waits for its jobs to end may go). (A project's own build folders wait for this: item 5 of
// "Clearing what can be rebuilt", docs/disk-cleanup.md.)
export function projectJobsOpen(all: ReadonlyMap<string, JobsSeen>, projectId: string): boolean | null {
  const j = all.get(projectId)
  if (!j) return null
  for (const need of j.states.values()) if (need !== 'ended') return true
  return false
}

export type { JobAround }

// Was a job that is unfinished or on hold working at that moment? `projectIds`: whose jobs count (null: every
// project's that was read). The most careful answer of them all wins:
//   'some'     one in the list of threads was (its thread can still be archived or resolved);
//   'unknown'  one of the projects couldn't be read, so nothing is ruled out;
//   'left'     one whose thread left the list before it was settled was;
//   'early'    the moment is from before what Evani.App knows of a project's jobs (its list of threads had already
//              dropped older threads, and the memory had not begun), so a job on hold can't be ruled out;
//   'none'     none was.
// A reading with no memory (withMemory) on a list that has dropped threads knows nothing for sure: 'early'.
// `until`: asked about a stretch of time instead, from `at` to `until` (the whole time something has been in a
// folder, from when it was made to its newest change): was such a job working at any moment of it?
// `where`: the folder asked about. A job of ANOTHER project that is unfinished or on hold and wrote a file in that
// folder counts there too, for the time it was working (second safety check, S10: only the project's own jobs were
// asked, so a paused job of another project that had worked in this folder was never asked about).
export function jobAroundIn(all: ReadonlyMap<string, JobsSeen>, projectIds: readonly string[] | null, at: number, until: number = at, where?: { root: string; fold: (p: string) => string; sep: string }): JobAround {
  const ids = projectIds ?? [...all.keys()]
  if (where?.root) {
    const root = where.fold(where.root)
    const inside = root.endsWith(where.sep) ? root : root + where.sep
    const last = Math.max(at, Number.isFinite(until) ? until : at)
    for (const [id, j] of all) {
      if (ids.includes(id)) continue
      const use=folderIndex.get(j.folders)
      if (use && use.fold===where.fold && use.sep===where.sep) {
        for (let i=firstPath(use.paths,inside); i<use.paths.length && use.paths[i].key.startsWith(inside); i++) {
          const f=use.paths[i]
          if (f.to && last >= (f.from ?? 0) && at <= f.to) return 'some'
        }
      } else if (j.folders.some((f) => !!f.to && last >= (f.from ?? 0) && at <= f.to && where.fold(f.path).startsWith(inside))) return 'some'
    }
  }
  let unread = projectIds === null && all.size === 0
  let left = false
  let early = false
  const end = Math.max(at, Number.isFinite(until) ? until : at)
  const within = (spans: readonly { from: number; to: number }[] | undefined): boolean => !!spans?.some((s) => end >= s.from && at <= s.to)
  for (const id of ids) {
    const j = all.get(id)
    if (!j) {
      unread = true
      continue
    }
    if (within(j.spans)) return 'some'
    if (within(j.leftSpans)) left = true
    if (at < (j.wholeFrom ?? (j.listFrom !== undefined ? Infinity : 0))) early = true
  }
  return unread ? 'unknown' : left ? 'left' : early ? 'early' : 'none'
}

// The same question about something in a project's own folder, as the app asks it (diskClean.ts jobAround; the test
// desks ask it the same way): the project's own jobs, and any other project's job that wrote in this folder.
// `readings`: each project's jobs as read for this look. `everyId`: every project there is.
// A project with no reading is not a project with no jobs: one of its jobs on hold may have written in this folder.
// So unless this project's own answer is already the most careful one, the answer is then 'unknown', and nothing in
// the folder goes by itself. Found by the second safety check's last look (12 Nov 2026, S11): the run right after a
// project's jobs ended read that project's jobs alone, and the other projects were asked from whatever had been read
// of them earlier, or not at all when nothing had been read since Evani.App started.
export function jobAroundProject(readings: ReadonlyMap<string, JobsSeen>, projectId: string, everyId: readonly string[], at: number, until: number | undefined, where?: { root: string; fold: (p: string) => string; sep: string }): JobAround {
  const own = jobAroundIn(readings, [projectId], at, until, where)
  if (own === 'some' || own === 'unknown') return own
  return everyId.some((id) => id !== projectId && !readings.has(id)) ? 'unknown' : own
}

// The same question about something in a place of Evani.App's own (its work folder), as the app asks it (diskClean.ts
// jobAround; the test desks ask it the same way). `works`: each checkout's own work folder (`root`), with the project
// it belongs to and the checkout itself. For something in a checkout's work folder: that project's jobs, any other
// project's job that wrote in that work folder or in the checkout, and 'unknown' while a project has no reading.
// In no checkout's work folder: every project's jobs. Found by the final look (12 Nov 2026, F2: S10's and S11's twin):
// only the owning project's jobs were asked, so bulk in its work folder that a paused job of another project may have
// made went on the owner's press, and a project that was not read counted as one with no jobs.
type CheckoutSet = { id:string; path:string; trees:readonly string[] }
type WorkInfo = { id:string; root:string; checkout:string }

// Each dev work root is a direct child of the configured base. Preserve
// the previous first-match order even for nested or shared roots. Only
// path derivations are cached. Every query uses the current job reading.
export function createWorkLookup(rootOf:(checkout:string)=>string, fold:Fold, sep:string) {
  if (sep.length!==1) throw Error('A single folder separator is required')
  let inputs: readonly CheckoutSet[] = []
  let context: string | undefined
  let roots = new Map<string,{ index:number; work:WorkInfo }>()
  return (list:readonly CheckoutSet[], env:string, abs:string): WorkInfo[]=>{
    if (context!==env || inputs.length!==list.length || list.some((item,i)=>
      inputs[i].id!==item.id || inputs[i].path!==item.path ||
      (inputs[i].trees!==item.trees && (inputs[i].trees.length!==item.trees.length ||
        item.trees.some((t,k)=>inputs[i].trees[k]!==t))))) {
      const next = new Map<string,{index:number;work:WorkInfo}>()
      let index=0
      for (const p of list) for (const checkout of [p.path,...p.trees]) {
        try {
          const root=rootOf(checkout)
          const key=fold(root)
          if (!next.has(key)) next.set(key,{index:index++,work:{id:p.id,root,checkout}})
        } catch { /* No dev work folder can be derived for this checkout. */ }
      }
      // treesOf returns a new list on its next refresh. Never retain a list
      // the caller can still change in place without invalidating the index.
      inputs=list.map(p=>({...p,trees:Object.isFrozen(p.trees)?p.trees:[...p.trees]}))
      context=env
      roots=next
    }
    const key=fold(abs)
    let match=roots.get(key)
    for (let at=key.indexOf(sep); at>=0; at=key.indexOf(sep,at+sep.length)) {
      const parent=roots.get(key.slice(0,at))
      if (parent && (!match || parent.index < match.index)) match=parent
      const through=roots.get(key.slice(0,at+sep.length))
      if (through && (!match || through.index < match.index)) match=through
    }
    return match?[match.work]:[]
  }
}

export function jobAroundPlace(
  readings: ReadonlyMap<string, JobsSeen>,
  everyId: readonly string[],
  works: readonly { id: string; root: string; checkout: string }[],
  abs: string,
  at: number,
  until: number | undefined,
  o: { fold: (p: string) => string; sep: string }
): JobAround {
  const key = o.fold(abs)
  for (const w of works) {
    const root = o.fold(w.root)
    if (key !== root && !key.startsWith(root.endsWith(o.sep) ? root : root + o.sep)) continue
    const here = jobAroundProject(readings, w.id, everyId, at, until, { root: w.root, fold: o.fold, sep: o.sep })
    if (here === 'some' || here === 'unknown') return here
    // (A job of another project that wrote in the checkout itself may have built into its work folder.)
    return jobAroundIn(readings, [w.id], at, until, { root: w.checkout, fold: o.fold, sep: o.sep }) === 'some' ? 'some' : here
  }
  return everyId.length ? jobAroundIn(readings, everyId, at, until) : 'unknown'
}

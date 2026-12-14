// Which job an owner-approved admin yes belongs to (SAFE-33; M1 of the 18 Nov 2026 security review,
// .evani/tmp/admin-per-job-review/FINDINGS.md, and R2-M1, R2-M2, R2-S1 of the second review,
// .evani/tmp/admin-per-job-review2/FINDINGS.md). A yes binds to the exact job and task Evani.App itself recorded: the
// worker that asked, and the one worker Evani.App itself handed that very job over to. Nothing else shares it.
//
// A thread's `continues` links (src/shared/threadChain.ts) are made in many ways, and most of them come from agents: a
// carry-on tag or link line in a new worker's brief, a named task, a named hand-over, the orchestrator's
// thread_edit carried_on, thread tidying, a repair that matched runs after the fact. Any of those could put a worker with
// a different task into an approved job's thread. So the job is NOT the thread here. It is the chain of runs joined by an
// Evani.App hand-over mark (`appHandover` on the new run, written only by activity.ts at the moment of linking, by
// `appHandoverFor` below), and a mark is written only against Evani.App's own hand-over record (`ExpectedCarryOn`):
//   - the record is made by Evani.App's own hand-over code of that very worker, and only there (addinHooks.ts: the owner's
//     worker or model switch, a full memory; askFirstControl.ts: the owner's ask-first Yes), never from words. It names
//     the worker handed over by id, its task line, its job and request ids and the worker types the carry-on may be, and
//     keeps the carry-on brief Evani.App wrote for it;
//   - the carry-on must link to exactly that worker, have exactly that task line (only spaces and case may differ: never
//     "shares a word"), be one of those worker types, have that job and request, start within EXPECT_MS of the record,
//     and carry Evani.App's own brief for it unchanged. An Evani.App start that sets the link itself must also hand over
//     the record's own id;
//   - a record is used once: the first start that matches it takes the mark, and no later start can.
// A named task or hand-over, a custom tab's helper or its replacement, a relink, a repair (thread_restart fresh), a job
// picked back up after a failure, an owner's message to an ended helper and anything recorded by hand never mark one,
// and a later relink drops the mark. A worker the chain doesn't reach is a job of its own: it asks again.
//
// What this can't stop (step A's documented limit, docs/admin-prompts.md): the orchestrator writes every worker's brief,
// a real carry-on's too. One that starts, at the moment Evani.App hands an approved job over, a worker with that job's
// exact task line, worker type and job and Evani.App's own hand-over brief word for word, in place of the real carry-on,
// takes that place, once; the yes is then shown as joined (its own admin-log line, a line in the chat, the workers on
// Settings and the phone), so the owner can see it and revoke it.
//
// Pure: no Electron (tests/adminJobs.test.mjs runs it through the real activity.ts linking).

export type AppHandoverHow = 'switch' | 'memory' | 'handed-over' | 'resume' | 'fresh'

/** On a run: Evani.App itself handed `from`'s task to it (written by activity.ts only). `id`: the record it used. */
export interface AppHandover {
  from: string
  at: number
  how: AppHandoverHow
  id?: string
}

/** How long Evani.App's hand-over record waits for its carry-on: later, the carry-on asks the owner again. */
export const EXPECT_MS = 30 * 60_000

/**
 * Evani.App's own record of one hand-over of one worker (activity.ts keeps it, in memory only; made by Evani.App's
 * hand-over code alone, never from a brief's words). `by`: who starts the carry-on, the orchestrator from Evani.App's
 * notice or Evani.App itself (that start then hands over `id`).
 */
export interface ExpectedCarryOn {
  id: string
  from: string
  how: 'switch' | 'memory' | 'handed-over'
  task: string
  workers: string[]
  job?: string
  request?: string
  brief: string // whitespace-normalised (briefNorm)
  by: 'orchestrator' | 'app'
  at: number
}

/** How a run's `continues` link was made (activity.ts says which). */
export type LinkVia =
  | 'continuation' // Evani.App's own resume or hand-over registry (completionRequestBridge.ts continueTask)
  | 'brief' // a carry-on tag or link line in the start's brief
  | 'app' // Evani.App started the run itself with the link set in its own code (startOwnSessionRun's `continues`)
  | 'named-task' // a start that names a task by id
  | 'named-handover' // a brief that only names an old helper in its words
  | 'tab' // a custom tab's replacement helper
  | 'relink' // thread tidy, a repair, thread_edit carried_on

export interface ChainLinkRun {
  id: string
  task: string
  startedAt: number
  endedAt?: number
  paused?: boolean
  handedOver?: boolean
  handedOverWhy?: string
  continues?: string
  workerModelJob?: string
  submittedRequest?: { submissionId?: string } | null
  carriedOnBy?: { id?: string }
  appHandover?: AppHandover
  worker?: string
  tabHelper?: unknown
}

/** A task line as compared here: spaces and case only. */
export const taskNorm = (t: string | undefined | null): string => String(t ?? '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase()
/** A brief as compared here: line endings and runs of spaces only. */
export const briefNorm = (t: string | undefined | null): string => String(t ?? '').normalize('NFC').replace(/\s+/g, ' ').trim()

const differs = (a: string | undefined | null, b: string | undefined | null): boolean => !!a && !!b && a !== b

/**
 * The mark for a run just linked to `before`, or undefined when the link doesn't pass a yes on. `expected`: Evani.App's
 * own hand-over record for `before` (activity.ts), if any; `prompt`: the start's brief as the worker gets it (a carry-on
 * reference expanded); `handover`: the record id an Evani.App start handed over itself (the `app` route only).
 */
export function appHandoverFor(o: { via: LinkVia; run: ChainLinkRun; before: ChainLinkRun | undefined; runs: readonly ChainLinkRun[]; now: number; expected?: ExpectedCarryOn; prompt?: string; handover?: string }): AppHandover | undefined {
  const { run, before, expected: e } = o
  if (!before || before.id === run.id || run.continues !== before.id) return undefined
  // A custom tab's helper or its replacement never takes a yes (R2-M2), whatever its brief says.
  if (o.via === 'tab' || run.tabHelper || before.tabHelper) return undefined
  // Only Evani.App's own record of handing over this very worker, never a link's words (R2-M1).
  if (!e || e.from !== before.id || before.handedOver !== true) return undefined
  if (e.by === 'orchestrator' ? o.via !== 'continuation' && o.via !== 'brief' : o.via !== 'app' || !o.handover || o.handover !== e.id) return undefined
  if (o.now < e.at || o.now - e.at > EXPECT_MS) return undefined
  // Once: a hand-over passes the yes on to one carry-on.
  if (o.runs.some((r) => r.id !== run.id && r.appHandover?.from === before.id)) return undefined
  // Exactly the job, request, task and worker type Evani.App recorded at the hand-over.
  if (e.job ? run.workerModelJob !== e.job : differs(run.workerModelJob, before.workerModelJob)) return undefined
  if (differs(run.submittedRequest?.submissionId, e.request ?? before.submittedRequest?.submissionId)) return undefined
  if (!taskNorm(e.task) || taskNorm(run.task) !== taskNorm(e.task) || taskNorm(before.task) !== taskNorm(e.task)) return undefined
  if (!run.worker || !e.workers.includes(run.worker)) return undefined
  // Evani.App's own carry-on brief for it, unchanged (Job lines, the orchestrator's update or the plan note may sit around it).
  if (!e.brief || !briefNorm(o.prompt).includes(e.brief)) return undefined
  return { from: before.id, at: o.now, how: e.how, id: e.id }
}

/** One worker of a job, oldest first: how it joined (undefined for the job's first worker). */
export interface JobChainStep {
  id: string
  task: string
  how?: AppHandoverHow
}

export interface AdminJobOf {
  jobId: string // the job's first worker (the chain's root)
  title: string // its task
  chain: JobChainStep[] // the root to `agentId`, through Evani.App's hand-overs only
}

const MAX_CHAIN = 50

/** The job an agent's call belongs to: followed back through Evani.App's own hand-overs only. null: not a helper's run. */
export function adminJobOfRuns(runs: readonly ChainLinkRun[], agentId: string): AdminJobOf | null {
  if (!agentId || agentId === 'orchestrator') return null
  const byId = new Map(runs.map((r) => [r.id, r]))
  const run = byId.get(agentId)
  if (!run) return null
  const chain: ChainLinkRun[] = [run]
  const seen = new Set([run.id])
  for (let at = run; at.appHandover && at.continues === at.appHandover.from && !at.tabHelper && chain.length < MAX_CHAIN; ) {
    const prev = byId.get(at.appHandover.from)
    if (!prev || seen.has(prev.id)) break
    chain.unshift(prev)
    seen.add(prev.id)
    at = prev
  }
  const root = chain[0]
  return {
    jobId: root.id,
    title: (root.task || 'A job').slice(0, 300),
    chain: chain.map((r, i) => ({ id: r.id, task: (r.task || '').slice(0, 300), ...(i > 0 && r.appHandover ? { how: r.appHandover.how } : {}) }))
  }
}

/** The job's latest worker: from its first worker forward through Evani.App's own hand-overs. */
export function adminJobHead(runs: readonly ChainLinkRun[], jobId: string): ChainLinkRun | undefined {
  let head = runs.find((r) => r.id === jobId)
  if (!head) return undefined
  const seen = new Set([head.id])
  for (let i = 0; i < MAX_CHAIN; i++) {
    const at: ChainLinkRun = head
    const next = runs.find((r) => !seen.has(r.id) && r.continues === at.id && r.appHandover?.from === at.id && !r.tabHelper)
    if (!next) break
    seen.add(next.id)
    head = next
  }
  return head
}

/**
 * Whether a job has ended: its latest worker (through Evani.App's own hand-overs) finished and nobody of the job carries
 * it on. One Evani.App handed over waits for its carry-on (still open) while Evani.App's own hand-over record for it waits
 * (`awaited`: activity.ts appCarryOnAwaited), whatever other starts linked to it meanwhile (R2-M1: another job started in
 * the hand-over turn doesn't end it either). Without one, it is open until another run took that place: the job's yes
 * doesn't follow a carry-on Evani.App didn't make, so the job is over. A job Evani.App no longer knows is never ended
 * here; its time limit still ends it.
 */
export function adminJobEndedRuns(runs: readonly ChainLinkRun[], jobId: string, awaited?: (runId: string) => boolean): boolean {
  const head = adminJobHead(runs, jobId)
  if (!head) return false
  if (head.endedAt === undefined || head.paused) return false
  if (head.handedOver) {
    if (awaited?.(head.id)) return false
    const ids = new Set(runs.map((r) => r.id))
    const by = head.carriedOnBy?.id
    return runs.some((r) => r.id !== head.id && r.continues === head.id) || (!!by && by !== head.id && ids.has(by))
  }
  return true
}

// ---- Words ----

const HOW_WORDS: Record<AppHandoverHow, string> = {
  switch: 'Evani.App handed it over when you switched its worker',
  memory: 'Evani.App handed it over when its memory was full',
  'handed-over': 'Evani.App handed it over',
  resume: 'Evani.App picked it back up',
  fresh: 'Evani.App started a fresh helper for it'
}
export const handoverWords = (how: AppHandoverHow | 'asked'): string => (how === 'asked' ? 'the worker that asked' : (HOW_WORDS[how] ?? 'Evani.App handed it over'))

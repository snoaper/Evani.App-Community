// The computer queue's scheduler (the rules and words: src/shared/computerQueue.ts; wired in computerQueue.ts).
//
// N slots and one line. Event-driven and zero-token: a heavy step asks for a slot (its PreToolUse hook waits on the
// promise, no model call, no polling); a slot is given back when its job finishes, crashes, is stopped, its helper
// ends, or Evani.App starts again (nothing is held across a restart: the hooks that waited died with their sessions).
//   - Order: one numbered list, first come first served: running jobs are 1…R, waiting ones R+1… in the order they
//     asked; a new job joins at the bottom. The owner can move a waiting job up or down. (The earlier priority classes,
//     "Your request / Follow-up / Tidy-up", are gone: a class choice saved by an older version is dropped on load.)
//   - By task (the default) or by project (owner's request, 2026-11-01): by project, the owner orders the projects that
//     have heavy jobs; the waiting job of a higher project starts first, and within a project the line's order holds
//     (the order of the line itself is never rewritten, so switching back to by task gives today's order). The mode and
//     the project order persist. Real CPU room, the one that always runs, the limit and Pause still decide whether it starts.
//   - The limit (1–8; default from the cores) and Pause persist. Lowering the limit never stops a running job: it
//     finishes normally and shows "over the new limit". Pause: running jobs finish, nothing new starts.
//   - A job started in the background (a dev server, a long test run) keeps its slot until that background task ends
//     (Claude Code's task_notification, its <task-notification> turn, or its leaving background_tasks_changed), its
//     programs are gone (processSeen), its helper ends, or Stop; never longer than HOLD_CAP_MS. A foreground job gives
//     it back at its step's end, at its helper's next shell step, when its programs are gone, or past its own time limit.
//   - Never jams (2026-10-30, after every helper waited behind slots nobody held):
//       a helper's own slot never blocks its next heavy step (it starts at once; at most HELPER_MAX_SLOTS each), unless
//       another helper's job has waited OWN_SLOT_FAIR_MS: then it waits its turn in the line (fairness, 2026-11-17);
//       a job whose helper ended or paused, or whose project is paused, gives its slot back and never starts (held());
//       one job is never in both lists, nor twice in one.
//   - Stepping aside at a safe point (By project only; owner's request, 2026-11-01): while a higher-ranked project has a
//     job waiting, the lowest-ranked running jobs that have a safe point are marked (stepAside, shown on their rows) and
//     give up their place when their command finishes; nothing is ever stopped midway. Their helper's next heavy step,
//     and the next step of a lower-ranked helper that already holds a place, waits in line (its step check: the step it is
//     on has finished) ahead of its project's other waiting work, then carries on from where it stopped. As soon as no
//     higher job waits, such a held step starts as it always would have. The safe points by kind: src/shared/computerQueue.ts.
//   - The lightning (owner's request, 2026-11-01; src/shared/requestBoost.ts): a request row of the Threads tab switched on
//     goes before every other job, in both modes and above the project order. Its jobs are the helpers shown under that
//     row (QueueDeps.rows, the tab's own grouping). Only one request has it at a time, across all projects; inside a
//     request the line's order holds. Other running work steps aside for it at its safe point, never killed. The boost is
//     saved, and switches itself off once every task of its request has finished. Pause, the limit, the one that always
//     runs and the CPU-room check apply as before.
//     Prior art: Kubernetes' priority-sorted pending queue and its victims' graceful termination period, and Slurm's
//     GraceTime (a preempted job runs on for a while). Unlike both, the grace never ends in a kill, CANCEL or REQUEUE
//     (each would lose or redo work): a job with no safe point is treated like a "non-preemptible" one and runs to its end.
//
// Pure: no Electron, no fs (tests/computerQueue.test.mjs drives it with a fake clock and store).

import type { AuditRecord } from './computerQueueLog'
import { GPU_JOB_LIMIT, GPU_OUTSIDE_WAIT_MS, gpuHeavyText } from '../shared/gpuBrowserFlags'
import type { BoostRow, BoostView } from '../shared/requestBoost'
import {
  KIND_CORES, LIMIT_MAX, PROJECT_ORDER_KEEP, SMALL_MEMORY_BYTES, isAppWindowKind, SAFE_POINT_KINDS, clampLimit, costWords, defaultLimit, heavyOfKind, isMergeGateCheck, isQueueMode, jobCost, moveInList, shownCommand,
  type CpuHold, type JobCost, type HeavyCommand, type HeavyKind, type QueueEntryView, type QueueMode, type QueueOutsideView, type QueuePriority, type QueueProjectView, type QueueView
} from '../shared/computerQueue'

// ---- Real headroom (2026-10-31) ----
// The slot limit alone let 4 test runs (16 test workers on 16 cores) start while other projects already used 35-60% of
// the CPU, and anything a helper ran that the heavy list doesn't name (renders, python, design-studio scripts) never
// counted at all. Now:
//   - A job starts only while the PC's CPU plus the job's own share (KIND_CORES) stays within the owner's budget, and
//     only once a reading taken after the last start shows that start (ADMIT_SETTLE_MS). One job always runs, whatever
//     the load: helpers never wait forever on a PC other projects keep busy. A held line looks again every RECHECK_MS.
//   - Every other shell command a helper starts is watched (noteCommand). One whose process tree keeps more than
//     ADOPT_CORES busy joins its helper's row as a running job ('program', adopted): it counts toward the limit and
//     can be stopped like any other. It never waits (it already runs); it holds back the jobs behind it.
//   - A helper that ends leaves its still-running background jobs and adopted programs on its row as leftovers until
//     their programs end (seen gone, or their cap), visible and stoppable; nothing it started runs uncounted.
export const ADMIT_SETTLE_MS = 10_000
// Slots that follow the room (2026-11-13): the default (a quarter of the cores, at most 4) was never an owner's choice, and
// on a 16-core PC at 39% CPU with 27 GB free it kept 16 jobs waiting behind 4 test runs. While the owner hasn't set a
// number, a job past the default starts only on a known CPU reading taken at least EXTRA_SETTLE_MS after the last start
// (a test run takes a while to show its full load), with the PC's CPU plus its share within the budget and memory under
// it; never more than LIMIT_MAX. The graphics card's one-at-a-time bound and the owner's own number are untouched.
export const EXTRA_SETTLE_MS = 30_000
// The wait for a reading that shows the last start always ends (3 Dec 2026): a reading source whose time stops moving
// (a look that hangs, a clock that never passes the start) would otherwise hold every job behind "waiting a few seconds
// for the CPU reading" for good. Past SETTLE_CAP_MS after the last start, the latest known reading decides.
export const SETTLE_CAP_MS = 90_000
// ---- Costs, backfill and blocking work first (owner's request, 2026-11-17; the throughput programme's job 01) ----
//   - A job's share is its cost (src/shared/computerQueue.ts jobCost): min(its kind's cores, the test files it names or
//     selects, its declared concurrency). A one-file check costs 1 core, not a test run's 4.
//   - Backfill (replaced 11 Dec 2026 by "Starting by estimate" below: any later job that fits starts, and room is kept for
//     the head after HEAD_RESERVE_MS instead of nothing overtaking it). BACKFILL_AGING_MS now only places a merge-gate
//     check behind a job that has waited that long at the head (enqueue).
//   - Blocking work first: a helper's merge-gate check (src/shared/computerQueue.ts isMergeGateCheck), the last step
//     before its task completes, joins the line ahead of ordinary waiting work (after the lightning, which the line's
//     order already puts first; never ahead of a job that has aged). The owner can still move it like any job.
//   Ideas only, no code copied: Slurm's backfill and age factor
//   (https://docs.hpc.gwdg.de/how_to_use/slurm/how_scheduling_works/index.html); Bazel's per-test cores (see jobCost).
//   Never stops or slows a running job to make room; a lower estimate never lets the PC past the budget (roomFor).
/** How long a held job at the head of the line lets smaller jobs start ahead of it (backfill) before nothing overtakes it. */
export const BACKFILL_AGING_MS = 5 * 60_000
export const RECHECK_MS = 15_000
export const ADOPT_CORES = 1
export const DEFAULT_BUDGET = 80

// The Bash tool's longest background run is 2 hours; a little more for its notification to land (workerWaitCore.ts).
export const HOLD_CAP_MS = 2 * 60 * 60_000 + 10 * 60_000
// An OpenAI helper's step can't wait long in its hook (codexGuardCore.ts): its place is kept this long for its retry.
export const KEEP_PLACE_MS = 5 * 60_000
// How long a Claude helper's step check may wait for its slot (the hook's own timeout, in seconds): past it, Claude Code
// stops waiting on the check and the step runs, so it is long enough to cover a full queue of the longest commands.
export const QUEUE_HOOK_TIMEOUT_S = 3 * 60 * 60
// Kept for older imports: priorities are no longer kept (one list, first come first served).
export const PRIORITY_KEEP_MS = 14 * 24 * 60 * 60_000
// A helper holds at most this many slots: its next heavy step lets its oldest background one go (the command runs on).
export const HELPER_MAX_SLOTS = 2
// A foreground step that never said it ended gives its slot back this long after its own time limit (Claude Code moves
// a command past its limit to the background and says so at its end, so this only fires when that end was lost).
export const FOREGROUND_GRACE_MS = 2 * 60_000
// The Bash and PowerShell tools' default and longest time limits.
export const STEP_DEFAULT_MS = 2 * 60_000
export const STEP_MAX_MS = 10 * 60_000
// Its programs looked for and not found this many times in a row (and not before it ran this long): gone.
export const GONE_LOOKS = 2
export const GONE_MIN_AGE_MS = 30_000
// A helper whose heavy step stepped aside: its next heavy step goes first in its project if it asks within this long.
export const STEP_ASIDE_KEEP_MS = 30 * 60_000
// Starvation fixes (2026-11-17, the orchestrator's report: "1 running + 2 started outside the queue, 14 waiting (limit 2)",
// the head waiting 1448 s, nothing admitted for 25 minutes):
//   - A program started outside the queue takes a slot only while it keeps at least OUTSIDE_SLOT_CORES busy (or has no
//     CPU reading: in doubt it counts). A leftover test browser's graphics process at 0% or a rustc at 2% of the PC held a
//     slot each; their load is still in the PC's CPU reading, which every start is checked against (roomFor), and the
//     graphics card's bound still counts them (gpuStartedOutside). Nothing outside the queue is ever stopped.
//   - A helper that already holds a slot no longer skips the line once another helper's job has waited OWN_SLOT_FAIR_MS:
//     its next heavy step then waits its turn like any other (one helper was let in again and again while 14 waited).
//     Its own slot still frees as before (its step's end, its background task's end), so it never waits on itself forever.
export const OUTSIDE_SLOT_CORES = 1
export const OWN_SLOT_FAIR_MS = 5 * 60_000
// ---- The merge line first (10 Dec 2026) ----
// The merge line's check of a candidate (computerQueue.ts queueMergeLine: `lineGate`) waited 96 minutes and more without
// ever starting: By project, with another project ranked above Evani.App, each time that project's running job ended the
// next of its many waiting jobs was let in ("always one running", CPU 100%), and the line's check never reached the head.
// Every branch behind it waited too. One merge unblocks many helpers, so a line gate now outranks every job but the
// lightning's (`standing`), in both modes: it goes first in the line, a running job with a safe point steps aside for it at
// that point (never stopped midway), and a helper that holds a place waits behind it. The PC budget, memory, the graphics
// card, the limit and Pause still decide when it starts; its wait is now the rest of what already runs, not every job the
// PC is given meanwhile.

// ---- Starting by estimate (11 Dec 2026; the owner's rule for a busy computer) ----
// The stall: "Heavy jobs at once" was 6, yet one job ran while 13 waited, the oldest 164 minutes, until the owner switched
// holding off. Every start that morning went through "always one running" (computer-queue.log, 06:16-08:23): the check
// was the PC's whole reading plus the job's share, the reading sat at 70-100% with one test run or build going, so no
// second job ever fitted; the head of the line, held more than BACKFILL_AGING_MS, then let nobody pass it, so the line
// went single file; By project the top project's newer jobs went next each time, and a step its helper had left kept its
// place at the front. The owner's rule (his words): "estimate how much resource they're going to use, and then start them
// based on that. So if there's a priority in slot number six, but it will fit, then you start it." So:
//   - Each job has an estimate: its cores from its kind and class (jobCost), blended (EST_ALPHA) with what past runs of
//     the same kind and class were seen using (processSeen's looks, kept with the settings as `est`); its memory from its
//     kind (KIND_MEM_BYTES) or what it says (memNeedBytes); the graphics card's one-at-a-time bound as before.
//   - A job fits when the load besides the queue's own jobs (the reading less what they were seen using), plus every
//     running job at its estimate, plus its own estimate stays within the budget, and its memory fits. A job just started
//     counts by its estimate at once, so several start in one look (no wait for the reading to show each start).
//   - Every waiting job that fits starts, in the line's order, even past an earlier one that doesn't fit (backfill). The
//     first that doesn't fit is the head; once it has waited HEAD_RESERVE_MS, room (its cores and a place) is kept for it:
//     later jobs start only if they fit beside it, so it can't wait forever (and with nothing else running, the one that
//     always runs is the head). A job that outranks the ones behind it (the lightning, the merge line's check, a higher
//     project By project) has its room kept at once.
//   - A step its helper has left (the helper took a newer shell step ORPHAN_GAP_MS or more after it asked) is set aside:
//     listed last, it never starts, holds a place or blocks; it goes when its helper ends. Nothing is cancelled for it.
//   - While jobs are held on purpose with places free, the panel says why above the Waiting list (view.heldNote).
// The limit, Pause, holding, the budget, memory over the budget and "always one running" are unchanged.
/** How long the job first in line may be passed by smaller jobs that fit before room is kept for it. Ten minutes: about
 * two of the longest usual test runs (1-5 minutes in the log), so small jobs fill the gaps while a big one waits, and the
 * big one waits at most this long plus the rest of what already runs. */
export const HEAD_RESERVE_MS = 10 * 60_000
/** A helper's waiting step counts as left once the same helper takes another shell step this long after it asked. */
export const ORPHAN_GAP_MS = 10_000
/** How much one finished run moves its kind's estimate. */
export const EST_ALPHA = 0.3
export const EST_KEEP = 40
export const EST_MIN_CORES = 0.25
/** A running job's own reading counts for this long after its last look. */
export const USE_FRESH_MS = 150_000
/** The memory a heavy job of each kind is expected to take at most, when it doesn't say. */
export const KIND_MEM_BYTES: Record<HeavyKind, number> = {
  tests: 1.5 * 1024 ** 3, build: 2 * 1024 ** 3, typecheck: 1.5 * 1024 ** 3, check: 0.5 * 1024 ** 3, devServer: 0.5 * 1024 ** 3,
  program: 1024 ** 3, export: 1024 ** 3, sound: 0.25 * 1024 ** 3, render: 2 * 1024 ** 3
}

/**
 * A job Evani.App itself starts and ends (the merge line's check, its own re-check of a worker's check, an Evani.commons
 * load): no helper's step, so no step limit, no "its step ended" and no programs to look for. It keeps its place until its
 * caller releases it, up to `holdMs` (the caller's own longest run, plus a margin) as the outer guard. `lineGate`: the
 * merge line's own check, which goes before every other job but the lightning's (the top of this file's "merge line first").
 */
export function appRunJob(o: { id: string; projectId: string; projectName?: string; thread: string; command: string; heavy: HeavyCommand; priority: QueuePriority; holdMs: number; cores?: number; gpu?: boolean; lineGate?: boolean }): JobInput {
  return {
    id: o.id, projectId: o.projectId, projectName: o.projectName, runId: o.id, thread: o.thread, command: o.command, heavy: o.heavy, priority: o.priority,
    traceable: false, holdMs: Math.max(60_000, Math.floor(o.holdMs)),
    ...(o.cores ? { cores: Math.max(1, Math.floor(o.cores)) } : {}),
    ...(o.gpu ? { gpu: true } : {}),
    ...(o.lineGate ? { lineGate: true } : {})
  }
}

// Why a helper's own Threads row keeps its heavy step from a slot (computerQueue.ts heldReason), else null: paused, or
// ended or archived (an archived helper's step is taken out of the line as "its helper ended").
export function runHeldWhy(run: { paused?: unknown; endedAt?: number; archived?: unknown } | undefined): string | null {
  if (!run) return null
  if (run.paused) return 'its job was paused'
  if (run.endedAt || run.archived) return 'its helper ended'
  return null
}

/**
 * The pause gate as one helper's heavy step sees it (toolGate.ts): `closed` its project's gate is closed (Pause, a usage
 * pause, Restart & update's safe pause); `survives` this helper keeps running through Restart & update, so the gate lets
 * its steps through (toolGate.ts survives); `jobPaused` its own job is paused.
 */
export interface GateView { closed: boolean; survives: boolean; jobPaused: boolean }
/**
 * Why the pause gate keeps a helper's heavy step from a slot, else null. A helper that keeps running through Restart &
 * update is not paused: its heavy step waits its turn like any other (2026-11-19: the queue asked only "is its project
 * closed?", so during the update's safe pause every heavy step of those helpers left the line at once, "waited 0s", and
 * each retry met the same check: 4-5 refusals in a row for one command).
 */
export function gateHeldWhy(g: GateView): string | null {
  if (g.closed && !g.survives) return 'its project is paused'
  if (g.jobPaused) return 'its job was paused'
  return null
}
/**
 * A heavy step that arrives while its work is paused (and its helper doesn't keep running through Restart & update): the
 * pause gate refuses it with its own words; it never joins the line, so only a step that was really waiting when the
 * pause began is told the restart's words (RESTARTED_WORDS). A job paused on its own is left to the queue (JOB_PAUSED_WORDS).
 */
export const arrivesPaused = (g: GateView): boolean => g.closed && !g.survives

export interface SavedQueue {
  v: 1
  limit?: number // unset: the default for this computer
  paused?: boolean
  hold?: false // the owner's "Hold heavy jobs in the queue" switched off (unset: on, the default)
  by?: 'project' // the owner's "By project" (unset: by task, the default)
  projectOrder?: string[] // project ids, first goes first; kept also while a project has no heavy job
  pinned?: string[] // the ones the owner placed (moved): they stay listed while idle. Unset (older file): all of projectOrder
  boostNoCard?: true // the owner pressed "Don't show this again" on the card shown before the lightning goes on
  boosted?: BoostView[] // the request row with the lightning on (at most one; an older file may list several: the latest is kept)
  dropped?: Record<string, number> // projects the owner took off the ranking (when): back only when active again, at the bottom
  runPriority?: Record<string, { p: QueuePriority; at: number }> // older versions only: dropped on load
  est?: Record<string, { cores: number; n: number; at: number }> // what past runs of each kind and class used ("Starting by estimate")
}

export interface JobInput {
  id: string // the step's tool use id (unique)
  projectId: string
  projectName?: string
  runId: string
  thread?: string
  command: string
  heavy: HeavyCommand
  priority: QueuePriority // from its helper (priorityFor): shown nowhere now, kept for the records
  engine?: 'claude' | 'codex'
  sessionId?: string // the Claude Code session that runs it (its background_tasks_changed)
  stepLimitMs?: number // its step's own time limit (the tool's timeout); unset: STEP_DEFAULT_MS
  traceable?: boolean // its programs can be found by its command line (Git Bash's "eval '<command>'")
  cores?: number // the cores it keeps busy, when not its kind's usual share (a Motion export: one per section)
  sections?: number // a Motion export made in sections at the same time
  // The memory it is expected to need at most (a Motion export: src/shared/motionMemory.ts exportMemoryNeed). Such a job
  // starts only with that much room within the owner's budget: always, whatever "Hold heavy jobs" says (memShortFor).
  memNeedBytes?: number
  gpu?: boolean // a heavy graphics-card job (a test browser that renders, a GPU render or model): GPU_JOB_LIMIT at once (SAFE-17)
  // A job Evani.App runs itself (appRunJob): it always gives its place back when it ends (release), so the place is kept
  // until then, at most this long from its start; never the 2-minute step limit of a helper's shell step.
  holdMs?: number
  // It already runs: it was started before this queue knew of it and taken back (the merge line's check after a restart,
  // mergeLine.ts). It takes its place at once, over the limit if need be, since its programs use the PC either way.
  alreadyRunning?: boolean
  // The merge line's own check (queueMergeLine): it outranks every job but the lightning's, in both modes ("the merge line
  // first", above). Room, memory, the graphics card, the limit and Pause still decide when it starts.
  lineGate?: boolean
}

interface Job extends JobInput {
  seq: number
  queuedAt: number
  startedAt?: number
  taskId?: string
  background?: boolean
  stepDone?: boolean // its tool call returned (it may run on in the background)
  admit?: (ok: boolean) => void
  promise?: Promise<Admission>
  capTimer?: () => void
  seenAlive?: boolean // its programs were found at least once
  missed?: number // looks in a row that didn't find them
  inTaskSet?: boolean // its background task was in a background_tasks_changed list
  adopted?: boolean // it never asked: a heavy program its helper started (noteCommand → commandsSeen)
  leftover?: boolean // its helper ended or let it go; it stays until its programs end
  pids?: number[] // its programs, when a look found them (Stop ends them when its task can't be stopped)
  under?: number // found by ancestry under its helper's engine (WatchInput.under)
  loggedWait?: boolean // the admission log said it waits (its start is logged too)
  admitNote?: string // why it was admitted, for the admission log
  parallelCap?: number // set when it got in through "always one running" over the budget: at most this many parallel workers
  exitCode?: number | null // its step's exit code when its end said
  // By project: paused work. Its helper's last heavy step stepped aside, or its helper already holds a place but a higher
  // project waits (heldBack: it would have skipped the line). It waits first in its project.
  pausedTurn?: boolean
  heldBack?: boolean
  cost?: JobCost // its class and cores (jobCost), worked out once
  gate?: boolean // a helper's merge-gate check: blocking work, first in the line after the lightning
  heldSince?: number // when it was first held for room at the head of the line (aging: BACKFILL_AGING_MS)
  memWait?: string // waiting for memory room (memShortFor), in words
  waitWhy?: string // why the last look held it, in words (the admission log)
  setAside?: boolean // its helper has left this step (a newer shell step came): never starts, holds a place or blocks
  firstSample?: { at: number; cpuMs: number } // its programs' first and last looks (processSeen): what it used
  lastSample?: { at: number; cpuMs: number }
  useCores?: number // the cores it kept busy between its last two looks
}

/** A helper's shell command that didn't ask for a slot, watched in case it turns out heavy. */
export interface WatchInput {
  id: string // its step's tool use id
  projectId: string
  projectName?: string
  runId: string
  thread?: string
  command: string
  engine?: 'claude' | 'codex'
  // Its helper's engine program (a session of its own on the helper host): its programs are found by ancestry, the
  // engine's PowerShell and cmd shells (bgTreeCore.ts shellTreeUnder), not by its command line. One watch per helper.
  under?: number
}
interface Watch extends WatchInput {
  at: number
  last?: { at: number; cpuMs: number }
}
/** One look at a command's programs: its whole tree's CPU time so far and its programs; null: none found. */
export type CommandSample = { cpuMs: number; pids: number[] } | null

export interface QueueDeps {
  now(): number
  cores: number
  load(): SavedQueue | null
  save(s: SavedQueue): void
  changed?(): void
  schedule?(at: number, fn: () => void): () => void
  // A running job was stopped by the owner: stop its command where possible (its background task, by id; or its
  // programs by id when it has no task to stop, such as an adopted program or a leftover of an ended helper).
  stopCommand?(job: { projectId: string; runId: string; taskId?: string; id: string; pids?: number[]; leftover?: boolean; command?: string; thread?: string }): void
  // The whole PC's CPU use now (0-100) and when it was read; null: not known (the slot limit alone decides). `cores`: the
  // cores the load is of and a job's share is taken of (default `cores` above: the main cores while helpers' work is kept
  // to them); `basis`: what it counts besides the average, in words (small cores, the processor queue: cpuLoadCore.ts).
  cpu?(): { percent: number; at: number; cores?: number; basis?: string } | null
  // The owner's budget in percent (default DEFAULT_BUDGET).
  budget?(): number
  // The whole PC's memory in use now (0-100); null: not known. Over the budget, new heavy jobs wait (see SAFE-20); one
  // always runs.
  ram?(): number | null
  // A running job ended: `why` as the queue says it ("its programs have ended", "stopped by you"...), with the ids of its
  // programs its looks found, so what they left running can be closed (procRegistry.ts closeJobTree).
  ended?(job: { id: string; projectId: string; runId: string; pids?: number[]; startedAt?: number; queuedAt?: number }, why: string): void
  log?(line: string): void
  // The admission log (computerQueueLog.ts): one record per decision, start and end of a job.
  audit?(r: AuditRecord): void
  /**
   * Why a job may not use a slot now, or null: its helper ended, was stopped or paused (owner pause, update pause), or its
   * project is paused. Such a job gives its slot back and never starts (asked at every start and every sweep).
   */
  held?(job: { projectId: string; runId: string }): string | null
  // The open projects (id and name): names for the By project list, and which ids still exist (chats are not projects).
  projects?(): { id: string; name: string }[]
  // Per project, when a helper or thread last worked in it (`at`) and when a helper last started there (`startedAt`), ms.
  // The By project list holds the projects active in the last 24 hours (the app's own run records: src/main/computerQueue.ts).
  recent?(): Record<string, { at: number; startedAt: number }>
  // The request rows of a project's Threads tab and the helpers shown under each (src/shared/requestBoost.ts boostRows), from
  // the last look the app took (cheap: no work here); null: not known yet (a boost is then kept as it is).
  rows?(projectId: string): BoostRow[] | null
  // Heavy programs helpers started outside the queue (computerQueueOutsideCore.ts, from the processes panel), given the
  // queue's own running jobs so a program one of them counts is left out. They count toward the limit (2026-11-01); the
  // one that always runs still starts with none of the queue's own running. Cheap: the panel's last look, no new work.
  outside?(running: readonly { id: string; projectId: string; runId: string; startedAt?: number; pids?: number[] }[]): QueueOutsideView[]
  // Programs that render on the graphics card and hold its place though `outside` leaves them out: a test browser that is
  // quiet on the CPU while the card is busy, or one inside a running job that isn't a graphics-card job
  // (computerQueueOutsideCore.ts gpuHolders). They count toward the graphics-card bound only (SAFE-17). Cheap, like outside.
  gpuHolders?(running: readonly { id: string; projectId: string; runId: string; startedAt?: number; pids?: number[]; gpu?: boolean }[]): number
  // The computer's memory: 8 GB or less makes the default 1 (defaultLimit).
  memBytes?: number
  // Why only one heavy job may run just now, whatever the limit, in plain words (memory is short, or a careful start after
  // closing unexpectedly twice: systemMemory.ts oneAtATimeWhy), or null. Cheap: no work here.
  oneAtATime?(): string | null
  // The PC's memory now (total, and available without the system struggling: systemMemory.ts memoryNow); null: not known.
  // Read only for a job that says its memory (memNeedBytes).
  memory?(): { totalBytes: number; availBytes: number } | null
}

// ---- Memory room (2026-12-08) ----
// One Evani.Motion export, admitted while "Hold heavy jobs" was switched off (so with no room check at all) and counted as
// six cores and no memory, took the PC from 24 GB free to 148 MB. A job that says how much memory it needs (memNeedBytes)
// now starts only when that much is free within the owner's budget, after what jobs started in the last MEM_PROMISE_MS
// were promised (their memory may not show yet). This check is a separate safety that always runs: switching holding off
// still lets every other job start at once and changes nothing about the CPU; only such a job waits for memory, and the
// queue's decision line says so. It waits (never refused); Stop on its row ends it.
export const MEM_PROMISE_MS = 3 * 60_000
const GiB = 1024 ** 3
export const memGbWords = (b: number): string => `${(Math.max(0, b) / GiB).toFixed(1)} GB`

// ---- Why a waiting step left the line, in the words its helper is told (2026-11-17: a Restart & update cancelled
// every waiting step and each helper read "it was stopped, or its job ended or paused") ----
// Only a step that was really waiting in the line when Restart & update paused its work gets these words, once: a step that
// arrives while its work is paused is never put in the line (computerQueue.ts computerQueueHook gets the pause's own words),
// and a helper that keeps running through the update keeps its place (gateHeldWhy).
export const RESTARTED_WORDS =
  "Evani.App is restarting for an update and took this heavy step out of the line before its turn came, so it was not run. Nothing is wrong: run the same command once more when you carry on, and it will wait its turn as usual."
export const STOPPED_WORDS = 'The owner stopped this heavy step in the computer queue before it started, so it was not run. Run it again only if your task still needs it.'
export const JOB_PAUSED_WORDS = 'Your job was paused before this heavy step’s turn came, so it was not run. Run it again once your job carries on.'
export const ENDED_WORDS = 'Your helper session ended before this heavy step’s turn came, so it was not run.'
export const LEFT_KEEP = 500
/**
 * The words for a step taken out of the line before it started: `why` as the queue recorded it (release), `gate` the
 * update pause's code now (toolGate.ts GateCode). null: the step check's general words (TAKEN_OUT).
 */
export function takenOutWords(why: string | undefined, gate: string | null | undefined): string | null {
  const updating = gate === 'update-pause' || gate === 'update-wait'
  if (updating && (why === 'its project is paused' || why === 'its job was paused')) return RESTARTED_WORDS
  if (why === 'stopped by you') return STOPPED_WORDS
  if (why === 'its job was paused') return JOB_PAUSED_WORDS
  if (why === 'its helper ended') return ENDED_WORDS
  return null
}

/** "Active in the last 24 hours": how long a project stays in the By project list after its last work. */
export const RECENT_MS = 24 * 60 * 60 * 1000

export type Admission = 'admitted' | 'cancelled'

/**
 * The parallelism cap of a job let in over the budget ("always one running"): about half the logical CPUs, at least 1,
 * so two such jobs can't both use every CPU (the 2026-11-08 freeze). Normal admission has no cap (undefined).
 */
export function overBudgetParallelCap(cores: number): number {
  const n = Number.isFinite(cores) ? Math.floor(cores) : 1
  return Math.max(1, Math.floor(n / 2))
}

/** Whether a shell command runs the project's tests (npm test / npm run test:quick, node --test, scripts/test.mjs). */
export function isTestCommand(command: string): boolean {
  return /\bnpm(?:\.cmd)?\s+(?:run\s+)?test\b|\bnode\b[^\n]*--test\b|\bscripts[\/]test(?:\.mjs)?\b/.test(command)
}

/**
 * The command a job let in over the budget runs: a test command gets EVANI_TEST_CONCURRENCY=<cap> set in front of it
 * (PowerShell syntax for PowerShell, POSIX for Bash), so scripts/test.mjs runs at most that many files at once.
 * null: leave the command as it is (no cap, or not a test command).
 */
export function cappedTestCommand(toolName: string, command: string, cap: number | undefined): string | null {
  if (!cap || !Number.isFinite(cap) || cap < 1 || !isTestCommand(command)) return null
  const n = Math.floor(cap)
  return (toolName === 'PowerShell' ? `$env:EVANI_TEST_CONCURRENCY='${n}'; ` : `export EVANI_TEST_CONCURRENCY=${n}; `) + command
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

export function createComputerQueue(d: QueueDeps) {
  const fallback = defaultLimit(d.cores, d.memBytes)
  const saved = (() => { try { return d.load() } catch { return null } })()
  let limit = saved?.limit !== undefined ? clampLimit(saved.limit, fallback) : fallback
  let limitSet = saved?.limit !== undefined
  let paused = !!saved?.paused
  // Admission observers subtract two readings. Only the owner's queue Pause counts,
  // including an open pause, never pressure, another job or a project's update hold.
  let pauseStart = paused ? d.now() : null
  let pauseTotal = 0
  // The owner's switch "Hold heavy jobs in the queue" (on by default). Off: every heavy step starts at once and is still
  // listed while it runs (its slot given back as usual); nothing waits. On again: the numbered list admits as before.
  let holding = saved?.hold !== false
  // By task (the line as it always was) or by project (the owner's project order decides who goes first).
  let mode: QueueMode = saved?.by === 'project' ? 'project' : 'task'
  const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x, i, a): x is string => typeof x === 'string' && !!x && a.indexOf(x) === i) : [])
  let projectOrder: string[] = ids(saved?.projectOrder).slice(0, PROJECT_ORDER_KEEP)
  // A file from before the list had pins: every project in its order was placed by the owner.
  let pinned: string[] = Array.isArray(saved?.pinned) ? ids(saved!.pinned) : [...projectOrder]
  const dropped: Record<string, number> = {}
  if (saved?.dropped && typeof saved.dropped === 'object') for (const [k, v] of Object.entries(saved.dropped)) if (k && Number.isFinite(v)) dropped[k] = v
  // The request with the lightning on: only one at a time, across every project (owner's rule, 2026-11-01). Only a well-formed
  // entry is read back; an older file with several keeps just the one switched on most recently (the later one on a tie).
  let boosts: BoostView[] = []
  if (Array.isArray(saved?.boosted)) {
    for (const b of saved!.boosted) {
      if (!b || typeof b.projectId !== 'string' || !b.projectId || typeof b.row !== 'string' || !b.row) continue
      const at = Number.isFinite(b.at) ? b.at : 0
      if (!boosts.length || at >= boosts[0].at) boosts = [{ projectId: b.projectId, row: b.row, at }]
    }
  }
  let boostNoCard = saved?.boostNoCard === true // the confirm card before the lightning goes on is switched off for good
  // What past runs of each kind and class used ("Starting by estimate"): only well-formed entries are read back.
  const est: Record<string, { cores: number; n: number; at: number }> = {}
  if (saved?.est && typeof saved.est === 'object') {
    for (const [k, v] of Object.entries(saved.est)) if (k && v && Number.isFinite(v.cores) && v.cores > 0 && Number.isFinite(v.n) && Number.isFinite(v.at)) est[k] = { cores: v.cores, n: v.n, at: v.at }
  }
  const jobAt = new Map<string, number>() // when a heavy job of a project last asked (this run of the app)
  // Nothing is in flight after a start: whatever held a slot before died with its session. Only the settings above are
  // ever read back; any list a saved file might carry is ignored.
  const running: Job[] = []
  const waiting: Job[] = []
  const kept = new Map<string, { job: Job; until: number; ahead?: WeakSet<Job> }>() // an OpenAI helper's place, kept for its retry
  let seq = 0

  // ---- Heavy programs started outside the queue (2026-11-01) ----
  let outsideLast: QueueOutsideView[] = []
  let gpuHeldLast = 0
  const outsideNow = (): QueueOutsideView[] => {
    const runs = running.map((j) => ({ id: j.id, projectId: j.projectId, runId: j.runId, ...(j.startedAt !== undefined ? { startedAt: j.startedAt } : {}), ...(j.pids ? { pids: j.pids } : {}), ...(j.gpu ? { gpu: true } : {}) }))
    try {
      outsideLast = d.outside?.(runs) ?? []
    } catch {
      outsideLast = [] // a look that fails never holds the queue
    }
    try {
      gpuHeldLast = Math.max(0, d.gpuHolders?.(runs) ?? 0)
    } catch {
      gpuHeldLast = 0 // as above
    }
    return outsideLast
  }
  // The slots the queue's own jobs and the outside programs use; a new job may start below the limit. The one that always
  // runs: with none of the queue's own jobs running, one starts whatever runs outside (helpers never wait forever on a
  // dev server or a test browser that can't be made to wait).
  // Memory short (or a careful start): one heavy job at a time for now, whatever the limit (never saved).
  const oneWhy = (): string | null => {
    try {
      return d.oneAtATime?.() ?? null
    } catch {
      return null // a look that fails never holds the queue
    }
  }
  const limitNow = (): number => (oneWhy() ? 1 : limit)
  // The top the line may fill: the owner's number, or (none set) up to LIMIT_MAX while measured room allows (roomFor).
  // Never on a computer with 8 GB of memory or less: there one heavy job at a time is the rule (2026-11-06, defaultLimit).
  const smallMemory = typeof d.memBytes === 'number' && d.memBytes > 0 && d.memBytes <= SMALL_MEMORY_BYTES
  const growsNow = (): boolean => !limitSet && !smallMemory && !oneWhy() && limit < LIMIT_MAX
  const topNow = (): number => (growsNow() ? LIMIT_MAX : limitNow())
  // The outside programs that take a slot: busy ones (OUTSIDE_SLOT_CORES or more), or with no reading (in doubt, count).
  const slotTakers = (list: readonly QueueOutsideView[]): QueueOutsideView[] =>
    list.filter((o) => typeof o.cpu !== 'number' || !Number.isFinite(o.cpu) || o.cpu >= (100 * OUTSIDE_SLOT_CORES) / Math.max(1, d.cores))
  const slotFree = (): boolean => running.length === 0 || running.length + slotTakers(outsideNow()).length < topNow()

  // ---- The graphics card's bound (owner, 2026-11-03; SAFE-17) ----
  // At most GPU_JOB_LIMIT heavy graphics-card jobs at once: the queue's own GPU jobs and the test browsers that render
  // outside it, and the rendering browsers that list leaves out (gpuHolders). A GPU job waits for that room; other jobs pass
  // it in the line. One that waits only for programs the queue didn't start as GPU jobs (they can't be made to wait) starts
  // after GPU_OUTSIDE_WAIT_MS, so nothing waits forever.
  const gpuRunning = (): number => running.filter((x) => x.gpu).length
  const gpuStartedOutside = (): number => outsideLast.filter((o) => o.gpu).length
  const gpuOutside = (): number => gpuStartedOutside() + gpuHeldLast
  const gpuFull = (j: Job): boolean => {
    if (!j.gpu) return false
    const own = gpuRunning()
    if (own >= GPU_JOB_LIMIT) return true
    if (own + gpuOutside() < GPU_JOB_LIMIT) return false
    return d.now() - j.queuedAt < GPU_OUTSIDE_WAIT_MS
  }
  const gpuWhy = (): string => {
    const started = gpuStartedOutside()
    const parts = [...(started ? [`${started} started outside the queue`] : []), ...(gpuHeldLast ? [`${gpuHeldLast} test browser${gpuHeldLast === 1 ? '' : 's'} still drawing on it`] : [])]
    return `one graphics-card job at a time (${gpuRunning() + gpuOutside()} using the graphics card${parts.length ? `, ${parts.join(', ')}` : ''})`
  }

  // ---- The admission log (2026-10-31): what the queue decided for each job, and the CPU it saw ----
  const recent: AuditRecord[] = []
  const RECENT_KEEP = 12
  const cpuNow = (): number | null => {
    try { const c = d.cpu?.(); return c && Number.isFinite(c.percent) ? c.percent : null } catch { return null }
  }
  function audit(ev: AuditRecord['ev'], j: Job, note: string, extra: Partial<AuditRecord> = {}): void {
    const r: AuditRecord = { at: d.now(), ev, project: j.projectName || j.projectId, thread: j.thread ?? j.runId, kind: j.heavy.kind, command: shownCommand(j.command, 400), cpu: cpuNow(), note, ...extra }
    if (ev === 'decision') { recent.push(r); if (recent.length > RECENT_KEEP) recent.shift() }
    try { d.audit?.(r) } catch { /* a log never breaks the queue */ }
  }

  const persist = () => {
    try { d.save({ v: 1, ...(limitSet ? { limit } : {}), ...(paused ? { paused } : {}), ...(holding ? {} : { hold: false as const }), ...(mode === 'project' ? { by: 'project' as const } : {}), ...(projectOrder.length ? { projectOrder, pinned } : {}), ...(Object.keys(dropped).length ? { dropped } : {}), ...(boosts.length ? { boosted: boosts } : {}), ...(boostNoCard ? { boostNoCard: true as const } : {}), ...(Object.keys(est).length ? { est } : {}) }) } catch (e) { d.log?.(`couldn't save: ${(e as Error)?.message ?? e}`) }
  }
  // A file saved with the old priority classes: written back without them (once, at start).
  if (saved?.runPriority) persist()
  const changed = () => { try { d.changed?.() } catch { /* a listener never breaks the queue */ } }
  const heldWhy = (j: Job): string | null => { try { return d.held?.(j) ?? null } catch { return null } }

  // Its slot comes back at the latest at its cap: past its step's own time limit while in the foreground, HOLD_CAP_MS
  // from its start once it runs in the background (and for an OpenAI helper, whose step's end is its next step).
  function arm(j: Job): void {
    j.capTimer?.()
    j.capTimer = undefined
    if (!d.schedule || j.startedAt === undefined) return
    // A Motion export runs in the app itself, which always says when it ends (done, failed or stopped): no cap.
    if (isAppWindowKind(j.heavy.kind)) return
    // A job Evani.App runs itself: its own end gives the place back; this is only the outer guard (2026-11-29: the merge
    // line's check was let go after 4 minutes while it ran on for 90, and the queue let more heavy work in on top of it).
    if (j.holdMs && j.holdMs > 0) {
      j.capTimer = d.schedule(j.startedAt + j.holdMs, () => {
        if (running.includes(j)) release(j.id, 'held its slot for the longest its own run may take')
      })
      return
    }
    const long = j.background || j.engine === 'codex'
    const fg = Math.min(STEP_MAX_MS, Math.max(1_000, j.stepLimitMs ?? STEP_DEFAULT_MS)) + FOREGROUND_GRACE_MS
    j.capTimer = d.schedule(j.startedAt + (long ? HOLD_CAP_MS : fg), () => {
      if (running.includes(j)) release(j.id, long ? 'held its slot for the longest a command may run' : 'its step ran past its own time limit')
    })
  }

  // ---- The order the line is served in ----
  // By task: the line itself. By project: the ranked list first (below), then the line's order inside a project. The
  // line's own order is never rewritten.
  //
  // The ranked list ("Projects, first to go first", owner's request 2026-11-01) is `projectOrder`, saved. It holds:
  //   - every project with a heavy job running or waiting now, and every one active in the last 24 hours (a heavy job
  //     asked, or a helper or thread worked there: d.recent), each joining at the bottom when it first shows;
  //   - every project the owner placed (moved: `pinned`), also while idle, until he takes it off with the remove button.
  // A project the owner took off (`dropped`) is back, at the bottom, only when active again: a new heavy job or a helper
  // that started after he removed it. One that is neither pinned nor active any more leaves the list by itself.
  function sync(): void {
    const now = d.now()
    let open: { id: string; name: string }[] | null = null
    try { open = d.projects ? d.projects() : null } catch { open = null }
    const known = open && open.length ? new Set(open.map((p) => p?.id)) : null // no list given (or none open): every id counts
    let rec: Record<string, { at: number; startedAt: number }> = {}
    try { rec = d.recent?.() ?? {} } catch { rec = {} }
    const firstSeq = new Map<string, number>() // projects with a job now: the first one's place in the line
    for (const j of [...running, ...waiting]) firstSeq.set(j.projectId, Math.min(firstSeq.get(j.projectId) ?? Infinity, j.seq))
    // A project whose helpers run heavy programs outside the queue is active now too (it joins the ranking).
    const busyOutside = new Set(outsideLast.map((o) => o.projectId))
    // When a project was last active, or null (not active now or in the last 24 hours, or removed and not active again).
    const activeAt = (id: string): number | null => {
      if (known && !known.has(id) && !firstSeq.has(id) && !busyOutside.has(id)) return null
      const asked = jobAt.get(id) ?? -Infinity
      const r = rec[id]
      const off = dropped[id]
      if (off !== undefined) {
        const again = Math.max(asked, r?.startedAt ?? -Infinity)
        return again > off ? again : null
      }
      if (firstSeq.has(id) || busyOutside.has(id)) return now
      const at = Math.max(asked, r?.at ?? -Infinity)
      return at >= now - RECENT_MS ? at : null
    }
    const seen = new Set<string>([...firstSeq.keys(), ...busyOutside, ...jobAt.keys(), ...Object.keys(rec)])
    const active = new Map<string, number>()
    for (const id of seen) {
      const t = activeAt(id)
      if (t !== null) active.set(id, t)
    }
    const before = JSON.stringify([projectOrder, pinned, dropped])
    for (const id of active.keys()) delete dropped[id] // active again: off the removed list, back at the bottom
    for (const [id, at] of Object.entries(dropped)) if (at < now - 2 * RECENT_MS) delete dropped[id]
    const exists = (id: string) => !known || known.has(id) || firstSeq.has(id) || busyOutside.has(id)
    let next = projectOrder.filter((id) => exists(id) && !(id in dropped) && (pinned.includes(id) || active.has(id)))
    const fresh = [...active.keys()]
      .filter((id) => !next.includes(id))
      .sort((a, b) => (firstSeq.has(a) ? 0 : 1) - (firstSeq.has(b) ? 0 : 1) || (firstSeq.get(a) ?? 0) - (firstSeq.get(b) ?? 0) || (active.get(b)! - active.get(a)!))
    next = [...next, ...fresh].slice(0, PROJECT_ORDER_KEEP)
    projectOrder = next
    pinned = pinned.filter((id) => next.includes(id))
    if (JSON.stringify([projectOrder, pinned, dropped]) !== before) persist()
  }
  function projectRanks(): Map<string, number> {
    sync()
    const rank = new Map<string, number>()
    projectOrder.forEach((id, i) => { if (!rank.has(id)) rank.set(id, i) })
    let next = projectOrder.length
    for (const j of [...waiting, ...running]) if (!rank.has(j.projectId)) rank.set(j.projectId, next++)
    return rank
  }
  // The lightning: each job's place in the boost list (0 = switched on first), for the jobs under a boosted request row.
  const rowsOf = (projectId: string): BoostRow[] | null => { try { return d.rows?.(projectId) ?? null } catch { return null } }
  function boostOrders(): Map<Job, number> {
    const out = new Map<Job, number>()
    if (!boosts.length) return out
    for (const j of [...running, ...waiting]) {
      if (!boosts.some((b) => b.projectId === j.projectId)) continue
      const rows = rowsOf(j.projectId)
      if (!rows) continue
      const i = boosts.findIndex((b) => b.projectId === j.projectId && rows.some((r) => r.id === b.row && r.runs.includes(j.runId)))
      if (i >= 0) out.set(j, i)
    }
    return out
  }
  /**
   * Who outranks whom: negative when `a` goes before `b`, 0 when they stand level (the line's order then decides). A boosted
   * request's jobs go before everything else, earlier switched on first, in both modes; then the merge line's own check
   * (`lineGate`, in both modes); otherwise By project the ranked list, and By task nobody outranks anybody.
   */
  function standing(): (a: Job, b: Job) => number {
    const bo = boostOrders()
    const rank = mode === 'project' ? projectRanks() : null
    const r = (j: Job) => (rank ? (rank.get(j.projectId) ?? Infinity) : 0)
    return (a, b) => {
      const x = bo.get(a)
      const y = bo.get(b)
      if (x !== undefined || y !== undefined) return x === y ? 0 : x === undefined ? 1 : y === undefined ? -1 : x - y
      if (!!a.lineGate !== !!b.lineGate) return a.lineGate ? -1 : 1
      const ra = r(a)
      const rb = r(b)
      return ra === rb ? 0 : ra < rb ? -1 : 1
    }
  }
  // A merge line check waits (and may still start): it outranks the rest in both modes.
  const lineGateWaits = (): boolean => waiting.some((j) => j.lineGate && !heldWhy(j))
  function lineOrder(): Job[] {
    const served = (): Job[] => {
      if (waiting.length < 2 || (mode !== 'project' && !boosts.length && !waiting.some((j) => j.lineGate))) return waiting
      const cmp = standing()
      return waiting.map((j, i) => ({ j, i })).sort((a, b) => cmp(a.j, b.j) || a.i - b.i).map((x) => x.j)
    }
    const line = served()
    // Steps their helpers have left go last: they never start nor block.
    return line.some((j) => j.setAside) ? [...line.filter((j) => !j.setAside), ...line.filter((j) => j.setAside)] : line
  }
  // ---- Stepping aside at a safe point (By project; the top of this file) ----
  const helperKey = (j: { projectId: string; runId: string }) => `${j.projectId}\n${j.runId}`
  const ownPlace = (j: Job): boolean => running.some((x) => x !== j && x.projectId === j.projectId && x.runId === j.runId)
  // Helpers whose heavy step stepped aside at its safe point (when): their next heavy step goes first in their project.
  const yielded = new Map<string, number>()
  // A running job with a safe point: a test run, build, type check or spec check of a helper that is still around (it
  // finishes its command, then gives up its place). A dev server, an adopted program and a leftover have none.
  const hasSafePoint = (j: Job): boolean => !j.adopted && !j.leftover && SAFE_POINT_KINDS.has(j.heavy.kind)
  const contesting = (): boolean => (mode === 'project' || boosts.length > 0 || lineGateWaits()) && holding && !paused && waiting.length > 0
  /**
   * The running jobs that step aside now: for each waiting job, in the order the line is served, the lowest-standing
   * running job with a safe point that it outranks (the newest first): a lower-ranked project's By project, anything not
   * under a boosted request for a boosted request's job. Never anything By task without a boost, paused, or
   * with holding off; a job is only marked, never stopped: it gives up its place when its command finishes.
   */
  function stepAside(): Set<string> {
    const out = new Set<string>()
    if (!contesting()) return out
    const cmp = standing()
    const cands = running.filter(hasSafePoint).sort((a, b) => cmp(b, a) || (b.startedAt ?? 0) - (a.startedAt ?? 0))
    if (!cands.length) return out
    for (const w of lineOrder()) {
      if (heldWhy(w)) continue
      const c = cands.find((x) => !out.has(x.id) && cmp(w, x) < 0)
      if (!c) break // the line is served by standing: nobody later outranks more
      out.add(c.id)
    }
    return out
  }
  // A job that outranks it waits (a higher-ranked project's, or a boosted request's; one that may still start: not held).
  function higherWaits(j: Job): boolean {
    if (!contesting()) return false
    const cmp = standing()
    return waiting.some((w) => w !== j && cmp(w, j) < 0 && !heldWhy(w))
  }
  // A helper that holds a place would skip the line with its next heavy step; it waits instead while a higher project
  // waits and some running job will free a place at its safe point (holding it back otherwise would help nobody: never jams).
  const holdsBack = (j: Job): boolean => higherWaits(j) && running.some(hasSafePoint)
  // Another helper's job has waited OWN_SLOT_FAIR_MS or more (and may still start): a helper that holds a slot waits its turn.
  const othersWaitedLong = (j: Job): boolean => waiting.some((w) => w !== j && helperKey(w) !== helperKey(j) && d.now() - w.queuedAt >= OWN_SLOT_FAIR_MS && !heldWhy(w))
  // Paused work goes first in its project: before the first waiting job of its project that isn't paused work itself.
  function firstInProject(j: Job): void {
    const i = waiting.indexOf(j)
    const k = waiting.findIndex((x) => x !== j && x.projectId === j.projectId && !x.pausedTurn)
    if (i < 0 || k < 0 || k > i) return
    waiting.splice(i, 1)
    waiting.splice(k, 0, j)
  }
  // A job that just joined the line: paused work when its helper's last heavy step stepped aside a moment ago.
  function resumeTurn(j: Job): void {
    const key = helperKey(j)
    const at = yielded.get(key)
    yielded.delete(key)
    if (!waiting.includes(j)) return // (it only ever steps aside when a higher project or a boosted request waits)
    if (j.heldBack || (at !== undefined && d.now() - at <= STEP_ASIDE_KEEP_MS)) {
      j.pausedTurn = true
      firstInProject(j)
    }
  }

  // The ranked list as the panel shows it: one row per project, its counts ("0 running" for an idle one).
  function projectList(aside: Set<string> = new Set(), bo: Map<Job, number> = new Map()): QueueProjectView[] {
    sync()
    let open: { id: string; name: string }[] = []
    try { open = d.projects?.() ?? [] } catch { open = [] }
    const by = new Map<string, QueueProjectView>()
    projectOrder.forEach((id, i) => {
      by.set(id, { projectId: id, name: open.find((o) => o?.id === id)?.name || id, running: 0, waiting: 0, active: false, rank: i + 1 })
    })
    const note = (j: Job, key: 'running' | 'waiting') => {
      const p = by.get(j.projectId)
      if (!p) return // taken off the ranking by the owner: still runs, goes after the listed ones
      if ((!p.name || p.name === p.projectId) && j.projectName) p.name = j.projectName
      p[key]++
      p.active = true
      if (bo.has(j)) p.boosted = true
      if (key === 'running' && aside.has(j.id)) p.steppingAside = (p.steppingAside ?? 0) + 1
      if (key === 'waiting' && j.pausedTurn) p.pausedTurn = (p.pausedTurn ?? 0) + 1
    }
    for (const j of running) note(j, 'running')
    for (const j of waiting) note(j, 'waiting')
    // Heavy programs started outside the queue: counted on their project's row (they don't change the ranking).
    for (const o of outsideLast) {
      const p = by.get(o.projectId)
      if (p) p.outside = (p.outside ?? 0) + 1
    }
    return [...by.values()]
  }

  function start(j: Job): void {
    const w = waiting.indexOf(j)
    // A retry can fill spare capacity past earlier waiters. Remember the actual line (including
    // owner moves), without retaining jobs that leave before the reservation is claimed or paused.
    if (w > 0) {
      for (const place of kept.values()) {
        if (place.job === j) {
          place.ahead = new WeakSet(waiting.slice(0, w))
          break
        }
      }
    }
    if (w >= 0) waiting.splice(w, 1)
    if (running.includes(j)) return
    j.startedAt = d.now()
    j.heldBack = false
    running.push(j)
    arm(j)
    if (j.loggedWait) audit('start', j, j.admitNote ?? 'started', { waitedMs: j.startedAt - j.queuedAt })
    const admit = j.admit
    j.admit = undefined
    admit?.(true)
  }

  // Starting by estimate (the top of this file, "Starting by estimate"): every running job counts at its estimate, the
  // rest of the PC's load is the reading less what the queue's own jobs are seen using, and a job starts when all of that
  // plus its own estimate stays within the budget. One job always runs. null cpu: not known, the slot limit alone decides.
  let lastStartAt = -Infinity
  let cpuHeld: CpuHold | null = null
  let memHeld: { percent: number; budget: number } | null = null
  let holdWhy = '' // why roomFor said no, in words (the admission log)
  let alwaysOne = '' // set when roomFor let the only job through although the CPU would have held it
  let heldNote = '' // the last pump's: why jobs wait while places are free, in plain words (the panel, above the Waiting list)
  let recheck: (() => void) | undefined
  const budgetNow = (): number => {
    try { const b = Number(d.budget?.()); return Number.isFinite(b) && b > 0 ? b : DEFAULT_BUDGET } catch { return DEFAULT_BUDGET }
  }
  // Its class and cores (src/shared/computerQueue.ts jobCost); a share its caller set (j.cores) is kept as it is.
  const costOf = (j: Job): JobCost => (j.cost ??= jobCost(j.command, j.heavy.kind, { ...(j.gpu ? { gpu: true } : {}), ...(j.cores !== undefined ? { cores: j.cores } : {}) }))
  const aged = (j: Job, now = d.now()): boolean => j.heldSince !== undefined && now - j.heldSince >= BACKFILL_AGING_MS
  const estKey = (j: Job): string => `${j.heavy.kind}:${costOf(j).cls}`
  /** The cores a job is expected to keep busy: what past runs of its kind and class used (est), else its cost. */
  function estCoresOf(j: Job): number {
    if (j.cores !== undefined) return costOf(j).cores // its caller's own number (a Motion export's sections)
    const h = est[estKey(j)]
    return h ? Math.min(Math.max(EST_MIN_CORES, h.cores), Math.max(1, d.cores)) : costOf(j).cores
  }
  const memEstOf = (j: Job): number => (typeof j.memNeedBytes === 'number' && j.memNeedBytes > 0 ? j.memNeedBytes : KIND_MEM_BYTES[j.heavy.kind] ?? GiB)
  // What a running job is seen using now (its last two looks), else its estimate.
  const useOf = (j: Job, now: number): number => (j.useCores !== undefined && j.lastSample && now - j.lastSample.at <= USE_FRESH_MS ? j.useCores : estCoresOf(j))
  // A job that ended after it ran a while: what it used blends into its kind's estimate (EST_ALPHA), kept with the settings.
  function learn(j: Job): void {
    if (j.adopted || j.cores !== undefined || !j.firstSample || !j.lastSample) return
    const span = j.lastSample.at - j.firstSample.at
    if (span < GONE_MIN_AGE_MS) return
    const used = (j.lastSample.cpuMs - j.firstSample.cpuMs) / span
    if (!Number.isFinite(used) || used < 0) return
    const key = estKey(j)
    const before = est[key]?.cores ?? costOf(j).cores
    est[key] = { cores: Math.round((before * (1 - EST_ALPHA) + used * EST_ALPHA) * 100) / 100, n: (est[key]?.n ?? 0) + 1, at: d.now() }
    const keys = Object.keys(est)
    if (keys.length > EST_KEEP) for (const k of keys.sort((a, b) => est[a].at - est[b].at).slice(0, keys.length - EST_KEEP)) delete est[k]
    persist()
  }
  // Memory room for a job that says its memory: '' when it fits (or nothing is known), else the words of what holds it.
  function memRoomOf(j: Job): { need: number; room: number; budget: number } | null {
    if (!(typeof j.memNeedBytes === 'number' && j.memNeedBytes > 0)) return null
    let m: { totalBytes: number; availBytes: number } | null = null
    try { m = d.memory?.() ?? null } catch { m = null }
    if (!m || !(m.totalBytes > 0) || !Number.isFinite(m.availBytes)) return null
    const budget = budgetNow()
    const now = d.now()
    const promised = running.reduce((n, x) => (x !== j && x.memNeedBytes && x.startedAt !== undefined && now - x.startedAt < MEM_PROMISE_MS ? n + x.memNeedBytes : n), 0)
    const room = Math.max(0, m.availBytes - m.totalBytes * (1 - budget / 100) - promised)
    return { need: j.memNeedBytes, room, budget }
  }
  function memShortFor(j: Job): string {
    const r = memRoomOf(j)
    if (!r || r.room >= r.need) return ''
    return `needs ${memGbWords(r.need)} of memory, ${memGbWords(r.room)} free within the ${r.budget}% budget`
  }
  function memNote(j: Job): string {
    const r = memRoomOf(j)
    return r ? `; memory room checked: needs ${memGbWords(r.need)}, ${memGbWords(r.room)} free within the ${r.budget}% budget` : ''
  }
  const fmt = (n: number): string => (Math.round(n * 10) / 10).toString()
  // `keep`: cores kept for the job first in line (its reserve, in pump); this job starts only if it fits beside them.
  function roomFor(j: Job, keep = 0): boolean {
    holdWhy = ''
    alwaysOne = ''
    memHeld = null
    cpuHeld = null
    let c: { percent: number; at: number; cores?: number; basis?: string } | null = null
    try { c = d.cpu?.() ?? null } catch { c = null }
    const known = !!c && Number.isFinite(c.percent)
    const budget = budgetNow()
    const need = estCoresOf(j)
    // Its share of the cores it may use (the main ones while helpers' work is kept to them: cpuLoadCore.ts).
    const over = c?.cores !== undefined && Number.isFinite(c.cores) && c.cores >= 1 ? Math.min(c.cores, d.cores) : d.cores
    const share = (100 * need) / Math.max(1, over)
    const basis = c?.basis ? ` (${c.basis})` : ''
    let ram: number | null = null
    try { const r = d.ram?.(); ram = typeof r === 'number' && Number.isFinite(r) ? r : null } catch { ram = null }
    const ramOver = ram !== null && ram >= budget
    if (!running.length && !keep) {
      if (ramOver) alwaysOne = `always one running (memory ${Math.round(ram!)}% is over the ${budget}% budget)`
      else if (known && c!.percent + share > budget) alwaysOne = `always one running (CPU ${Math.round(c!.percent)}% is over the ${budget}% budget)`
      return true
    }
    // Memory over the budget: new heavy jobs wait (not refused) until it is back under (2026-11-08).
    if (ramOver) {
      memHeld = { percent: Math.round(ram!), budget }
      holdWhy = `memory ${Math.round(ram!)}% in use (budget ${budget}%)`
      return false
    }
    // Its expected memory (its kind's) within the budget, after what the jobs started in the last MEM_PROMISE_MS are
    // expected to take (it may not show yet). A job that says its own memory has its own check (memShortFor).
    if (!(typeof j.memNeedBytes === 'number' && j.memNeedBytes > 0)) {
      let m: { totalBytes: number; availBytes: number } | null = null
      try { m = d.memory?.() ?? null } catch { m = null }
      if (m && m.totalBytes > 0 && Number.isFinite(m.availBytes)) {
        const now = d.now()
        const promised = running.reduce((n, x) => (x.startedAt !== undefined && now - x.startedAt < MEM_PROMISE_MS ? n + memEstOf(x) : n), 0)
        const room = m.availBytes - m.totalBytes * (1 - budget / 100) - promised
        if (room < memEstOf(j)) {
          holdWhy = `memory: needs about ${memGbWords(memEstOf(j))}, ${memGbWords(room)} free within the ${budget}% budget`
          return false
        }
      }
    }
    // Past the default (no number of the owner's): only on a known, well-settled reading (EXTRA_SETTLE_MS).
    const extra = running.length + slotTakers(outsideLast).length >= limit
    if (extra && !known) {
      holdWhy = `all ${limit} usual places in use, and the CPU reading isn’t known`
      return false
    }
    if (!known) return true
    if (extra && !(c!.at >= lastStartAt + EXTRA_SETTLE_MS || d.now() >= lastStartAt + SETTLE_CAP_MS)) {
      cpuHeld = { percent: Math.round(c!.percent), budget, need: Math.round(share), settling: true }
      holdWhy = 'letting the last start show in the CPU reading'
      return false
    }
    // The estimate: the queue's running jobs at their estimates (one started after the reading is not in it yet), the rest
    // of the PC's load as the reading less what those jobs were seen using, and this job's own estimate.
    const now = d.now()
    const measured = (c!.percent / 100) * over
    let seen = 0
    let committed = 0
    for (const x of running) {
      committed += estCoresOf(x)
      if (x.startedAt !== undefined && c!.at >= x.startedAt + ADMIT_SETTLE_MS) seen += useOf(x, now)
    }
    const outside = Math.max(0, measured - seen)
    const room = (budget / 100) * over
    if (outside + committed + keep + need <= room + 1e-9) return true
    // What holds it, in full (2026-11-13: "held for CPU 35% (budget 60%)" read as a hold under the budget).
    cpuHeld = { percent: Math.round(c!.percent), budget, need: Math.round(share) }
    holdWhy = `PC busy, CPU ${Math.round(c!.percent)}%${basis} + ${Math.round(share)}% for this job (${costWords(costOf(j), j.heavy.kind)}; budget ${budget}%): by estimate ${fmt(outside)} cores in use besides the queue's jobs + ${fmt(committed)} for its ${running.length} running${keep ? ` + ${fmt(keep)} kept for the first in line` : ''} + ${fmt(need)} for this job > ${fmt(room)} within the budget`
    return false
  }
  function armRecheck(): void {
    if (recheck || !d.schedule) return
    recheck = d.schedule(d.now() + RECHECK_MS, () => {
      recheck = undefined
      const before = running.length
      pump()
      if (running.length !== before || !waiting.length) changed()
    })
  }

  // A retry can go silent even after its place reached the front. Drop expired reservations in one batch before
  // filling slots and on the regular sweep. A claimed command is no longer in kept and has its own running limit.
  function expirePlaces(now: number): number {
    let n = 0
    for (const [key, { job, until }] of kept) {
      if (until > now) continue
      kept.delete(key)
      if ((waiting.includes(job) || running.includes(job)) && release(job.id, 'its retry never came', false)) n++
    }
    return n
  }

  // Start every waiting job that fits, in the order the line is served (a job that may not use a slot now leaves the line
  // instead; a step its helper has left is passed over). The first one that doesn't fit is the head: later ones start only
  // while they fit beside it once it has waited HEAD_RESERVE_MS, or at once when it outranks them (the lightning, the merge
  // line's check, a higher project By project). Holding off: all of them, at once.
  function pump(now = d.now()): void {
    expirePlaces(now)
    cpuHeld = null
    memHeld = null
    heldNote = ''
    if (!holding) {
      for (const j of [...lineOrder()]) {
        if (!waiting.includes(j) || j.setAside) continue
        const why = heldWhy(j)
        if (why) { release(j.id, why, false); continue }
        // Memory room (above): checked always, holding or not.
        const memWhy = memShortFor(j)
        if (memWhy) { j.memWait = memWhy; armRecheck(); continue }
        j.memWait = undefined
        j.parallelCap = undefined
        j.admitNote = `admitted (holding is switched off${memNote(j)})`
        start(j)
        lastStartAt = d.now()
      }
      return
    }
    // Undo promotions in reverse so each retry can see the waiters that were ahead of it,
    // even if they too were promoted later. Claimed commands are no longer in kept.
    if (paused && kept.size) {
      const reserved = new Map([...kept.values()].map(place => [place.job, place]))
      for (let i = running.length - 1; i >= 0; i--) {
        const j = running[i]
        const place = reserved.get(j)
        if (!place) continue
        running.splice(i, 1)
        finish(j)
        j.startedAt = undefined
        const ahead = place.ahead
        const at = ahead ? waiting.findLastIndex(x => ahead.has(x)) + 1 : 0
        waiting.splice(at, 0, j)
        place.ahead = undefined
      }
    }
    if (!paused) {
      // Who outranks whom, worked out only once a job is held (By project it reads the ranking, which joins projects).
      let order: ((a: Job, b: Job) => number) | null = null
      const cmp = (a: Job, b: Job): number => (order ??= standing())(a, b)
      let head: Job | null = null
      let reserve = false
      let headHold: { cpu: CpuHold | null; mem: { percent: number; budget: number } | null; kind: 'cpu' | 'memory' | 'estMemory' } | null = null
      let gpuHeldOne = false
      let memWaitOne = false
      for (const j of [...lineOrder()]) {
        if (!waiting.includes(j)) continue
        const why = heldWhy(j)
        if (why) { release(j.id, why, false); continue }
        if (j.setAside || j.heldBack) continue
        if (!slotFree()) break
        // A GPU job waiting for the graphics card lets the next job that isn't one go first (SAFE-17).
        if (gpuFull(j)) { j.waitWhy = gpuWhy(); gpuHeldOne = true; continue }
        // Memory room (above): a job waiting for it lets the next one that fits go first.
        const memWhy = memShortFor(j)
        if (memWhy) { j.memWait = memWhy; memWaitOne = true; continue }
        j.memWait = undefined
        const kept = head && (reserve || cmp(head, j) < 0) ? estCoresOf(head) : 0
        // Room kept for the head is also a place kept for it.
        if (kept && running.length + slotTakers(outsideLast).length + 1 >= topNow()) { j.waitWhy = 'a place is kept for the first in line'; continue }
        if (roomFor(j, kept)) {
          j.parallelCap = alwaysOne ? overBudgetParallelCap(d.cores) : undefined
          const mem = memNote(j)
          j.admitNote = head ? `admitted ahead of a held job (backfill: ${costWords(costOf(j), j.heavy.kind)} beside ${costWords(costOf(head), head.heavy.kind)}${mem})` : alwaysOne ? `admitted (${alwaysOne}${mem})` : mem ? `admitted (${mem.slice(2)})` : 'admitted'
          j.waitWhy = undefined
          start(j)
          lastStartAt = d.now()
          continue
        }
        j.waitWhy = holdWhy
        if (!head) {
          head = j
          j.heldSince ??= d.now()
          reserve = d.now() - j.heldSince >= HEAD_RESERVE_MS
          headHold = { cpu: cpuHeld, mem: memHeld, kind: memHeld ? 'memory' : cpuHeld ? 'cpu' : 'estMemory' }
        }
      }
      // The view shows what holds the head (its row's "PC busy"), not the last job looked at.
      cpuHeld = headHold?.cpu ?? null
      memHeld = headHold?.mem ?? null
      if (head || gpuHeldOne || memWaitOne) armRecheck()
      const free = running.length + slotTakers(outsideLast).length < topNow()
      if (free && (head || gpuHeldOne || memWaitOne)) heldNote = heldNoteOf(headHold?.kind ?? null, reserve ? head : null, cpuHeld, memHeld, gpuHeldOne)
    }
    // A held-back step (its helper holds a place; a higher project waited): once no higher project waits, it starts as
    // it always would have. Its helper no longer holding a place: an ordinary wait from now on (first in its project).
    for (const j of lineOrder().filter((x) => x.heldBack)) {
      if (paused || !waiting.includes(j)) continue
      if (!ownPlace(j)) { j.heldBack = false; continue }
      if (heldWhy(j) || holdsBack(j) || (holding && gpuFull(j))) continue
      j.admitNote = 'admitted (its helper already holds a slot; no higher project waits now)'
      start(j)
    }
  }
  // The plain reason above the Waiting list, while jobs are held on purpose with places free.
  function heldNoteOf(kind: 'cpu' | 'memory' | 'estMemory' | null, reservedFor: Job | null, cpu: CpuHold | null, mem: { percent: number; budget: number } | null, gpu: boolean): string {
    if (kind === 'memory' && mem) return `Memory is ${mem.percent}% in use, over your ${mem.budget}% limit, so waiting jobs hold until it drops.`
    if (kind === 'cpu' && reservedFor) return `The computer is busy, and room is kept for “${clip(reservedFor.thread || reservedFor.heavy.label, 60)}”, which has waited longest: other jobs start only if they fit beside it.`
    if (kind === 'cpu' && cpu) return `The computer is busy (${cpu.percent}% of the processor in use, your limit is ${cpu.budget}%), so jobs that need more than the free room wait; smaller ones that fit still start.`
    if (kind === 'estMemory') return 'Not enough free memory for the next job yet: it starts when some frees up.'
    if (gpu) return 'One graphics-card job at a time: the next one waits for the card.'
    return 'A job that needs a lot of memory waits until there is room for it.'
  }

  // A boost whose request has finished (every task done) or is gone from the tab switches itself off, so it never lingers.
  function pruneBoosts(): number {
    if (!boosts.length) return 0
    const keep = boosts.filter((b) => {
      const rows = rowsOf(b.projectId)
      if (!rows) return true // not known: kept
      const row = rows.find((r) => r.id === b.row)
      return !!row && !row.done
    })
    const n = boosts.length - keep.length
    if (n) {
      boosts = keep
      persist()
      d.log?.(`${n} request${n > 1 ? 's' : ''} finished: the lightning switched itself off`)
    }
    return n
  }

  // Unqueued shell commands watched in case they turn out heavy (by step id), and the rule for keeping a running job
  // on its row after its helper ended: its programs still run (adopted, or a background job whose programs were seen
  // or can be traced), so it still counts.
  const watched = new Map<string, Watch>()
  const leftWhy = new Map<string, string>() // why a waiting step left the line, by its id (the latest LEFT_KEEP)
  const keepsAsLeftover = (j: Job): boolean => running.includes(j) && (!!j.adopted || ((!!j.background || !!j.stepDone) && (!!j.seenAlive || !!j.traceable)))
  function adopt(w: Watch, pids: number[]): void {
    watched.delete(w.id)
    if (running.some((j) => j.id === w.id) || waiting.some((j) => j.id === w.id)) return
    const now = d.now()
    const j: Job = {
      id: w.id, projectId: w.projectId, projectName: w.projectName, runId: w.runId, thread: w.thread, command: w.command, engine: w.engine,
      heavy: heavyOfKind('program'), priority: 'followup', seq: ++seq, queuedAt: w.at, startedAt: now,
      adopted: true, background: true, stepDone: true, seenAlive: true, traceable: true, pids, ...(w.under ? { under: w.under } : {}), ...(gpuHeavyText(w.command) ? { gpu: true } : {})
    }
    jobAt.set(j.projectId, now)
    running.push(j)
    arm(j)
    d.log?.(`${clip(j.thread ?? j.runId, 60)}: a heavy program it started without queueing now counts on its row (${clip(j.command.replace(/\s+/g, ' '), 80)})`)
    changed()
  }

  function finish(j: Job): void {
    j.capTimer?.()
    j.capTimer = undefined
  }

  /** Give a job's slot back (or take it out of the line). true: it was in the queue. */
  function release(id: string, why = 'finished', refill = true): boolean {
    const r = running.findIndex((j) => j.id === id)
    if (r >= 0) {
      // Marked to step aside and now at its safe point (its command finished): its helper's next heavy step goes first
      // in its project. A job the owner stopped is not paused work.
      const aside = why !== 'stopped by you' && why !== 'its retry never came' && stepAside().has(id)
      const [j] = running.splice(r, 1)
      finish(j)
      learn(j)
      try { d.ended?.({ id: j.id, projectId: j.projectId, runId: j.runId, ...(j.pids?.length ? { pids: [...j.pids] } : {}), ...(j.startedAt !== undefined ? { startedAt: j.startedAt } : {}), queuedAt: j.queuedAt }, why) } catch { /* the slot is free either way */ }
      if (aside) yielded.set(helperKey(j), d.now())
      const note = aside ? `${why}; stepped aside at its safe point for ${lineGateWaits() ? 'the merge line’s check' : 'a higher project'}` : why
      d.log?.(`${clip(j.thread ?? j.runId, 60)}: slot freed (${note})`)
      audit('end', j, `ended: ${note}`, { ranMs: d.now() - (j.startedAt ?? d.now()), exitCode: j.exitCode ?? null })
      if (refill) pump()
      changed()
      return true
    }
    const w = waiting.findIndex((j) => j.id === id)
    if (w >= 0) {
      const [j] = waiting.splice(w, 1)
      leftWhy.delete(j.id)
      leftWhy.set(j.id, why)
      if (leftWhy.size > LEFT_KEEP) leftWhy.delete(leftWhy.keys().next().value!)
      j.admit?.(false)
      j.admit = undefined
      for (const [k, v] of kept) if (v.job === j) kept.delete(k)
      d.log?.(`${clip(j.thread ?? j.runId, 60)}: left the line (${why})`)
      audit('decision', j, `left the line: ${why}`, { waitedMs: d.now() - j.queuedAt })
      changed()
      return true
    }
    return false
  }

  // A Claude helper's waiting steps it has left: it took a newer shell step (`except`) ORPHAN_GAP_MS or more after they
  // asked (steps asked together in one turn arrive within moments). Set aside, never cancelled ("Starting by estimate").
  function setAsideLeft(projectId: string, runId: string, except?: string): number {
    const now = d.now()
    let n = 0
    for (const j of waiting) {
      if (j.setAside || j.engine !== 'claude' || j.projectId !== projectId || j.runId !== runId || j.id === except || now - j.queuedAt < ORPHAN_GAP_MS) continue
      j.setAside = true
      n++
      d.log?.(`${clip(j.thread ?? j.runId, 60)}: set aside (its helper has moved on to a newer step)`)
      audit('decision', j, 'set aside: its helper moved on to a newer step, so this one no longer waits', { waitedMs: now - j.queuedAt })
    }
    return n
  }

  // A helper's own earlier slots never block its next heavy step: its foreground ones have returned (a helper's heavy
  // steps run one at a time), and it keeps at most HELPER_MAX_SLOTS - 1 background ones beside the new one.
  function makeRoomFor(j: Job): void {
    // Adopted programs and leftovers still run whatever the helper does next: they keep counting.
    const own = () => running.filter((x) => x !== j && x.projectId === j.projectId && x.runId === j.runId && !x.adopted && !x.leftover)
    for (const x of own()) if (!x.background) release(x.id, 'its helper started its next heavy step', false)
    const bg = own()
    while (bg.length >= HELPER_MAX_SLOTS) release(bg.shift()!.id, `its helper started another heavy step (at most ${HELPER_MAX_SLOTS} each)`, false)
  }

  // The decision for a job that just asked: admitted (and why), or waiting (and why).
  function logDecision(j: Job): void {
    if (running.includes(j)) { audit('decision', j, j.admitNote ?? 'admitted'); return }
    if (!waiting.includes(j)) return // already left the line (logged there)
    j.loggedWait = true
    const outsideN = slotTakers(outsideLast).length
    const one = oneWhy()
    const cap = one ? 1 : topNow()
    const why = j.memWait ? `memory room (${j.memWait}; always checked for a job that says its memory, even with holding switched off)` : paused ? 'paused by you' : j.heldBack ? (lineGateWaits() ? 'steps aside: the merge line’s check goes first' : 'steps aside: a higher project’s job goes first') : holding && gpuFull(j) ? gpuWhy() : running.length + outsideN >= cap ? (one && limit > 1 ? `one heavy job at a time for now: ${one}` : `all ${cap} slots in use${outsideN ? ` (${outsideN} by programs started outside the queue)` : ''}`) : j.waitWhy || holdWhy || (mode === 'project' ? 'behind higher projects or others in its project' : 'behind others in the line')
    audit('decision', j, `waiting: ${why}${j.pausedTurn ? ' (paused work, first in its project)' : ''}`)
  }

  function enqueue(input: JobInput): Job {
    const j: Job = { ...input, seq: ++seq, queuedAt: d.now() }
    jobAt.set(j.projectId, j.queuedAt)
    j.gate = isMergeGateCheck(j.command)
    // The bottom of the line; a merge-gate check goes before the first ordinary waiting job (blocking work first), never
    // ahead of a job that has aged, nor of paused work that goes first in its project.
    let at = waiting.length
    if (j.gate) {
      let after = -1
      waiting.forEach((x, i) => { if (aged(x)) after = i })
      const k = waiting.findIndex((x, i) => i > after && !x.gate && !x.pausedTurn)
      if (k >= 0) at = k
      // An unclaimed retry has only borrowed its slot. A pause can put it back in the
      // line even after every waiter it originally followed has gone. Remember new
      // blocking checks too, without overriding an aged job or an owner's earlier move.
      for (const place of kept.values()) {
        const x = place.job
        if (x.gate || x.pausedTurn || aged(x) || !running.includes(x)) continue
        const pos = place.ahead ? waiting.findLastIndex(w => place.ahead!.has(w)) + 1 : 0
        if (at <= pos) (place.ahead ??= new WeakSet()).add(j)
      }
    }
    waiting.splice(at, 0, j)
    return j
  }

  // One numbered list: running 1…R, waiting R+1….
  const viewOf = (j: Job, state: 'running' | 'waiting', i: number, aside?: Set<string>, bo?: Map<Job, number>): QueueEntryView => ({
    id: j.id, projectId: j.projectId, projectName: j.projectName ?? '', runId: j.runId, thread: j.thread ?? '', command: shownCommand(j.command, 200),
    kind: j.heavy.kind, label: j.heavy.label, verb: j.heavy.verb, priority: j.priority, state, queuedAt: j.queuedAt,
    number: state === 'running' ? i + 1 : running.length + i + 1,
    ...(j.startedAt ? { startedAt: j.startedAt } : {}),
    ...(state === 'running' ? { slot: i + 1, ...(i >= topNow() ? { over: true } : {}) } : { position: i + 1 }),
    ...(j.background ? { background: true } : {}),
    ...(j.adopted ? { adopted: true } : {}),
    ...(j.leftover ? { leftover: true } : {}),
    ...(state === 'running' && aside?.has(j.id) ? { stepAside: true } : {}),
    ...(state === 'waiting' && (mode === 'project' || boosts.length > 0 || lineGateWaits()) && j.pausedTurn ? { pausedTurn: true } : {}),
    ...(bo?.has(j) ? { boosted: true } : {}),
    ...(j.sections && j.sections > 1 ? { sections: j.sections } : {}),
    ...(j.cores && j.cores > 0 ? { cores: j.cores } : costOf(j).cores !== KIND_CORES[j.heavy.kind] ? { cores: costOf(j).cores } : {}),
    ...(j.gpu ? { gpu: true } : {}),
    ...(state === 'waiting' && isAppWindowKind(j.heavy.kind) ? { startNow: true } : {}),
    ...(state === 'waiting' && j.memWait ? { memWait: j.memWait } : {}),
    ...(state === 'waiting' && j.setAside ? { setAside: true } : {})
  })

  return {
    /** The parallelism cap of a job admitted over the budget (undefined: none, a normal admission). */
    /** The cores a job of this kind and command is expected to keep busy now ("Starting by estimate"). */
    estimateOf(kind: HeavyKind, command: string): number {
      return estCoresOf({ id: '', projectId: '', runId: '', command, heavy: heavyOfKind(kind), priority: 'followup', seq: 0, queuedAt: 0 })
    },
    parallelCapOf(id: string): number | undefined {
      return running.find((j) => j.id === id)?.parallelCap
    },
    /**
     * A heavy step asks for a slot. Resolves 'admitted' when it may run (at once when there is room, or when its helper
     * already holds one), 'cancelled' when it was taken out of the line (its helper ended, paused or was stopped, its
     * project paused, Stop, or `signal` aborted).
     */
    request(input: JobInput, signal?: AbortSignal): Promise<Admission> {
      // The same step asked twice: one entry (never in both lists, nor twice in one).
      if (running.some((j) => j.id === input.id)) return Promise.resolve('admitted')
      const already = waiting.find((j) => j.id === input.id)
      if (already?.promise) return already.promise
      if (signal?.aborted) return Promise.resolve('cancelled')
      const j = enqueue(input)
      const p = new Promise<Admission>((resolve) => {
        j.admit = (ok) => resolve(ok ? 'admitted' : 'cancelled')
      })
      j.promise = p
      signal?.addEventListener('abort', () => { if (waiting.includes(j)) release(j.id, 'its step was cancelled') }, { once: true })
      const why = heldWhy(j)
      if (why) {
        release(j.id, why)
        return p
      }
      if (j.alreadyRunning) {
        j.admitNote = 'already running: taken back after a restart'
        start(j)
        logDecision(j)
        changed()
        return p
      }
      if (j.engine === 'claude') setAsideLeft(j.projectId, j.runId, j.id)
      makeRoomFor(j)
      // Its helper already holds a slot (a dev server, a background test run): it never waits behind itself. By project,
      // while a higher project waits, it steps aside instead: it waits first in its project (held back; pump starts it
      // as soon as no higher project waits).
      if (!paused && ownPlace(j) && !(holding && gpuFull(j)) && !(holding && othersWaitedLong(j))) {
        if (holdsBack(j)) j.heldBack = true
        else {
          j.admitNote = 'admitted (its helper already holds a slot)'
          start(j)
        }
      }
      resumeTurn(j)
      pump()
      logDecision(j)
      changed()
      return p
    },

    /**
     * An OpenAI helper's step, which can't wait long in its hook: admitted now, or its place in the line is kept (for
     * KEEP_PLACE_MS) under `placeKey` (its helper and command) so the same step asked again keeps that place.
     */
    tryAcquire(input: JobInput, placeKey: string): { admitted: true } | { admitted: false; position: number } {
      const now = d.now()
      if (expirePlaces(now)) pump(now)
      const held = kept.get(placeKey)
      let j = held && (waiting.includes(held.job) || running.includes(held.job)) ? held.job : null
      if (!j) {
        const why = heldWhy({ ...input } as Job)
        if (why) return { admitted: true } // its helper or project can't hold a slot: it is refused elsewhere, never queued
        j = enqueue(input)
        j.admit = () => {}
        resumeTurn(j)
      }
      pump(now)
      if (!held) logDecision(j)
      if (running.includes(j)) {
        kept.delete(placeKey)
        // Its own id now (the step that runs), so its end gives the slot back; an older entry under that id goes.
        if (j.id !== input.id) for (const x of [...running, ...waiting]) if (x !== j && x.id === input.id) release(x.id, 'asked again', false)
        j.id = input.id
        changed()
        return { admitted: true }
      }
      kept.set(placeKey, { job: j, until: now + KEEP_PLACE_MS })
      changed()
      return { admitted: false, position: lineOrder().indexOf(j) + 1 }
    },

    /** Its tool call returned. A job that runs on in the background keeps its slot until that task ends. */
    stepEnded(id: string, o: { background?: boolean; taskId?: string; exitCode?: number } = {}): void {
      const j = running.find((x) => x.id === id)
      if (j && o.exitCode !== undefined) j.exitCode = o.exitCode
      if (!j) {
        release(id, 'its step ended before it started')
        return
      }
      if (o.taskId) j.taskId = o.taskId
      j.stepDone = true
      if (o.background) {
        j.background = true
        arm(j)
        changed()
        return
      }
      release(id, 'its step finished')
    },
    /** Claude Code started a task for a step (task_started): its id, for the background end and Stop. */
    taskStarted(id: string, taskId: string, background?: boolean): void {
      const j = running.find((x) => x.id === id)
      if (!j) return
      j.taskId = taskId
      if (background && !j.background) {
        j.background = true
        arm(j)
        changed()
      }
    },
    /** A foreground task was moved to the background (task_updated is_backgrounded): it keeps its slot until it ends. */
    taskBackgrounded(taskId: string): void {
      const j = running.find((x) => x.taskId === taskId)
      if (j && !j.background) {
        j.background = true
        arm(j)
        changed()
      }
    },
    /**
     * A task ended (task_notification, a terminal task_updated, or the <task-notification> turn its helper is given): a
     * background job's slot comes back. `toolUseId`: the step that started it, when the message names it.
     */
    taskEnded(taskId: string, toolUseId?: string): void {
      const j = (taskId ? running.find((x) => x.taskId === taskId) : undefined) ?? (toolUseId ? running.find((x) => x.id === toolUseId) : undefined)
      if (j && (j.background || j.stepDone || (toolUseId && j.id === toolUseId))) release(j.id, 'its background command ended')
    },
    /**
     * A session's live background tasks now (background_tasks_changed, a level signal): a background job of that session
     * whose task was in an earlier list and is missing from this one has ended.
     */
    backgroundTasks(sessionId: string, taskIds: readonly string[]): void {
      const live = new Set(taskIds)
      for (const j of [...running]) {
        if (j.sessionId !== sessionId || !j.taskId) continue
        if (live.has(j.taskId)) j.inTaskSet = true
        else if (j.inTaskSet && (j.background || j.stepDone)) release(j.id, 'its background command ended')
      }
    },
    /**
     * One look at the computer's programs: whether each running job's command still has programs (`alive` by job id; a
     * job not in it wasn't looked for). Not found GONE_LOOKS times in a row: its slot comes back. A job whose programs
     * can't be traced by its command line is only let go once it was found before.
     */
    processSeen(alive: ReadonlyMap<string, boolean | CommandSample>): void {
      const now = d.now()
      for (const j of [...running]) {
        const raw = alive.get(j.id)
        if (raw === undefined) continue
        const seen = typeof raw === 'boolean' ? raw : !!raw
        if (raw && typeof raw === 'object' && raw.pids.length) j.pids = raw.pids
        // What it used ("Starting by estimate"): its live reading, and at its end its kind's estimate.
        if (raw && typeof raw === 'object' && Number.isFinite(raw.cpuMs)) {
          const s = { at: now, cpuMs: raw.cpuMs }
          j.firstSample ??= s
          if (j.lastSample && now > j.lastSample.at) j.useCores = Math.max(0, (raw.cpuMs - j.lastSample.cpuMs) / (now - j.lastSample.at))
          j.lastSample = s
        }
        if (seen) {
          j.seenAlive = true
          j.missed = 0
          continue
        }
        j.missed = (j.missed ?? 0) + 1
        if (j.missed >= GONE_LOOKS && (j.seenAlive || j.traceable) && now - (j.startedAt ?? now) >= GONE_MIN_AGE_MS) release(j.id, 'its programs have ended')
      }
    },
    /**
     * Every job asked again whether it may use a slot (held()): one that may not gives its slot back or leaves the line;
     * a running one whose programs still run stays on its row as a leftover until they end.
     */
    sweep(): number {
      pruneBoosts()
      let n = expirePlaces(d.now())
      for (const j of [...running, ...waiting]) {
        const why = heldWhy(j)
        if (!why) continue
        if (keepsAsLeftover(j)) {
          if (!j.leftover) {
            j.leftover = true
            d.log?.(`${clip(j.thread ?? j.runId, 60)}: stays on its row until its programs end (${why})`)
            changed()
          }
          continue
        }
        if (release(j.id, why, false)) n++
      }
      if (n) pump()
      return n
    },
    /** The last decisions the queue made (admitted, waiting, left the line), oldest first. */
    recentDecisions: (): AuditRecord[] => [...recent],
    /** The programs a look found for each running job, by helper (runStopNotices.ts: who owns a stopped program). */
    jobPids: (): { projectId: string; runId: string; thread?: string; pids: number[] }[] =>
      running.filter((j) => j.pids?.length).map((j) => ({ projectId: j.projectId, runId: j.runId, ...(j.thread ? { thread: j.thread } : {}), pids: [...j.pids!] })),
    /** What the look at the programs needs: each running job's id, command and start. */
    runningJobs: (): { id: string; command: string; startedAt: number; traceable: boolean; under?: number }[] =>
      running.map((j) => ({ id: j.id, command: j.command, startedAt: j.startedAt ?? d.now(), traceable: !!j.traceable, ...(j.under ? { under: j.under } : {}) })),

    /**
     * A helper ended, was stopped or paused: its waiting jobs leave the line; its running ones give their slot back,
     * except those whose programs still run (a background job, an adopted program): they stay on its row as leftovers
     * until their programs end. Returns how many left.
     */
    endRun(projectId: string, runId: string, why = 'its helper ended'): number {
      // Its waiting steps leave the line first, so the slot it frees never starts one of its own.
      const mine = (j: Job) => j.projectId === projectId && j.runId === runId
      yielded.delete(helperKey({ projectId, runId }))
      const ids = [...waiting.filter(mine), ...running.filter((j) => mine(j) && !keepsAsLeftover(j))].map((j) => j.id)
      for (const j of running.filter((x) => mine(x) && keepsAsLeftover(x) && !x.leftover)) {
        j.leftover = true
        changed()
      }
      for (const id of ids) release(id, why)
      return ids.length
    },

    // ---- Heavy programs that never asked ----

    /** A helper's shell command that isn't on the heavy list: watched, in case it turns out heavy while it runs. */
    noteCommand(w: WatchInput): void {
      const now = d.now()
      for (const [id, x] of watched) if (now - x.at > HOLD_CAP_MS) watched.delete(id)
      if (!w.id || running.some((j) => j.id === w.id) || waiting.some((j) => j.id === w.id)) return
      // A helper's shell tree (one watch per helper, `under`) keeps its last look, so each new step doesn't restart the
      // count of how busy its programs keep the computer.
      const before = w.under ? watched.get(w.id) : undefined
      watched.set(w.id, { ...w, at: now, ...(before?.last ? { last: before.last } : {}) })
    },
    /** What the look at the programs needs for the watched commands. */
    watchedCommands: (): { id: string; command: string; under?: number }[] => [...watched.values()].map((w) => ({ id: w.id, command: w.command, ...(w.under ? { under: w.under } : {}) })),
    /**
     * One look at the watched commands' programs: one whose tree kept more than ADOPT_CORES busy since the last look
     * joins its helper's row (adopt); one whose programs were seen and are now gone stops being watched.
     */
    commandsSeen(samples: ReadonlyMap<string, CommandSample>): void {
      const now = d.now()
      for (const w of [...watched.values()]) {
        if (!samples.has(w.id)) continue
        const s = samples.get(w.id) ?? null
        if (!s) {
          if (w.last || now - w.at > 2 * 60_000) watched.delete(w.id) // ended (or never found)
          continue
        }
        if (w.last) {
          const cores = (s.cpuMs - w.last.cpuMs) / Math.max(1, now - w.last.at)
          // A helper's shells by ancestry also hold a heavy PowerShell step it queued: that one already counts on its row.
          const counted = !!w.under && running.some((j) => j.projectId === w.projectId && j.runId === w.runId && !j.adopted && !j.traceable)
          if (cores >= ADOPT_CORES && !counted) {
            adopt(w, s.pids)
            continue
          }
        }
        w.last = { at: now, cpuMs: s.cpuMs }
      }
    },
    /**
     * An OpenAI helper took its next step: the heavy command it ran before has returned (its steps run one at a time and
     * its guard hears no step's end), so that slot comes back. `except`: the step asking now.
     */
    nextStepOf(projectId: string, runId: string, except?: string): void {
      for (const j of running.filter((x) => x.engine === 'codex' && x.projectId === projectId && x.runId === runId && x.id !== except)) release(j.id, 'its next step started')
    },
    /**
     * A Claude helper took its next shell step: its earlier foreground heavy step has returned (they run one at a time),
     * so that slot comes back even if its end was never heard. Background ones keep theirs.
     */
    nextShellStepOf(projectId: string, runId: string, except?: string): void {
      for (const j of running.filter((x) => x.engine !== 'codex' && !x.background && x.projectId === projectId && x.runId === runId && x.id !== except)) release(j.id, 'its next step started')
      if (setAsideLeft(projectId, runId, except)) { pump(); changed() }
    },
    /** A project's orchestrator session ended: all its jobs leave the queue. */
    endProject(projectId: string, why = 'its session ended'): number {
      const ids = [...waiting, ...running].filter((j) => j.projectId === projectId).map((j) => j.id)
      for (const k of [...yielded.keys()]) if (k.startsWith(`${projectId}\n`)) yielded.delete(k)
      for (const id of ids) release(id, why)
      return ids.length
    },
    release,

    // ---- The owner's controls (the panel and Settings) ----

    /**
     * "Start now" on a waiting Motion export (the owner's own job): it starts at once, past the limit and the CPU check,
     * the way the one that always runs does. false: it isn't waiting, or isn't an export.
     */
    startNow(id: string): boolean {
      const j = waiting.find((x) => x.id === id)
      if (!j || !isAppWindowKind(j.heavy.kind)) return false
      j.admitNote = 'started now by you'
      j.loggedWait = true
      start(j)
      lastStartAt = d.now()
      changed()
      return true
    },

    /** Stop: a running job's slot is freed at once and its command stopped where possible; a waiting one leaves the line. */
    stop(id: string): boolean {
      const j = running.find((x) => x.id === id) ?? waiting.find((x) => x.id === id)
      if (!j) return false
      const wasRunning = running.includes(j)
      release(id, 'stopped by you')
      if (wasRunning) try { d.stopCommand?.({ projectId: j.projectId, runId: j.runId, taskId: j.taskId, id: j.id, command: j.command, ...(j.thread ? { thread: j.thread } : {}), ...(j.pids?.length ? { pids: j.pids } : {}), ...(j.leftover ? { leftover: true } : {}) }) } catch { /* the slot is free either way */ }
      return true
    },
    setLimit(n: number): number {
      limit = clampLimit(n, limit)
      // The owner's own number, even when it equals the default: it is fixed, it never grows with the room.
      limitSet = true
      persist()
      pump()
      changed()
      return limit
    },
    resetLimit(): number {
      limit = fallback
      limitSet = false
      persist()
      pump()
      changed()
      return limit
    },
    ownerPausedMs(): number {
      return pauseTotal + (pauseStart === null ? 0 : Math.max(0, d.now() - pauseStart))
    },
    setPaused(on: boolean): void {
      if (on && pauseStart === null) pauseStart = d.now()
      if (!on && pauseStart !== null) {
        pauseTotal += Math.max(0, d.now() - pauseStart)
        pauseStart = null
      }
      paused = !!on
      persist()
      pump()
      changed()
    },
    /** The owner's "Hold heavy jobs in the queue": off starts everything waiting now and holds nothing new; on: the line. */
    setHolding(on: boolean): void {
      holding = !!on
      persist()
      pump()
      changed()
    },
    /** The owner's "By task / By project" switch. Saved; the line is served in the new order from now on. */
    setMode(m: unknown): QueueMode {
      const next: QueueMode = isQueueMode(m) ? m : mode
      if (next !== mode) {
        mode = next
        persist()
        pump()
        changed()
      }
      return mode
    },
    /**
     * Move a project up (-1) or down (+1) in the By project list. The order is saved and the project is pinned: it keeps
     * its place while idle. false: it can't move that way (first or last, or not in the list).
     */
    moveProject(projectId: string, dir: -1 | 1): boolean {
      sync()
      const after = moveInList(projectOrder, projectId, dir === -1 ? -1 : 1)
      if (!after) return false
      projectOrder = after
      if (!pinned.includes(projectId)) pinned.push(projectId)
      persist()
      pump()
      changed()
      return true
    },
    /**
     * Take a project off the ranking (the row's remove button). It falls back to unranked: its jobs still run, after the
     * listed projects, and it is listed again, at the bottom, only when it is active again. false: it wasn't listed.
     */
    removeProject(projectId: string): boolean {
      sync()
      if (!projectOrder.includes(projectId)) return false
      projectOrder = projectOrder.filter((id) => id !== projectId)
      pinned = pinned.filter((id) => id !== projectId)
      dropped[projectId] = d.now()
      persist()
      pump()
      changed()
      return true
    },
    /**
     * The lightning on a request row of the Threads tab: on, its jobs go before every other job and it is switched off on
     * every other request in every project (only one at a time); off, back to the usual order. false: nothing changed (already so, or the request has finished).
     */
    setBoost(projectId: string, row: string, on: boolean): boolean {
      const i = boosts.findIndex((b) => b.projectId === projectId && b.row === row)
      if (on) {
        if (i >= 0 || !projectId || !row) return false
        if (rowsOf(projectId)?.find((r) => r.id === row)?.done) return false // finished: nothing left to put first
        boosts = [{ projectId, row, at: d.now() }] // only one request has top priority: this one replaces any other, in any project
      } else {
        if (i < 0) return false
        boosts.splice(i, 1)
      }
      persist()
      pump()
      changed()
      return true
    },
    /** The Threads tab's rows were read again: a boost whose request has finished (or is gone) switches itself off. */
    rowsChanged(): number {
      const n = pruneBoosts()
      pump()
      changed()
      return n
    },
    /** Move a waiting job one place up (-1) or down (+1). */
    move(id: string, dir: -1 | 1): boolean {
      // By project the owner sees the served order: a job swaps with its neighbour there, and only inside its own project
      // (a project's place is the project list's to change).
      const line = lineOrder()
      const a = line.findIndex((j) => j.id === id)
      const b = a + dir
      if (a < 0 || b < 0 || b >= line.length) return false
      if (mode === 'project' && line[a].projectId !== line[b].projectId) return false
      if (boosts.length && standing()(line[a], line[b]) !== 0) return false // a boosted request's jobs stay ahead of the others
      const i = waiting.indexOf(line[a])
      const k = waiting.indexOf(line[b])
      ;[waiting[i], waiting[k]] = [waiting[k], waiting[i]]
      changed()
      return true
    },
    /**
     * Drag and drop: put a waiting job right before another waiting job (`beforeId`), or last (`beforeId` null). Both are
     * found by id at this moment, so a line that changed while the owner dragged never moves the wrong job: if either has
     * left the line (admitted, stopped) nothing moves. true: the line's order changed.
     */
    moveTo(id: string, beforeId: string | null): boolean {
      const i = waiting.findIndex((j) => j.id === id)
      if (i < 0 || beforeId === id) return false
      if (boosts.length) {
        const cmp = standing()
        const t = beforeId === null ? null : waiting.find((x) => x.id === beforeId)
        if (t && cmp(waiting[i], t) !== 0) return false // a boosted request's jobs stay ahead of the others
      }
      if (mode === 'project') {
        // Only inside its own project: before a job of that project, or after its last one.
        const own = waiting[i].projectId
        const target = beforeId === null ? null : waiting.find((x) => x.id === beforeId)
        if (beforeId !== null && (!target || target.projectId !== own)) return false
        if (beforeId === null) {
          const [m] = waiting.splice(i, 1)
          let last = -1
          waiting.forEach((x, n) => { if (x.projectId === own) last = n })
          waiting.splice(last + 1, 0, m)
          if (waiting.indexOf(m) === i) return false
          changed()
          return true
        }
      }
      const [j] = waiting.splice(i, 1)
      const at = beforeId === null ? waiting.length : waiting.findIndex((x) => x.id === beforeId)
      if (at < 0) {
        waiting.splice(i, 0, j)
        return false
      }
      waiting.splice(at, 0, j)
      if (waiting.indexOf(j) === i) return false // dropped where it already was
      changed()
      return true
    },
    /**
     * The old priority control (one list now, first come first served): kept so an older window's call is harmless. It
     * changes nothing; the owner moves a job with move().
     */
    setPriority(_id: string, _p: QueuePriority): boolean {
      return false
    },

    // ---- What others read ----

    /** Whether a project has a heavy job running or waiting (cheap: no view is built, nothing re-ranked). */
    hasJobsOf: (projectId: string): boolean => running.some((j) => j.projectId === projectId) || waiting.some((j) => j.projectId === projectId),
    isWaiting: (projectId: string, runId: string): boolean => waiting.some((j) => j.projectId === projectId && j.runId === runId),
    /**
     * Its own heavy job runs on in the background in the queue (a long test run it waits for): like a wait in line, never
     * a stalled thread (2026-11-13: "stuck, nothing for 11 min" while its 21-minute test run held its place). A frozen
     * or far overdue run is still stopped at the source (sessionLifeCore.ts), and its place comes back when its programs end.
     */
    runsInBackground: (projectId: string, runId: string): boolean => running.some((j) => j.projectId === projectId && j.runId === runId && !!j.background && !j.leftover),
    /**
     * Its own heavy job holds a place and runs now, in the foreground or the background (a test, a build, a type check):
     * the Threads row and the thread check read it as working, never stuck, for as long as it runs (2026-11-15: false
     * "Stuck" notices for helpers whose test waited in line or ran its 20 minutes). Its place ends when its programs end.
     */
    runsInQueue: (projectId: string, runId: string): boolean => running.some((j) => j.projectId === projectId && j.runId === runId && !j.leftover),
    isQueuedStep: (id: string): boolean => waiting.some((j) => j.id === id),
    /** Why a step left the line before it started ("stopped by you", "its project is paused" …); undefined: not known. */
    leftReason: (id: string): string | undefined => leftWhy.get(id),
    entryOf(projectId: string, runId: string): QueueEntryView | undefined {
      const line = lineOrder()
      const bo = boostOrders()
      const w = line.findIndex((j) => j.projectId === projectId && j.runId === runId)
      if (w >= 0) return viewOf(line[w], 'waiting', w, undefined, bo)
      const r = running.findIndex((j) => j.projectId === projectId && j.runId === runId)
      return r >= 0 ? viewOf(running[r], 'running', r, stepAside(), bo) : undefined
    },
    /** The running jobs that step aside at their next safe point now (By project; empty By task). */
    steppingAside: (): string[] => [...stepAside()],
    /**
     * The processes panel's list changed (a program started or ended outside the queue): a freed slot starts the next job,
     * and the panel hears of it. Returns whether the outside programs changed.
     */
    outsideChanged(): boolean {
      // Which programs, and which of them take a slot (a build that went quiet frees its place).
      const key = (l: readonly QueueOutsideView[]) => `${l.map((o) => o.id).join('|')}#${slotTakers(l).map((o) => o.id).join('|')}#${gpuHeldLast}`
      const before = key(outsideLast)
      const now = key(outsideNow())
      if (before === now) return false
      pump()
      changed()
      return true
    },
    /** The heavy programs started outside the queue, as the last look saw them. */
    outsidePrograms: (): QueueOutsideView[] => outsideNow().map((o) => ({ ...o })),
    view(): QueueView {
      const aside = stepAside()
      const bo = boostOrders()
      const outside = slotTakers(outsideNow())
      const one = limit > 1 ? oneWhy() : null
      const grows = growsNow()
      return {
        limit, defaultLimit: fallback,
        ...(grows ? { growsWithRoom: true } : {}),
        ...(limitSet ? { ownLimit: true } : {}), cores: d.cores, paused, holding, mode, projects: mode === 'project' ? projectList(aside, bo) : [], running: running.map((j, i) => viewOf(j, 'running', i, aside, bo)), waiting: lineOrder().map((j, i) => viewOf(j, 'waiting', i, undefined, bo)),
        busyCpu: waiting.length && running.length + outside.length < topNow() ? cpuHeld : null,
        ...(waiting.length && memHeld && running.length + outside.length < topNow() ? { busyMemory: memHeld } : {}),
        boosts: boosts.map((b) => ({ ...b })),
        ...(outside.length ? { outside } : {}),
        ...(d.memBytes && d.memBytes > 0 ? { memGb: Math.round((d.memBytes / 1024 ** 3) * 10) / 10 } : {}),
        ...(one ? { oneAtATime: one } : {}),
        ...(heldNote && holding && !paused && waiting.some((j) => !j.setAside) && running.length + outside.length < topNow() ? { heldNote } : {}),
        ...(boostNoCard ? { boostNoCard: true as const } : {})
      }
    },
    get limit() { return limit },
    get paused() { return paused },
    get holding() { return holding },
    get mode() { return mode },
    get projectOrder() { return [...projectOrder] },
    get pinnedProjects() { return [...pinned] },
    /** Cheap: some request of this project has the lightning on (read on every helper report). */
    /** "Don't show this again" on the card before the lightning goes on: saved, so it holds after a restart. */
    setBoostNoCard(on: boolean): boolean {
      if (boostNoCard === on) return false
      boostNoCard = on
      persist()
      changed()
      return true
    },
    hasBoostIn: (projectId: string): boolean => boosts.some((b) => b.projectId === projectId),
    get boosted() { return boosts.map((b) => ({ ...b })) }
  }
}

export type ComputerQueue = ReturnType<typeof createComputerQueue>

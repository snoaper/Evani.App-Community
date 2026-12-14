// Helpers left hanging after a restart, and how Evani.App lets them go (docs/helpers-survive-restarts.md, "Hung after
// a rolled-back restart", 2026-11-19). Pure: no Electron, no sockets, no processes (tests/hungHelper.test.mjs).
//
// What happened (5 Whys, Holy Hell, 2026-11-19 10:25 UTC): Restart & update handed 5 helpers to the helper host (the
// "temporary minder"); the new build failed its health check (a window error) and was rolled back, and the previous
// version, started again, reported the same window error. A start that isn't counted healthy drops every whenHealthy
// callback (health.ts writeHealth), and the take-back of hosted helpers (helperHost.ts reattachHostedHelpers) ran only
// from one (pauseControl.ts resumeAfterRestart). So the app the owner then used never took them back: their engines ran
// on with nobody answering their hooks, each step waited Claude Code's 10-minute hook timeout and came back "not
// executed", and every check read the live engine on the host as "still working".
//
// Three pieces live here:
//   - UnattachedWatch: a running helper on a live host that no window is attached to (and this window isn't taking
//     back) for UNATTACHED_TAKE_BACK_MS is taken back by this window, whatever became of the restart's own take-back.
//   - judgeHung: what thread_repair / thread_restart may do with a helper that reads "still working" but can't move.
//   - shellBusy: the safeguard: a long step whose programs still use the processor (or start new ones) is never cut.

// A helper nobody is attached to can take no guarded step at all (its hook questions wait for a window). This long
// after this window first saw it so (well past a normal take-back, which takes seconds), it is taken back here.
export const UNATTACHED_TAKE_BACK_MS = 3 * 60_000
// A start whose health check failed: the updater stops a start it rejects within seconds; one still running this
// long after its verdict is the app the owner has, so it takes back the helpers the restart left on the host.
export const UNHEALTHY_TAKE_BACK_MS = 60_000
// How often the watch looks (reading the host's saved records only: a few small files).
export const WATCH_EVERY_MS = 60_000
// A helper in a session of this window with no step, no streamed frame and no tool result for this long is "silent":
// thread_repair / thread_restart may release it (never by themselves before this).
export const FORCE_SILENT_MS = 10 * 60_000
// The safeguard's two looks at the open step's programs, this far apart.
export const BUSY_LOOK_GAP_MS = 5_000
// Any of these between the two looks means the step is really working: it is left alone.
export const BUSY_CPU_MS = 150

// ---- The watch ----

export interface HostedRecordFacts {
  id: string // host session id
  runId: string
  projectId: string
  state: string // 'running' | 'exited'
  attached: boolean // a window (any) is attached to it now, as the host saved it
  hostAlive: boolean
  engineAlive: boolean
}

export class UnattachedWatch {
  private seen = new Map<string, number>() // session id -> when this window first saw it running with no window attached

  // One look. taken: this window has (or is taking back) a session for that host session. Returns the records due for
  // a take-back. A record that is attached again, has ended or is gone is forgotten.
  look(records: readonly HostedRecordFacts[], now: number, taken: (sid: string) => boolean): HostedRecordFacts[] {
    const due: HostedRecordFacts[] = []
    const still = new Set<string>()
    for (const r of records) {
      if (!r.runId || !r.projectId || r.state !== 'running' || r.attached || !r.hostAlive || !r.engineAlive || taken(r.id)) continue
      still.add(r.id)
      const since = this.seen.get(r.id) ?? now
      this.seen.set(r.id, since)
      if (now - since >= UNATTACHED_TAKE_BACK_MS) due.push(r)
    }
    for (const id of [...this.seen.keys()]) if (!still.has(id)) this.seen.delete(id)
    return due
  }

  // When this window first saw it left alone (undefined: it isn't, as far as the last look knows).
  since(sid: string): number | undefined {
    return this.seen.get(sid)
  }
}

// ---- The thread tools' look ----

export interface OpenStep {
  id: string
  name: string // the tool's name
  since: number // when its call was seen
  command?: string // a shell step's command line
}

export interface HungFacts {
  now: number
  ended: boolean // its run has an end on record
  stopped: boolean // stopped (any Stop holds: shared/stopHold.ts heldByStop), or archived
  paused: boolean // paused by the owner, the orchestrator or Evani.App's own pause (or being paused)
  // Its engine on a helper host, when it has one there.
  hosted?: { attached: boolean; takenHere: boolean; engineAlive: boolean; hostAlive: boolean; unattachedSince?: number }
  // A session of this window runs it (attached), with its live signs.
  own?: { lastProgressAt: number; inTurn: boolean; openSteps: readonly OpenStep[] }
  // The safeguard's look at its open shell step's programs: 'busy' (they work), 'idle' (they don't, or none runs),
  // 'unknown' (couldn't be read). Only asked for a release by interrupt.
  stepBusy?: 'busy' | 'idle' | 'unknown'
}

export type HungVerdict =
  | { act: 'take-back'; why: string } // reattach its engine on the host: its waiting step is asked again of this window
  | { act: 'interrupt'; why: string } // cut its stuck turn off; it carries on from its saved conversation
  | { act: 'probe'; why: string } // a candidate for interrupt: look at its open step's programs first (stepBusy)
  | { act: 'keep'; why: string } // genuinely working, or held on purpose: left alone, with why
  | null // nothing hung known about it

const mins = (ms: number) => `${Math.max(1, Math.round(ms / 60_000))} min`
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const stepName = (s: OpenStep) => (s.command ? `${s.name} “${clip(s.command.replace(/\s+/g, ' ').trim(), 60)}”` : s.name)
// Steps that wait on purpose and have their own limits and watches (QQloop's review backstop, the wait tools).
const SELF_LIMITED = /(^|__)(request_review|ask_user|ask_orchestrator|request_device|key_get|request_admin_for_job)$/

export function judgeHung(f: HungFacts): HungVerdict {
  if (f.ended) return null
  // A Stop holds, and is honoured by the take-back itself (it ends the engine on the host): never moved on here.
  if (f.stopped) return { act: 'keep', why: 'it was stopped on purpose' }
  const h = f.hosted
  if (h && h.engineAlive && h.hostAlive && !h.attached && !h.takenHere) {
    // Re-attaching restores this window's guards (its pause too): it never unpauses anything. Within the normal
    // take-back's time it may still be on its way.
    const since = h.unattachedSince
    if (since !== undefined && f.now - since < UNATTACHED_TAKE_BACK_MS) return { act: 'keep', why: 'it is being taken back after the restart' }
    return {
      act: 'take-back',
      why: `its engine runs on the helper host with no Evani.App window attached${since !== undefined ? ` for ${mins(f.now - since)}` : ''}, so none of its steps can be answered (each waits for a window, then fails "not executed")`
    }
  }
  if (h && h.engineAlive && !h.attached && h.takenHere) return { act: 'keep', why: 'it is being taken back after the restart' }
  if (f.paused) return { act: 'keep', why: 'it is paused' }
  const o = f.own
  if (!o) return null
  const quiet = f.now - o.lastProgressAt
  if (quiet < FORCE_SILENT_MS) return { act: 'keep', why: `it showed progress ${mins(quiet)} ago` }
  const steps = o.openSteps.filter((s) => !SELF_LIMITED.test(s.name))
  if (o.openSteps.length && !steps.length) return { act: 'keep', why: `it waits in ${o.openSteps[0].name}, which answers within its own time limit` }
  if (!steps.length && !o.inTurn) return null // its turn ended: the usual tools act on it
  const what = steps.length ? `its step ${stepName(steps[0])} has returned nothing for ${mins(f.now - steps[0].since)}` : `its AI reply stopped arriving ${mins(quiet)} ago`
  if (!steps.length) return { act: 'interrupt', why: `${what}, and no step of it is open` }
  if (f.stepBusy === undefined) return { act: 'probe', why: what }
  if (f.stepBusy === 'busy') return { act: 'keep', why: `${what}, but its programs are still working (they used the processor or started new programs just now), so it is a long step, not a hung one` }
  if (f.stepBusy === 'unknown') return { act: 'keep', why: `${what}, and its programs could not be looked at, so it is left alone` }
  return { act: 'interrupt', why: `${what}, and its programs did nothing in ${Math.round(BUSY_LOOK_GAP_MS / 1000)} s (or none of them runs)` }
}

// The safeguard's verdict from two looks at the open step's programs (its process tree: CPU time so far, program ids).
// null on a look: none of its programs runs. undefined: the process list couldn't be read.
export function shellBusy(a: { cpuMs: number; pids: readonly number[] } | null | undefined, b: { cpuMs: number; pids: readonly number[] } | null | undefined): 'busy' | 'idle' | 'unknown' {
  if (a === undefined || b === undefined) return 'unknown'
  if (a === null && b === null) return 'idle' // nothing of it runs: the step is waiting on nothing
  if (a === null || b === null) return 'busy' // a program started or ended between the looks: it moves
  if (b.cpuMs - a.cpuMs >= BUSY_CPU_MS) return 'busy'
  if (b.pids.some((p) => !a.pids.includes(p))) return 'busy'
  return 'idle'
}

// The thread's timeline line when Evani.App (by itself, or for the orchestrator's tool) lets a hung helper go.
export function releaseLine(v: { act: 'take-back' | 'interrupt'; why: string }, by: 'self-heal' | 'orchestrator'): string {
  const who = by === 'self-heal' ? 'Evani.App noticed' : 'The orchestrator asked, and Evani.App found'
  return v.act === 'take-back'
    ? `${who} that ${v.why}. It took the helper back: the step it was waiting on is asked again here and it carries on from where it was (no second worker).`
    : `${who} that ${v.why}. It cut that turn off; the helper carries on from its saved conversation (no second worker).`
}

// What a helper whose stuck turn was cut off is told (never the owner's words).
export function interruptNote(why: string): string {
  return (
    `Evani.App sent you this notice (not the owner's words): [Evani.App: your step was stuck] ${why.replace(/^its/, 'Your')}, so Evani.App cut that turn off. ` +
    'Check whether that step took effect (look at the files or output it would have made); re-run it with a time limit only if it did not. Never repeat a finished step; then carry on.'
  )
}

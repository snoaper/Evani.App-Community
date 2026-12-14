// Evani.commons sent designs checked by themselves, while Evani.App runs (docs/evani-commons.md 8.8; Electron-free).
//
// Until 2026-11-13 the server's render check on this PC ran only from the daily schedule "Evani.commons daily render"
// (08:30, `commons-worker-test.mjs --drain`): a round sent at 23:25 sat queued until the next morning and the owner's
// approvals page stayed empty all night. The owner's card answer (2026-11-13, "Yes, check automatically"): Evani.App
// starts that same drain itself, only while his "Send better catalogue rounds automatically" switch is on. A first look
// DRAIN_FIRST_MS after start, then every DRAIN_EVERY_MS, and soon after the desk sees a send queued (or a vouch put
// sends back in the queue): kick.
//
// Evani.App never claims a job itself (a claim commits the server to it): it only runs the script, which waits for
// room before each claim (its ROOM: CPU, memory, graphics card well under the budget, no other capture on the GPU
// lock), claims one job at a time, builds under run-low and ends when neither stack has a job. An empty queue costs one
// claim call per stack. One drain at a time: never two here, and never beside the 08:30 run (the shared lock file,
// drainLockHolder; the script takes it itself too). A run is stopped by its own PID after DRAIN_CAP_MS (a build and
// shoot take 5-40 minutes). What this never changes: the server's check, its scoring and the owner's approval (every
// automatic or trusted send is still held for his click).

export const DRAIN_EVERY_MS = 10 * 60 * 1000 // the steady look
export const DRAIN_FIRST_MS = 2 * 60 * 1000 // the first look after start, once the app has settled
export const DRAIN_KICK_GAP_MS = 60 * 1000 // after a kick: at most one extra look this often (sends come in bursts)
export const DRAIN_SLOW_MS = 60 * 60 * 1000 // after DRAIN_SLOW_AFTER failed runs in a row (no AWS profile, no network)
export const DRAIN_SLOW_AFTER = 3
export const DRAIN_CAP_MS = 2 * 60 * 60 * 1000 // the longest one run may take: stopped by its PID after this
// The lock left by a run that died (crashed, or stopped by its PID) is free once its process is gone, or once it wasn't
// renewed for this long (the script renews it every minute while it runs; a reused PID can't hold it for ever).
export const DRAIN_LOCK_STALE_MS = DRAIN_CAP_MS

export interface DrainResult {
  ok: boolean
  jobs?: number // how many jobs it checked ("done: N job(s)")
  busy?: boolean // another run held the lock, so it claimed nothing
  line?: string // a short plain line for the log
}

// What the owner can see in the tab (status().send.check): what the check on this PC is doing now.
export type DrainPhase = 'off' | 'idle' | 'queued' | 'room' | 'checking'

export interface DrainerDeps {
  // Whether a look may run now: null = yes; otherwise why not (the auto-send switch off, the daily run holds the lock).
  // A "no" skips the look without counting as a failure; the next steady look comes as usual.
  blocked(): string | null
  // A place in the computer queue before the run starts (one GPU job at a time, SAFE-17). false: stopped while it
  // waited. Absent: no queue (tests).
  admit?(): Promise<boolean>
  release?(why: string): void
  // Starts the drain (`commons-worker-test.mjs --drain`). `say` passes on what it does now (waiting for room, checking).
  spawn(say: (phase: DrainPhase) => void): { pid?: number; done: Promise<DrainResult> }
  // Stops a run by its own PID and its children (never anything by name).
  kill(pid: number): void
  now(): number
  later(fn: () => void, ms: number): { cancel(): void }
  log?(line: string): void
}

export interface DrainState {
  running: boolean
  phase: DrainPhase
  looks: number
  runs: number
  jobs: number
  lastAt: number | null
  lastOk: boolean | null
  pending: boolean
  failedInARow: number
  skipped: string
  since: number | null // when the phase began
}

export interface CommonsDrainer {
  start(): void
  stop(): void
  // A send reached the server's queue (or a vouch put sends back in it): look soon.
  kick(why?: string): void
  state(): DrainState
}

export function createCommonsDrainer(d: DrainerDeps): CommonsDrainer {
  let started = false
  let running = false
  let phase: DrainPhase = 'off'
  let since: number | null = null
  let looks = 0
  let runs = 0
  let jobs = 0
  let lastAt: number | null = null
  let lastOk: boolean | null = null
  let again = false // a kick came in while a run ran: exactly one more look after it (a send queued after its last claim)
  let failedInARow = 0
  let skipped = ''
  let steady: { cancel(): void } | null = null
  let soon: { cancel(): void } | null = null

  const setPhase = (p: DrainPhase) => {
    if (p === phase) return
    phase = p
    since = d.now()
  }
  const schedule = (ms: number) => {
    steady?.cancel()
    steady = d.later(() => void look('timer'), ms)
  }

  async function look(why: string): Promise<void> {
    if (!started) return
    if (running) {
      if (why !== 'timer') again = true
      return
    }
    soon?.cancel()
    soon = null
    looks++
    let no: string | null
    try {
      no = d.blocked()
    } catch (e) {
      no = String((e as Error)?.message ?? e)
    }
    if (no) {
      if (skipped !== no) d.log?.(`[commons] checking sent designs (${why}) skipped: ${no}`)
      skipped = no
      setPhase(/switch|ask before sending/i.test(no) ? 'off' : 'idle')
      schedule(DRAIN_EVERY_MS)
      return
    }
    skipped = ''
    running = true
    lastAt = d.now()
    let cap: { cancel(): void } | null = null
    let admitted = false
    let asked = false
    try {
      setPhase('queued')
      asked = !!d.admit
      admitted = d.admit ? await d.admit() : true
      if (!admitted) {
        lastOk = true // stopped in the queue by the owner: not a failure
        d.log?.(`[commons] checking sent designs (${why}): stopped in the computer queue before it started`)
      } else if (started) {
        runs++
        setPhase('room')
        const child = d.spawn((p) => running && setPhase(p))
        const pid = child.pid
        if (pid) cap = d.later(() => {
          d.log?.(`[commons] checking sent designs ran for ${Math.round(DRAIN_CAP_MS / 60000)} minutes: stopping it (PID ${pid})`)
          d.kill(pid)
        }, DRAIN_CAP_MS)
        const r = await child.done
        lastOk = r.ok
        jobs += r.jobs ?? 0
        if (r.ok ? (r.jobs ?? 0) > 0 || r.busy || failedInARow : !failedInARow) d.log?.(`[commons] checking sent designs (${why}): ${r.line ?? (r.ok ? `${r.jobs ?? 0} design(s) checked` : 'failed')}`)
      }
    } catch (e) {
      lastOk = false
      if (!failedInARow) d.log?.(`[commons] checking sent designs (${why}) failed: ${String((e as Error)?.message ?? e).slice(0, 300)}`)
    } finally {
      cap?.cancel()
      running = false
      if (asked) d.release?.(admitted ? 'finished' : 'cancelled')
      setPhase(started ? 'idle' : 'off')
    }
    failedInARow = lastOk ? 0 : failedInARow + 1
    if (!started) return
    schedule(failedInARow >= DRAIN_SLOW_AFTER ? DRAIN_SLOW_MS : DRAIN_EVERY_MS)
    if (again) {
      again = false
      kick('sent while the last check ran')
    }
  }

  function kick(why?: string): void {
    if (!started) return
    if (running) {
      again = true
      return
    }
    if (soon) return // one extra look is already on its way
    const wait = lastAt === null ? 0 : Math.max(0, lastAt + DRAIN_KICK_GAP_MS - d.now())
    soon = d.later(() => {
      soon = null
      void look(why ? `kick: ${why}` : 'kick')
    }, wait)
  }

  return {
    start() {
      if (started) return
      started = true
      setPhase('idle')
      schedule(DRAIN_FIRST_MS)
    },
    stop() {
      started = false
      steady?.cancel()
      soon?.cancel()
      steady = soon = null
      if (!running) setPhase('off')
    },
    kick,
    state: () => ({ running, phase, looks, runs, jobs, lastAt, lastOk, pending: !!soon, failedInARow, skipped, since })
  }
}

// The drain lock shared with the 08:30 run and every other drain on this PC: a file in the worker folder holding
// { pid, at } (platform/scripts/commons-worker-test.mjs takeDrainLock writes and renews it). Who holds it, or 0 when it
// is free: missing, unreadable, its process gone, or not renewed for DRAIN_LOCK_STALE_MS. `read` gives the file's text
// and its last change; `alive` says whether a PID runs (both injected: tests).
export function drainLockHolder(o: { read(): { text: string; mtimeMs: number } | null; alive(pid: number): boolean; now: number }): number {
  let f: { text: string; mtimeMs: number } | null
  try {
    f = o.read()
  } catch {
    return 0
  }
  if (!f) return 0
  try {
    const j = JSON.parse(f.text) as { pid?: unknown }
    const pid = Number(j.pid)
    if (!Number.isInteger(pid) || pid <= 0) return 0
    if (o.now - f.mtimeMs > DRAIN_LOCK_STALE_MS) return 0
    return o.alive(pid) ? pid : 0
  } catch {
    return 0
  }
}

// What a drain's output says: how many jobs it checked, whether another run held the lock, and its phase now.
export function drainOutcomeOf(out: string): { jobs: number; busy: boolean } {
  const m = /done: (\d+) job\(s\)/.exec(out)
  return { jobs: m ? Number(m[1]) : 0, busy: /another check run holds the drain lock/i.test(out) }
}
export function drainPhaseOf(line: string): DrainPhase | null {
  if (/waiting for room/i.test(line)) return 'room'
  if (/\bjob cs_/.test(line)) return 'checking'
  return null
}

// The owner's line in the tab (status().send.check), plain words.
export function drainWords(s: Pick<DrainState, 'phase' | 'skipped'>): string {
  switch (s.phase) {
    case 'off':
      return s.skipped && !/switch|ask before sending/i.test(s.skipped) ? `Sent designs aren’t checked on this PC now: ${s.skipped}.` : 'Sent designs are checked on this PC only while “Send better catalogue rounds automatically” is on.'
    case 'queued':
      return 'Checking sent designs: waiting for its turn on this PC.'
    case 'room':
      return 'Checking sent designs: waiting for a quiet PC.'
    case 'checking':
      return 'Checking a sent design now (building and taking its pictures).'
    default:
      return s.skipped ? `Sent designs are checked again soon: ${s.skipped}.` : 'Sent designs are checked on this PC within about 10 minutes.'
  }
}

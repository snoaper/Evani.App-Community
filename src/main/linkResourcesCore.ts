// "Use Remote Computer's Resources" (src/shared/linkResources.ts): the switch's state, kept, and its graceful drain.
// No Electron (tests/linkResources.test.mjs); the wiring is projectSync.ts, beside the Sync with… engine it steers.
//
//   On (the default; no saved file): Sync with… may place a job typed here on another PC (syncEngineCore.ts asks
//      remoteOk before every placement).
//   Off with nothing out on another PC: off at once.
//   Off with jobs out there: 'draining'. Saved as off at once (after a restart nothing is sent out again; the engine
//      keeps asking for those jobs back), and remoteOk is false from that moment. The engine asks each job to park
//      (parkRemote); this looks where they stand every second (parkStatus) until each one's progress and changed files
//      are back here, then it is off. After DRAIN_LIMIT_MS, or sooner when every job still out is on a PC that isn't
//      answering (for OFFLINE_GRACE_MS), it is off too, and the view names the jobs that didn't report back. Nothing is
//      stopped or deleted here: their work stays on that PC until this PC has it, and their cards say where they are.
//   While it drains the switch can't be turned again (a second click does nothing); turning it on later starts nothing
//   again by itself.
// A saved file that can't be read counts as off (it fails closed: the jobs run here).

import { DRAIN_LIMIT_MS, EMPTY_RESOURCES_VIEW, type DrainJob, type ResourcesState, type ResourcesView } from '../shared/linkResources'

export const OFFLINE_GRACE_MS = 15_000
export const SAVE_FAILED = 'This choice couldn’t be saved, so it may change back after a restart.'

export interface ResourcesDeps {
  load(): string | null // the saved switch; null: nothing saved (the default, on)
  save(text: string): void
  park(): Promise<DrainJob[]> // the engine's parkRemote: the jobs on their way back
  status(jobs: string[]): DrainJob[] // the engine's parkStatus
  now(): number
  every(ms: number, fn: () => void): () => void
  emit(v: ResourcesView): void
  log?(line: string): void
  limitMs?: number // tests; left out: DRAIN_LIMIT_MS
}

// The saved switch: nothing saved is on; {"on": false} is off; anything unreadable is off.
export function parseResources(text: string | null): boolean {
  if (text === null) return true
  try {
    const j = JSON.parse(text)
    return !!j && typeof j === 'object' && j.on === true
  } catch {
    return false
  }
}

export function createRemoteResources(d: ResourcesDeps) {
  const limit = d.limitMs ?? DRAIN_LIMIT_MS
  let state: ResourcesState = parseResources(safeLoad()) ? 'on' : 'off'
  let jobs: DrainJob[] = []
  let missed: DrainJob[] = []
  let until = 0
  let offlineSince = 0
  let failed = ''
  let turning = false // a click is being taken (the engine is asked for the jobs): a second one does nothing
  let stopLooking: (() => void) | null = null

  function safeLoad(): string | null {
    try {
      return d.load()
    } catch {
      return '{'
    }
  }
  const log = (line: string): void => {
    try {
      d.log?.(`remote resources: ${line}`)
    } catch {}
  }
  const view = (): ResourcesView => ({ ...EMPTY_RESOURCES_VIEW, state, jobs: jobs.map((j) => ({ ...j })), missed: missed.map((j) => ({ ...j })), until, failed })
  const emit = (): void => {
    try {
      d.emit(view())
    } catch {}
  }
  const keep = (on: boolean): string => {
    try {
      d.save(JSON.stringify({ on, at: new Date(d.now()).toISOString() }))
      return ''
    } catch (e) {
      log(`saving failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`)
      return SAVE_FAILED
    }
  }

  function end(out: DrainJob[], why: string): void {
    stopLooking?.()
    stopLooking = null
    state = 'off'
    missed = out
    jobs = []
    until = 0
    offlineSince = 0
    log(out.length ? `off (${why}); ${out.length} job(s) didn’t report back: ${out.map((j) => `${j.job.slice(0, 8)} ${j.step}`).join(', ')}` : 'off: every job reported back')
    emit()
  }

  // Where the jobs on their way back stand now. A job whose record is gone keeps the step it had.
  function look(): void {
    if (state !== 'draining' || turning) return
    let now: DrainJob[] = []
    try {
      now = d.status(jobs.map((j) => j.job))
    } catch (e) {
      log(`reading the jobs failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`)
    }
    const byId = new Map(now.map((j) => [j.job, j]))
    jobs = jobs.map((j) => byId.get(j.job) ?? j)
    const out = jobs.filter((j) => j.step !== 'back')
    const t = d.now()
    const silent = out.length > 0 && out.every((j) => j.step === 'offline')
    offlineSince = silent ? offlineSince || t : 0
    if (!out.length) return end([], 'done')
    if (t >= until) return end(out, 'time limit')
    if (silent && t - offlineSince >= OFFLINE_GRACE_MS) return end(out, 'its PC isn’t answering')
    emit()
  }

  return {
    view,
    // Sync with… asks before it places a job typed here on another PC: only while the switch is on.
    remoteOk: (): boolean => state === 'on',
    // The owner's click (the drop-down under the Evani.Link box). Answers the view it leads to: 'draining' at once when
    // jobs are out there, so the switch shows "Turning off…" straight away.
    async set(on: boolean): Promise<ResourcesView> {
      if (turning || state === 'draining') return view()
      if (on) {
        if (state === 'on') return view()
        failed = keep(true)
        state = 'on'
        missed = []
        log('on')
        emit()
        return view()
      }
      if (state === 'off') return view()
      turning = true
      state = 'draining' // nothing more goes out from here on
      missed = []
      until = d.now() + limit
      failed = keep(false)
      emit()
      try {
        jobs = await d.park()
      } catch (e) {
        log(`asking for the jobs back failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`)
        jobs = []
      } finally {
        turning = false
      }
      if (!jobs.length) {
        end([], 'nothing was out')
        return view()
      }
      log(`turning off: ${jobs.length} job(s) on their way back`)
      stopLooking = d.every(1000, look)
      look()
      return view()
    },
    // Something moved (a message, a tick): look again now rather than at the next second.
    changed: (): void => look(),
    dispose: (): void => {
      stopLooking?.()
      stopLooking = null
    }
  }
}

export type RemoteResources = ReturnType<typeof createRemoteResources>

// ---- On the PC that runs the job: parking it ----

export const PARK_REASON = 'Your other PC took this job back (Use Remote Computer’s Resources was turned off there). Its progress and changed files go back to it.'

export interface ParkHereRun {
  id: string
  endedAt?: number
  submittedRequest?: { submissionId?: string } | null
}

export interface ParkHereDeps {
  runs(projectId: string): ParkHereRun[]
  pause(projectId: string, runId: string, reason: string): Promise<unknown> // the safe pause of one job (jobPause.ts)
  pausing(runId: string): boolean // still on its way to its safe step
  stop(projectId: string, job: string, o: { turn: boolean }): Promise<void> // what the owner's Stop does for it here
  submissionOf(job: string): string
  now(): number
  sleep(ms: number): Promise<void>
  log(line: string): void
}

// A job typed on the owner's other PC that runs here, taken back by that PC (syncEngineCore.ts onPark): each helper it
// started is paused at its next safe step (the tool gate refuses its next step, so it ends its turn by itself, as with
// Pause on one job); once none is still on its way there, or `ms` has passed, they end here as the owner's Stop ends
// them, and so does the chat's turn when it is still that job's. Nothing is deleted: its work folder stays, and its
// changes go back to that PC as usual.
export function createParkJobHere(d: ParkHereDeps): (projectId: string, job: string, o: { turn: boolean; ms: number }) => Promise<void> {
  return async (projectId, job, o) => {
    const submissionId = d.submissionOf(job)
    const live = d
      .runs(projectId)
      .filter((r) => !r.endedAt && r.submittedRequest?.submissionId === submissionId)
      .map((r) => r.id)
    for (const id of live) await d.pause(projectId, id, PARK_REASON).catch((e) => d.log(`pausing a helper of a parked job failed: ${(e as Error)?.message ?? e}`))
    const until = d.now() + Math.max(0, o.ms)
    while (d.now() < until && live.some((id) => d.pausing(id))) await d.sleep(500)
    const late = live.filter((id) => d.pausing(id))
    if (late.length) d.log(`parking a job: ${late.length} helper(s) didn’t reach a safe step in ${Math.round(o.ms / 1000)} s; they are ended now`)
    await d.stop(projectId, job, { turn: o.turn })
  }
}

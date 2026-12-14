// Restart & update from Evani Remote's phone (docs/remote.md "Restart & update"): the PC's side of the rules.
//
//   createRestartLimiter  one start (a restart, a quit or a window update) per few minutes, for every phone together
//   pickUpdateStatus      what a phone is told about the update and the pause: plain words, names and counts only
//   pickUpdateSummary     "What's in this update": the bullets only
//
// The phone's buttons are the confirm window's, and each runs the window's own main-process call (remote.ts wires
// them); which phase allows which button is src/shared/remoteRestart.ts actionAllowed. Pure: no Electron. Tested in
// tests/remoteRestart.test.mjs. remoteApiCore.ts scrubs what these return before it goes out.

import type { PhonePause, PhoneResult, PhoneUpdateStatus, PhoneUpdateSummary, PhoneWork, PausePhase } from '../shared/remoteRestart'
import { waitDoing, type WaitWhy } from '../shared/pauseSteps'
const WAIT_WHYS = new Set<WaitWhy>(['safePoint', 'git', 'write', 'outward', 'heavy', 'closing'])

// ---- The limit ----

export const RESTART_WINDOW_MS = 3 * 60_000
export const RESTART_LIMIT_TEXT = 'Not allowed: a restart was started from a phone a moment ago. Wait a few minutes, then try again.'
export const ALREADY_CHOSEN_TEXT = 'Already chosen on your PC.'

export interface RestartLimiter {
  ready(): boolean // a start may go ahead now (nothing is counted)
  mark(): void // a start went ahead: the next one waits
  waitMs(): number // how long until the next one may (0: now)
}

// Checked before a start and marked only once it has gone ahead, so a refused start (the pre-flight check failed,
// the update isn't available) doesn't use it up: "Update anyway" on the card that follows still works.
export function createRestartLimiter(o: { now?: () => number; windowMs?: number } = {}): RestartLimiter {
  const now = o.now ?? Date.now
  const windowMs = o.windowMs ?? RESTART_WINDOW_MS
  let last = -Infinity
  const waitMs = () => Math.max(0, last + windowMs - now())
  return {
    ready: () => waitMs() === 0,
    mark: () => void (last = now()),
    waitMs
  }
}

// ---- Picking ----

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

// Folders on the PC never go to the phone: an absolute path to a file becomes just its file name
// ("evani-shell.exe"), any other path "a folder on your PC", so the sentence still reads whole.
const PATH = /(?:[A-Za-z]:[\\/]|\\\\[^\s\\]+\\|(?:^|(?<=[\s"'(=]))\/(?:Users|home|mnt|tmp|var|opt|etc|root)\/)[^\s"'`<>|]*/g
const FILE_NAME = /^[\w][\w .-]*\.[A-Za-z0-9]{1,8}$/
export const maskPaths = (s: string): string =>
  s.replace(PATH, (m) => {
    const tail = /[.,:;)\]]+$/.exec(m)?.[0] ?? ''
    const p = tail ? m.slice(0, -tail.length) : m
    const last = p.split(/[\\/]/).filter(Boolean).pop() ?? ''
    return (FILE_NAME.test(last) ? last : 'a folder on your PC') + tail
  })

// Plain words: paths masked, spaces tidied, cut to `max` characters.
export function plain(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined
  const t = maskPaths(v).replace(/[ \t]+/g, ' ').trim()
  if (!t) return undefined
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
}

const PHASES: readonly PausePhase[] = ['none', 'waiting', 'pausing', 'stuck', 'updating', 'held']
const PURPOSES = ['update', 'shutdown', 'usage', 'user'] as const

export function pickWork(v: unknown): PhoneWork | null {
  const w = obj(v)
  if (!Array.isArray(w.projects)) return null
  return {
    projects: arr(w.projects)
      .slice(0, 50)
      .map((p) => {
        const x = obj(p)
        return {
          projectId: typeof x.projectId === 'string' ? x.projectId : '',
          name: plain(x.name, 80) ?? 'Project',
          orchestratorBusy: x.orchestratorBusy === true,
          // The thread's title and its worker type: never its id, handoff note or step.
          agents: arr(x.agents)
            .slice(0, 30)
            .map((a) => ({ task: plain(obj(a).task, 140) ?? 'A thread', worker: plain(obj(a).worker, 40) ?? '' })),
          held: num(x.held)
        }
      }),
    busyOrchestrators: num(w.busyOrchestrators),
    workingAgents: num(w.workingAgents),
    heldMessages: num(w.heldMessages),
    ...(Array.isArray(w.keepsRunning) && w.keepsRunning.length
      ? {
          keepsRunning: arr(w.keepsRunning)
            .slice(0, 30)
            .map((k) => ({ task: plain(obj(k).task, 140) ?? 'A helper', worker: plain(obj(k).worker, 40) ?? '', projectName: plain(obj(k).projectName, 80) ?? 'Project' }))
        }
      : {})
  }
}

export function pickPause(v: unknown): PhonePause {
  const p = obj(v)
  const phase = PHASES.includes(p.phase as PausePhase) ? (p.phase as PausePhase) : 'none'
  const out: PhonePause = { phase }
  if (PURPOSES.includes(p.purpose as (typeof PURPOSES)[number])) out.purpose = p.purpose as PhonePause['purpose']
  if (p.mode === 'idle' || p.mode === 'now') out.mode = p.mode
  if (typeof p.resumeWork === 'boolean') out.resumeWork = p.resumeWork
  const step = plain(p.step, 300)
  if (step) out.step = step
  const error = plain(p.error, 400)
  if (error) out.error = error
  const hold = obj(p.hold)
  if (hold.stage === 'check' || hold.stage === 'start' || hold.stage === 'build') {
    // What failed, for Details: trimmed, paths masked. The report file stays on the PC.
    out.hold = { stage: hold.stage, ...(plain(hold.ownerName, 80) ? { ownerName: plain(hold.ownerName, 80) } : {}), ...(plain(hold.error, 600) ? { error: plain(hold.error, 600) } : {}) }
  }
  if (Array.isArray(p.inFlight))
    out.inFlight = p.inFlight.slice(0, 20).map((s) => {
      const x = obj(s)
      return { projectName: plain(x.projectName, 80) ?? '', who: plain(x.who, 80) ?? '', what: plain(x.what, 120) ?? '', since: num(x.since) }
    })
  if (typeof p.timeoutMs === 'number') out.timeoutMs = p.timeoutMs
  if (typeof p.startedAt === 'number') out.startedAt = p.startedAt
  const summary = pickWork(p.summary)
  if (summary) out.summary = summary
  if (p.startedOn === 'phone') out.startedOn = 'phone'
  if (Array.isArray(p.waitingFor))
    out.waitingFor = p.waitingFor.slice(0, 30).flatMap((r) => {
      const x = obj(r)
      const projectId = plain(x.projectId, 100)
      // The same words as the PC's window: what it is doing and what happens to it next (pauseSteps.ts waitDoing).
      const raw = plain(x.doing, 80) ?? ''
      const doing = WAIT_WHYS.has(x.why as WaitWhy) && raw ? waitDoing(x.why as WaitWhy, raw) : raw
      return projectId ? [{ projectId, name: plain(x.name, 80) ?? '', doing: doing.slice(0, 120), eta: plain(x.eta, 60) ?? '', canStopNow: x.canStopNow === true, ...(x.stopping === true ? { stopping: true } : {}) }] : []
    })
  return out
}

export function pickResult(v: unknown): PhoneResult | null {
  const r = obj(v)
  if (typeof r.id !== 'string' || (r.result !== 'success' && r.result !== 'failed')) return null
  const out: PhoneResult = { id: r.id.slice(0, 100), result: r.result }
  const step = plain(r.step, 80)
  if (step) out.step = step
  const reason = plain(r.reason, 300)
  if (reason) out.reason = reason
  if (r.changed === true) out.changed = true
  if (r.live === true) out.live = true
  if (r.interrupted === true) out.interrupted = true
  return out
}

export interface UpdateStatusIn {
  pause: unknown // PauseState
  work: unknown // WorkSummary | null
  pending: unknown // UpdatePendingState
  live: unknown // LiveUpdateState
  unavailable?: unknown
  lastResult: unknown // UpdateResult | null (as written, seen or not: the phone tells them apart by id)
  request: unknown // the PendingRestart waiting for an OK, with its project's name
  shipFirst?: unknown // Restart & update saves to GitHub first on this PC (pcSync.ts shipFirstNow)
}

// Is there anything to install (UpdatePendingState): yes or no, why, and whether the window alone can take it.
export function pickPending(v: unknown): PhoneUpdateStatus['pending'] {
  const p = obj(v)
  const why = plain(obj(p.disruptive).why, 300)
  return { pending: p.pending === true, reason: plain(p.reason, 300) ?? '', live: obj(p.kind).live === true, packaged: p.packaged === true, ...(why ? { disruptive: why } : {}) }
}

// A window update (LiveUpdateState): its phase and the step it is on. Never its report.
export function pickLive(v: unknown): PhoneUpdateStatus['live'] {
  const l = obj(v)
  const step = plain(l.step, 160) ?? plain(l.message, 160)
  return { phase: (['idle', 'running', 'done', 'failed', 'refused'] as const).find((x) => x === l.phase) ?? 'idle', ...(step ? { step } : {}) }
}

export function pickUpdateStatus(raw: UpdateStatusIn): PhoneUpdateStatus {
  const pending = obj(raw.pending)
  const req = obj(raw.request)
  const unavailable = plain(raw.unavailable, 300) ?? plain(pending.unavailable, 300)
  return {
    pause: pickPause(raw.pause),
    work: pickWork(raw.work),
    pending: pickPending(raw.pending),
    live: pickLive(raw.live),
    ...(unavailable ? { unavailable } : {}),
    lastResult: pickResult(raw.lastResult),
    ...(raw.shipFirst === true ? { shipFirst: true } : {}),
    request:
      typeof req.projectId === 'string'
        ? {
            projectId: req.projectId,
            ...(plain(req.projectName, 80) ? { projectName: plain(req.projectName, 80) } : {}),
            ...(plain(req.reason, 300) ? { reason: plain(req.reason, 300) } : {}),
            ...(req.quit === true ? { quit: true } : {}),
            ...(req.live === true ? { live: true } : {})
          }
        : null
  }
}

const bullets = (v: unknown, n = 8): string[] =>
  arr(v)
    .map((x) => plain(x, 200))
    .filter((x): x is string => !!x)
    .slice(0, n)

// "What's in this update" (UpdateSummaryPanel on the PC): the bullets and the "still being made" warning.
export function pickUpdateSummary(v: unknown): PhoneUpdateSummary {
  const view = obj(v)
  const s = obj(view.summary)
  const warning = plain(view.warning, 300)
  return {
    finished: bullets(view.finished ?? s.finished, 12),
    committed: bullets(s.committed),
    uncommitted: bullets(s.uncommitted),
    source: s.source === 'ai' || s.source === 'fallback' ? s.source : 'none',
    ...(warning ? { warning } : {})
  }
}

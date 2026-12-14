// The stream's camera feed, the pure parts (no Electron, no processes): used by src/main/phoneCam.ts
// and src/main/liveStream.ts, tested in tests/liveCameraFeed.test.mjs.
//
// Why this exists (the frozen stream camera, 2026-10-26): the app has one camera connection, and the
// stream's camera layer used to hang off whichever connection was open. Another project's Live tab
// could replace it with its own camera or settings; when the replacement failed (the phone still held
// the camera) the stream's feed was dropped with it, the next connection started without it, and the
// stream showed its last picture for good while every preview kept moving. Now:
//   - the stream claims its camera: a claimed camera is never replaced by a preview, and it is opened
//     again by itself (reopenDelayMs) whenever its connection ends while the stream still wants it;
//   - only one project's Live tab uses the cameras at a time (cameraLockOf): while one is live or
//     records a test video, every other project's Live tab is switched off;
//   - the camera layer is watched (createStaleGuard): no new picture for about 2 seconds while live
//     is logged, shown on the Live tab, and recovered without restarting the stream.

// How long the camera layer may go without a new picture while live before it counts as stopped.
export const CAMERA_STALE_MS = 2000
// After asking for a fresh picture, how long to wait before restarting the camera's own capture
// (never the stream), and between later tries.
export const CAMERA_RETRY_MS = 3000
// A camera that is still starting (or just restarted) gets this long before it is watched.
export const CAMERA_GRACE_MS = 4000

// A claimed camera whose connection ended is opened again after this long (the phone needs a moment
// to let go of the camera; a camera that keeps failing is tried less often, at most every 5 s).
export function reopenDelayMs(attempt: number): number {
  const steps = [400, 1000, 2000, 3000, 5000]
  return steps[Math.max(0, Math.min(steps.length - 1, Math.floor(attempt)))]
}

// ---- Which project's Live tab may use the cameras ----

export interface CameraLock {
  projectId: string
  why: 'live' | 'test' // streaming, or recording a test video
}

// The project that holds the cameras now: the one streaming (from the moment it starts until it has
// stopped), else the one recording a test video. null: nobody, every tab may use them.
export function cameraHolderOf(o: { liveProjectId: string | null; testProjectId: string | null }): CameraLock | null {
  if (o.liveProjectId) return { projectId: o.liveProjectId, why: 'live' }
  if (o.testProjectId) return { projectId: o.testProjectId, why: 'test' }
  return null
}

// Is this project's Live tab switched off (another project holds the cameras)?
export function cameraLockOf(holder: CameraLock | null, projectId: string): CameraLock | null {
  return holder && holder.projectId !== projectId ? holder : null
}

// The plain note an inactive Live tab shows.
export function lockedNoteOf(lock: CameraLock, name: string): string {
  const who = name.trim() || 'another project'
  return lock.why === 'live' ? `Live in ${who}` : `Recording a test video in ${who}`
}

// ---- A claimed camera: what a request for the one camera connection may do ----

export interface CamWant {
  sourceId: string
  streamKey: string // what restarts the phone's stream if it differs (frame rate, quality)
}

// A preview (or a test video) asking for a camera while the stream has claimed one: the same camera is
// shared as it is; anything else would take the stream's camera away, so it is refused.
export function claimAllows(claims: readonly CamWant[], want: CamWant): boolean {
  if (!claims.length) return true
  return claims.some((c) => c.sourceId === want.sourceId && c.streamKey === want.streamKey)
}

// ---- The stale-picture guard ----

export type StaleEvent =
  | { kind: 'stale'; sinceMs: number } // first noticed: ask the camera for a fresh picture
  | { kind: 'retry'; sinceMs: number; attempt: number } // still nothing: restart the camera's capture
  | { kind: 'recovered'; afterMs: number }

// Fed the camera layer's count of new pictures (the relay's framesIn) on every check. `active` false
// (the layer hidden, no camera, not live yet) resets it: nothing is reported.
export function createStaleGuard(o: { staleMs?: number; retryMs?: number; graceMs?: number } = {}) {
  const staleMs = o.staleMs ?? CAMERA_STALE_MS
  const retryMs = o.retryMs ?? CAMERA_RETRY_MS
  const graceMs = o.graceMs ?? CAMERA_GRACE_MS
  let last = -1
  let changedAt = 0
  let since = 0 // when it went stale (0: it isn't)
  let lastTry = 0
  let attempt = 0
  let quietUntil = 0
  return {
    // A camera (re)started on purpose: give it time before it is judged.
    restarted(now: number): void {
      quietUntil = now + graceMs
      changedAt = now
    },
    // Evani.App's main process was busy for `ms` (its watch ran that late): a phone camera's pictures reach the
    // relay through that process, so they waited for it, and that time isn't the camera's. Restarting the camera
    // for it only made the freeze longer (2026-11-22: 6-25 s stalls, the camera spot frozen up to 40 s).
    // `now` (when the watch finally ran) keeps the credit from carrying a time past it. Only the time the watch was late
    // is credited, so a camera that really stopped is still judged stale, then restarted, once the time passes that
    // Evani.App was free to look.
    paused(ms: number, now?: number): void {
      if (!(ms > 0)) return
      const cap = (t: number) => (now === undefined ? t : Math.min(now, t))
      if (now !== undefined && quietUntil > now - ms) quietUntil += ms // its grace time was running when Evani.App froze
      if (since) lastTry = cap(lastTry + ms)
      else changedAt = cap(changedAt + ms)
    },
    get stale(): boolean {
      return since > 0
    },
    see(count: number, now: number, active: boolean): StaleEvent | null {
      if (!active) {
        last = -1
        since = 0
        attempt = 0
        changedAt = now
        return null
      }
      if (count !== last) {
        last = count
        changedAt = now
        if (!since) return null
        const at = since
        since = 0
        attempt = 0
        return { kind: 'recovered', afterMs: now - at }
      }
      if (now < quietUntil) return null
      if (!since) {
        if (now - changedAt < staleMs) return null
        since = changedAt
        lastTry = now
        return { kind: 'stale', sinceMs: now - changedAt }
      }
      if (now - lastTry < retryMs * Math.min(4, attempt + 1)) return null
      lastTry = now
      attempt++
      return { kind: 'retry', sinceMs: now - since, attempt }
    }
  }
}
export type StaleGuard = ReturnType<typeof createStaleGuard>

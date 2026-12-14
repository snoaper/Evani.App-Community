// First-time setup's update step (src/shared/firstRun.ts): look at the download
// site; a newer signed version is downloaded with visible progress, then installed,
// and Evani.App reopens on it. Never holds setup up for long: the check gives up
// after UPDATE_CHECK_TIMEOUT_MS, a download that stops moving after UPDATE_STALL_MS,
// and no connection or a failure ends the step with plain words (the window then
// offers Try again and Continue). The download updater (appUpdate.ts) keeps looking
// later by itself, as usual.
//
// Electron-free: the updater and the clock are passed in (tests/firstRun.test.mjs).

import { UPDATE_CHECK_TIMEOUT_MS, UPDATE_STALL_MS, type UpdateProgress, type UpdateResult } from '../shared/firstRun'

// The download updater as this step sees it (appUpdate.ts's state, simplified).
export interface UpdaterView {
  phase: 'off' | 'idle' | 'checking' | 'downloading' | 'ready' | 'available' | 'error'
  current: string
  version?: string
  percent?: number
  error?: string
  quiet?: 'offline' | 'not-published'
}

export interface UpdateStepDeps {
  view(): UpdaterView
  // Start a check (resolves when it has an answer, or never: the timeout decides).
  check(): Promise<void>
  // The updater's state changed (a download's progress too).
  subscribe(fn: () => void): () => void
  // Install the downloaded version and reopen. Rejects if it can't start.
  install(): Promise<void>
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  now(): number
  checkTimeoutMs?: number
  stallMs?: number
}

export type UpdateStepOutcome = { result: Exclude<UpdateResult, 'applied'>; note?: string } | { installing: { from: string; to: string } }

export const UPDATE_NOTES = {
  offline: 'Couldn’t reach evani.app to check for updates. You can carry on now; Evani.App checks again later.',
  slow: 'Checking for updates took too long. You can carry on now; Evani.App checks again later.',
  stalled: 'The update stopped downloading. You can carry on now; Evani.App tries again later.',
  failed: (why: string) => `The update couldn’t finish (${why}). You can carry on now; Evani.App tries again later.`
} as const

export function runUpdateStep(d: UpdateStepDeps, progress: (p: UpdateProgress) => void): Promise<UpdateStepOutcome> {
  return new Promise((resolve) => {
    let done = false
    let timer: unknown = null
    let off: (() => void) | null = null
    let lastMove = d.now()
    let lastPercent = -1
    let installing = false

    const clear = () => {
      if (timer !== null) d.clearTimeout(timer)
      timer = null
    }
    const finish = (o: UpdateStepOutcome) => {
      if (done) return
      done = true
      clear()
      off?.()
      if ('result' in o) progress({ phase: 'finished', result: o.result, ...(o.note ? { note: o.note } : {}) })
      resolve(o)
    }
    const stallWatch = () => {
      clear()
      timer = d.setTimeout(() => {
        if (d.now() - lastMove >= (d.stallMs ?? UPDATE_STALL_MS)) finish({ result: 'failed', note: UPDATE_NOTES.stalled })
        else stallWatch()
      }, Math.max(1000, Math.min(d.stallMs ?? UPDATE_STALL_MS, 10_000)))
    }

    // Read the updater and decide. `answered`: the check has come back.
    const look = (answered: boolean) => {
      if (done || installing) return
      const v = d.view()
      switch (v.phase) {
        case 'off':
          return finish({ result: 'off' })
        case 'downloading': {
          const percent = Math.max(0, Math.min(100, v.percent ?? 0))
          if (percent !== lastPercent || timer === null) {
            lastPercent = percent
            lastMove = d.now()
            progress({ phase: 'downloading', version: v.version ?? '', percent })
          }
          if (timer === null || answered) stallWatch()
          return
        }
        case 'ready': {
          installing = true
          clear()
          const to = v.version ?? ''
          progress({ phase: 'installing', version: to })
          d.install().then(
            () => {
              if (!done) {
                done = true
                off?.()
                resolve({ installing: { from: v.current, to } })
              }
            },
            (e) => {
              installing = false
              finish({ result: 'failed', note: UPDATE_NOTES.failed(shortWhy(e)) })
            }
          )
          return
        }
        case 'error':
          if (answered) return finish({ result: 'failed', note: UPDATE_NOTES.failed(v.error || 'no answer from evani.app') })
          return
        case 'idle':
        case 'available': // a Mac copy that links the download: nothing to do here
          if (!answered) return
          if (v.quiet === 'offline') return finish({ result: 'offline', note: UPDATE_NOTES.offline })
          return finish({ result: 'latest' })
        case 'checking':
          return
      }
    }

    const start = d.view()
    if (start.phase === 'off') return finish({ result: 'off' })
    // A check already running (or the one started below) has answered once its "checking" is over.
    let seenChecking = start.phase === 'checking'
    off = d.subscribe(() => {
      const p = d.view().phase
      if (p === 'checking') seenChecking = true
      look(seenChecking && p !== 'checking')
    })
    progress({ phase: 'checking' })
    // The check may take this long; a download that started meanwhile has its own watch.
    timer = d.setTimeout(() => {
      timer = null
      if (done || installing) return
      const v = d.view()
      if (v.phase === 'downloading' || v.phase === 'ready') return look(true)
      finish({ result: 'offline', note: UPDATE_NOTES.slow })
    }, d.checkTimeoutMs ?? UPDATE_CHECK_TIMEOUT_MS)
    // Already downloaded or downloading (an earlier check): carry on from there.
    if (start.phase === 'ready' || start.phase === 'downloading') return look(true)
    let checking: Promise<void>
    try {
      checking = start.phase === 'checking' ? new Promise<void>(() => {}) : d.check()
    } catch (e) {
      checking = Promise.reject(e)
    }
    checking.then(
      () => look(true),
      (e) => finish({ result: 'failed', note: UPDATE_NOTES.failed(shortWhy(e)) })
    )
  })
}

function shortWhy(e: unknown): string {
  const m = ((e as Error)?.message ?? String(e)).split(/\r?\n/)[0].trim() || 'unknown error'
  return m.length > 120 ? `${m.slice(0, 117)}…` : m
}

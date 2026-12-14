// The window's side of a project switch (src/shared/projectSwitch.ts): a click shows the project at once from
// what the window already holds, and the main process is told afterwards. Nothing here waits for main.
//
//   bindSwitchState(set)            App.tsx hands over its state setter
//   switchProject(id, from, o)      show project `id` now; tell main in the background
//   takeMainState(next)             a state from main as the window takes it (its own newest switch stays)
//   switchViewShown(id, hasChat)    the new project's chat and message box are in the page (ChatPanel.tsx)
//   markSwitch(id, step)            a step of the switch under way was reached (chatStore.ts)
//
// Each switch leaves one timing line in the health log (`project-switch`, through api.reportProjectSwitch) and in
// window.__evaniSwitchTimings (the newest 50; scripts/project-switch-bench.mjs reads them).

import type { AppState } from '../../shared/types'
import { finishTiming, keepLocalSelection, markStep, newPending, settled, startTiming, timingComplete, withSelection, type PendingSwitch, type SwitchStep, type SwitchTiming, type TimingRun } from '../../shared/projectSwitch'
import { api } from './util'

type Setter = (update: (s: AppState | null) => AppState | null) => void
type SwitchApi = { switchProject?: (id: string, seq: number) => Promise<{ seq: number }>; reportProjectSwitch?: (t: SwitchTiming) => void }

const REPORT_AFTER_MS = 5000 // a switch main never answered is still written down
const KEPT = 50

let setState: Setter | null = null
let pending: PendingSwitch | null = null
let seq = 0
let run: TimingRun | null = null
let reportTimer: ReturnType<typeof setTimeout> | undefined

export function bindSwitchState(set: Setter | null): void {
  setState = set
}

export const takeMainState = (next: AppState): AppState => keepLocalSelection(next, pending)

function report(superseded: boolean): void {
  const r = run
  if (!r) return
  run = null
  clearTimeout(reportTimer)
  const timing = finishTiming(r, superseded)
  const kept = ((window as unknown as { __evaniSwitchTimings?: SwitchTiming[] }).__evaniSwitchTimings ??= [])
  kept.push(timing)
  if (kept.length > KEPT) kept.splice(0, kept.length - KEPT)
  try {
    ;(api as SwitchApi).reportProjectSwitch?.(timing)
  } catch {
    // The log is best effort.
  }
}

function step(r: TimingRun, which: SwitchStep): void {
  markStep(r, which, performance.now())
  if (r === run && timingComplete(r.timing)) report(false)
}

// A step of the switch to `projectId` (nothing when that switch is over or another project's is under way).
export function markSwitch(projectId: string, which: SwitchStep): void {
  if (run && run.timing.to === projectId) step(run, which)
}

// Show project `id` now. `clickAt`: the click's own time (event.timeStamp), so a wait before the window ran the
// click counts too. `chatCached`: the window already holds its chat.
export function switchProject(id: string, from: string | null, o: { clickAt?: number; chatCached?: boolean } = {}): void {
  if (!setState) return
  if (run) report(true)
  const n = ++seq
  pending = newPending(id, n)
  const mine = (run = startTiming(n, from, id, o.clickAt && o.clickAt > 0 ? o.clickAt : performance.now(), !!o.chatCached))
  reportTimer = setTimeout(() => mine === run && report(false), REPORT_AFTER_MS)
  setState((s) => (s ? withSelection(s, id) : s))
  markStep(mine, 'stateMs', performance.now())
  const tell = (api as SwitchApi).switchProject
  const told: Promise<unknown> = tell ? tell(id, n) : api.selectProject(id)
  told.then(
    () => {
      pending = settled(pending, n)
      step(mine, 'ackMs')
    },
    () => {
      // Main refused it (the project has gone): show what main has.
      pending = settled(pending, n)
      step(mine, 'ackMs')
      void api.getState().then((s) => setState?.(() => keepLocalSelection(s, pending))).catch(() => {})
    }
  )
}

// A click on a project: shown at once here; where this window's state isn't bound (the phone's view), the old way
// (ask main, then show what it answers).
export async function showProject(id: string, from: string | null, onChange: (s: AppState) => void, o: { clickAt?: number; chatCached?: boolean } = {}): Promise<void> {
  if (setState) return switchProject(id, from, o)
  onChange(await api.selectProject(id))
}

// The new project's chat and message box are in the page. The next frame paints them; the first task after that
// frame is the first moment the window can take a click or a key.
export function switchViewShown(projectId: string, hasChat: boolean): void {
  const r = run
  if (!r || r.timing.to !== projectId || r.timing.viewMs !== null) return
  markStep(r, 'viewMs', performance.now())
  if (hasChat) markStep(r, 'chatMs', performance.now())
  const ready = (): void => step(r, 'interactiveMs')
  // A hidden window draws no frames: it can take input as soon as this task is over.
  if (document.visibilityState !== 'visible') return void setTimeout(ready, 0)
  requestAnimationFrame(() => {
    markStep(r, 'paintMs', performance.now())
    const after = new MessageChannel()
    after.port1.onmessage = ready
    after.port2.postMessage(0)
  })
}

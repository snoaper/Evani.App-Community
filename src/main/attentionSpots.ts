// Wires the "quiet spots" (attentionSpotsCore.ts) to the real Evani.App: each raises a
// "needs you" item (or a heads-up) through askUserControl, which gives it the tag, the
// card and the notification. No model calls and no polling of its own: a device is
// looked at when the existing detection runs (devices.ts), a build when it ends, a brief
// when its card is ready, "I'm away" when it's switched off (askUserControl.setAway).
//
// The answers do almost nothing: a device or build card is dismissed to clear it, and only
// "Yes, take it" on a device queue card acts (it releases the project using the device).
// Handlers are registered in setupSpots(), called from setupAttention (attention.ts), so
// nothing runs at import time (the modules that call in here import each other).

import { sourceOf } from '../shared/askUser'
import { onAttentionAnswer, raiseAttention, settleAttention } from './askUserControl'
import { pickedIndex } from './attentionCore'
import {
  briefItem,
  briefKeyPrefix,
  buildItem,
  buildKeyPrefix,
  createDeviceSync,
  deviceSerialOf,
  type BriefSource,
  type BuildTarget,
  type DeviceNeed
} from './attentionSpotsCore'
import { getState } from './store'
import { isProjectShown } from './popoutWindows'

// ---- Test devices ----

let releaseHolder: ((serial: string) => unknown) | null = null

const syncDevices = createDeviceSync({
  raise: (item) => raiseAttention(item),
  settleOthers: (keep, why) => void settleAttention((r) => sourceOf(r) === 'device' && !keep.has(r.key ?? ''), why)
})

// Called by the device desk whenever its view changes (after adb is read, a request, a release).
export function syncDeviceNeeds(needs: DeviceNeed[], release: (serial: string) => unknown, now = Date.now()): void {
  releaseHolder = release
  syncDevices(needs, now)
}

// ---- App Studio builds ----

// A build or publish ended (not cancelled). A new one clears an older failure for the same app.
export function raiseBuild(b: {
  projectId: string
  appKey: string
  appId?: string
  appName: string
  target: BuildTarget
  startedAt: number
  ok: boolean
  reason?: string
  detail?: string
}): void {
  const prefix = buildKeyPrefix(b.projectId, b.appKey)
  settleAttention((r) => sourceOf(r) === 'build' && !r.fyi && (r.key ?? '').startsWith(prefix), 'It was built again since.')
  raiseAttention(buildItem(b))
}

// A new build starts: its earlier failure no longer needs you.
export function settleBuildFailures(projectId: string, appKey: string): void {
  const prefix = buildKeyPrefix(projectId, appKey)
  settleAttention((r) => sourceOf(r) === 'build' && !r.fyi && (r.key ?? '').startsWith(prefix), 'It was built again since.')
}

// ---- Confirmed briefs ----

// A brief card is ready on a project you aren't viewing.
export function raiseBrief(b: { projectId: string; cardId: string; round: number; source: BriefSource; text: string }): void {
  if (getState().selectedProjectId === b.projectId || isProjectShown(b.projectId)) return
  raiseAttention(briefItem(b))
}

export function settleBrief(projectId: string, cardId: string): void {
  const prefix = briefKeyPrefix(projectId, cardId)
  settleAttention((r) => sourceOf(r) === 'brief' && (r.key ?? '').startsWith(prefix), 'The brief was dealt with.')
}

// ---- Registered once, at start-up ----

export function setupSpots(): void {
  // A device card: only "Yes, take it" on a queue card does something (releases the project using it).
  onAttentionAnswer('device', (r) => {
    const queued = (r.key ?? '').includes('|queue|')
    if (queued && r.state === 'answered' && pickedIndex(r) === 0) {
      const serial = deviceSerialOf(r.key)
      if (!releaseHolder) throw new Error('The devices are not available right now.')
      releaseHolder(serial)
    }
    return 'app'
  })
  // A build card: dismissing is all there is (Open in App Studio is a button on the card).
  onAttentionAnswer('build', () => 'app')
  // A brief item: answered by confirming the brief itself; dismissing only clears the tag.
  onAttentionAnswer('brief', () => 'app')
  // A brief card that is gone since (confirmed or cancelled while Evani.App was closed) no longer needs you.
  void import('./promptEngineer')
    .then(({ getCards }) => {
      const live = new Set<string>()
      for (const p of getState().projects) for (const c of getCards(p.id)) live.add(`${p.id}:${c.id}`)
      settleAttention((r) => sourceOf(r) === 'brief' && !live.has(`${r.projectId}:${(r.key ?? '').split(':')[2]}`), 'The brief was dealt with.')
    })
    .catch(() => {})
}

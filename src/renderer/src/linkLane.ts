// Whether the Evani.Link status box is on show in the wide sidebar (components/LinkQuickSwitch.tsx says so; App.tsx
// reads it). While it is, the sidebar keeps the box's minimum width (shared/panelWidth.ts LINK_LANE_MIN), so its detail
// isn't cut off. A tiny store of its own, so App needs nothing of Evani.Link's state.

import { useSyncExternalStore } from 'react'

let shown = false
const listeners = new Set<() => void>()

export function setLinkLane(on: boolean): void {
  if (shown === on) return
  shown = on
  for (const l of [...listeners]) l()
}

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

export function useLinkLane(): boolean {
  return useSyncExternalStore(subscribe, () => shown)
}

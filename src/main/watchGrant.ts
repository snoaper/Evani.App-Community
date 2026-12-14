// Watching an agent at work (watch.ts): Evani.App's window may capture a window
// as video only just after asking watch.ts for one to watch, and only its own
// window. voice.ts's permission handlers ask here. Kept light (no imports of
// chat or activity) so voice.ts can load it without a cycle.

import type { WebContents } from 'electron'
import { fromOwnWindow } from './health'

const ARM_MS = 15_000 // the page may start its capture this long after asking
const armed = new Map<number, number>()

export function armWatchCapture(wc: WebContents): void {
  armed.set(wc.id, Date.now() + ARM_MS)
}

export function watchMayCapture(wc: WebContents | null | undefined, mediaTypes: readonly string[] | undefined): boolean {
  if (!wc || wc.isDestroyed() || !fromOwnWindow(wc)) return false
  const until = armed.get(wc.id)
  if (!until || until < Date.now()) return false
  // Capturing a window (chromeMediaSource 'desktop') asks with no media types at all;
  // the microphone or camera would name 'audio' or 'video'. Never audio here.
  return (mediaTypes ?? []).every((t) => t === 'video')
}

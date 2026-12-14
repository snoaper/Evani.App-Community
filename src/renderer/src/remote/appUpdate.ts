// The phone page keeping up with the PC (docs/remote.md, "Updates"; the rules
// are in shared/remoteUpdate.ts):
// - which build this page is (the PC writes it into the page it serves);
// - what the PC serves now (/version.json, from the relay or a test copy's own server);
// - "Open in the Evani Remote app" before pairing, on Android in the browser.
// No React here: main.tsx uses it before anything is drawn.

import { BUILD_META, VERSION_PATH, parseHostVersion, type HostVersion } from '../../../shared/remoteUpdate'

export function pageBuild(): string | null {
  return document.querySelector(`meta[name="${BUILD_META}"]`)?.getAttribute('content') || null
}

// What the PC serves now; null when it can't be asked (offline, an older PC).
export async function fetchHostVersion(timeoutMs = 5000): Promise<HostVersion | null> {
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const r = await fetch(VERSION_PATH, { cache: 'no-store', signal: ctl.signal, credentials: 'omit' })
    if (!r.ok || !/json/.test(r.headers.get('content-type') ?? '')) return null
    return parseHostVersion(await r.json())
  } catch {
    return null
  } finally {
    clearTimeout(t)
  }
}

// ---- "Open in the Evani Remote app" (before pairing starts) ----

export interface Handoff {
  link: string // the intent: link that hands this pairing code to the app
  here: () => void // pair in this browser instead
}

let handoff: Handoff | null = null
const listeners = new Set<() => void>()

export const getHandoff = (): Handoff | null => handoff
export function setHandoff(h: Handoff | null): void {
  handoff = h
  for (const l of [...listeners]) l()
}
export function subscribeHandoff(cb: () => void): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

// The Browser tab's actions in the "last things it was doing" trail (freezeWatch.ts noteActivity),
// so a crash while a page opens, loads, is captured or closes can be traced from the next report
// (crashReport.ts adds the trail to a crash file's report). Electron-free (tests/browserTeardown.test.mjs).
//
// Why (2026-11-08, @jdholst's four Mac crashes, signature 3432a0cccb6b6011): the owner said they
// happened while using the built-in browser, but its trail only showed helpers' steps; nothing the
// Browser tab did was recorded, and the trail was saved every few seconds, so the last moments were lost.
//
// Private by design: a page is named by its tab and, for a page on this computer (a dev server), its
// host and port; any other site is only "a website". Never a path, a query or a title.

import { splitPageKey } from '../shared/browserTabs'

export const TRAIL_PREFIX = 'Browser:'

const LOCAL_HOST = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\]|::1|0\.0\.0\.0)$/i

// Where a page is, in a few private words.
export function pageWhere(url: string | null | undefined): string {
  if (!url) return 'a blank page'
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return 'a page'
  }
  if (u.protocol === 'about:') return 'a blank page'
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'a page'
  const host = u.hostname // an IPv6 address keeps its brackets here
  if (LOCAL_HOST.test(host) || host.toLowerCase().endsWith('.localhost')) return `${host}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`
  return 'a website'
}

// "tab t2" from a page key ("<projectId>~<tabId>"): the project id stays out (it's in the report elsewhere).
export function tabLabel(key: string): string {
  const parts = splitPageKey(key)
  return parts?.tabId ? `tab ${parts.tabId.slice(0, 12)}` : 'a tab'
}

export type TrailAction =
  | { type: 'open'; key: string; url?: string | null }
  | { type: 'navigate'; key: string; url: string; restored?: boolean }
  | { type: 'go'; key: string; action: string }
  | { type: 'capture'; key: string; phase: 'start' | 'done' | 'none' | 'failed'; size?: { width: number; height: number } }
  | { type: 'close'; key: string }
  | { type: 'kill'; key: string }
  | { type: 'crashed'; key: string }
  | { type: 'helper'; key: string; op: string }
  | { type: 'viewport'; projectId: string; size: string }
  | { type: 'shown'; key: string | null }
  | { type: 'monitor'; key: string; on: boolean }
  | { type: 'window'; what: string }

// One line for the trail (at most a little over 100 characters).
export function trailLine(a: TrailAction): string {
  switch (a.type) {
    case 'open':
      return `${TRAIL_PREFIX} opened ${tabLabel(a.key)}${a.url ? ` on ${pageWhere(a.url)}` : ''}`
    case 'navigate':
      return `${TRAIL_PREFIX} ${tabLabel(a.key)} ${a.restored ? 'reopened' : 'going to'} ${pageWhere(a.url)}`
    case 'go':
      return `${TRAIL_PREFIX} ${tabLabel(a.key)} ${a.action}`
    case 'capture':
      return `${TRAIL_PREFIX} screenshot of ${tabLabel(a.key)} ${a.phase === 'start' ? 'started' : a.phase === 'done' ? `done${a.size ? ` (${a.size.width}×${a.size.height})` : ''}` : a.phase === 'none' ? 'got nothing (the page went)' : 'failed'}`
    case 'close':
      return `${TRAIL_PREFIX} closed ${tabLabel(a.key)}`
    case 'kill':
      return `${TRAIL_PREFIX} ended ${tabLabel(a.key)} (Kill page)`
    case 'crashed':
      return `${TRAIL_PREFIX} the page in ${tabLabel(a.key)} stopped working`
    case 'helper':
      return `${TRAIL_PREFIX} a helper's ${String(a.op).replace(/[^\w-]/g, '').slice(0, 24) || 'request'} on ${tabLabel(a.key)}`
    case 'viewport':
      return `${TRAIL_PREFIX} screen size ${a.size.slice(0, 40)}`
    case 'shown':
      return a.key ? `${TRAIL_PREFIX} shown (${tabLabel(a.key)})` : `${TRAIL_PREFIX} hidden`
    case 'monitor':
      return `${TRAIL_PREFIX} Monitor ${a.on ? 'on' : 'off'} for ${tabLabel(a.key)}`
    case 'window':
      return `${TRAIL_PREFIX} ${a.what.slice(0, 80)}`
  }
}

export const isTrailLine = (what: unknown): boolean => typeof what === 'string' && what.startsWith(TRAIL_PREFIX)

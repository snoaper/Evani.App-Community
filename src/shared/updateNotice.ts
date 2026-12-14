// The "Evani.App is updated" notice after a restart (UpdateNotice.tsx): its plain
// words, and whether it shows at all. No build codes, hashes or ids in it.
//
// It never shows in a side-by-side copy (the old Electron app opened from its
// Start Menu fallback, sideBySide.ts): that copy didn't just update. And an
// update that worked long ago isn't news: after going back to an older version
// (switch-over --undo) its old, never-dismissed result stays hidden.

import type { UpdateResult } from './types'

export const UPDATED_LINE = 'Evani.App is updated.'
export const UPDATED_WINDOW_LINE = 'Evani.App is updated. Nothing was paused.'

// How long after an update its success notice may still show.
export const SUCCESS_NOTICE_MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000

// After Settings › Recover (result.recovered): back on the earlier version.
export const recoveredLine = (version?: string | null): string => `Evani.App is back on the earlier version${version ? ` (version ${version})` : ''}.`

export function updateNoticeLine(result: Pick<UpdateResult, 'live' | 'recovered' | 'build'>): string {
  if (result.recovered) return recoveredLine(result.build?.version)
  return result.live ? UPDATED_WINDOW_LINE : UPDATED_LINE
}

// "1 min 5 s", "14 s": plain durations for the notice.
export function plainDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  return s % 60 ? `${m} min ${s % 60} s` : `${m} min`
}

// The one line under "Evani.App is updated." saying how long it took (result.timings),
// or '' when it wasn't measured. While the new version's start isn't counted yet
// (`complete` false) the closed time says "about".
export function updateTookLine(result: Pick<UpdateResult, 'timings' | 'live'>): string {
  const t = result.timings
  if (!t || result.live || !(t.totalMs > 0)) return ''
  const closed = `${t.complete ? '' : 'about '}${plainDuration(t.closedMs)}`
  if (t.runningMs > 0) return `This update took ${plainDuration(t.totalMs)}: built and checked while you worked (${plainDuration(t.runningMs)}), then Evani.App was closed for ${closed}.`
  return `This update took ${plainDuration(t.totalMs)}; Evani.App was closed for ${closed}.`
}

export function updateResultToShow(result: UpdateResult | null | undefined, o: { sideBySide: boolean; now: number }): UpdateResult | null {
  if (!result || result.seen || o.sideBySide) return null
  if (result.result === 'success') {
    const at = Date.parse(result.time)
    if (Number.isFinite(at) && o.now - at > SUCCESS_NOTICE_MAX_AGE_MS) return null
  }
  return result
}

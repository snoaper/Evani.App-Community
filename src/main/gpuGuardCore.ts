// When Evani.App should stop using the graphics card (gpuGuard.ts applies it).
// No Electron here, so tests run it in Node (tests/gpuGuard.test.mjs).
//
// Why. Chromium draws Evani.App through a separate graphics (GPU) process. When
// a graphics driver misbehaves, that process can crash again and again, and a
// crash at the wrong moment has frozen Electron apps outright (and on 8 Oct
// 2026 Chromium killed Evani.App's as hung). Drawing without the graphics card
// ("software") is a little slower but doesn't depend on the driver.
//
// The rule:
//   - The graphics process failing twice within 15 minutes (or failing to start
//     at all) switches the next start to software drawing, and says so.
//   - A stop while helpers' renders had the card busy, or just after a display came or went (a hotplug, the PC
//     waking), is kept in the record but never counts: that is load or the display, not the card.
//   - Software drawing lasts 3 days; then Evani.App tries the graphics card
//     again (a driver update often fixes it). Failing again starts it over.
//   - Your own choice in Settings (all graphics cards / never use the graphics
//     card) wins over all of this. Choosing one card (shared/gpuPick.ts) leaves
//     the window on Automatic: WebView2 can't be pointed at one card.

import { normalizeGpuChoice, type GpuChoiceValue } from '../shared/gpuPick'

// 'hardware' (the old "Always use the graphics card") is read as 'all'.
export type GpuChoice = GpuChoiceValue

export interface GpuEvent {
  at: number
  reason: string // Electron's child-process-gone reason: crashed, killed, oom, launch-failed...
  exitCode?: number
  // What else was rendering on the graphics card at that moment (helpers' test-browser renders, GPU jobs), when
  // something was. Crash report 029178a0 (5 Nov 2026): a helper's 1600x900 photoreal renders saturated the card, the
  // window's graphics process waited in the driver and Chromium's watchdog killed it. That is load, not a broken driver:
  // it is kept in the record but never counts toward drawing without the graphics card (which would only make the
  // window slower and leave the renders where they were).
  cardBusy?: string
  // A display came or went (or the PC woke) just before: a monitor unplugged, switched or woken drops its handshake and
  // the driver re-syncs, and the graphics process can hang on that for a moment (orchestrator's brief, 18 Nov 2026: a
  // display hotplug or driver reset must not be blamed on the card). A display that disappeared says nothing about
  // the card: kept, never counted.
  displayChange?: string
}

// A failure that says the driver or card is at fault (counts toward the switch): not one while other work saturated the
// card, nor one ended from outside ('killed': WebView2's "terminated", e.g. Task Manager), which says nothing about it.
// Nor one just after a display came or went (displayChange).
const excused = (e: GpuEvent): boolean => !!e.cardBusy || !!e.displayChange
const countsAgainstCard = (e: GpuEvent): boolean => isGpuFailure(e.reason) && e.reason !== 'killed' && !excused(e)

// Stops this close together are one stop told more than once (crash report 5f70ea0c, 14 Nov 2026: every page of the
// window heard the same GPU exit, and two pages made it two failures, enough for the switch). Counted once.
export const GPU_SAME_STOP_MS = 5_000

export interface GpuGuardState {
  v: 1
  events: GpuEvent[] // recent graphics process failures (the last few)
  safeSince?: number // software drawing since (automatic)
  safeReason?: string // plain words: why
  retryAt?: number // when to try the graphics card again
  choice?: GpuChoice // yours (unset: auto)
  cardName?: string // the chosen card's name (choice card:<id>), shown when it isn't found
}

export const GPU_WINDOW_MS = 15 * 60_000
export const GPU_FAILURES = 2
export const GPU_RETRY_MS = 3 * 24 * 3600_000
const KEEP_EVENTS = 12

// A clean exit (Evani.App closing) isn't a failure.
export const isGpuFailure = (reason: string): boolean => reason !== 'clean-exit'

export const emptyGpuState = (): GpuGuardState => ({ v: 1, events: [] })

export function parseGpuState(raw: unknown): GpuGuardState {
  if (!raw || typeof raw !== 'object') return emptyGpuState()
  const r = raw as Partial<GpuGuardState>
  const events = (Array.isArray(r.events) ? r.events : [])
    .filter((e): e is GpuEvent => !!e && typeof e === 'object' && Number.isFinite((e as GpuEvent).at) && typeof (e as GpuEvent).reason === 'string')
    .slice(-KEEP_EVENTS)
  const choice = normalizeGpuChoice(r.choice)
  // The retry date belongs to a software period: without one it is a leftover (crash reports 8416113f003dae49, 16 and
  // 17 Nov 2026: every graphics stop's line said "retryAt 2026-11-14" days later, with no software drawing behind it, and
  // no start ever cleared it, since only the end of a software period does). A software period without its date gets
  // the usual 3 days from its start, so it can't last for ever.
  const safe = Number.isFinite(r.safeSince)
  const retryAt = safe ? (Number.isFinite(r.retryAt) ? r.retryAt : (r.safeSince as number) + GPU_RETRY_MS) : undefined
  return {
    v: 1,
    events,
    ...(safe ? { safeSince: r.safeSince } : {}),
    ...(safe && typeof r.safeReason === 'string' ? { safeReason: r.safeReason.slice(0, 300) } : {}),
    ...(retryAt !== undefined ? { retryAt } : {}),
    ...(choice && choice !== 'auto' ? { choice } : {}),
    ...(choice?.startsWith('card:') && typeof r.cardName === 'string' && r.cardName.trim() ? { cardName: r.cardName.trim().slice(0, 200) } : {})
  }
}

// The graphics process went. `switched`: this one turns software drawing on (from the next start).
export function recordGpuGone(state: GpuGuardState, event: GpuEvent, now: number): { state: GpuGuardState; switched: boolean } {
  if (!isGpuFailure(event.reason)) return { state, switched: false }
  const prev = state.events[state.events.length - 1]
  if (prev && Math.abs(event.at - prev.at) < GPU_SAME_STOP_MS) return { state, switched: false }
  const events = [...state.events, event].slice(-KEEP_EVENTS)
  const next: GpuGuardState = { ...state, events }
  if (state.safeSince !== undefined || state.choice === 'all' || state.choice === 'software') return { state: next, switched: false }
  const recent = events.filter((e) => now - e.at <= GPU_WINDOW_MS && countsAgainstCard(e))
  const launch = event.reason === 'launch-failed'
  if (!launch && (excused(event) || recent.length < GPU_FAILURES)) return { state: next, switched: false }
  return {
    state: {
      ...next,
      safeSince: now,
      retryAt: now + GPU_RETRY_MS,
      safeReason: launch ? "Evani.App's graphics process couldn't start." : `Evani.App's graphics process stopped ${recent.length} times in ${Math.round(GPU_WINDOW_MS / 60_000)} minutes.`
    },
    switched: true
  }
}

// What was rendering on the graphics card lately, from the computer queue's views (its GPU jobs and the test browsers
// running outside it). A render that ended a moment ago still counts for a short while: on 5 Nov 2026 the watchdog
// killed the window's graphics process 4 s after the helper's render ended (the driver was still catching up).
export const CARD_BUSY_GRACE_MS = 2 * 60_000
export function cardBusyTracker(graceMs = CARD_BUSY_GRACE_MS) {
  let current: string[] = []
  let last: string | null = null
  let endedAt = -Infinity
  return {
    see(labels: string[], now: number): void {
      const named = labels.map((l) => l.trim()).filter(Boolean)
      if (current.length && !named.length) endedAt = now
      if (named.length) last = [...new Set(named)].slice(0, 3).join(', ')
      current = named
    },
    busy(now: number): string | null {
      if (current.length) return [...new Set(current)].slice(0, 3).join(', ')
      return last && now - endedAt <= graceMs ? last : null
    }
  }
}

// A display coming or going lately (added, removed, resized or rotated; the PC waking): a graphics stop within this
// long after one is the display's doing, not the card's. Both sides of a switch count (away and back).
export const DISPLAY_CHANGE_GRACE_MS = 2 * 60_000
export function displayChangeTracker(graceMs = DISPLAY_CHANGE_GRACE_MS) {
  let what: string | null = null
  let at = -Infinity
  return {
    see(change: string, now: number): void {
      what = change.trim().slice(0, 120) || 'a display changed'
      at = now
    },
    recent(now: number): string | null {
      return what && now - at >= 0 && now - at <= graceMs ? what : null
    }
  }
}

export interface GpuDecision {
  software: boolean
  why: string // plain words, for the log and Settings
  state: GpuGuardState // possibly changed (a retry clears the automatic switch)
  retried?: boolean // trying the graphics card again after the wait
}

// At start, before the window opens: draw with the graphics card or without?
export function gpuAtStart(state: GpuGuardState, now: number): GpuDecision {
  if (state.choice === 'software') return { software: true, why: 'You chose never to use the graphics card (Settings › Computer & browser).', state }
  if (state.choice === 'all') return { software: false, why: 'You chose to always use the graphics card (Settings › Computer & browser).', state }
  if (state.safeSince === undefined) return { software: false, why: 'Using the graphics card.', state }
  if (state.retryAt !== undefined && now >= state.retryAt) {
    const next: GpuGuardState = { v: 1, events: [], ...(state.choice ? { choice: state.choice } : {}), ...(state.cardName ? { cardName: state.cardName } : {}) }
    return { software: false, why: 'Trying the graphics card again after a few days of drawing without it.', state: next, retried: true }
  }
  return { software: true, why: `${state.safeReason ?? 'The graphics process kept failing.'} Drawing without the graphics card for now.`, state }
}

// `cardName`: the chosen card's name, for a card:<id> choice.
export function setGpuChoice(state: GpuGuardState, choice: GpuChoice | 'hardware', cardName?: string): GpuGuardState {
  const c = normalizeGpuChoice(choice) ?? 'auto'
  const { choice: _old, cardName: _name, ...rest } = state
  if (c === 'auto') return rest
  return { ...rest, choice: c, ...(c.startsWith('card:') && cardName ? { cardName: cardName.slice(0, 200) } : {}) }
}

// The notice when it switches (once).
export const GPU_SWITCH_NOTICE =
  "Evani.App's graphics kept failing, so from the next start it will draw without the graphics card. Everything still works; " +
  'it tries the graphics card again in 3 days. You can change this in Settings › Computer & browser.'

// The Evani helper (src/renderer/src/helper/): a cartoon "?" that now and then climbs out of a
// zipper, goes to something on screen, points at it and says "Click me". Clicking it opens that
// feature's tutorial card. This file is the pure part: when it may come out, the daily ignore count,
// the shortcut key and which tip comes next. No DOM, no Electron, no model calls (tests/helper.test.mjs).
//
// The rules (research: .vibedeck/research/2026-10-24-evani-helper-mascot-animated-tip-character.md):
//   - only while the window is in front, you used it in the last 90 s and haven't typed for 5 s,
//     nothing covers the window, nothing needs you and no tour is showing;
//   - the first time after 10 minutes of active use; at least 45 minutes between appearances;
//     at most 3 a day; one at a time; a tip whose card you opened never comes back by itself;
//   - with no click in 5 seconds it leaves; 3 ignored in a row on one day and it stays away until
//     the next local day; a click resets the count;
//   - the shortcut key brings it out on demand: no caps and no quiet rules, but never over a dialog;
//   - Settings › App & projects › Show the Evani helper turns all of it off (the shortcut too).
//
// Saved in Settings.helper, so it survives restarts.

export const FIRST_AFTER_ACTIVE_MS = 10 * 60_000
export const GAP_MS = 45 * 60_000
export const MAX_PER_DAY = 3
export const IGNORE_LIMIT = 3
export const BUBBLE_MS = 5_000
export const IDLE_MS = 90_000
export const TYPING_QUIET_MS = 5_000
export const DEFAULT_SHORTCUT = 'Ctrl+Shift+H'

export interface HelperSettings {
  enabled?: boolean // unset: on
  shortcut?: string // unset: DEFAULT_SHORTCUT
  ignoreStreak?: number // appearances ignored in a row on streakDay
  streakDay?: string // local day, YYYY-MM-DD
  lastShownAt?: number // ms, the last appearance by itself
  shownDay?: string // local day of shownToday
  shownToday?: number // appearances by itself on shownDay
  seenTips?: string[] // tips whose card was opened
}

export interface Helper {
  enabled: boolean
  shortcut: string
  ignoreStreak: number
  streakDay: string
  lastShownAt: number
  shownDay: string
  shownToday: number
  seenTips: string[]
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)

// The saved value, made safe: anything odd is its default.
export function helperOf(raw: unknown): Helper {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const shortcut = typeof o.shortcut === 'string' ? canonicalShortcut(o.shortcut) : null
  return {
    enabled: o.enabled !== false,
    shortcut: shortcut ?? DEFAULT_SHORTCUT,
    ignoreStreak: count(o.ignoreStreak),
    streakDay: typeof o.streakDay === 'string' && DAY_RE.test(o.streakDay) ? o.streakDay : '',
    lastShownAt: count(o.lastShownAt),
    shownDay: typeof o.shownDay === 'string' && DAY_RE.test(o.shownDay) ? o.shownDay : '',
    shownToday: count(o.shownToday),
    seenTips: Array.isArray(o.seenTips) ? [...new Set(o.seenTips.filter((t): t is string => typeof t === 'string' && t.length > 0 && t.length < 80))].slice(0, 200) : []
  }
}

// The local calendar day of a moment (the owner's own midnight, not UTC).
export function localDay(ms: number): string {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

// Three ignored in a row today: it stays away until tomorrow.
export const restingToday = (h: Helper, now: number): boolean => h.ignoreStreak >= IGNORE_LIMIT && h.streakDay === localDay(now)

export const shownTodayCount = (h: Helper, now: number): number => (h.shownDay === localDay(now) ? h.shownToday : 0)

// How long until it may come out by itself, counting only the schedule (presence is checked when
// the time comes). null: not today (off, resting after 3 ignores, or the day's 3 used).
// activeMs: how long the window has been in active use this session.
export function autoWaitMs(h: Helper, now: number, activeMs: number): number | null {
  if (!h.enabled || restingToday(h, now) || shownTodayCount(h, now) >= MAX_PER_DAY) return null
  const sinceLast = h.lastShownAt ? h.lastShownAt + GAP_MS - now : 0
  return Math.max(0, FIRST_AFTER_ACTIVE_MS - activeMs, sinceLast)
}

// Active use: time between two inputs counts when they are less than IDLE_MS apart.
export function addActive(activeMs: number, lastInputAt: number, now: number): number {
  const gap = now - lastInputAt
  return lastInputAt > 0 && gap > 0 && gap < IDLE_MS ? activeMs + gap : activeMs
}

// What the window says about the owner right now.
export interface Presence {
  visible: boolean // document.visibilityState === 'visible' (not minimised)
  focused: boolean // document.hasFocus()
  sinceInputMs: number // since the last pointer, wheel or key input
  sinceKeyMs: number // since the last key press
  covered: boolean // a dialog, card or the sign-in screen covers the window
  needsYou: boolean // a job is waiting for the owner
  busy: boolean // a drag, or a tour or tutorial card showing
}

export type Block = 'hidden' | 'unfocused' | 'idle' | 'typing' | 'covered' | 'needs-you' | 'busy'

// Why it can't come out by itself now (null: it can).
export function presenceBlock(p: Presence): Block | null {
  if (!p.visible) return 'hidden'
  if (!p.focused) return 'unfocused'
  if (p.sinceInputMs >= IDLE_MS) return 'idle'
  if (p.sinceKeyMs < TYPING_QUIET_MS) return 'typing'
  if (p.covered) return 'covered'
  if (p.needsYou) return 'needs-you'
  if (p.busy) return 'busy'
  return null
}

// Summoned with the shortcut: only a dialog, card or tour in the way stops it.
export const summonBlock = (p: Pick<Presence, 'covered' | 'busy'>): Block | null => (p.covered ? 'covered' : p.busy ? 'busy' : null)

// ---- What an appearance changes (all return a new value to save) ----

export function afterShown(h: Helper, now: number): Helper {
  const day = localDay(now)
  return { ...h, lastShownAt: now, shownDay: day, shownToday: (h.shownDay === day ? h.shownToday : 0) + 1 }
}

export function afterIgnored(h: Helper, now: number): Helper {
  const day = localDay(now)
  return { ...h, streakDay: day, ignoreStreak: (h.streakDay === day ? h.ignoreStreak : 0) + 1 }
}

export function afterClicked(h: Helper, now: number, tipId: string): Helper {
  return { ...h, ignoreStreak: 0, streakDay: localDay(now), seenTips: h.seenTips.includes(tipId) ? h.seenTips : [...h.seenTips, tipId] }
}

// The fields saved in Settings (no defaults written back, so a later default change still applies).
export function helperToSave(h: Helper): HelperSettings {
  return {
    ...(h.enabled ? {} : { enabled: false }),
    ...(h.shortcut === DEFAULT_SHORTCUT ? {} : { shortcut: h.shortcut }),
    ignoreStreak: h.ignoreStreak,
    streakDay: h.streakDay,
    lastShownAt: h.lastShownAt,
    shownDay: h.shownDay,
    shownToday: h.shownToday,
    seenTips: h.seenTips
  }
}

// ---- Which tip ----

// By itself: the first unseen tip that can be shown now, never the same one twice running.
// Summoned: unseen ones first, then every tip in turn after the last one.
export function pickTip<T extends { id: string }>(tips: readonly T[], seen: readonly string[], canShow: (tip: T) => boolean, lastTipId: string | null, summoned: boolean): T | null {
  const ok = tips.filter((t) => canShow(t))
  if (!ok.length) return null
  const fresh = ok.filter((t) => !seen.includes(t.id))
  const unseen = fresh.find((t) => t.id !== lastTipId) ?? fresh[0]
  if (unseen && (summoned || unseen.id !== lastTipId)) return unseen
  if (!summoned) return null
  const at = tips.findIndex((t) => t.id === lastTipId)
  for (let i = 1; i <= tips.length; i++) {
    const t = tips[(at + i + tips.length) % tips.length]
    if (ok.includes(t)) return t
  }
  return ok[0]
}

// ---- The shortcut key ----
// "Ctrl+Shift+H": Ctrl, Alt and Shift in that order, then a letter, a digit or F1-F12 (read from the
// key's position, KeyboardEvent.code, so it works on any keyboard layout). A letter or digit needs Ctrl
// or Alt, so typing never sets it off. Keys the app, Windows or the browser already use are refused.

export interface KeyLike {
  code: string
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  metaKey?: boolean
}

const KEY_RE = /^(?:[A-Z]|[0-9]|F(?:[1-9]|1[0-2]))$/

const keyOfCode = (code: string): string | null => {
  let m = /^Key([A-Z])$/.exec(code)
  if (m) return m[1]
  m = /^(?:Digit|Numpad)([0-9])$/.exec(code)
  if (m) return m[1]
  m = /^F([1-9]|1[0-2])$/.exec(code)
  return m ? `F${m[1]}` : null
}

// Taken by Evani.App itself (App.tsx Ctrl+J; search Ctrl+F; Ctrl+L; the tab launcher Ctrl+K, ProjectPanel.tsx; Free my mouse; the voice key's default;
// Stop, which has Esc), by editing and the window (copy, paste, undo, select all, print, reload, zoom,
// developer tools, full screen) and by Windows (Alt+F4).
export const RESERVED_SHORTCUTS: readonly string[] = [
  'Ctrl+J', 'Ctrl+F', 'Ctrl+L', 'Ctrl+Alt+Shift+F', 'Ctrl+Alt+T',
  'Ctrl+A', 'Ctrl+C', 'Ctrl+V', 'Ctrl+X', 'Ctrl+Z', 'Ctrl+Y', 'Ctrl+S', 'Ctrl+P', 'Ctrl+R', 'Ctrl+W', 'Ctrl+T', 'Ctrl+N', 'Ctrl+Q', 'Ctrl+O', 'Ctrl+G', 'Ctrl+H', 'Ctrl+D', 'Ctrl+E', 'Ctrl+U', 'Ctrl+B', 'Ctrl+I', 'Ctrl+K', 'Ctrl+0',
  'Ctrl+Shift+Z', 'Ctrl+Shift+V', 'Ctrl+Shift+I', 'Ctrl+Shift+J', 'Ctrl+Shift+C', 'Ctrl+Shift+R', 'Ctrl+Shift+T', 'Ctrl+Shift+N', 'Ctrl+Shift+Q', 'Ctrl+Shift+W', 'Ctrl+Shift+Delete',
  'F1', 'F3', 'F5', 'F6', 'F7', 'F10', 'F11', 'F12', 'Ctrl+F4', 'Ctrl+F5', 'Shift+F10', 'Shift+F3', 'Alt+F4'
]

// The shortcut written the one way, or null when it isn't one.
export function canonicalShortcut(text: string): string | null {
  const parts = String(text).split('+').map((p) => p.trim()).filter(Boolean)
  if (!parts.length || parts.length > 4) return null
  let ctrl = false
  let alt = false
  let shift = false
  let key: string | null = null
  for (const raw of parts) {
    const p = raw.toLowerCase()
    if (p === 'ctrl' || p === 'control') ctrl = true
    else if (p === 'alt') alt = true
    else if (p === 'shift') shift = true
    else if (key === null && KEY_RE.test(raw.toUpperCase())) key = raw.toUpperCase()
    else return null
  }
  if (!key) return null
  return [ctrl && 'Ctrl', alt && 'Alt', shift && 'Shift', key].filter(Boolean).join('+')
}

// The shortcut a key press makes (null: only modifiers so far, or a key that can't be one).
export function shortcutFromEvent(e: KeyLike): string | null {
  if (e.metaKey) return null
  const key = keyOfCode(e.code)
  if (!key) return null
  return [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', key].filter(Boolean).join('+')
}

export function matchesShortcut(e: KeyLike, shortcut: string): boolean {
  const s = shortcutFromEvent(e)
  return s !== null && s === canonicalShortcut(shortcut)
}

// Can this be the helper's key? `taken`: other keys set in this copy (the voice key, ...).
export function checkShortcut(text: string, taken: readonly string[] = []): { ok: true; shortcut: string } | { ok: false; reason: string } {
  const s = canonicalShortcut(text)
  if (!s) return { ok: false, reason: 'Use Ctrl or Alt with a letter or number, or a function key such as F8.' }
  const key = s.split('+').pop()!
  const fKey = key.startsWith('F') && key.length > 1
  if (!fKey && !s.includes('Ctrl') && !s.includes('Alt')) return { ok: false, reason: 'Add Ctrl or Alt, so typing never sets it off.' }
  if (RESERVED_SHORTCUTS.includes(s)) return { ok: false, reason: `${s} is already used by Evani.App, Windows or the window itself. Try another.` }
  for (const t of taken) if (canonicalShortcut(t) === s) return { ok: false, reason: `${s} is already your shortcut for something else. Try another.` }
  return { ok: true, shortcut: s }
}

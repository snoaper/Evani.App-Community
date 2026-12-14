// "Send this to Evani support": the popup shown when an update fails or
// Evani.App hits a problem (ReportPopup.tsx), its words, and the queue it
// shows from. Sending happens in src/main/supportReport.ts, only after the
// person clicks Send; the Evani server emails it to SUPPORT_EMAIL
// (platform/server/src/supportReport.ts). Nothing here sends anything.

import type { UpdateResult } from './types'
import type { CrashKind } from './crashReports'

export const SUPPORT_EMAIL = 'support@evani.app'
export const SUPPORT_MAX_BYTES = 200 * 1024 // the server's cap
export const POPUP_MAX_ITEMS = 10

export type SupportSource = { kind: 'update'; id: string } | { kind: 'crash'; id: string }
export const sourceKey = (s: SupportSource): string => `${s.kind}:${s.id}`

// One failure the popup can show.
export interface SupportItem {
  key: string
  source: SupportSource
  headline: string // what went wrong, in plain words
  detail: string // one or two sentences on where that leaves you
  time: number
  count?: number // the same problem, more than once
}

// What would be sent (already redacted), for "What will be sent".
export interface SupportPreview {
  text: string
  bytes: number
  cut: boolean // shortened to fit the 200 KB cap
}

export type SupportSendResult = { ok: true; id: string } | { ok: false; error: string; retry: boolean }

export type SendState = 'idle' | 'sending' | 'sent' | 'failed'
export interface SendStatus {
  state: SendState
  error?: string
}

export const SUPPORT_WORDS = {
  title: 'Send this to the Evani team?',
  ask: `Sending the report to ${SUPPORT_EMAIL} helps us fix it. Nothing is sent unless you click Send.`,
  whatSent: 'What will be sent',
  whatSentHint: 'Keys, passwords and your user name are taken out first. This is exactly what goes.',
  send: 'Send to Evani support',
  sending: 'Sending…',
  sent: 'Thanks, the Evani team has it.',
  failed: 'Couldn’t send. Try again later.',
  tryAgain: 'Try again',
  view: 'View report',
  notNow: 'Not now',
  close: 'Close',
  next: 'Next',
  of: (i: number, n: number) => `${i} of ${n}`
}

// ---- Headlines ----

export function updateItem(r: UpdateResult): SupportItem {
  let headline: string
  let detail: string
  const at = r.step ? ` It stopped at: ${r.step}.` : ''
  if (r.interrupted) {
    headline = 'The last update stopped part-way'
    detail = r.reason || 'Evani.App noticed when it started again.'
  } else if (r.recovered) {
    // Settings › Recover: the earlier version didn't go back (or didn't start), so today's version runs.
    headline = 'Going back to the earlier version didn’t work'
    detail = `${r.changed === false ? 'Nothing was changed: ' : ''}Evani.App is on the version you had today, and your work is safe.${at}`
  } else if (r.live) {
    headline = 'The window update didn’t finish'
    detail = `The window is as it was and no work was paused.${at}`
  } else if (r.changed === false) {
    headline = 'The update stopped before changing anything'
    detail = `Evani.App is still on the version you had.${at}`
  } else {
    headline = 'The update didn’t finish, so Evani.App went back'
    detail = `It’s on the version you had before, and your work is safe.${at}`
  }
  return { key: sourceKey({ kind: 'update', id: r.id }), source: { kind: 'update', id: r.id }, headline, detail, time: Date.parse(r.time) || Date.now() }
}

const CRASH_HEADLINE: Record<CrashKind, [string, string]> = {
  'native-crash': ['Evani.App closed unexpectedly', 'It started again and your work is saved.'],
  'window-gone': ['Evani.App’s window stopped', 'It was reloaded and your work is saved.'],
  'page-gone': ['A web page stopped', 'The rest of Evani.App carried on.'],
  'process-gone': ['A helper part of Evani.App stopped', 'The rest of Evani.App carried on.'],
  'main-exception': ['Evani.App ran into a problem', 'It kept running. If something looks wrong, restart it.'],
  'main-rejection': ['Evani.App ran into a problem', 'It kept running. If something looks wrong, restart it.'],
  'window-error': ['Evani.App’s window ran into a problem', 'It kept running. If something looks wrong, reload it.'],
  'window-rejection': ['Evani.App’s window ran into a problem', 'It kept running. If something looks wrong, reload it.'],
  feedback: ['Feedback', ''],
  'commons-send': ['Evani.commons couldn’t reach the Evani server or send a design', 'It waits and tries again by itself; the rest of your work carried on.'],
  'workflow-failed': ['One of Evani’s own workflows failed for a helper', 'That helper stopped following it; the rest of your work carried on.'],
  'stuck-task': ['A task got stuck and couldn’t be repaired', 'Evani.App stopped that one task so it doesn’t keep trying. The rest of your work carried on.'],
  'commons-repair': ['An Evani.commons repair couldn’t fix why a design kept failing', 'Its column waits for you in the Workshop, with the cause it found. The rest of your work carried on.']
}

// Which kept crash and error reports the popup offers: not feedback (its own
// form) and not a web page in the Browser tab stopping (not Evani.App's fault).
export const offeredKind = (k: CrashKind): boolean => k !== 'feedback' && k !== 'page-gone'

export function crashItem(r: { id: string; kind: CrashKind; time: number; count?: number }): SupportItem {
  const [headline, detail] = CRASH_HEADLINE[r.kind] ?? CRASH_HEADLINE['main-exception']
  return { key: sourceKey({ kind: 'crash', id: r.id }), source: { kind: 'crash', id: r.id }, headline, detail, time: r.time, ...(r.count && r.count > 1 ? { count: r.count } : {}) }
}

// ---- The popup's queue: one popup at a time, however many failures ----

export interface PopupModel {
  items: SupportItem[] // oldest first; the first is on screen
  sends: Record<string, SendStatus>
}

export const emptyPopup = (): PopupModel => ({ items: [], sends: {} })

// New items join the end; one already there is updated in place (its count).
// At most POPUP_MAX_ITEMS wait: the newest are kept, the one on screen stays.
export function addItems(m: PopupModel, add: SupportItem[]): PopupModel {
  if (!add.length) return m
  const items = [...m.items]
  for (const it of add) {
    const i = items.findIndex((x) => x.key === it.key)
    if (i >= 0) items[i] = { ...items[i], ...it }
    else items.push(it)
  }
  const trimmed = items.length > POPUP_MAX_ITEMS ? [items[0], ...items.slice(items.length - POPUP_MAX_ITEMS + 1)] : items
  return { ...m, items: trimmed }
}

// Items that are no longer pending elsewhere (handled in another window) go.
export function keepOnly(m: PopupModel, kind: SupportSource['kind'], keys: Set<string>): PopupModel {
  const items = m.items.filter((x) => x.source.kind !== kind || keys.has(x.key) || m.sends[x.key]?.state === 'sending' || m.sends[x.key]?.state === 'sent')
  return items.length === m.items.length ? m : { ...m, items }
}

export function removeItem(m: PopupModel, key: string): PopupModel {
  const { [key]: _gone, ...sends } = m.sends
  return { items: m.items.filter((x) => x.key !== key), sends }
}

export const currentItem = (m: PopupModel): SupportItem | null => m.items[0] ?? null
export const sendOf = (m: PopupModel, key: string): SendStatus => m.sends[key] ?? { state: 'idle' }

// Send can start only from idle or failed (never twice at once, never again once sent).
export const canSend = (m: PopupModel, key: string): boolean => {
  const s = sendOf(m, key).state
  return s === 'idle' || s === 'failed'
}

export function startSend(m: PopupModel, key: string): PopupModel {
  if (!canSend(m, key) || !m.items.some((x) => x.key === key)) return m
  return { ...m, sends: { ...m.sends, [key]: { state: 'sending' } } }
}

export function finishSend(m: PopupModel, key: string, r: SupportSendResult): PopupModel {
  if (sendOf(m, key).state !== 'sending') return m
  return { ...m, sends: { ...m.sends, [key]: r.ok ? { state: 'sent' } : { state: 'failed', error: r.error || SUPPORT_WORDS.failed } } }
}

// "Not now" or Close: the item leaves at once, whatever its state, so the popup
// never holds you up. A send still under way finishes in the background, and its
// answer is ignored (finishSend only applies to an item still sending).
export const dismissItem = (m: PopupModel, key: string): PopupModel => removeItem(m, key)

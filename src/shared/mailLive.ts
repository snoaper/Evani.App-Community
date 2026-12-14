// How the Mail tab keeps its list up to date by itself (MailPanel.tsx applies these rules; the token
// comes from src/main/mailCore.ts poll()). Pure; tests/mail-live.test.mjs drives them with a made-up tab.
//
// While the tab shows, it asks every POLL_MS for a small token about the folder that is open. The token
// changes when anything in the folder changed: new mail, a move or delete made somewhere else (another
// computer, an agent's mail tool), a read or flag mark. A changed token means: read the list again, now
// if the person is at the top of the list with nothing ticked, otherwise as soon as they are.
// Nothing runs while the tab is not showing.

// One small check every 25 seconds (mail servers here give no push without a second standing connection).
export const POLL_MS = 25_000
// The stated time: a change made somewhere else is on screen within this (one check and the read that follows).
export const LIVE_WITHIN_MS = POLL_MS + 5_000
// The net for a change that leaves no trace in the token: the open folder is read again in full every
// 5 minutes (an ordinary account) or 10 minutes (an own-domain inbox, whose storage allows 1,000 lists a day).
export const SWEEP_EVERY = { ordinary: 12, ownDomain: 24 } as const

// Shown once when the list could not be read again straight away (scrolled down, or emails ticked).
export const MAIL_CHANGED_NOTE = 'This folder has changed. The list updates when you are back at its top with nothing ticked.'

// What the tab remembers between checks, for the account and folder that are showing (key).
export interface LiveState {
  key: string
  was: string | null // the token at the last check (null: none yet since the list was read)
  tick: number // checks made since the folder was shown
  stale: boolean // the list is known to be behind the mailbox and will be read again
  said: boolean // MAIL_CHANGED_NOTE was shown for it
}

export const liveStart = (key: string): LiveState => ({ key, was: null, tick: 0, stale: false, said: false })

// The list was just read again: it is level with the mailbox.
export const liveReloaded = (s: LiveState): LiveState => ({ ...s, stale: false, said: false })

// A token is parts joined by "|". A part that starts with "r:" counts changes made through this very
// app (the tab itself, or an agent's mail tool); the other parts are what the mailbox says.
// True when nothing but this app's own count differs: with something just done in the tab, that is the
// tab's own change, which its rows already show.
export function onlyOwnMarks(was: string, token: string): boolean {
  const a = was.split('|')
  const b = token.split('|')
  if (a.length !== b.length) return false
  let own = false
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue
    if (!a[i].startsWith('r:') || !b[i].startsWith('r:')) return false
    own = true
  }
  return own
}

export interface LiveCheck {
  token: string
  ownAct: boolean // something was done in the tab itself since the last check
  canReload: boolean // at the top of the list, nothing ticked, no read under way
  loading: boolean // a read of the list is under way right now
  ownDomain: boolean // an own-domain inbox (its full re-read comes round less often)
}

// One check. act 'reload': read the folders and the list again now. say: show MAIL_CHANGED_NOTE.
export function liveStep(s: LiveState, x: LiveCheck): { next: LiveState; act: 'none' | 'reload'; say: boolean } {
  const tick = s.tick + 1
  const base: LiveState = { ...s, was: x.token, tick }
  // The first token after the list was read: only noted.
  if (s.was === null) return { next: base, act: 'none', say: false }
  const changed = x.token !== s.was
  const ownOnly = changed && x.ownAct && onlyOwnMarks(s.was, x.token)
  const sweep = tick % (x.ownDomain ? SWEEP_EVERY.ownDomain : SWEEP_EVERY.ordinary) === 0
  if (!((changed && !ownOnly) || sweep || s.stale)) return { next: base, act: 'none', say: false }
  if (x.canReload) return { next: { ...base, stale: false, said: false }, act: 'reload', say: false }
  // Not now: the person is further down the list or has emails ticked. Said once, and only for a
  // change made somewhere else (not for the tab's own action, a read under way or the regular re-read).
  const say = changed && !ownOnly && !x.ownAct && !x.loading && !s.said
  return { next: { ...base, stale: true, said: s.said || say }, act: 'none', say }
}

// The person is back at the top with nothing ticked: a list that fell behind is read again at once.
export function liveCatchUp(s: LiveState, canReload: boolean): { next: LiveState; act: 'none' | 'reload' } {
  if (!s.stale || !canReload) return { next: s, act: 'none' }
  return { next: { ...s, stale: false, said: false }, act: 'reload' }
}

// ---- "Updated …" under the list head, and what Refresh says (MailPanel.tsx shows them) ----

const clock = (at: number): string => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
const dayStart = (at: number): number => {
  const d = new Date(at)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}
// When, as part of a sentence: "10:42", "yesterday at 17:20", "6 Nov at 17:20".
function whenText(at: number, now: number): string {
  const days = Math.round((dayStart(now) - dayStart(at)) / 86_400_000)
  if (days <= 0) return clock(at)
  if (days === 1) return `yesterday at ${clock(at)}`
  return `${new Date(at).toLocaleDateString([], { day: 'numeric', month: 'short' })} at ${clock(at)}`
}
// When the list was last level with the mailbox.
export function updatedText(at: number, now: number): string {
  const ago = now - at
  if (ago < 60_000) return 'Updated just now'
  if (ago < 3_600_000) return `Updated ${Math.floor(ago / 60_000)} min ago`
  const when = whenText(at, now)
  return /^\d/.test(when) && dayStart(at) === dayStart(now) ? `Updated at ${when}` : when.startsWith('yesterday') ? `Updated ${when}` : `Updated on ${when}`
}

const changes = (n: number): string => `${n} ${n === 1 ? 'change' : 'changes'}`
const sentence = (s: string): string => (/[.!?…]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`)

// The small line under the list head. at: when the mailbox last answered a read of this list (null: not
// yet). problem: why the last read failed ('' when it didn't). errorShown: that reason is already on
// screen above the list (you pressed Refresh), so only the list's age is said here. waiting / failed:
// emails with something of yours still to do, or refused (src/shared/mailOutbox.ts).
export function syncLine(x: { at: number | null; problem: string; errorShown: boolean; waiting: number; failed: number; now: number }): string {
  const parts: string[] = []
  const age = x.at ? `Showing the list from ${whenText(x.at, x.now)}.` : ''
  if (x.problem) parts.push([x.errorShown ? '' : `Couldn’t update: ${sentence(x.problem)}`, age].filter(Boolean).join(' '))
  else if (x.at) parts.push(updatedText(x.at, x.now))
  if (x.waiting > 0) parts.push(`${changes(x.waiting)} waiting for the connection`)
  if (x.failed > 0) parts.push(`${changes(x.failed)} couldn’t be made`)
  return parts.filter(Boolean).join(' · ')
}

interface SummaryRow {
  uid: number
  seen: boolean
  flagged?: boolean
  pending?: unknown
}
const emails = (n: number): string => `${n} ${n === 1 ? 'email' : 'emails'}`
// What pressing Refresh found, in one plain line. before: the rows that were showing; after: the first
// page just read. more: the folder has more than that page (rows of before below it merely aren't on it).
export function refreshSummary(x: { before: SummaryRow[]; after: SummaryRow[]; more?: boolean }): string {
  const was = new Map(x.before.map((r) => [r.uid, r]))
  const is = new Map(x.after.map((r) => [r.uid, r]))
  const lowest = x.more && x.after.length ? Math.min(...x.after.map((r) => r.uid)) : -Infinity
  const added = x.after.filter((r) => !was.has(r.uid)).length
  const left = x.before.filter((r) => !is.has(r.uid) && r.uid >= lowest).length
  // A row with something of yours still waiting (or refused) shows your own change, not one made elsewhere.
  const changed = x.after.filter((r) => {
    const w = was.get(r.uid)
    return !!w && !r.pending && !w.pending && (w.seen !== r.seen || !!w.flagged !== !!r.flagged)
  }).length
  const parts: string[] = []
  if (added) parts.push(`${added} new ${added === 1 ? 'email' : 'emails'}.`)
  if (left) parts.push(`${emails(left)} ${left === 1 ? 'has' : 'have'} left this folder (moved or deleted somewhere else).`)
  if (changed) parts.push(`${emails(changed)} changed (read or flagged somewhere else).`)
  if (parts.length) return parts.join(' ')
  return x.after.length || x.before.length ? 'Up to date. Nothing has changed.' : 'Up to date. This folder is empty.'
}

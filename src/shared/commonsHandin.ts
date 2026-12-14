// Evani.commons: where a sent round stands on Evani.app, as the Workshop shows it (2026-11-26, Evani.Dev columns 84, 85
// and 119: the board listed them under Completed › Handed in, "waits for your approval on Evani.app", after the owner
// had already rejected two and approved one).
//
// Root cause (5 Whys): the board decided "Handed in" from this PC's own copy of the website's last answer (the round's
// send state "held"), which the heartbeat refreshed only every 30 minutes, with no note of when Evani.app last confirmed
// it. Now the sync asks Evani.app about every waiting round every 2 minutes while any wait (sync.ts PENDING_MS) and
// keeps when it last confirmed each; this file turns that into the one answer the Workshop draws:
//
//   pending       Evani.app confirmed it waits in its approval queue, recently: the only state under Handed in.
//   stale         it was waiting when Evani.app last answered, but Evani.app couldn't be asked since: Waiting.
//   checking      Evani.app has it but is still checking it, so it is not in the approval queue yet: Waiting.
//   approved      the owner approved it: it is live (Done).
//   rejected      Evani.app turned it down (the owner's Reject, or its own checks), with the reason: never Handed in.
//                 How a rejected column shows (Blocked, "Rejected: <reason>", Run again) is the status's `rejected`
//                 field and the view's (fix/commons-reject-meaning); this file only keeps it out of Handed in.
//   not-received  Evani.app has no hand-in of this round: Blocked.
//
// Approval is the owner's alone and happens on Evani.app, so nothing here says "your approval": the words name Evani.app.
// No Electron, no clock of its own (the caller passes `now`).

export type HandinState = 'pending' | 'stale' | 'checking' | 'approved' | 'rejected' | 'not-received'

// What the sync last learnt from Evani.app about a round this PC holds as waiting (sync.ts handins()).
export interface HandinCheck {
  state: 'held' | 'checking' | 'missing'
  at: string
  words?: string
}

export interface HandinView {
  state: HandinState
  // The round's number in its column.
  n: number
  // Evani.app's reason (rejected, not-received); '' otherwise.
  reason: string
  // When Evani.app last confirmed the state (an ISO time), or null when it never answered.
  checked: string | null
  // One plain line for the Workshop's Reason cell and state badge.
  words: string
}

// The send as the round's record keeps it (commonsRecords RoundRecord['send'], or history.ts RoundView['send']).
export interface SendLike {
  state: string
  reason?: string
  at?: string
}

// How long a confirmation counts as "confirmed waiting": a few missed 2-minute checks, never the old half hour.
export const HANDIN_FRESH_MS = 15 * 60_000
export const PENDING_WORDS = 'Handed in: waiting for Evani.app approval'

const ms = (iso: string | null | undefined): number => {
  const t = typeof iso === 'string' ? Date.parse(iso) : NaN
  return Number.isFinite(t) ? t : NaN
}
const clip = (s: unknown): string => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, 300) : '')
const hhmm = (iso: string): string => {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

// Where a round stands on Evani.app: null when it was never sent.
export function handinOf(send: SendLike | null | undefined, n: number, check: HandinCheck | null | undefined, now: number): HandinView | null {
  if (!send) return null
  const at = clip(send.at) || null
  if (send.state === 'live') return { state: 'approved', n, reason: '', checked: at, words: `Approved on Evani.app: round ${n} is live` }
  if (send.state === 'refused') {
    const why = clip(send.reason) || 'no reason was given'
    return { state: 'rejected', n, reason: why, checked: at, words: `Not approved on Evani.app: ${why}` }
  }
  if (send.state !== 'held') return null
  if (check && check.state === 'missing') {
    const why = clip(check.words) || `Evani.app has no hand-in of round ${n}`
    return { state: 'not-received', n, reason: why, checked: check.at, words: `Not received by Evani.app: ${why}` }
  }
  if (check && check.state === 'checking') return { state: 'checking', n, reason: '', checked: check.at, words: 'Handed in: Evani.app is still checking it before it goes to approval' }
  // The send's own answer is a confirmation too (the website said "held" when it took it); the newer of the two counts.
  const sentAt = ms(at), checkedAt = check && check.state === 'held' ? ms(check.at) : NaN
  const last = Number.isFinite(checkedAt) && (!Number.isFinite(sentAt) || checkedAt >= sentAt) ? (check as HandinCheck).at : at
  const lastMs = ms(last)
  if (Number.isFinite(lastMs) && now - lastMs <= HANDIN_FRESH_MS) return { state: 'pending', n, reason: '', checked: last, words: PENDING_WORDS }
  return { state: 'stale', n, reason: '', checked: last, words: last ? `Handed in, but Evani.app couldn't be asked since ${hhmm(last)}: checking again` : "Handed in, but Evani.app hasn't been asked yet: checking now" }
}

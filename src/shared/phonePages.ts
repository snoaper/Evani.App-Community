// "Update phone screens" (docs/remote.md, "Phone screens on the relay"): the button that replaces Hide on the
// "phone screen is older" notice, on the phone and on the PC. Words and the shape of the answers; no Node, no DOM.
// The PC runs relay/scripts/deploy.mjs --page-only (src/main/phonePagesCore.ts); nothing here holds a secret.

export type PagesPhase = 'idle' | 'running' | 'done' | 'failed'
export type PagesOrder = 'same' | 'stale' | 'newer' | 'unknown' // the relay's copy against this PC's (shared/relayPage.ts)

// What a phone or Settings is told (also the answer to pages.status / pages.update).
export interface PagesState {
  available: boolean // this PC can update the server's phone screens
  phase: PagesPhase
  line: string // one plain line (empty when there is nothing to say)
  relay: PagesOrder // is the server's copy older, newer or the same as this PC's?
}

export const PAGES_WORDS = {
  button: 'Update phone screens',
  confirm: 'Update the phone screens on the server now?',
  yes: 'Yes',
  no: 'No',
  running: 'Updating phone screens…',
  already: 'Already updating…',
  done: 'Phone screens are up to date',
  failed: 'The phone screens could not be updated. Try again in a minute.',
  // Why, when the deploy can tell (its exit codes: DEPLOY_EXIT in relay/scripts/aws.mjs, deployOutcome in phonePagesCore.ts).
  serverDown: 'Evani’s relay server isn’t answering, so the phone screens couldn’t be sent. It needs a restart.',
  diskFull: 'Evani’s relay server has run out of disk space, so the phone screens couldn’t be sent.',
  pageFailed: 'The new phone screens didn’t work on Evani’s relay server, so the old ones were kept.',
  unavailable: 'The phone screens update with the next Evani.App release.',
  newer: 'The phone screens are already newer than this PC’s Evani.App',
  notPaired: 'Not allowed: only a paired phone can do this.',
  reloading: 'Phone screens updated. Reloading…'
} as const

export const isPagesState = (v: unknown): v is PagesState => {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : null
  return !!o && typeof o.available === 'boolean' && typeof o.line === 'string' && (o.relay === 'same' || o.relay === 'stale' || o.relay === 'newer' || o.relay === 'unknown') && (o.phase === 'idle' || o.phase === 'running' || o.phase === 'done' || o.phase === 'failed')
}

// Cleans an answer from the PC before the phone shows it (an older PC has no such call: null).
export function cleanPagesState(v: unknown): PagesState | null {
  if (!isPagesState(v)) return null
  return { available: v.available, phase: v.phase, line: v.line.slice(0, 200), relay: v.relay }
}


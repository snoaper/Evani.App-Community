// The account gate (src/renderer/src/components/AccountGate.tsx): Evani.App is only
// usable while this computer is signed in to an Evani account. Pure helpers, shared
// by the window and the tests (tests/accountGate.test.mjs).

import type { EvaniFail, EvaniGate } from './evaniPlatform'

// Whether the gate is on (src/main/evaniPlatform.ts). A normal start always has it.
// The one bypass is for headless test copies (VIBEDECK_HEADLESS=1 or --smoke-test), so
// the updater's smoke test and the scripts/*-check.mjs harnesses keep working; they
// can turn it back on with EVANI_ACCOUNT_GATE=on. The setting does nothing outside a
// headless copy: it can't turn the gate off.
export function accountGateOn(headless: boolean, setting: string | undefined): boolean {
  return !headless || setting === 'on'
}

// What the window knows about the gate: nothing yet, the main process's answer, or
// an answer it couldn't get.
export type GateKnown = { kind: 'loading' } | { kind: 'known'; gate: EvaniGate } | { kind: 'failed'; error: string }

export function gateFrom(r: EvaniGate | EvaniFail | null | undefined, thrown?: unknown): GateKnown {
  if (thrown !== undefined) return { kind: 'failed', error: 'Evani.App couldn’t check your Evani sign-in.' }
  if (!r || typeof r !== 'object') return { kind: 'failed', error: 'Evani.App couldn’t check your Evani sign-in.' }
  if (r.ok === false) return { kind: 'failed', error: r.error || 'Evani.App couldn’t check your Evani sign-in.' }
  return { kind: 'known', gate: r }
}

// Whether the gate covers the app. While the answer is on its way the gate covers it
// too (it is instant: the saved sign-in only), so the app never shows for a moment
// before it. When the answer couldn't be had, the gate stays, with Sign in to try.
export function gateShows(k: GateKnown): boolean {
  if (k.kind === 'loading' || k.kind === 'failed') return true
  return k.gate.required && !k.gate.signedIn
}

// The line under the title, in plain words.
export function gateNote(k: GateKnown): { text: string; bad?: boolean } | null {
  if (k.kind === 'failed') return { text: `${k.error} Press Sign in to try again.`, bad: true }
  if (k.kind !== 'known') return null
  if (!k.gate.encryption) return { text: 'This computer can’t encrypt the sign-in, so Evani.App can’t keep one. Sign in to Windows normally, then open Evani.App again.', bad: true }
  if (k.gate.endedBy === 'server') return { text: `${endedText(k.gate.endedWhy)} Sign in again to carry on: your projects and work are all still here.` }
  return null
}

// Why the server ended this computer's sign-in, in plain words (EvaniGate.endedWhy).
export function endedText(why: EvaniGate['endedWhy']): string {
  switch (why) {
    case 'refresh-reuse': return 'Your Evani account signed this computer out to keep it safe: an old sign-in key was sent again (this can happen when Evani.App was frozen while it renewed the sign-in).'
    case 'disconnected': return 'This computer was disconnected from your Evani account on the account page.'
    case 'website-signed-out': return 'You signed out of the Evani website this computer was signed in with, so this computer was signed out too.'
    case 'signed-out': return 'This computer’s Evani sign-in was signed out.'
    case 'expired-session': return 'This computer’s Evani sign-in ran out after a long time without use.'
    case 'bad-session':
    case 'device-mismatch': return 'Your Evani account no longer knows this computer’s sign-in.'
    default: return 'This computer was disconnected from your Evani account.'
  }
}

// A failed sign-in's message: cancelled by you is a calm note, not an error.
export function signInNote(error: string): { text: string; bad?: boolean } {
  if (/^sign-in cancelled/i.test(error.trim())) return { text: 'Sign-in cancelled.' }
  return { text: error, bad: true }
}

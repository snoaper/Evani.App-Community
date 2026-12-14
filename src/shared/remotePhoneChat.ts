import { phoneHelperAnswers } from './phoneHelper'

// Small pure rules for the phone's chat box (Evani Remote, docs/remote.md), shared so tests can run them.
//
//   phoneAnswers(v)                 what a Prompt engineer card may send back from a phone
//   keyboardInset(inner, vvH, vvTop) how much of the page an on-screen keyboard covers
//   keyboardOpen(tallest, inner, inset) whether an on-screen keyboard is up (the page shrank, or its view did)
//   caretAtEnd(start, end, length)  whether the caret is at the end of a box's words (kept in view on a resize)
//   typingScrollTop(box)            where a Prompt engineer card scrolls to while you type in it on a phone

// The card's answers as a phone sends them: the answers to its questions, the ticks and crosses, the choices,
// the edited brief, "Additional info" and the Helper settings the owner set (the worker and the switches, phoneHelper.ts).
// Never pictures, files by path, accounts or OpenAI models: those stay on the PC (and the PC strips them again,
// remoteApiCore.ts cleanEngineerAnswers).
export function phoneAnswers(v: unknown): Record<string, unknown> {
  const o = (v && typeof v === 'object' && !Array.isArray(v) ? v : {}) as Record<string, unknown>
  const out: Record<string, unknown> = { answers: o.answers ?? {}, assumptions: o.assumptions ?? {} }
  for (const k of ['assumptionEdits', 'choices', 'brief', 'extra']) if (o[k] !== undefined) out[k] = o[k]
  Object.assign(out, phoneHelperAnswers(o))
  return out
}

// How many pixels at the bottom of the page an on-screen keyboard covers. Browsers that shrink the page for the
// keyboard (Chrome on Android with interactive-widget=resizes-content) already have a smaller `inner` height,
// so this is 0 there; where only the visual viewport shrinks (iPhone), it is the difference.
export function keyboardInset(innerHeight: number, viewportHeight: number, viewportTop = 0): number {
  const covered = innerHeight - viewportHeight - viewportTop
  // Small differences are the browser's own bars coming and going, not a keyboard.
  return covered > 80 ? Math.round(covered) : 0
}

// Whether an on-screen keyboard is up. Where the page itself shrinks for it (Chrome on Android, the Android app),
// the page is clearly shorter than the tallest it has been at this width; where only the visual viewport shrinks
// (iPhone), keyboardInset says so. Small differences are the browser's own bars, as above.
// The event the phone page sends on window when a keyboard comes up or goes (remote/keyboard.ts); while one is up,
// <html> carries data-keyboard="open".
export const KEYBOARD_EVENT = 'evani-remote-keyboard'

// Whether the caret sits at the very end of a box's words with nothing selected: where you type, so the box
// scrolls back to its end when the keyboard resizes the page (remote/keyboard.ts keepTypingInView).
export function caretAtEnd(start: number | null, end: number | null, length: number): boolean {
  return start !== null && start === end && end === length && length > 0
}
export function keyboardOpen(tallestHeight: number, innerHeight: number, inset = 0): boolean {
  return inset > 0 || tallestHeight - innerHeight > 80
}

// Typing in a Prompt engineer card on a phone with the keyboard up (owner, 21 Nov 2026): the card scrolls as one
// page, so its blue header goes up out of sight and the box being typed in shows. All in the card's own scrolled
// content (0 = the card's top): `view` is the card's visible height, `stickyTop` what stays pinned at its top
// (the jump row), `fieldTop`/`fieldBottom` the box, `line` one line of its text.
//   focus: the box just got the focus or the keyboard just came up: its top a line or so under the pinned row,
//          so the question above it still shows; a box taller than the view shows its end, where the typing is.
//   keep:  the view changed size while typing: only scroll when the box has left the view, never jumping otherwise.
export interface TypingBox {
  scrollTop: number
  scrollMax: number
  view: number
  stickyTop: number
  fieldTop: number
  fieldBottom: number
  line: number
}
export function typingScrollTop(b: TypingBox, mode: 'focus' | 'keep'): number {
  const pad = Math.max(4, Math.round(b.line / 3))
  const lead = Math.min(Math.round(b.line * 1.5), Math.round(b.view / 6))
  const room = b.view - b.stickyTop
  const fits = b.fieldBottom - b.fieldTop + lead + pad <= room
  const topAligned = b.fieldTop - b.stickyTop - lead
  const endShown = b.fieldBottom + pad - b.view
  const visTop = b.scrollTop + b.stickyTop
  const visBottom = b.scrollTop + b.view
  let target = b.scrollTop
  if (mode === 'focus') target = fits ? topAligned : endShown
  else if (fits && b.fieldBottom + pad > visBottom) target = endShown
  else if (fits && b.fieldTop < visTop) target = topAligned
  // A box taller than the view: the browser keeps the caret in view while you type; only a box gone right out of view comes back.
  else if (!fits && (b.fieldBottom <= visTop || b.fieldTop >= visBottom)) target = endShown
  return Math.round(Math.min(Math.max(0, target), Math.max(0, b.scrollMax)))
}

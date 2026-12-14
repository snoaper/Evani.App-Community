// The magnifier beside a thread's title (ThreadCheckButton.tsx): one click silently asks the project's
// orchestrator to check on that thread (or, for a prompt with child threads, on all of them) and fix
// what it finds, exactly as if the owner had typed "check on <thread> please".
//
// Pure: the message, the silent marker, the "just asked" window and the click isolation. The click is
// sent through the composer's own path (api.sendChat, 'queue', owner true: the owner's deliberate click in
// the app window). The marker keeps the words out of the chat: the chat shows only the orchestrator's reply.

import { neutralize } from './askOrchestrator'

// The message is wrapped in this tag. Wrapped text is already left out of the chat history and the
// transcript view; live sending skips the bubble for it (chat.ts sendMessage).
export const CHECK_IN_TAG = 'thread-check-in'
const OPEN = `<${CHECK_IN_TAG}>`
const CLOSE = `</${CHECK_IN_TAG}>`

export const CHECK_TITLE = 'Ask orchestrator to check this thread'
export const CHECKING_TITLE = 'Check requested'
export const NO_ORCHESTRATOR_CHECK_TITLE = 'No orchestrator is running for this project, so there is nobody to ask.'
// How long the icon stays dimmed (and repeat clicks are ignored) after a click.
export const CHECK_PENDING_MS = 3000
export const TITLE_MAX = 160
export const CHILDREN_MAX = 12

export const CHECK_LINE = 'If you find an issue, tell me and start fixing it straight away.'

// The thread-list sections whose rows get the magnifier: work still in progress, waiting (on you or on
// other running work: the "Waiting" section is 'awaiting'), needing help, or ready to be checked. A group
// row in these sections carries it, and so does each of its child rows (childCheckable). Finished, marked
// and archived sections have nothing left to check on.
export const CHECKABLE_SECTIONS: readonly string[] = ['waiting', 'awaiting', 'working', 'failed', 'review']
export const sectionCheckable = (section: string): boolean => CHECKABLE_SECTIONS.includes(section)

// A group's child rows (owner, 2026-10-24: "both parent and children have magnifying glasses"): when the
// group row has its magnifier, every child row of a group of two or more has its own too, checking on that
// child alone, whatever the child's own state (working, done, stopped, unfinished, waiting, archived). A
// group of one has no child title row (its one job is drawn inside the group row), so the group's covers it.
// Before this, children were left bare on the idea that the group's magnifier covered them; topic grouping
// (threadTopics.ts) then folded jobs that used to be rows of their own, each with a magnifier, into groups.
export const childCheckable = (groupCheckable: boolean, childCount: number): boolean => groupCheckable && childCount > 1

// Does a thread row draw its magnifier? A row on its own: in a checkable section and not archived. A child
// inside a group: whenever the group passed it down, archived or not (the group is what's still in progress).
export const rowCheckable = (checkable: boolean, archived: boolean, inGroup: boolean): boolean => checkable && (inGroup || !archived)

export interface CheckTarget {
  title: string
  id: string
  // A prompt with child threads: each one's title and id (the check covers all of them).
  children?: { title: string; id: string }[]
}

// A title or id as it goes into the message: one line, clipped, quotes and brackets turned into look-alikes,
// so nothing in a title can close the quote, the wrapper tag or forge an owner header.
export function safeTitle(text: unknown): string {
  const t = neutralize(String(text ?? '').replace(/\s+/g, ' ').trim()).replace(/["“”„]/g, "'")
  return t.length > TITLE_MAX ? `${t.slice(0, TITLE_MAX - 1)}…` : t
}
export const safeId = (id: unknown): string => String(id ?? '').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 80)

export function checkInMessage(target: CheckTarget): string {
  const title = safeTitle(target.title) || 'Untitled thread'
  const kids = (target.children ?? []).filter((c) => safeId(c.id))
  const shown = kids.slice(0, CHILDREN_MAX)
  const lines = [
    kids.length > 1
      ? `Please check on this thread ("${title}", id ${safeId(target.id)}) and all of its sub-threads and make sure everything is okay.`
      : `Please check on this thread ("${title}", id ${safeId(target.id)}) and make sure everything is okay.`
  ]
  if (kids.length > 1) {
    lines.push('Its sub-threads:')
    for (const c of shown) lines.push(`- "${safeTitle(c.title) || 'Untitled thread'}" (id ${safeId(c.id)})`)
    if (kids.length > shown.length) lines.push(`- and ${kids.length - shown.length} more (see the thread list)`)
  }
  lines.push(CHECK_LINE)
  return `${OPEN}\n${lines.join('\n')}\n${CLOSE}`
}

// Is this one of those messages? Only text that starts with the tag counts (a title can't carry it: safeTitle).
export const isCheckInMessage = (text: unknown): boolean => String(text ?? '').trimStart().startsWith(OPEN)

// A short label for the queue list, in place of the raw message.
export function checkInLabel(text: string): string {
  const m = /\("([^"]*)"/.exec(String(text ?? ''))
  return `Check-in on "${m?.[1] ?? 'a thread'}"`
}

// ---- Just asked: dim for a moment and ignore repeat clicks ----

export type CheckState = { phase: 'idle' | 'sending' | 'sent'; at: number }
export const idleCheck: CheckState = { phase: 'idle', at: 0 }

// May a click send now? Not while one is in flight, nor within the pending window after the last one.
export function canCheck(state: CheckState, o: { orchestrator: boolean; now: number }): { ok: boolean; reason?: 'none' | 'sending' | 'recent' } {
  if (!o.orchestrator) return { ok: false, reason: 'none' }
  if (state.phase === 'sending') return { ok: false, reason: 'sending' }
  if (state.phase === 'sent' && o.now - state.at < CHECK_PENDING_MS) return { ok: false, reason: 'recent' }
  return { ok: true }
}

// Is the icon dimmed ("Check requested")? From the click until the window is over.
export const isChecking = (state: CheckState, now: number): boolean => state.phase === 'sending' || (state.phase === 'sent' && now - state.at < CHECK_PENDING_MS)

// Runs one send through `send`, ignoring a second click while it is pending. `get/set` hold the state.
export async function requestCheck(
  get: () => CheckState,
  set: (s: CheckState) => void,
  o: { orchestrator: boolean; now: () => number; text: string; send: (text: string) => Promise<unknown> }
): Promise<'sent' | 'blocked' | 'failed'> {
  if (!canCheck(get(), { orchestrator: o.orchestrator, now: o.now() }).ok) return 'blocked'
  set({ phase: 'sending', at: o.now() })
  try {
    await o.send(o.text)
    set({ phase: 'sent', at: o.now() })
    return 'sent'
  } catch {
    set(idleCheck)
    return 'failed'
  }
}

// ---- The click stays on the button ----

// The click or key press is the magnifier's own: it must not open the thread, archive, stop or pause it,
// or reach the card's own click (a parent's onClick/onKeyDown) or the title next to it.
export function isolate(e: { stopPropagation(): void }): void {
  e.stopPropagation()
}

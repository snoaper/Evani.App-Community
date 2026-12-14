// Opening an email in the Mail tab: what the open can come back with, and what the tab does about an
// email that has gone. Pure (tests/mail-open.test.mjs); used by src/main/mailCore.ts, mail.ts and MailPanel.tsx.
//
// An email is where it is kept (its folder and its own number there), and only the mailbox says whether
// it is still there. So "gone" is an answer the mailbox gave (the email was moved or deleted, here or
// anywhere else), never a guess: an open that merely failed (no network, a timeout, the sign-in refused,
// the mail service down) is a different thing, and is never worded as "gone".

import type { MailMessageView } from './mail'
import type { MailRebuilt } from './mailIdentity'

// The words for an email that has left its folder. The mail service says exactly this for a gone email
// (so anything that only gets the words, like a paired phone, can still tell it from a failed open).
export const MAIL_GONE_LINE = 'That email isn’t there any more (it may have been moved or deleted).'

// The tab took a gone email's row off the list. Above the email it shows instead (the reading pane)...
export const MAIL_GONE_NEXT = 'The email you picked was moved or deleted somewhere else, so it’s off the list. This is the next one.'
// ...or, with no other email to show, above the list.
export const MAIL_GONE_NOTE = 'That email was moved or deleted somewhere else, so it’s off this list now.'

// An open that failed for any other reason: the reason follows, with Try again.
export const MAIL_OPEN_FAILED = 'This email couldn’t be loaded just now.'

// What opening an email comes back with: the email, "it has gone", or "its folder was rebuilt on the
// mail server" (the number picked belongs to an edition the folder no longer has: mailIdentity.ts).
export interface MailGone {
  gone: true
}
export type MailOpened = MailMessageView | MailGone | MailRebuilt
export const isMailGone = (v: unknown): v is MailGone => !!v && typeof v === 'object' && (v as MailGone).gone === true

// How many gone emails in a row the tab steps past by itself before it stops and shows the list
// (a mailbox that answers "gone" for everything must not empty the list one row at a time).
export const MAX_GONE_HOPS = 3

// The email to show instead of one that turned out to be gone: the one below it in the list as it was
// (the next older one), else the nearest one above. `now` is the list as it is after a refresh (left
// out: the list as it was); only an email still on it is picked. null: nothing to show.
export function nextAfterGone(before: readonly number[], gone: number, now: readonly number[] = before): number | null {
  const at = before.indexOf(gone)
  if (at < 0) return null
  const still = new Set(now)
  for (const uid of [...before.slice(at + 1), ...before.slice(0, at).reverse()]) if (uid !== gone && still.has(uid)) return uid
  return null
}

// The safety brake on the Mail tab's list (src/main/mailCore.ts applies it; tests/mail-brake.test.mjs). Pure.
//
// A read of a folder that suddenly reports most of it gone is never believed at once: a storage or a
// mail server having a bad moment can answer "nothing here". The folder is read a second time before
// the list changes (an own-domain inbox: again after a short wait; an ordinary account: on a fresh
// connection).
//   - the second read shows the emails: the first was wrong, and nothing changes;
//   - the second read agrees: they really have gone (moved or deleted somewhere else), the list
//     follows, and one plain line says so (MAIL_CHECKED_TWICE_NOTE);
//   - the second read fails: the list is kept as it was, and the reason is said (MAIL_BRAKE_KEPT_LINE).
// What this app took out of a folder itself (a move, an archive, a delete, emptying it, a rule) is
// already taken off the saved record it compares with, so it never counts as lost.

// Fewer than this many emails gone never trips it (a small folder emptied by hand is ordinary).
export const BRAKE_MIN_LOST = 3
// How long an own-domain inbox waits before its second look.
export const BRAKE_WAIT_MS = 1500

// known: how many emails the folder was last known to hold (those the read can be compared with).
// lost: how many of them the read no longer shows.
export const lostMost = (known: number, lost: number): boolean => lost >= BRAKE_MIN_LOST && lost > known / 2

export const MAIL_CHECKED_TWICE_NOTE = 'Most of this folder’s emails have gone (moved or deleted somewhere else). Evani.App checked twice before updating the list.'
export const MAIL_BRAKE_KEPT_LINE = 'This folder suddenly looked almost empty, so Evani.App looked again and couldn’t get an answer. The list is kept as it was.'

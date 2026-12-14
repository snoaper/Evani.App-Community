// What an email IS: one rule for the Mail tab's list, its reader and every action
// (src/main/mailCore.ts enforces it; MailPanel.tsx passes it along). Pure; tests/mail-identity.test.mjs.
//
// An email is kept in one folder of one account under a number (its uid). That number means the same
// email only within one edition of the folder:
//   - an ordinary mail server can rebuild a folder (restored from a backup, moved to another server)
//     and number its emails afresh. It says so by giving the folder a new edition (IMAP: UIDVALIDITY);
//   - an own-domain inbox never renumbers: its edition is always OWN_INBOX_EDITION.
// So an email's identity is account + folder + edition + number. A number held from another edition
// names another email (or none): it is never opened or acted on. The caller is told the folder was
// rebuilt, and reads the list again.

// Where an email is, as a list row, the reader and an action name it (the account is the one asked about).
export interface MailRef {
  folder: string
  uid: number
  edition: number
}

// An own-domain inbox (Cloudflare): an email's number is its own for good.
export const OWN_INBOX_EDITION = 1

// The one key for an email, wherever something is filed per email (emails kept in memory, scam scores).
export const mailKey = (accountId: string, folder: string, edition: number, uid: number): string => `${accountId}\0${folder}\0${edition}\0${uid}`
// Everything filed for one folder (any edition) starts with this.
export const folderKeyPrefix = (accountId: string, folder: string): string => `${accountId}\0${folder}\0`

// held: the edition the caller's numbers came from (nothing: it never knew one).
// now: the folder's edition as the mailbox gives it (0: this server doesn't say).
// Only two known, different editions are a mismatch.
export const sameEdition = (held: number | null | undefined, now: number | null | undefined): boolean => !held || !now || held === now

// What the mail service says when a number is from an edition the folder no longer has. Exactly these
// words, so anything that only gets the words (an agent's tool, a paired phone) can tell it apart.
export const MAIL_REBUILT_LINE = 'This folder was rebuilt on the mail server, so its emails have new places in it. Read the list again and pick the email from it.'
// What the Mail tab says after it has read the list again by itself.
export const MAIL_REBUILT_NOTE = 'This folder was rebuilt on the mail server, so the list was read again. Pick the email again.'

// Opening an email whose folder was rebuilt: an answer (the tab re-reads the list), not an error.
export interface MailRebuilt {
  rebuilt: true
}
export const isMailRebuilt = (v: unknown): v is MailRebuilt => !!v && typeof v === 'object' && (v as MailRebuilt).rebuilt === true

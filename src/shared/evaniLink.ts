// The Evani.App link: evani://item/<id>. A link on an Evani item page opens
// that one item in Evani.App's Evani.app tab (and falls back to the web page when
// the app isn't there). It can only ever name an item: the id is checked
// strictly here, in the main process, before anything is done with it, and the
// handler only loads the item's own page. It never runs a command, opens a file
// or takes any other address. Pure, so tests can run it (and the website mirrors
// the link's look in platform/site/pages.js).

import { parseTabInstallLink } from './tabGallery'

export const EVANI_LINK_SCHEME = 'evani'

// Library item ids: letters, digits, "_" and "-", 1 to 64.
const ITEM_ID = /^[A-Za-z0-9_-]{1,64}$/
const LINK = /^evani:\/\/item\/([A-Za-z0-9_-]{1,64})\/?$/

// The item an evani://item/<id> link names, or null for anything else (no
// user name or password, no port, no query, no #hash, no other path, no spaces).
export function parseEvaniLink(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 100) return null
  const m = LINK.exec(raw)
  return m ? m[1] : null
}

// evani://premium/done: the website's "Back to Evani.App" after paying for Premium. It only
// makes the app ask evani.app about the account's Premium again; nothing is taken from it.
const PREMIUM_DONE = /^evani:\/\/premium\/done\/?$/
export const isPremiumDoneLink = (raw: unknown): boolean => typeof raw === 'string' && raw.length <= 40 && PREMIUM_DONE.test(raw)
export const PREMIUM_DONE_LINK = `${EVANI_LINK_SCHEME}://premium/done`

// evani://account/signin?code=<43 chars>&as=<handle>: the website's "Open in Evani.App"
// (platform/server/src/accountLink.ts). A one-time code (5 minutes) for one account; the
// app always asks before using it and swaps it with the server for its own sign-in. Exactly
// these two fields in this order, nothing else, so a link can't smuggle anything in.
const ACCOUNT_LINK = /^evani:\/\/account\/signin\/?\?code=([A-Za-z0-9_-]{43})&as=([a-z0-9][a-z0-9_-]{2,23})$/
export interface AccountLink {
  code: string
  handle: string
}
export function parseAccountLink(raw: unknown): AccountLink | null {
  if (typeof raw !== 'string' || raw.length > 120) return null
  const m = ACCOUNT_LINK.exec(raw)
  return m ? { code: m[1], handle: m[2] } : null
}
export const isAccountLink = (raw: unknown): boolean => parseAccountLink(raw) !== null

// evani://tab/<id>?version=<v>: the Tabs gallery's Install button. It names one listed gallery
// version and nothing else (platform/protocol/tabGallery.ts parseTabInstallLink: exactly the id
// and one `version` field). The app only downloads that version from the Evani server and starts
// the compulsory check; installing still needs the user's confirm in Settings › Tabs.
export { parseTabInstallLink as parseTabLink } from './tabGallery'
export function tabLinkFromArgv(argv: readonly string[]): { id: string; version: string } | null {
  for (const a of argv) {
    const l = parseTabInstallLink(a)
    if (l) return l
  }
  return null
}

// A bare item id, if it is one.
export const validItemId = (raw: unknown): string | null => (typeof raw === 'string' && ITEM_ID.test(raw) ? raw : null)

// The link for an item (null when the id isn't one).
export function evaniItemLink(id: string): string | null {
  return validItemId(id) ? `${EVANI_LINK_SCHEME}://item/${id}` : null
}

// The first valid Evani link among a program's start arguments (Windows and
// Linux hand a clicked link to the app this way), or null.
export function evaniLinkFromArgv(argv: readonly string[]): string | null {
  for (const a of argv) {
    const id = parseEvaniLink(a)
    if (id) return id
  }
  return null
}

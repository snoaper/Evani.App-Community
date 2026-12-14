// How another person is shown in the Evani library: by their @handle, never by
// their real or display name. The server, the site (a mirror in platform/site/lib.js)
// and the desktop app all use this, so a name typed at sign-up stays private.

export const NO_HANDLE_NAME = 'an Evani creator'

const HANDLE_OK = /^[a-z0-9][a-z0-9_-]{0,38}$/i

// "@handle", or a neutral placeholder when there is no usable handle. Only the
// handle is ever read, so a display or real name on the same object can't leak.
export function publicName(person: { handle?: unknown } | string | null | undefined): string {
  const raw = typeof person === 'string' ? person : person?.handle
  const handle = typeof raw === 'string' ? raw.trim().replace(/^@/, '') : ''
  return HANDLE_OK.test(handle) ? `@${handle}` : NO_HANDLE_NAME
}

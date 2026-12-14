// An error that only reports a normal, recoverable state (for example "this inbox's Cloudflare
// token is missing right now"). The app shows it in its own place (the Mail tab) and the user fixes
// it there; if one is ever left unhandled it is not a crash, so it never becomes a crash report or
// the "Send to Evani support" popup. Any other error is untouched.

const EXPECTED = Symbol.for('evani.expectedState')

export function markExpected<E extends Error>(e: E): E {
  try {
    Object.defineProperty(e, EXPECTED, { value: true, enumerable: false })
  } catch {
    // frozen: it just stays an ordinary error
  }
  return e
}

export function isExpectedState(e: unknown): boolean {
  return !!e && typeof e === 'object' && (e as Record<symbol, unknown>)[EXPECTED] === true
}

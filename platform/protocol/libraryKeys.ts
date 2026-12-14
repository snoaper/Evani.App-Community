// The Evani Library builder's public keys (raw 32-byte ed25519, standard base64, by key id): a library build is used
// only when its viewer block is signed by one of these (protocol/library.ts verifyViewer; docs/evani-commons.md 5.8).
//
// The ONE list: Evani.App trusts these (src/shared/evaniLibraryKeys.ts re-exports them), and both evani.app stacks get
// the same list as EVANI_LIBRARY_KEYS at deploy (infra/app.ts reads stackLibraryKeys below; the server parses it in
// server/src/library.ts libraryKeysFrom). So the app and the servers can never trust different keys.
//
// evani-library-1: the owner's library builder key, made on his PC on 2026-11-18 (his card "Yes, set it up and publish")
// with protocol/library.ts libraryKeyPair; SHA-256 of the raw public key cad701e7b964…a4a294. Its private half stays only
// in Evani.App's key store on that PC (EVANI_LIBRARY_KEY_ID, EVANI_LIBRARY_SIGN_KEY) and never comes here. No spare yet.
// A library signed by any other key is refused by the app ("isn't signed by Evani") and by both servers: the safe answer.
// A key reaches users only with an app release (built in, never downloaded).
export const LIBRARY_KEYS: Readonly<Record<string, string>> = Object.freeze({
  'evani-library-1': '69MJ6nyoGp4YJ3M4TfRI+uagnRlCma0TzgiNFviGfX8='
})

export const LIBRARY_KEY_ID_RE = /^[a-z0-9][a-z0-9-]{1,40}$/
// A raw 32-byte ed25519 public key in standard base64 is exactly 43 characters and one "=".
export const LIBRARY_PUBLIC_KEY_RE = /^[A-Za-z0-9+/]{43}=$/
// Ids the local test servers and tests use for their throwaway keys: never in the real list.
export const LIBRARY_TEST_KEY_IDS: readonly string[] = ['lib-local-test', 'lib-test', 'lib-other', 'lib-nobody']

// What is wrong with a list of builder keys (null when it is fine): every id well-formed and not a test id, every value a
// 32-byte public key (so a PKCS#8 private key, which is longer, can never be put here by mistake), no key twice.
export function libraryKeysProblem(keys: Readonly<Record<string, unknown>>): string | null {
  const seen = new Set<string>()
  for (const [id, k] of Object.entries(keys)) {
    if (!LIBRARY_KEY_ID_RE.test(id)) return `the library key id "${id.slice(0, 40)}" is malformed`
    if (LIBRARY_TEST_KEY_IDS.includes(id)) return `"${id}" is a test key id`
    if (typeof k !== 'string' || !LIBRARY_PUBLIC_KEY_RE.test(k)) return `the library key "${id}" is not a raw ed25519 public key in base64 (never put a private key here)`
    if (seen.has(k)) return `the library key "${id}" is listed twice`
    seen.add(k)
  }
  return null
}

// The value of EVANI_LIBRARY_KEYS for an evani.app stack (the test one and the live one alike): the JSON of the list, or
// null when it is empty (the variable is then left unset and the server takes no build). A malformed list throws, so a
// deploy stops rather than going out with a key the servers would drop.
export function stackLibraryKeys(keys: Readonly<Record<string, string>> = LIBRARY_KEYS): string | null {
  const bad = libraryKeysProblem(keys)
  if (bad) throw new Error(`The Evani Library key list can't go to the servers: ${bad}.`)
  return Object.keys(keys).length ? JSON.stringify(keys) : null
}

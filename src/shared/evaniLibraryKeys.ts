// The Evani Library builder's public keys the app trusts: the ONE list lives in platform/protocol/libraryKeys.ts (both
// evani.app stacks get the same list as EVANI_LIBRARY_KEYS at deploy), re-exported here for the app.
import { LIBRARY_KEYS, LIBRARY_KEY_ID_RE, LIBRARY_PUBLIC_KEY_RE } from '../../platform/protocol/libraryKeys'

export { LIBRARY_KEYS, LIBRARY_KEY_ID_RE, LIBRARY_PUBLIC_KEY_RE, LIBRARY_TEST_KEY_IDS, libraryKeysProblem, stackLibraryKeys } from '../../platform/protocol/libraryKeys'

// Test keys are taken only for the Evani server on this computer (npm run dev in platform/, which prints its throwaway
// key): EVANI_LIBRARY_TEST_KEYS='{"lib-local-test":"<base64 public key>"}'. Never for evani.app or the test stack.
export const LIBRARY_TEST_KEYS_ENV = 'EVANI_LIBRARY_TEST_KEYS'

export function libraryKeysFor(local: boolean, env: Record<string, string | undefined>): Record<string, string> {
  const keys: Record<string, string> = { ...LIBRARY_KEYS }
  if (!local) return keys
  try {
    const raw = env[LIBRARY_TEST_KEYS_ENV] ? JSON.parse(env[LIBRARY_TEST_KEYS_ENV]!) : null
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [id, k] of Object.entries(raw)) if (typeof k === 'string' && LIBRARY_KEY_ID_RE.test(id) && LIBRARY_PUBLIC_KEY_RE.test(k)) keys[id] = k
    }
  } catch {
    // Unreadable: no test keys.
  }
  return keys
}

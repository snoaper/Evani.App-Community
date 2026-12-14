// Stage 5 S7's switch, jobs.phone (src/shared/featureFlags.ts), read live: off, shadow (the default until proven) or on.
// Its own small file so the phone's call list (remote.ts), the phone desk and the tests read it without importing each
// other.

import { switchMode } from './featureFlags'
import type { PhoneMode } from '../shared/jobPhone'

let forced: PhoneMode | null = null
let tripped = false
// Tests only: the switch's mode without its files.
export function setPhoneModeForTests(mode: PhoneMode | null): void { forced = mode; tripped = false }
// Its own watch fired (src/main/jobPhone.ts): off for the rest of this run (the switch file says so too).
export function phoneSwitchTripped(): void { tripped = true }
export function phoneSwitchMode(): PhoneMode {
  if (tripped) return 'off'
  if (forced) return forced
  try { return switchMode('jobs.phone') } catch { return 'off' }
}

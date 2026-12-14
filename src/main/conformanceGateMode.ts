// Stage 6 T11's switch, tools.conformanceGate (src/shared/featureFlags.ts), read live: off, shadow (the default until proven)
// or on, never more than the stage's own switch tools.sharedSet allows. Its own small file so the post-update check
// (safetyGate.ts through conformanceSmoke.ts) and start routing (conformanceRouting.ts) read it without importing each other.
//   off     the post-update check's `conformance` reports skipped ("switched off"); start routing reads today's records only.
//   shadow  the smoke runs and saves its records; a failure is a note in the update's report and the check passes; start
//           routing notes where the saved records would move a start (names only) and starts nothing differently.
//   on      a failure on an engine the owner uses fails the check (EVANI_SMOKE_ENGINES, from the updater; a warning while the
//           check is wanted in checks.json, until it is measured and on by default); an unused engine's
//           failure only marks its record; start routing reads the saved records (a family whose live run failed is moved).

import { switchMode } from './featureFlags'
import { chainMode } from './gateChainCore'
import type { FlagMode } from '../shared/featureFlags'

let forced: FlagMode | null = null
// Tests only: the switch's mode without its files (null: read the switches).
export function setConformanceGateModeForTests(mode: FlagMode | null): void {
  forced = mode
}
export function conformanceGateMode(): FlagMode {
  if (forced) return forced
  try {
    return chainMode(switchMode('tools.sharedSet'), switchMode('tools.conformanceGate'))
  } catch {
    return 'off'
  }
}
export const conformanceGateOn = (): boolean => conformanceGateMode() === 'on'

// Stage 6 T6's switch, tools.capabilities (src/shared/featureFlags.ts), read live: off, shadow (the default until proven)
// or on, never more than the stage's own switch tools.sharedSet allows. Its own small file so the session options
// (modelProviders.ts through capabilitySessions.ts), the tool lists (orchestrator.ts), the helper start
// (workerAccount.ts) and hand_off (handOffTool.ts) read it without importing each other.
//   off     today's paths only: the fixed local cut, no start check, pictures as they come, no hand_off.
//   shadow  today's paths decide; the sized tool set and the start check's choice are worked out beside them and a
//           difference goes to logs/tools-shadow.jsonl (names only).
//   on      every session's tools are sized to its model's record; a helper starts on a model that can do its task (or
//           the orchestrator is told before anything starts); hand_off is offered to every helper; a picture is
//           described for a model that can't see it.

import { switchMode } from './featureFlags'
import { chainMode } from './gateChainCore'
import type { FlagMode } from '../shared/featureFlags'

let forced: FlagMode | null = null
// Tests only: the switch's mode without its files (null: read the switches).
export function setCapabilityModeForTests(mode: FlagMode | null): void {
  forced = mode
}
export function capabilityMode(): FlagMode {
  if (forced) return forced
  try {
    return chainMode(switchMode('tools.sharedSet'), switchMode('tools.capabilities'))
  } catch {
    return 'off'
  }
}
export const capabilitiesOn = (): boolean => capabilityMode() === 'on'
export const capabilitiesShadow = (): boolean => capabilityMode() === 'shadow'

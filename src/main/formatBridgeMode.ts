// Stage 6 T12's switch, tools.formatBridge (src/shared/featureFlags.ts), read live: off, shadow (the default until proven) or
// on, never more than the stage's own switch tools.sharedSet allows. Its own small file so the provider sessions
// (modelProviders.ts) and the connection check read it without importing the bridge.
//   off     a model of your own saved with `format: "openai"` starts as today (its own address, which such a server doesn't
//           answer in Anthropic's format), and nothing is noted.
//   shadow  as off, and each such start is noted where the bridge would have carried it (`kind: formatBridge`, labels only).
//   on      such a model's sessions and its connection check go through the bridge (main/formatBridge.ts).

import { switchMode } from './featureFlags'
import { chainMode } from './gateChainCore'
import type { FlagMode } from '../shared/featureFlags'

let forced: FlagMode | null = null
// Tests only: the switch's mode without its files (null: read the switches).
export function setFormatBridgeModeForTests(mode: FlagMode | null): void {
  forced = mode
}
export function formatBridgeMode(): FlagMode {
  if (forced) return forced
  try {
    return chainMode(switchMode('tools.sharedSet'), switchMode('tools.formatBridge'))
  } catch {
    return 'off'
  }
}
export const formatBridgeOn = (): boolean => formatBridgeMode() === 'on'

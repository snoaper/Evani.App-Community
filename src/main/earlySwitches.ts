// The first fixes' switches (src/shared/earlySwitches.ts) are Stage 2's switches since it was merged:
// this reads them through src/main/featureFlags.ts, so every level counts (safe mode, the owner's
// override, tripped off, the signed file, the default) and a change counts within its LIVE_MS, with
// no restart. Nothing here ever writes a switch file.

import type { EarlySwitchName } from '../shared/earlySwitches'
import { isOn } from './featureFlags'

export function earlySwitchOn(name: EarlySwitchName): boolean {
  return isOn(name)
}

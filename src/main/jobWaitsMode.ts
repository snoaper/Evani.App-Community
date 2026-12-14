// Stage 5 S1's switch, jobs.waits (src/shared/featureFlags.ts), read live: off, shadow (the default until proven) or on.
// Its own small file so the plan tool, the resume runner and the wait desk read it without importing each other.

import { switchMode } from './featureFlags'

export type WaitsMode = 'off' | 'shadow' | 'on'
let forced: WaitsMode | null = null
// Tests only: the switch's mode without its files.
export function setWaitsModeForTests(mode: WaitsMode | null): void { forced = mode }
export function waitsMode(): WaitsMode {
  if (forced) return forced
  try { return switchMode('jobs.waits') } catch { return 'off' }
}
export const waitsOn = (): boolean => waitsMode() === 'on'

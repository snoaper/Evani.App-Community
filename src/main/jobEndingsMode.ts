// Stage 5 S5's switch, jobs.endings (src/shared/featureFlags.ts), read live: off, shadow (the default until proven) or on.
// Its own small file so the ending desk, the repair desk, the confirmation pass and the resume runner read it without
// importing each other.

import { switchMode } from './featureFlags'

export type EndingsSwitch = 'off' | 'shadow' | 'on'
let forced: EndingsSwitch | null = null
let tripped = false
// Tests only: the switch's mode without its files.
export function setEndingsModeForTests(mode: EndingsSwitch | null): void { forced = mode; tripped = false }
// Its own watch fired (src/main/jobEndings.ts): off for the rest of this run (the switch file says so too).
export function endingsTripped(): void { tripped = true }
export function endingsMode(): EndingsSwitch {
  if (tripped) return 'off'
  if (forced) return forced
  try { return switchMode('jobs.endings') } catch { return 'off' }
}
export const endingsOn = (): boolean => endingsMode() === 'on'

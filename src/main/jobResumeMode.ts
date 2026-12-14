// Stage 5 S4's switch, jobs.resume (src/shared/featureFlags.ts), read live: off, shadow (the default until proven) or on.
// Its own small file so the resume runner, the pause, the thread tools and the message queue read it without importing
// each other.

import { switchMode } from './featureFlags'

export type ResumeSwitch = 'off' | 'shadow' | 'on'
let forced: ResumeSwitch | null = null
let tripped = false
// Tests only: the switch's mode without its files.
export function setResumeModeForTests(mode: ResumeSwitch | null): void { forced = mode; tripped = false }
// Its own watch fired (src/main/jobResume.ts): off for the rest of this run (the switch file says so too).
export function resumeTripped(): void { tripped = true }
export function resumeMode(): ResumeSwitch {
  if (tripped) return 'off'
  if (forced) return forced
  try { return switchMode('jobs.resume') } catch { return 'off' }
}
export const resumeOn = (): boolean => resumeMode() === 'on'

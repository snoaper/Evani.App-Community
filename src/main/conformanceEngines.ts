// Stage 6 T11 (stage6-tools.md T11 (3)): which engines the owner uses, and the switch as the running app has it, passed to the
// updater (update.ts) so the hidden test copy's conformance smoke knows them: EVANI_SMOKE_ENGINES ("claude,codex,local,cloud")
// and EVANI_SMOKE_GATE (off, shadow or on). The hidden copy's throwaway profile has neither the owner's accounts nor their
// switch settings. workerAccount.ts registers how the engines in use are found (its account and model lists).

import type { Engine } from '../shared/capabilities'
import { conformanceGateMode } from './conformanceGateMode'

let finder: (() => Engine[]) | null = null
export function setEnginesInUseFinder(fn: (() => Engine[]) | null): void {
  finder = fn
}

/** The variables the updater passes on to the hidden copy. Never throws. */
export function smokeUpdaterEnv(): Record<string, string> {
  const out: Record<string, string> = {}
  try {
    out.EVANI_SMOKE_GATE = conformanceGateMode()
  } catch {
    // The hidden copy then reads its own switch.
  }
  try {
    if (finder) out.EVANI_SMOKE_ENGINES = [...new Set(finder())].join(',')
  } catch {
    // Unknown: every engine counts.
  }
  return out
}

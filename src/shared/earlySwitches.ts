// Switches for the first small fixes of the rebuild (docs/refactor/stage4-audit.md, N1 and N2). They
// were made before Stage 2's switches and, since Stage 2 was merged (docs/refactor/DECISIONS.md,
// 2026-10-28), they ARE Stage 2's switches: their names are in FLAGS (src/shared/featureFlags.ts,
// FIRST_FIXES) with default "on", so the owner turns them off with `safety-net.mjs flags set
// next.keepCounts off` (or a signed switches file), safe mode turns them off, and the switches log
// lists them. This file is the thin, pure layer the first fixes' code and tests call.
//
// Who wins, highest first (Stage 2's order):
//   1. safe mode            EVANI_SAFE_MODE=1 (the emergency window's "Start with risky features off"): off
//   2. the owner's override <data>/safety/flags-local.json: { "flags": { "next.keepCounts": "off" } }
//   3. tripped off          a step's own watch fired (tripSwitch); never an early crash (switchMode)
//   4. the signed file      <data>/safety/flags.json, signed with a key the app trusts
//   5. the default          on
// "shadow" counts as off here: these fixes have no comparator, so the old path drives.
//
// Pure (no fs): src/main/earlySwitches.ts reads the files through src/main/featureFlags.ts.
// Tests: tests/nextStepsArchive.test.mjs, tests/safetyNet.test.mjs.

import { FIRST_FIXES, cleanOwner, resolveFlag, type FlagMode } from './featureFlags'

export type EarlySwitchMode = FlagMode

export interface EarlySwitch {
  name: string
  what: string // plain words, for the owner
  default: EarlySwitchMode
  step: string // which fix adds it
}

export const EARLY_SWITCHES: readonly EarlySwitch[] = FIRST_FIXES.map((f) => ({ name: f.name, what: f.what, default: f.default, step: f.stage }))

export type EarlySwitchName = 'next.keepCounts' | 'tools.searchSkips'

const NAMES = new Set(EARLY_SWITCHES.map((s) => s.name))

// The owner's override file ({ flags: { name: mode } }), as Stage 2 reads it, kept to these switches.
export function cleanOwnerSwitches(raw: unknown): Record<string, EarlySwitchMode> {
  return Object.fromEntries(Object.entries(cleanOwner(raw)).filter(([k]) => NAMES.has(k)))
}

export function resolveEarlySwitch(name: EarlySwitchName, i: { safeMode: boolean; owner: Record<string, EarlySwitchMode> }): { on: boolean; mode: EarlySwitchMode; source: 'safe mode' | 'owner' | 'default' } {
  const def = FIRST_FIXES.find((f) => f.name === name)
  if (!def) return { on: false, mode: 'off', source: 'default' }
  const s = resolveFlag(def, { safeMode: i.safeMode, owner: i.owner, autoOff: {}, signed: null })
  return { on: s.on, mode: s.mode, source: s.source === 'safe mode' || s.source === 'owner' ? s.source : 'default' }
}

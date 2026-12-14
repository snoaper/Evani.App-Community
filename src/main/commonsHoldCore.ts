// Evani.commons (the old flow, tab 1.5.134): Hold all is for every project on this PC (Bible REPO-43).
//
// The tab's Hold all (resources/builtin-tabs/evani-commons/hold.js) was kept in each project's own board ("holdall"), so a
// hold set in Evani.Dev's tab never held the same tab open in Evani.App's project: on 23 Nov 2026 that tab started the
// code columns 5 to 8 while the work was meant to be held. The new flow's gate was always one per PC (commons/gate.ts).
//
// Here, for the built-in Evani.commons tab only:
// - storage.set("holdall", …) also writes <app data>/commons-global/holdall.json (and the board keeps its own copy, as
//   before). Only that write, at the moment someone changes Hold all, ever writes the file: never a read, a tab opening
//   or a sync, so the old stores stay byte for byte as they were between changes (the move's check 5).
// - storage.get("holdall") answers the PC-wide record when there is one, else the board's own (a hold set before 1.5.134).
// - Under it Evani.App itself refuses the tab's helper starts and wakes (customTabsCore.ts), whatever the page does: the
//   tab's own gate is no longer the only one. Helpers already at work are left alone. The new flow's starts do not come
//   through the page and have their own gate.
// Electron-free; tests: tests/commonsHoldPcWide.test.mjs.

import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomicSync } from './atomicWriteCore'

export const HOLD_KEY = 'holdall'
// The tab's own code for "held" (hold.js HOLD_CODE): its callers never count it as a failed try.
export const COMMONS_HOLD_RPC = -32090
const HOLD_FILE = 'holdall.json'
const GLOBAL_DIR = 'commons-global'

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
export const holdFileOf = (dataDir: string): string => path.join(dataDir, GLOBAL_DIR, HOLD_FILE)

// The PC-wide record, or null when there is none (or it cannot be read).
export function readPcHold(dataDir: string): Obj | null {
  try {
    const v = JSON.parse(fs.readFileSync(holdFileOf(dataDir), 'utf8'))
    return isObj(v) ? v : null
  } catch {
    return null
  }
}
export function writePcHold(dataDir: string, value: unknown): void {
  if (!isObj(value)) return
  fs.mkdirSync(path.dirname(holdFileOf(dataDir)), { recursive: true })
  writeFileAtomicSync(holdFileOf(dataDir), JSON.stringify(value))
}
// What the tab reads: the PC-wide record, else the board's own.
export const holdNow = (dataDir: string, board: unknown): unknown => readPcHold(dataDir) ?? (board === undefined ? null : board)
export const holdIsOn = (v: unknown): v is Obj => isObj(v) && v.v === 1 && v.on === true && Number(v.at) > 0
export function holdRefusal(v: Obj): string {
  const by = typeof v.by === 'string' && v.by.trim() ? v.by.trim().slice(0, 60) : 'the owner'
  return `Evani.commons is on hold (Hold all, ${by}): no helper starts or is woken in any project until it is lifted. Nothing was started.`
}

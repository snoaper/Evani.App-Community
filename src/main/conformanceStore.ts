// Stage 6 T11 (docs/refactor/stage6-tools.md T11 (1), TOOLS-034): the conformance records, saved in the data folder
// (`conformance/records.json`, written by Evani.App alone, through a temporary file and a rename). The 2026-10-28 Evani Cloud
// live test seeds the first live records (shared/conformanceRecords.ts seedRecords): a saved record of the same family and
// source that is newer wins. The post-update smoke's records arrive from the hidden test copy through the updater
// (rust-shell/scripts/gateCore.mjs saveSmokeRecords) into the same file; `npm run tools:smoke-live` adds live records.

import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { mergeRecords, parseRecords, seedRecords, type ConformanceRecord } from '../shared/conformanceRecords'
import { writeFileAtomicSync } from './atomicWriteCore'

export const RECORDS_FILE = path.join('conformance', 'records.json')

let file: string | null | undefined
/** Tests: where the records are kept (null: nowhere, only the seeds). */
export function setConformanceRecordsFile(f: string | null | undefined): void {
  file = f
  cache = null
}
function theFile(): string | null {
  if (file !== undefined) return file
  try {
    return path.join(app.getPath('userData'), RECORDS_FILE)
  } catch {
    return null
  }
}

let cache: { mtime: number; records: ConformanceRecord[] } | null = null
/** Every record: the seeds with the saved ones merged over them (newest of each family and source). Never throws. */
export function conformanceRecords(): ConformanceRecord[] {
  const f = theFile()
  let saved: ConformanceRecord[] = []
  let mtime = 0
  if (f) {
    try {
      mtime = fs.statSync(f).mtimeMs
      if (cache && cache.mtime === mtime) return cache.records
      saved = parseRecords(JSON.parse(fs.readFileSync(f, 'utf8')))
    } catch {
      saved = []
    }
  }
  const records = mergeRecords(seedRecords(), saved)
  cache = { mtime, records }
  return records
}

/** Adds records (the newest of each family and source wins) and saves them. Returns the list saved. */
export function saveConformanceRecords(add: readonly ConformanceRecord[]): ConformanceRecord[] {
  const f = theFile()
  const records = mergeRecords(conformanceRecords(), parseRecords(add))
  if (f) {
    fs.mkdirSync(path.dirname(f), { recursive: true })
    writeFileAtomicSync(f, JSON.stringify({ about: 'Stage 6 conformance records (docs/refactor/stage6-tools.md 7.4): one per engine, model family and source; written by Evani.App only.', records }, null, 2))
  }
  cache = null
  return records
}

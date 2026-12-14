// What the file registers say about the things a Disk clean-up check lists (no Electron). Each project keeps one
// register (.evani/registry/files.json, src/main/fileRegisterCore.ts): every file and folder a job made, its job, and
// how long it is kept (its retention class, its expiry). The check reads them once (async, off the main thread's sync
// calls) and asks, for each item it lists, what its own entry or the folder entry holding it says, and what the
// entries inside it say (shared/diskDecide.ts decideItem, rule 5). Read only: nothing here writes or deletes.
//
// Keys are the register's own (scripts/fileRecord.mjs resolveKey: from the project folder, or `work:<name>` in that
// checkout's work folder), turned into full paths and folded as the check folds them (diskFastScanCore.ts sizeKey).
// Tests: tests/diskAutonomous.test.mjs.

import fs from 'node:fs'
import { resolveKey } from '../../scripts/fileRecord.mjs'
import { parseRegister, registerFileOf } from './fileRegisterCore'
import { sizeKey } from './diskFastScanCore'
import type { LedgerEntry, LedgerFacts } from '../shared/diskDecide'
import type { RegisterFile } from '../shared/fileRegister'

type Env = Record<string, string | undefined>

export interface Ledger {
  // What the registers say about this path (null: nothing).
  facts(abs: string): LedgerFacts | null
  entries: number // how many entries were read
  registers: number // how many registers were read
}

const SEP = process.platform === 'win32' ? '\\' : '/'
const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

// One register's entries as the decision reads them.
export function ledgerEntriesOf(reg: RegisterFile, root: string, env: Env = process.env): { abs: string; entry: LedgerEntry }[] {
  const out: { abs: string; entry: LedgerEntry }[] = []
  for (const e of Object.values(reg.entries)) {
    let abs: string | null = null
    try {
      abs = resolveKey(root, e.path, env)
    } catch {
      abs = null
    }
    if (!abs) continue
    const jobs = [...new Set([e.job, ...(e.jobs ?? [])].filter((j): j is string => typeof j === 'string' && !!j))]
    const rows = jobs.map((j) => reg.jobs[j]).filter((j) => !!j)
    const jobOpen = rows.some((j) => !j.endedAt)
    const ends = rows.map((j) => j.endedAt).filter((t): t is number => typeof t === 'number' && t > 0)
    const entry: LedgerEntry = {
      ...(/^\.evani\/tmp\/[^/]+$/i.test(e.path) && e.kind === 'dir' && !e.tracked &&
        e.retention === 'expires' && e.status === 'reviewed' && e.reviewedBy &&
        (e.reviewedBy === 'evani-rules' || Object.hasOwn(reg.jobs,e.reviewedBy)) &&
        jobs.length > 0 && rows.length === jobs.length &&
        rows.every(r => !!r.endedAt && (r.how === 'finished' || r.how === 'handed-over' || r.how === 'failed')) &&
        rows.some(r=>r.how==='finished' && rows.every(prior=>prior.endedAt!<=r.endedAt!))
        ? { containerTimer: true } : {}),
      key: e.path,
      kind: e.kind === 'dir' ? 'dir' : 'file',
      status: e.status,
      retention: e.retention,
      createdAt: Number(e.createdAt) || 0,
      jobs,
      jobOpen,
      ...(typeof e.expiresAt === 'number' ? { expiresAt: e.expiresAt } : {}),
      ...(!jobOpen && ends.length && ends.length === rows.length ? { jobEndedAt: Math.max(...ends) } : {}),
      ...(typeof e.ttlDays === 'number' ? { ttlDays: e.ttlDays } : {}),
      ...(typeof e.keepUntil === 'number' ? { keepUntil: e.keepUntil } : {}),
      ...(e.tracked ? { tracked: true } : {})
    }
    out.push({ abs, entry })
  }
  return out
}

// Read every register under these folders (each project's folder and its working copies; a folder with none is
// skipped) and index their entries by full path. Strict mode blocks a
// removal when a present file register cannot be read or parsed.
export async function readLedger(roots: readonly string[], o: { env?: Env; log?: (line: string) => void; strict?: boolean } = {}): Promise<Ledger> {
  const env = o.env ?? process.env
  const byKey = new Map<string, LedgerEntry[]>()
  const seen = new Set<string>()
  let registers = 0
  let entries = 0
  for (const root of roots) {
    if (!root) continue
    const rk = sizeKey(root)
    if (seen.has(rk)) continue
    seen.add(rk)
    let text: string
    try {
      text = await fs.promises.readFile(registerFileOf(root), 'utf8')
    } catch (error) {
      if (o.strict && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      continue // no register here
    }
    let reg: RegisterFile
    try {
      reg = parseRegister(root, text, o.strict)
      if (reg.unresolvedDamage) throw new Error('The preserved file register still needs reconciliation')
    } catch (e) {
      if (o.strict) throw e
      o.log?.(`disk clean-up: the file register of ${root} couldn't be read (${(e as Error).message}), so the check doesn't use it`)
      continue
    }
    registers++
    const records = ledgerEntriesOf(reg, root, env)
    if (o.strict && records.length !== Object.keys(reg.entries).length) throw new Error('A file register entry could not be resolved')
    for (const { abs, entry } of records) {
      const k = sizeKey(abs)
      const list = byKey.get(k)
      if (list) list.push(entry)
      else byKey.set(k, [entry])
      entries++
    }
    await nextTurn() // (one register at a time: the main process is handed back between them)
  }
  const sorted = [...byKey.keys()].sort()
  // The first key at or after `prefix` (binary search).
  const lowerBound = (prefix: string): number => {
    let lo = 0
    let hi = sorted.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (sorted[mid] < prefix) lo = mid + 1
      else hi = mid
    }
    return lo
  }
  const parentOf = (k: string): string | null => {
    const at = k.lastIndexOf(SEP)
    if (at < 1) return null
    const up = k.slice(0, at)
    return up && !/^[a-z]:$/i.test(up) ? up : null
  }
  return {
    entries,
    registers,
    facts(abs: string): LedgerFacts | null {
      if (!byKey.size || !abs) return null
      const k = sizeKey(abs)
      const own: LedgerEntry[] = [...(byKey.get(k) ?? [])]
      // Nearest first. A nested expiry cannot override a longer outer
      // hold (e.g. a protected handover folder holding a temporary file).
      for (let up = parentOf(k); up; up = parentOf(up)) {
        const hit = byKey.get(up)?.filter(e => e.kind === 'dir')
        if (hit?.length) own.push(...hit)
      }
      const inside: LedgerEntry[] = []
      const prefix = k + SEP
      for (let n = lowerBound(prefix); n < sorted.length && sorted[n].startsWith(prefix); n++) inside.push(...byKey.get(sorted[n])!)
      if (!own.length && !inside.length) return null
      return { ...(own.length ? { own: own[0] } : {}), inside: [...own.slice(1), ...inside] }
    }
  }
}

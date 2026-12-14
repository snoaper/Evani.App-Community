// Disk clean-up's "saved outside" list (no Electron): sizing what Evani.App or a helper saved outside the folders it
// may clean, and the system temp folder's part of that list. Everything here is only ever listed: nothing deletes.
//
//   - sizeWithin: the size of a few such places, for as long as a time budget allows and never following a link. A
//     place noted by the record (scripts/fileRecord.mjs: a full-path entry) is a folder a helper wrote in, which may
//     hold other things too, so it is looked at for a moment only; what the time didn't reach is said to be partial.
//   - tempLeftovers: what Evani.App's tests and tools left at the top of the system temp folder under their own names
//     (`evani-…`, `vibedeck-…`). Only those names are looked at, never anything another program made. (Root cause 3
//     in docs/disk-cleanup.md: 34,470 such entries on 11 Nov 2026. New test runs keep their temp files in
//     Evani.App's work folder instead and remove them: scripts/test.mjs.)
// Tests: tests/diskGroups.test.mjs (a temp folder standing in for the system's).

import fs from 'node:fs'
import path from 'node:path'
import type { OutsideEntry } from '../shared/diskRetention'

export const OWN_TEMP_NAME = /^(evani|vibedeck)[-_.]/i
const SIZE_BUDGET_MS = 2_000
const TOP_PREFIXES = 4

export interface Sized {
  bytes: number
  partial: boolean // the time ran out, or part of it couldn't be read
}

// The size of each path (a file or a folder), one after another until `deadline` (a clock time). Links are never
// followed. A path the time didn't reach comes back with what was counted so far and `partial`.
export async function sizeWithin(paths: readonly string[], deadline: number): Promise<Map<string, Sized>> {
  const out = new Map<string, Sized>()
  let n = 0
  for (const top of paths) {
    const s: Sized = { bytes: 0, partial: false }
    out.set(top, s)
    const stack = [top]
    while (stack.length) {
      if (Date.now() > deadline) {
        s.partial = true
        break
      }
      const p = stack.pop()!
      try {
        const st = await fs.promises.lstat(p)
        if (st.isSymbolicLink()) continue
        if (st.isDirectory()) for (const e of await fs.promises.readdir(p)) stack.push(path.join(p, e))
        else s.bytes += st.size
      } catch {
        // Gone meanwhile, or not readable.
        if (p === top) s.partial = true
      }
      if (++n % 200 === 0) await new Promise<void>((r) => setImmediate(r))
    }
  }
  return out
}

// "evani-tools-AbC123" -> "evani-tools": the name without its per-run ending.
const prefixOf = (name: string): string => name.replace(/[-_.][A-Za-z0-9]{4,}$/, '').replace(/[-_.]\d+$/, '') || name

export async function tempLeftovers(tmpDir: string, o: { budgetMs?: number } = {}): Promise<OutsideEntry | null> {
  let names: string[]
  try {
    names = (await fs.promises.readdir(tmpDir)).filter((n) => OWN_TEMP_NAME.test(n))
  } catch {
    return null
  }
  if (!names.length) return null
  const byPrefix = new Map<string, number>()
  for (const n of names) byPrefix.set(prefixOf(n), (byPrefix.get(prefixOf(n)) ?? 0) + 1)
  const top = [...byPrefix].sort((a, b) => b[1] - a[1]).slice(0, TOP_PREFIXES).map(([p, n]) => `${p} ${n.toLocaleString('en-GB')}`)
  // Their size, for as long as the budget allows (links never followed); the rest is left uncounted and said so.
  const sized = await sizeWithin(names.map((n) => path.join(tmpDir, n)), Date.now() + (o.budgetMs ?? SIZE_BUDGET_MS))
  let bytes = 0
  let partial = false
  for (const s of sized.values()) {
    bytes += s.bytes
    if (s.partial) partial = true
  }
  return { path: tmpDir, bytes, count: names.length, how: `left in the system temp folder by Evani.App’s tests and tools (${top.join(', ')})`, ...(partial ? { partial: true } : {}) }
}

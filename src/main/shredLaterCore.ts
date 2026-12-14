// Reference pictures a shred kept for now (no Electron). The rule, with the owner's answer of 2026-12-08, is the
// Evani Bible's SAFE-50; it applies to shredded projects only (a living project's reference pictures keep SAFE-49).
//
//   - The shred removes everything else and doesn't stop for them (shredCore.ts removeHard); each kept picture no other
//     project shows is written here, with the shred item it was in (`root`) and its project.
//   - One another project still shows (another project's chat embed that couldn't copy it shows this very file) is never
//     written here: it stays, and the shred's result says so.
//   - At the next start (shredLeftovers.ts, before anything loads), each one goes, never through a link, and the empty
//     folders it leaves up to its root go with it; but only once its project's shred is over (no shred-progress.json
//     entry left for it: a part-way shred waits for Try again or Leave it), its project isn't in the list, and still
//     nothing else shows it. Anything that can't go now stays written down for the next start (30 days at most).
// Tests: tests/shredBackground.test.mjs.

import fs from 'node:fs'
import path from 'node:path'

export const LATER_FILE = 'shred-later.json'
const LATER_KEEP_MS = 30 * 86_400_000
const CHAT_EMBEDS = 'chat-embeds'

export const SHRED_LATER_WHY = {
  shared: 'A reference picture another project still shows, so it stays'
} as const

export interface LaterEntry {
  path: string // the kept picture
  root: string // the shred item it was inside (its empty folders up to here go with it)
  projectId: string
  at: number
}

interface LaterFile {
  v: 1
  items: LaterEntry[]
}

function readLater(dataDir: string): LaterFile {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dataDir, LATER_FILE), 'utf8')) as LaterFile
    const items = Array.isArray(j?.items) ? j.items.filter((x) => typeof x?.path === 'string' && typeof x?.root === 'string' && typeof x?.projectId === 'string' && Number.isFinite(x?.at)) : []
    return { v: 1, items }
  } catch {
    return { v: 1, items: [] }
  }
}

function writeLater(dataDir: string, f: LaterFile): boolean {
  const file = path.join(dataDir, LATER_FILE)
  try {
    if (!f.items.length) {
      fs.rmSync(file, { force: true })
      return true
    }
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(f, null, 1))
    fs.renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

const caseless = process.platform === 'win32' || process.platform === 'darwin'
const key = (p: string): string => {
  const r = path.resolve(p)
  return caseless ? r.toLowerCase() : r
}
const inside = (outer: string, p: string): boolean => {
  const o = key(outer).replace(/[\\/]+$/, '')
  const k = key(p)
  return k === o || k.startsWith(o + path.sep)
}

export function registerLater(dataDir: string | null, entries: readonly LaterEntry[]): void {
  if (!dataDir || !entries.length) return
  const f = readLater(dataDir)
  for (const e of entries) if (!f.items.some((x) => key(x.path) === key(e.path))) f.items.push({ ...e })
  writeLater(dataDir, f)
}

export const laterEntries = (dataDir: string | null): LaterEntry[] => (dataDir ? readLater(dataDir).items : [])

// Is this path one a shred registered (or a folder holding one)? The sweep right after a shred leaves those for the
// next start (shredCore.ts sweepShredded).
export function holdsLater(dataDir: string | null, p: string): boolean {
  return laterEntries(dataDir).some((e) => inside(p, e.path))
}

// Of these pictures, the ones another project still shows: a chat embed of another project (in the chat embeds' store
// in the data folder) that couldn't copy its file and so shows the original, this very file; or a copy in another
// project's own part of that store. A note that can't be read counts as showing it (unknown is kept).
export function shownByOthers(paths: readonly string[], dataDir: string | null, projectId: string): string[] {
  if (!dataDir || !paths.length) return []
  const base = path.join(dataDir, CHAT_EMBEDS)
  const shown = new Set<string>()
  for (const p of paths) {
    if (inside(base, p) && !inside(path.join(base, projectId), p)) shown.add(p)
  }
  const rest = paths.filter((p) => !shown.has(p))
  if (!rest.length) return [...shown]
  let projects: fs.Dirent[] = []
  try {
    projects = fs.readdirSync(base, { withFileTypes: true })
  } catch {
    return [...shown] // no store: nothing shows them
  }
  let unknown = false
  for (const pd of projects) {
    if (!pd.isDirectory() || pd.name === projectId) continue
    const pdir = path.join(base, pd.name)
    let embeds: fs.Dirent[] = []
    try {
      embeds = fs.readdirSync(pdir, { withFileTypes: true })
    } catch {
      unknown = true
      continue
    }
    for (const e of embeds) {
      if (!e.isDirectory()) continue
      const edir = path.join(pdir, e.name)
      let notes: string[] = []
      try {
        notes = fs.readdirSync(edir).filter((n) => n.endsWith('.json') && n !== 'embed.json')
      } catch {
        unknown = true
        continue
      }
      for (const n of notes) {
        try {
          const m = JSON.parse(fs.readFileSync(path.join(edir, n), 'utf8')) as { original?: unknown }
          if (typeof m?.original !== 'string') continue
          for (const p of rest) if (inside(p, m.original) || inside(m.original, p)) shown.add(p)
        } catch {
          unknown = true
        }
      }
    }
  }
  return unknown ? [...paths] : [...shown]
}

// Removing one kept picture (or a kept folder of them), never through a link, then the empty folders it leaves up to
// its root (each only while empty: rmdir, never a recursive delete).
function removeOne(e: LaterEntry): void {
  const st = fs.lstatSync(e.path)
  if (st.isSymbolicLink()) fs.unlinkSync(e.path)
  else if (st.isDirectory()) removeTreeNoFollow(e.path)
  else fs.unlinkSync(e.path)
  let dir = path.dirname(e.path)
  while (inside(e.root, dir)) {
    try {
      fs.rmdirSync(dir)
    } catch {
      break // not empty, or gone
    }
    if (key(dir) === key(e.root)) break
    dir = path.dirname(dir)
  }
}

function removeTreeNoFollow(abs: string): void {
  const st = fs.lstatSync(abs)
  if (st.isSymbolicLink() || !st.isDirectory()) {
    fs.unlinkSync(abs)
    return
  }
  for (const n of fs.readdirSync(abs)) removeTreeNoFollow(path.join(abs, n))
  fs.rmdirSync(abs)
}

// The parts of its path from its root down are real folders, not links (nothing is reached through one).
function noLinkOnTheWay(e: LaterEntry): boolean {
  if (!inside(e.root, e.path)) return false
  let dir = path.dirname(e.path)
  for (;;) {
    try {
      if (fs.lstatSync(dir).isSymbolicLink()) return false
    } catch {
      return false
    }
    if (key(dir) === key(e.root) || !inside(e.root, dir)) return true
    dir = path.dirname(dir)
  }
}

export interface LaterDeps {
  pending: (projectId: string) => boolean // its shred isn't over yet (Try again or Leave it to come), or it is in the list
  shown?: (paths: string[], projectId: string) => string[] // another project shows them (default: shownByOthers)
  now?: number
  log?: (line: string) => void
}

// At the next start: what can go now goes; the rest stays written down. Returns how many went.
export function removeLater(dataDir: string | null, d: LaterDeps): number {
  if (!dataDir) return 0
  const f = readLater(dataDir)
  if (!f.items.length) return 0
  const now = d.now ?? Date.now()
  const log = d.log ?? (() => {})
  const keep: LaterEntry[] = []
  let removed = 0
  const byProject = new Map<string, LaterEntry[]>()
  for (const e of f.items) byProject.set(e.projectId, [...(byProject.get(e.projectId) ?? []), e])
  for (const [projectId, list] of byProject) {
    if (d.pending(projectId)) {
      keep.push(...list.filter((e) => now - e.at < LATER_KEEP_MS))
      continue
    }
    const there = list.filter((e) => {
      try {
        fs.lstatSync(e.path)
        return true
      } catch {
        return false
      }
    })
    const shown = new Set((d.shown ?? ((p, id) => shownByOthers(p, dataDir, id)))(there.map((e) => e.path), projectId).map(key))
    for (const e of there) {
      if (shown.has(key(e.path))) {
        log(`[shred] a kept reference picture stays: another project shows it (${e.path})`)
        if (now - e.at < LATER_KEEP_MS) keep.push(e) // it stays (the sweep of its records leaves it too); asked again next start
        continue
      }
      if (!noLinkOnTheWay(e)) {
        log(`[shred] a kept reference picture stays: it is now reached through a link (${e.path})`)
        if (now - e.at < LATER_KEEP_MS) keep.push(e)
        continue
      }
      try {
        removeOne(e)
        removed++
      } catch (err) {
        log(`[shred] couldn't remove a kept reference picture yet (${e.path}): ${(err as Error)?.message ?? err}`)
        if (now - e.at < LATER_KEEP_MS) keep.push(e)
      }
    }
  }
  writeLater(dataDir, { v: 1, items: keep })
  if (removed) log(`[shred] removed ${removed} reference picture${removed === 1 ? '' : 's'} kept from shredded projects`)
  return removed
}

// Watching Evani.Dev engine folders for new kit review cards (`cargo xtask review <kit>` writes
// `.vibedeck/review/<app>/card.json`), and QQ's gate on each (src/shared/kitReview.ts):
// a clean card goes to Chris as a card in the engine project's chat; anything else goes back
// to that project's orchestrator through QQloop's channel and never reaches him.
//
// "New" means a card.json whose text Evani.App hasn't seen for that engine folder. Cards already
// there (first look at an engine folder, or recorded by the first version of this feature, which
// stored a bare hash and skipped them) are judged once as "old": failing the gate they go back
// to the builder like a new card; passing they stay a quiet baseline, not shown to Chris.
// Judged entries carry the JUDGED suffix, so nothing is sent twice unless the card changes.
// No Electron here: kitReview.ts wires the files, the chat card and the send-back.

import path from 'node:path'
import { kitCardKey, kitReviewGate, parseKitCard, type KitGate, type KitReviewCard } from '../shared/kitReview'
import { sameFolder } from '../shared/evaniDev'

export interface KitFs {
  list(dir: string): string[] // names in a folder ([] when missing)
  read(file: string, maxBytes: number): string | null // null when missing or too big
  stamp(file: string): string | null // cheap change marker (mtime + size), null when missing
}

export type KitSeenState = Record<string, Record<string, string>> // engine root -> app -> card hash

export interface KitFound {
  owner: { id: string; name: string; path: string }
  app: string
  card: KitReviewCard
  gate: KitGate
  key: string
  hash: string // the card file's SHA-1 (the kit review log records it)
}

export interface KitReviewDeps {
  fs: KitFs
  projects: () => { id: string; name: string; path: string }[]
  engineOf: (projectPath: string) => string | null // the engine root of an Evani.Dev game project, else null
  hash: (text: string) => string
  load: () => KitSeenState
  save: (state: KitSeenState) => void
  onCard: (found: KitFound) => void
  log?: (line: string) => void
}

const JUDGED = ':j2' // entries written by this version; a bare hash is a legacy baseline, judged once more
const MAX_CARD = 2_000_000
const MAX_GEO = 8_000_000
const APP = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

export function createKitReviews(d: KitReviewDeps) {
  let seen: KitSeenState = d.load()
  const stamps = new Map<string, string>() // file -> last stamp read (skips re-reading unchanged files)

  // The engine folders to watch: one per Evani.Dev game project, owned by the project whose
  // folder is the engine folder (else the first game project found under it).
  function engines(): { root: string; owner: { id: string; name: string; path: string } }[] {
    const out: { root: string; owner: { id: string; name: string; path: string } }[] = []
    const projects = d.projects()
    for (const p of projects) {
      if (!p.path) continue
      const root = d.engineOf(p.path)
      if (!root || out.some((e) => sameFolder(e.root, root))) continue
      const owner = projects.find((q) => q.path && sameFolder(q.path, root)) ?? p
      out.push({ root, owner })
    }
    return out
  }

  function scan(): KitFound[] {
    const found: KitFound[] = []
    let changed = false
    for (const { root, owner } of engines()) {
      const key = path.resolve(root).toLowerCase()
      const first = !seen[key]
      const mine = (seen[key] ??= {})
      if (first) changed = true
      const reviewDir = path.join(root, '.vibedeck', 'review')
      for (const app of d.fs.list(reviewDir).slice(0, 100)) {
        if (!APP.test(app)) continue
        const file = path.join(reviewDir, app, 'card.json')
        const stamp = d.fs.stamp(file)
        if (!stamp || stamps.get(file) === stamp) continue
        stamps.set(file, stamp)
        const text = d.fs.read(file, MAX_CARD)
        if (text === null) continue
        const hash = d.hash(text)
        const was = mine[app]
        if (was === hash + JUDGED) continue
        const old = first || was === hash // already there before: judged once, shown only if it changes later
        mine[app] = hash + JUDGED
        changed = true
        let raw: unknown
        try {
          raw = JSON.parse(text)
        } catch {
          d.log?.(`${app}: card.json isn't readable JSON yet`)
          if (was === undefined) delete mine[app]
          else mine[app] = was // a half-written file: look again next time
          stamps.delete(file)
          continue
        }
        const rel = path.relative(owner.path, path.join(reviewDir, app))
        const dir = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : ''
        const geoText = d.fs.read(path.join(root, '.vibedeck', 'geocheck', app, 'report.json'), MAX_GEO)
        let geocheck: unknown
        try {
          geocheck = geoText ? JSON.parse(geoText) : undefined
        } catch {
          geocheck = undefined
        }
        const card = parseKitCard(raw, { projectId: owner.id, dir, geocheck })
        if (!card) {
          d.log?.(`${app}: card.json isn't a kit review card`)
          continue
        }
        const gate = kitReviewGate(card)
        const f: KitFound = { owner, app, card, gate, key: kitCardKey(owner.id, app, hash), hash }
        if (old && gate.show) continue // an old clean card: quiet baseline
        found.push(f)
        try {
          d.onCard(f)
        } catch (e) {
          d.log?.(`${app}: ${(e as Error).message}`)
        }
      }
    }
    if (changed) d.save(seen)
    return found
  }

  return {
    scan,
    // Tests and a reset: forget what was seen.
    reset: () => {
      seen = {}
      stamps.clear()
    }
  }
}

// Evani.Map: a look at a project's saved map without reading the project (docs/evani-map.md, "Every project"). The
// all-projects map (EVANI AI's map tab, src/shared/evaniMapAll.ts) uses it for every project: it opens the map's own
// store as last saved, answers one thing (the project's summary, one group's files, or one question) and closes it
// again. It never walks the project's folder, never parses, never syncs and never keeps the map open, so looking at
// 25 projects one after another holds one project's store at a time. A map already open in the process (being read,
// or asked by a helper) is answered from there instead.
// Runs in the map process (evaniMapProcess.ts 'peek'). Electron-free; tests/evaniMapAll.test.mjs.

import fs from 'node:fs'
import type { MapAnswer, MapClusterDetail, MapQuery, MapStatus } from '../shared/evaniMap'
import { emptyProjectSummary, summaryOfView, type MapProjectSummary } from '../shared/evaniMapAll'
import { storedStatus } from './evaniMapIndexCore'
import { createQueries, type MapQueries } from './evaniMapQueryCore'
import { openStore } from './evaniMapStoreCore'

export type PeekRequest =
  | { what: 'summary'; projectId: string; name: string; root: string; dbFile: string; known?: { rev: number; updatedAt: number } }
  | { what: 'ask'; projectId: string; name: string; root: string; dbFile: string; query: MapQuery }
  | { what: 'cluster'; projectId: string; name: string; root: string; dbFile: string; cluster: number; limit?: number }

/** The summary did not change since `known`: the caller keeps the one it has. */
export interface PeekUnchanged {
  unchanged: true
}
export type PeekResult = MapProjectSummary | PeekUnchanged | MapAnswer | MapClusterDetail | null

/** A project's map already open in the process. */
export interface LiveMap {
  queries: MapQueries
  status: () => MapStatus
}

const MISSING_TEXT = 'This project’s folder is not there any more, so its map is not shown.'
const NONE_TEXT = 'Evani.Map has not read this project yet. Press Update now on its group to read it.'

function answer(queries: MapQueries, status: MapStatus, req: PeekRequest): PeekResult {
  if (req.what === 'summary') return summaryOfView(req.projectId, req.name, queries.view())
  if (req.what === 'cluster') return queries.clusterDetail(req.cluster, req.limit)
  if (!status.updatedAt) return { ok: false, reason: 'not-ready', text: NONE_TEXT }
  return queries.ask(req.query)
}

function nothing(req: PeekRequest, state: 'missing' | 'none'): PeekResult {
  if (req.what === 'summary') return emptyProjectSummary(req.projectId, req.name, state)
  if (req.what === 'cluster') return null
  return { ok: false, reason: 'not-ready', text: state === 'missing' ? MISSING_TEXT : NONE_TEXT }
}

/** One look at one project's saved map. Read-only for the project's folder; the map's own store is opened and closed. */
export function peekMap(req: PeekRequest, live: LiveMap | null): PeekResult {
  if (live) return answer(live.queries, live.status(), req)
  if (!req.root || !fs.existsSync(req.root)) return nothing(req, 'missing')
  if (!req.dbFile || !fs.existsSync(req.dbFile)) return nothing(req, 'none')
  const store = openStore(req.dbFile)
  try {
    // A read that never finished leaves a map nobody can vouch for: it counts as not read (Update now reads it again).
    if (store.meta('dirty') === '1') return nothing(req, 'none')
    if (req.what === 'summary' && req.known) {
      const rev = Number(store.meta('rev') ?? 0)
      const updatedAt = Number(store.meta('updatedAt') ?? 0)
      if (updatedAt && rev === req.known.rev && updatedAt === req.known.updatedAt) return { unchanged: true }
    }
    const status = storedStatus(store)
    return answer(createQueries(store, { status: () => status, root: req.root }), status, req)
  } finally {
    store.close()
  }
}

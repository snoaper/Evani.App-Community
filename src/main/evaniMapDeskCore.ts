// Evani.Map: the one desk the app asks (docs/evani-map.md, "How it fits Evani.App"). It knows which project's map
// lives where, opens it in the map process when something first needs it, asks for a sync when the last one is over a
// minute old or the project's files changed, and passes questions on. It never throws at its callers and never makes
// them wait longer than they say: a helper's start, the tool, the tab and Disk Clean Up all get "not ready" in words
// instead. Where a map is saved is worked out here at run time (`mapDir`), never inside the project folder.
// Electron-free (src/main/evaniMap.ts gives it the app's folders and settings); tests/evaniMapDesk.test.mjs.

import crypto from 'node:crypto'
import path from 'node:path'
import {
  EMPTY_MAP_STATUS, MAP_DB_FILE, MAP_SUMMARY_HEAD, MAP_SUMMARY_TOKENS, mapFolderName,
  type MapAnswer, type MapCleanupNote, type MapClusterDetail, type MapQuery, type MapStatus, type MapView
} from '../shared/evaniMap'
import type { CleanupItem } from './evaniMapCleanupCore'
import type { MapClient, MapEvent } from './evaniMapClientCore'
import type { PeekRequest, PeekResult } from './evaniMapPeekCore'

/** What a peek is asked for: the project's folder and map file are filled in by the desk. */
export type PeekAsk = DistributiveOmit<PeekRequest, 'projectId' | 'root' | 'dbFile' | 'name'>
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

export interface MapDeskDeps {
  client: MapClient
  /** The folder every project's map is kept in (settings, else EVANI_MAP_DIR, else the app's own data). */
  mapDir: () => string
  project: (id: string) => { id: string; path: string; name?: string } | undefined
  /** The owner's switch (settings.evaniMap.enabled). */
  enabled: () => boolean
  now?: () => number
  /** A sync is asked for when the last one is older than this. */
  freshMs?: number
  onEvent?: (projectId: string, e: MapEvent) => void
}
export interface MapDesk {
  ask(projectId: string, query: MapQuery, o?: { waitMs?: number }): Promise<MapAnswer>
  /** The ranked summary for a helper's start, with its one line on the tool; '' when the map is off or not ready in time. */
  startNote(projectId: string, brief: string, o?: { waitMs?: number; budget?: number }): Promise<string>
  /** A note per item, in order; null when the map cannot be asked at all (the row then shows nothing). */
  notes(projectId: string, items: CleanupItem[]): Promise<MapCleanupNote[] | null>
  view(projectId: string): Promise<MapView | null>
  cluster(projectId: string, id: number): Promise<MapClusterDetail | null>
  /**
   * The groups the paths belong to, for the tab's AI-reading sparks. Only from a map already open in a running process:
   * it never starts the process, opens a map or reads the project ([] then).
   */
  groupsOf(projectId: string, paths: string[]): Promise<{ path: string; groups: number[] }[]>
  status(projectId: string): Promise<MapStatus>
  /** The project's files changed: read again soon (a burst of changes is one sync). */
  changed(projectId: string): void
  /** wait: resolve when the read is over (the all-projects map's queue, one project at a time). */
  syncNow(projectId: string, o?: { wait?: boolean }): Promise<void>
  /**
   * One look at the project's saved map (evaniMapPeekCore.ts): its summary, a group's files or one answer, without
   * reading the project, syncing it or keeping its map open. Throws 'off' or 'no such project' in words.
   */
  peek(projectId: string, ask: PeekAsk, timeoutMs?: number): Promise<PeekResult>
  dbFileOf(projectId: string): string | null
  stop(): void
}

export const pathHash8 = (p: string): string => crypto.createHash('sha256').update(path.resolve(p).replace(/\\/g, '/').toLowerCase()).digest('hex').slice(0, 8)

const BRIEF_PATH = /(?:[\w@.-]+[\\/])+[\w@.-]+\.[A-Za-z0-9]{1,6}|\b[\w-]+\.(?:tsx?|jsx?|mjs|cjs|rs|py|md|json|css|html)\b|(?:[\w@.-]+\/){1,6}[\w@-]+/g
/** The files and folders a brief names, for a summary ranked around them. */
export function pathsInBrief(brief: string, max = 12): string[] {
  const out = new Set<string>()
  // (Web addresses are taken out first: example.com/a/b.html is not a file of this project.)
  const text = String(brief ?? '').slice(0, 20_000).replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ')
  for (const m of text.matchAll(BRIEF_PATH)) {
    const t = m[0].replace(/\\/g, '/').replace(/^\.\//, '').replace(/[.,;:]+$/, '')
    if (t.length < 4 || /^https?:|^www\./i.test(t) || t.includes('://')) continue
    out.add(t)
    if (out.size >= max) break
  }
  return [...out]
}

export function createMapDesk(d: MapDeskDeps): MapDesk {
  const now = d.now ?? Date.now
  const freshMs = d.freshMs ?? 60_000
  const opened = new Map<string, { starts: number; root: string }>()
  const asked = new Map<string, number>() // when a sync was last asked for
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const off: MapStatus = { ...EMPTY_MAP_STATUS, state: 'off' }
  const stopListening = d.client.onEvent((e) => {
    if (e.key) d.onEvent?.(e.key, e)
  })

  const dbFileOf = (projectId: string): string | null => {
    const p = d.project(projectId)
    return p ? path.join(d.mapDir(), mapFolderName(p.id, pathHash8(p.path)), MAP_DB_FILE) : null
  }
  /** The project's map, open in the process, with a sync asked for when it is due. Throws in words when it can't be. */
  async function ensure(projectId: string, o: { sync?: boolean } = {}): Promise<string> {
    if (!d.enabled()) throw new Error('off')
    const p = d.project(projectId)
    if (!p) throw new Error('no such project')
    const had = opened.get(p.id)
    if (!had || had.starts !== d.client.starts() || had.root !== p.path || !d.client.running()) {
      await d.client.request('open', { key: p.id, root: p.path, dbFile: dbFileOf(p.id) })
      opened.set(p.id, { starts: d.client.starts(), root: p.path })
      asked.delete(p.id)
    }
    if (o.sync !== false && now() - (asked.get(p.id) ?? 0) > freshMs) {
      asked.set(p.id, now())
      void d.client.request('sync', { key: p.id }).catch(() => undefined)
    }
    return p.id
  }
  const words = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 160)
  /**
   * A request to the project's open map. The process keeps at most three open and closes the one asked longest ago, so
   * a map this desk opened can be gone: then it is opened again, once, and asked again.
   */
  async function onOpen<T>(projectId: string, op: string, body: Record<string, unknown>, o: { sync?: boolean; timeoutMs?: number } = {}): Promise<T> {
    const key = await ensure(projectId, { sync: o.sync })
    try {
      return await d.client.request<T>(op, { ...body, key }, o.timeoutMs)
    } catch (e) {
      if (words(e) !== 'not open') throw e
      opened.delete(key)
      return d.client.request<T>(op, { ...body, key: await ensure(projectId, { sync: false }) }, o.timeoutMs)
    }
  }

  async function ask(projectId: string, query: MapQuery, o: { waitMs?: number } = {}): Promise<MapAnswer> {
    try {
      const waitMs = Math.max(0, Math.min(o.waitMs ?? 0, 120_000))
      return await onOpen<MapAnswer>(projectId, 'ask', { query, waitMs }, { timeoutMs: waitMs + 20_000 })
    } catch (e) {
      if (words(e) === 'off') return { ok: false, reason: 'off', text: 'Evani.Map is switched off for this project.' }
      return { ok: false, reason: 'failed', text: `Evani.Map could not answer (${words(e)}). Search the files instead.` }
    }
  }

  return {
    ask,
    startNote: async (projectId, brief, o = {}) => {
      const a = await ask(projectId, { query: 'summary', files: pathsInBrief(brief), budget: o.budget ?? MAP_SUMMARY_TOKENS }, { waitMs: o.waitMs ?? 0 })
      return a.ok && a.kind === 'summary' && a.text ? `${MAP_SUMMARY_HEAD}\n${a.text}` : ''
    },
    notes: async (projectId, items) => {
      if (!items.length) return []
      try {
        return await onOpen<MapCleanupNote[]>(projectId, 'notes', { items }, { timeoutMs: 60_000 })
      } catch {
        return null
      }
    },
    view: async (projectId) => {
      try {
        return await onOpen<MapView>(projectId, 'view', {})
      } catch {
        return null
      }
    },
    cluster: async (projectId, id) => {
      try {
        return await onOpen<MapClusterDetail | null>(projectId, 'cluster', { cluster: id }, { sync: false })
      } catch {
        return null
      }
    },
    groupsOf: async (projectId, paths) => {
      const p = d.project(projectId)
      const had = p ? opened.get(p.id) : undefined
      if (!p || !paths.length || !d.enabled() || !had || had.starts !== d.client.starts() || had.root !== p.path || !d.client.running()) return []
      try {
        return await d.client.request<{ path: string; groups: number[] }[]>('groups', { key: p.id, paths: paths.slice(0, 200) }, 5_000)
      } catch {
        return []
      }
    },
    status: async (projectId) => {
      if (!d.enabled()) return off
      try {
        return await onOpen<MapStatus>(projectId, 'status', {})
      } catch (e) {
        return { ...EMPTY_MAP_STATUS, state: 'failed', error: words(e) }
      }
    },
    changed: (projectId) => {
      // Only a map that is already open follows changes: a project nobody asked about is left alone.
      if (!opened.has(projectId) || !d.enabled() || timers.has(projectId)) return
      const t = setTimeout(() => {
        timers.delete(projectId)
        asked.set(projectId, now())
        void onOpen(projectId, 'sync', {}, { sync: false }).catch(() => undefined)
      }, 3000)
      ;(t as { unref?: () => void }).unref?.()
      timers.set(projectId, t)
    },
    syncNow: async (projectId, o = {}) => {
      try {
        asked.set(projectId, now())
        // Waiting: as long as a first read of a big project can take (it answers when it is done).
        await onOpen(projectId, 'sync', o.wait ? { wait: true } : {}, { sync: false, ...(o.wait ? { timeoutMs: 30 * 60_000 } : {}) })
      } catch {
        // the status says why
      }
    },
    peek: async (projectId, ask, timeoutMs = 60_000) => {
      if (!d.enabled()) throw new Error('off')
      const p = d.project(projectId)
      if (!p) throw new Error('no such project')
      return d.client.request<PeekResult>('peek', { ...ask, key: p.id, name: p.name ?? p.id, root: p.path, dbFile: dbFileOf(p.id) }, timeoutMs)
    },
    dbFileOf,
    stop: () => {
      for (const t of timers.values()) clearTimeout(t)
      timers.clear()
      stopListening()
      d.client.stop()
    }
  }
}

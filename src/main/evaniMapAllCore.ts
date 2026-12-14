// Evani.Map across every project (docs/evani-map.md, "Every project"; src/shared/evaniMapAll.ts): the app's side of
// EVANI AI's all-projects map. The tab asks for the list and gets it at once (projects not looked at yet say so); the
// projects' saved maps are then looked at one at a time in the map's own process (the desk's peek: no project is read
// afresh, nothing is synced, no map is kept open) and each project's summary is sent on its own as it arrives. Only
// those summaries are kept here (a few kB a project), never a project's detail: a group's files and an answer are asked
// for when wanted, from that one project's saved map.
// "Update now" is the one way a project is read again: queued, one project at a time, through the desk's normal sync
// (the map process runs below normal priority and rests between slices).
// Electron-free (src/main/evaniMap.ts gives it the app's projects, the desk and the window); tests/evaniMapAll.test.mjs.

import type { MapAnswer, MapClusterDetail, MapQuery } from '../shared/evaniMap'
import { emptyProjectSummary, MAP_ALL_MAX_PROJECTS, projectsForAllMap, type MapAllState, type MapProjectSummary } from '../shared/evaniMapAll'
import type { PeekAsk } from './evaniMapDeskCore'
import type { PeekResult } from './evaniMapPeekCore'

export interface AllMapDeps {
  /** Every project Evani.App knows about (EVANI AI's own workspace is left out here). */
  projects: () => readonly { id: string; name: string; path: string }[]
  enabled: () => boolean
  peek: (projectId: string, ask: PeekAsk, timeoutMs?: number) => Promise<PeekResult>
  /** Read the project again and resolve when that read is over (the desk's sync). */
  syncWait: (projectId: string) => Promise<void>
  /** One project's summary, as it arrives (to the window). */
  send: (summary: MapProjectSummary) => void
  /** Every project has been looked at. */
  done?: () => void
  /** Rest between two projects, so the map process answers others in between. */
  restMs?: number
  /** One question across every project stops after this long (the projects not asked yet are left out). */
  askBudgetMs?: number
}

export interface AllAnswer {
  projectId: string
  name: string
  answer: MapAnswer
}

export interface AllMap {
  /** The list at once; looking at each project's map starts (or goes on) in the background. */
  state(): MapAllState
  /** Read one project again, or every project (null), queued one at a time. */
  sync(projectId: string | null): MapAllState
  /** A project's map was read again (the map process said "synced"): its summary is looked at again. */
  synced(projectId: string): void
  cluster(projectId: string, cluster: number): Promise<MapClusterDetail | null>
  /** One question, of one project or of every read project; the answers that found something, each with its project. */
  ask(query: MapQuery, projectId?: string): Promise<AllAnswer[]>
  /** What is kept now (the load test's bound). */
  kept(): number
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const words = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 160)
const isSummary = (r: PeekResult): r is MapProjectSummary => !!r && typeof r === 'object' && 'projectId' in r && 'groups' in r

export function createAllMap(d: AllMapDeps): AllMap {
  const restMs = d.restMs ?? 40
  const cache = new Map<string, MapProjectSummary>()
  let running: Promise<void> | null = null
  let again = false
  let scheduled = false
  const queue: string[] = []
  let syncing: string | null = null

  const listed = () => projectsForAllMap(d.projects()).slice(0, MAP_ALL_MAX_PROJECTS)
  /** Every listed project's summary, the kept one or "loading"; names as the registry has them now. */
  function current(): MapProjectSummary[] {
    const list = listed()
    const ids = new Set(list.map((p) => p.id))
    for (const id of [...cache.keys()]) if (!ids.has(id)) cache.delete(id) // a project removed from Evani.App
    return list.map((p) => {
      const had = cache.get(p.id)
      if (!d.enabled()) return emptyProjectSummary(p.id, p.name, 'off')
      if (!had) return emptyProjectSummary(p.id, p.name, 'loading')
      const named = had.name === p.name ? had : { ...had, name: p.name }
      return syncing === p.id || queue.includes(p.id) ? { ...named, state: 'reading' as const } : named
    })
  }

  async function lookAt(p: { id: string; name: string }): Promise<void> {
    const had = cache.get(p.id)
    let next: MapProjectSummary
    try {
      const r = await d.peek(p.id, { what: 'summary', ...(had && had.state === 'ready' ? { known: { rev: had.rev, updatedAt: had.updatedAt } } : {}) })
      if (r && typeof r === 'object' && 'unchanged' in r && had) next = had
      else if (isSummary(r)) next = r
      else next = emptyProjectSummary(p.id, p.name, 'failed', 'no answer')
    } catch (e) {
      const why = words(e)
      next = emptyProjectSummary(p.id, p.name, why === 'off' ? 'off' : 'failed', why === 'off' ? undefined : why)
    }
    next = { ...next, name: p.name }
    cache.set(p.id, next)
    d.send(syncing === p.id || queue.includes(p.id) ? { ...next, state: 'reading' } : next)
  }

  function load(): void {
    if (!d.enabled()) return
    if (running) {
      again = true
      return
    }
    running = (async () => {
      for (const p of listed()) {
        await lookAt(p)
        if (restMs) await sleep(restMs)
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        running = null
        if (again) {
          again = false
          load()
        } else d.done?.()
      })
  }

  async function drain(): Promise<void> {
    if (syncing) return
    while (queue.length) {
      const id = queue.shift() as string
      const p = listed().find((x) => x.id === id)
      if (!p) continue
      syncing = id
      const had = cache.get(id) ?? emptyProjectSummary(id, p.name, 'loading')
      d.send({ ...had, name: p.name, state: 'reading' })
      try {
        await d.syncWait(id)
      } catch {
        // its summary says how it ended
      }
      syncing = null
      await lookAt(p)
    }
    syncing = null
  }

  // The look starts on the next turn, after the list has gone back: starting the map process never holds up the answer.
  function soon(): void {
    if (scheduled || !d.enabled()) return
    scheduled = true
    const t = setTimeout(() => {
      scheduled = false
      load()
    }, 0)
    ;(t as { unref?: () => void }).unref?.()
  }

  return {
    state: () => {
      const projects = current()
      soon()
      return { projects, loading: !!running || scheduled }
    },
    sync: (projectId) => {
      if (d.enabled()) {
        // A project whose folder is gone has nothing to read; one already waiting keeps its place.
        const ids = projectId === null ? listed().map((p) => p.id) : listed().some((p) => p.id === projectId) ? [projectId] : []
        for (const id of ids) if (cache.get(id)?.state !== 'missing' && id !== syncing && !queue.includes(id)) queue.push(id)
        void drain()
      }
      return { projects: current(), loading: !!running || scheduled }
    },
    synced: (projectId) => {
      // Only once the all-projects map has been looked at, and not while its own queue is reading it (that looks after).
      if (!cache.has(projectId) || syncing === projectId) return
      const p = listed().find((x) => x.id === projectId)
      if (p) void lookAt(p)
    },
    cluster: async (projectId, cluster) => {
      try {
        const r = await d.peek(projectId, { what: 'cluster', cluster })
        return r && typeof r === 'object' && 'files' in r ? (r as MapClusterDetail) : null
      } catch {
        return null
      }
    },
    ask: async (query, projectId) => {
      const all = listed()
      const which = projectId ? all.filter((p) => p.id === projectId) : all.filter((p) => cache.get(p.id)?.state === 'ready')
      const out: AllAnswer[] = []
      const until = Date.now() + (d.askBudgetMs ?? 20_000)
      for (const p of which) {
        if (!projectId && Date.now() > until) break
        let answer: MapAnswer
        try {
          answer = (await d.peek(p.id, { what: 'ask', query })) as MapAnswer
        } catch (e) {
          answer = { ok: false, reason: 'failed', text: `Evani.Map could not answer (${words(e)}).` }
        }
        // Across every project, only the ones that found something (or need a pick) are given.
        if (projectId || answer?.ok || answer?.reason === 'ambiguous') out.push({ projectId: p.id, name: p.name, answer })
      }
      return out
    },
    kept: () => cache.size
  }
}

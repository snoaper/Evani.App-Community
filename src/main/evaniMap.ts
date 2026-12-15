// Evani.Map in the app (docs/evani-map.md, "How it fits Evani.App"): the one desk (evaniMapDeskCore.ts) with the app's
// own folders and settings behind it, and the window's calls (the Evani.Map tab; the notes beside Disk Clean Up's list).
// Nothing is started here: the map process starts when something first asks (a helper's evani_map call or start-up
// summary, the Evani.Map tab, a project's Disk Clean Up tab), never while the app starts.
// Where the maps are kept is worked out when asked: Settings (evaniMap.dir), else EVANI_MAP_DIR, else the app's own
// data folder; never inside a project folder. The process is ended by its PID when the app closes.

import { app, type WebContents } from 'electron'
import { onServiceQuit } from './serviceShutdown'
import path from 'node:path'
import { EMPTY_MAP_STATUS, evaniMapSettingsOf, MAP_QUERY_KINDS, type MapQuery, type MapUpdate } from '../shared/evaniMap'
import { diskScanOf } from './diskClean'
import { installReferenceCheck } from './diskReferencesCore'
import { createAllMap, type AllMap } from './evaniMapAllCore'
import { createMapClient } from './evaniMapClientCore'
import { createMapDesk, type MapDesk } from './evaniMapDeskCore'
import { createMapDiskNotes } from './evaniMapDiskCore'
import { setMapReadSink } from './evaniMapReads'
import { createReadSlots, pathsReadBy, type MapReadItem } from './evaniMapReadsCore'
import { getActivity, onHookEvent } from './activity'
import { setEvaniMapDesk } from './evaniMapTool'
import { onWatchedFilesChanged } from './files'
import { getState } from './store'

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

let desk: MapDesk | null = null
let ui: WebContents | null = null
export function setEvaniMapUi(webContents: WebContents): void {
  ui = webContents
}
const send = (projectId: string, update: MapUpdate): void => {
  if (ui && !ui.isDestroyed()) ui.send('evaniMap:update', projectId, update)
}

/** The folder every project's map is kept in, resolved now. */
export function evaniMapDir(): string {
  return evaniMapSettingsOf(getState().settings).dir || process.env.EVANI_MAP_DIR || path.join(app.getPath('userData'), 'evani-map')
}

// The notes beside Disk Clean Up's list: asked for by the project's Disk tab, never written into the list
// (evaniMapDiskCore.ts). Advice only.
const diskNotes = createMapDiskNotes({ scanOf: (projectId) => diskScanOf(projectId), notes: (projectId, items) => evaniMapDesk().notes(projectId, items) })

/** The desk, made on first use (making it starts no process). */
export function evaniMapDesk(): MapDesk {
  desk ??= createMapDesk({
    client: createMapClient(),
    mapDir: evaniMapDir,
    project: (id) => getState().projects.find((p) => p.id === id),
    enabled: () => evaniMapSettingsOf(getState().settings).enabled,
    // What the map process says between answers: the tab counts up while a project is read, and reads again after.
    onEvent: (projectId, e) => {
      if (e.event === 'progress') send(projectId, { event: 'progress', done: Number(e.done) || 0, total: Number(e.total) || 0 })
      else if (e.event === 'synced') {
        if (e.changed) diskNotes.forget(projectId)
        send(projectId, { event: 'synced', changed: e.changed === true })
        allMap?.synced(projectId)
      } else if (e.event === 'failed') send(projectId, { event: 'failed', error: String(e.error ?? '').slice(0, 200) })
    }
  })
  return desk
}

// ---- Every project (EVANI AI's map tab: src/shared/evaniMapAll.ts, evaniMapAllCore.ts) ----
// Made on first use. Each project's saved map is looked at in the map process, one at a time, and its small summary
// sent to the window as it arrives; nothing here holds a project's detail.
let allMap: AllMap | null = null
function allProjectsMap(): AllMap {
  allMap ??= createAllMap({
    projects: () => getState().projects,
    enabled: () => evaniMapSettingsOf(getState().settings).enabled,
    peek: (projectId, ask, timeoutMs) => evaniMapDesk().peek(projectId, ask, timeoutMs),
    syncWait: (projectId) => evaniMapDesk().syncNow(projectId, { wait: true }),
    send: (summary) => {
      if (ui && !ui.isDestroyed()) ui.send('evaniMap:allProject', summary)
    },
    done: () => {
      if (ui && !ui.isDestroyed()) ui.send('evaniMap:allDone')
    }
  })
  return allMap
}
const queryOf = (query: MapQuery): MapQuery | null => {
  const kind = String(query?.query ?? '') as MapQuery['query']
  if (!MAP_QUERY_KINDS.includes(kind)) return null
  return {
    query: kind,
    ...(typeof query.target === 'string' ? { target: query.target.slice(0, 400) } : {}),
    ...(typeof query.to === 'string' ? { to: query.to.slice(0, 400) } : {}),
    ...(typeof query.limit === 'number' ? { limit: Math.max(1, Math.min(200, Math.round(query.limit))) } : {})
  }
}

// ---- The "AI reading" sparks (EvaniMapPanel.tsx) ----
// Only for a project whose tab has the switch on and is in view: the tab says so (evaniMap:readsWatch), and says it
// again every minute while it stays on; a watch not renewed for three minutes lapses (a reloaded window, a closed tab).
const WATCH_MS = 3 * 60_000
const watching = new Map<string, number>() // project id -> when the watch lapses
const slots = new Map<string, ReturnType<typeof createReadSlots>>()
function slotsFor(projectId: string): ReturnType<typeof createReadSlots> {
  let s = slots.get(projectId)
  if (!s) {
    s = createReadSlots({
      // The map already open for the tab answers; nothing is started or read again for it.
      lookup: (paths) => (watched(projectId) ? evaniMapDesk().groupsOf(projectId, paths) : Promise.resolve([])),
      send: (items: MapReadItem[]) => {
        if (ui && !ui.isDestroyed() && watched(projectId)) ui.send('evaniMap:reads', projectId, items)
      }
    })
    slots.set(projectId, s)
  }
  return s
}
function watched(projectId: string): boolean {
  const until = watching.get(projectId)
  if (until === undefined) return false
  if (until < Date.now()) {
    watching.delete(projectId)
    slots.delete(projectId)
    return false
  }
  return true
}
const helperName = (projectId: string, helperId: string): string => {
  if (helperId === 'orchestrator') return 'Main chat'
  const run = getActivity(projectId).runs.find((r) => r.id === helperId)
  return (run?.task || run?.worker || 'A helper').slice(0, 80)
}
function noteRead(project: { id: string; path: string }, helperId: string, step: { tool_name?: unknown; tool_input?: unknown; cwd?: unknown }): void {
  if (!watched(project.id)) return
  const paths = pathsReadBy(step, project.path)
  if (paths.length) slotsFor(project.id).add(paths, { id: helperId, name: helperName(project.id, helperId) })
}

/**
 * Once, when the app is up: the tool's desk, the window's calls, the file-change listener and the quit handler.
 * Starts nothing.
 */
export function registerEvaniMap(handle: Handle): void {
  installReferenceCheck(async (id, root, items) => {
    const state = getState()
    const p = state.projects.find(p => p.id === id)
    if (!p?.path || path.resolve(p.path) !== path.resolve(root) || !evaniMapSettingsOf(state.settings).enabled) return null
    return evaniMapDesk().notes(id, items)
  })
  setEvaniMapDesk({ ask: (projectId, query, o) => evaniMapDesk().ask(projectId, query, o), startNote: (projectId, brief, o) => evaniMapDesk().startNote(projectId, brief, o) })

  // The Evani.Map tab (EvaniMapPanel.tsx). Every call is read-only but "Update now", which reads the project again.
  const known = (projectId: unknown): string | null => {
    const id = String(projectId ?? '')
    return getState().projects.some((p) => p.id === id) ? id : null
  }
  handle('evaniMap:status', (projectId: string) => {
    const id = known(projectId)
    return id ? evaniMapDesk().status(id) : { ...EMPTY_MAP_STATUS }
  })
  handle('evaniMap:view', (projectId: string) => {
    const id = known(projectId)
    return id ? evaniMapDesk().view(id) : null
  })
  handle('evaniMap:cluster', (projectId: string, cluster: number) => {
    const id = known(projectId)
    return id && Number.isFinite(Number(cluster)) ? evaniMapDesk().cluster(id, Number(cluster)) : null
  })
  handle('evaniMap:ask', (projectId: string, query: MapQuery) => {
    const id = known(projectId)
    const q = queryOf(query)
    if (!id || !q) return { ok: false, reason: 'bad-request', text: 'Evani.Map did not understand that question.' }
    return evaniMapDesk().ask(id, q)
  })
  handle('evaniMap:sync', async (projectId: string) => {
    const id = known(projectId)
    if (!id) return { ...EMPTY_MAP_STATUS }
    // Not awaited to its end: the tab counts up from the progress it hears, and reads again when it is done.
    void evaniMapDesk().syncNow(id)
    return evaniMapDesk().status(id)
  })
  // EVANI AI's map tab: every project's saved map, grouped by project (evaniMapAllCore.ts). The list comes at once;
  // each project's summary follows on evaniMap:allProject as it arrives. Read-only but "Update now" (queued).
  handle('evaniMap:all', () => allProjectsMap().state())
  handle('evaniMap:allSync', (projectId: string | null) => allProjectsMap().sync(projectId ? known(projectId) ?? '' : null))
  handle('evaniMap:allCluster', (projectId: string, cluster: number) => {
    const id = known(projectId)
    return id && Number.isFinite(Number(cluster)) ? allProjectsMap().cluster(id, Number(cluster)) : null
  })
  handle('evaniMap:allAsk', (query: MapQuery, projectId?: string) => {
    const q = queryOf(query)
    const id = projectId ? known(projectId) : undefined
    if (!q || id === null) return []
    return allProjectsMap().ask(q, id)
  })
  // The notes beside the project's Disk Clean Up list. Advice only: they never reach the list itself.
  handle('evaniMap:diskNotes', (projectId: string) => {
    const id = known(projectId)
    return id && evaniMapSettingsOf(getState().settings).enabled ? diskNotes.get(id) : null
  })

  // The AI-reading switch: on while the tab is in view, off when it is switched off or hidden. Read-only.
  handle('evaniMap:readsWatch', (projectId: string, on: boolean) => {
    const id = known(projectId)
    if (!id) return false
    if (on && evaniMapSettingsOf(getState().settings).enabled) watching.set(id, Date.now() + WATCH_MS)
    else {
      watching.delete(id)
      slots.delete(id)
    }
    return watching.has(id)
  })
  // Claude helpers' steps (their hooks); OpenAI helpers' come from their step guard (codexGuard.ts).
  setMapReadSink(noteRead)
  onHookEvent((project, event, _a, input) => {
    if (event === 'PreToolUse' && watching.size) noteRead(project, String(input?.agent_id || 'orchestrator'), input)
  })

  // The shown project's files changed (files.ts watches them already): an open map reads again soon.
  onWatchedFilesChanged((projectId) => desk?.changed(projectId))
  onServiceQuit('project map', () => {
    desk?.stop()
    desk = null
  })
}

// Evani.Map across every project (docs/evani-map.md, "Every project"): what EVANI AI's map tab shows. Opened from the
// top-level EVANI AI the map covers every project Evani.App knows about, open or not, as one map grouped by project
// (the owner's words: "One map, grouped by project"); opened inside one project it stays that project's map.
//
// It never reads a project afresh: each project's own saved map is read as it is, one project at a time in the map's
// own process (evaniMapProcess.ts 'peek'), and only a small summary of it comes to the app and the window: its biggest
// groups (MAP_ALL_GROUPS), their strongest links, a few most-connected things and questions. A group's files, and an
// answer, are asked for on demand, from that one project's map. Each summary keeps the project's id and name, so
// everything drawn or listed from it says which project it belongs to.
// Pure: no fs, no Electron. tests/evaniMapAll.test.mjs.

import { isAssistant } from './assistant'
import type { MapView, MapViewCluster } from './evaniMap'

// ---- Which map a tab shows ----

/** The map a tab shows: every project (EVANI AI, at the very top) or one project's own. */
export type MapScope = { kind: 'all' } | { kind: 'project'; projectId: string }

/** EVANI AI's tab covers every project; any other project's tab, that project alone. */
export function mapScopeFor(projectId: string): MapScope {
  return isAssistant(projectId) ? { kind: 'all' } : { kind: 'project', projectId: String(projectId ?? '') }
}

/** The projects an all-projects map covers: every project Evani.App knows about but EVANI AI's own workspace. */
export function projectsForAllMap<P extends { id: string }>(projects: readonly P[]): P[] {
  return projects.filter((p) => !isAssistant(p))
}

// ---- One project's summary ----

/** How much of each project's map travels: enough for the picture and lists, never the project's whole detail. */
export const MAP_ALL_GROUPS = 24
export const MAP_ALL_LINKS = 48
export const MAP_ALL_GODS = 5
export const MAP_ALL_QUESTIONS = 3
export const MAP_ALL_TOP_FILES = 3
/** At most this many projects are listed (the owner has about 25). */
export const MAP_ALL_MAX_PROJECTS = 200

/**
 * Where one project's map stands on the all-projects map:
 *   loading  its saved map is being looked at (it is added when it arrives)
 *   ready    read: its groups are on the map
 *   reading  being read right now ("Update now")
 *   none     never read: "Not read yet", with Update now
 *   missing  its folder is not there any more: "Folder not found"
 *   off      the map is switched off in Settings
 *   failed   its saved map could not be opened (the words say why)
 */
export type MapProjectState = 'loading' | 'ready' | 'reading' | 'none' | 'missing' | 'off' | 'failed'

export interface MapAllGroup extends MapViewCluster {
  /** The project it belongs to. */
  projectId: string
}

export interface MapProjectSummary {
  projectId: string
  /** The project's name, as on its tab. */
  name: string
  state: MapProjectState
  files: number
  nodes: number
  edges: number
  /** All its groups, not only the ones that travel. */
  clusters: number
  updatedAt: number
  rev: number
  /** Its biggest groups, each with its place in the project's own picture. */
  groups: MapAllGroup[]
  /** Links between those groups (group ids), strongest first. */
  links: { a: number; b: number; weight: number }[]
  gods: { key: string; path: string; name: string; referrers: number }[]
  questions: string[]
  error?: string
}

/** What the tab gets at once: every project, the ones not looked at yet as 'loading'. */
export interface MapAllState {
  projects: MapProjectSummary[]
  /** Still looking at some projects' maps: each is sent on its own as it arrives (evaniMap:allProject). */
  loading: boolean
}

export function emptyProjectSummary(projectId: string, name: string, state: MapProjectState, error?: string): MapProjectSummary {
  return { projectId, name, state, files: 0, nodes: 0, edges: 0, clusters: 0, updatedAt: 0, rev: 0, groups: [], links: [], gods: [], questions: [], ...(error ? { error: error.slice(0, 200) } : {}) }
}

/** One project's map cut down to what the all-projects map needs; every group carries the project's id. */
export function summaryOfView(projectId: string, name: string, view: MapView): MapProjectSummary {
  const s = view.status
  const state: MapProjectState = s.state === 'ready' ? 'ready' : s.state === 'reading' ? 'reading' : s.state === 'off' ? 'off' : s.state === 'failed' ? 'failed' : s.updatedAt ? 'ready' : 'none'
  const kept = [...view.clusters].sort((a, b) => b.rank - a.rank || b.size - a.size || a.id - b.id).slice(0, MAP_ALL_GROUPS)
  const ids = new Set(kept.map((c) => c.id))
  const groups: MapAllGroup[] = kept.map((c) => ({
    id: c.id,
    label: c.label,
    size: c.size,
    rank: c.rank,
    top: c.top.slice(0, MAP_ALL_TOP_FILES),
    x: c.x,
    y: c.y,
    ...(typeof c.r === 'number' ? { r: c.r } : {}),
    projectId
  }))
  return {
    projectId,
    name,
    state,
    files: s.files,
    nodes: s.nodes,
    edges: s.edges,
    clusters: s.clusters || view.clusters.length,
    updatedAt: s.updatedAt,
    rev: s.rev,
    groups,
    links: view.links.filter((l) => ids.has(l.a) && ids.has(l.b)).sort((a, b) => b.weight - a.weight).slice(0, MAP_ALL_LINKS),
    gods: view.gods.slice(0, MAP_ALL_GODS),
    questions: view.questions.slice(0, MAP_ALL_QUESTIONS),
    ...(s.error ? { error: s.error.slice(0, 200) } : {})
  }
}

/** The header's totals, added up across the projects that are read. */
export function allTotals(list: readonly MapProjectSummary[]): { projects: number; read: number; files: number; nodes: number; edges: number; clusters: number; updatedAt: number } {
  const t = { projects: list.length, read: 0, files: 0, nodes: 0, edges: 0, clusters: 0, updatedAt: 0 }
  for (const p of list) {
    if (p.state !== 'ready' && p.state !== 'reading') continue
    if (p.state === 'ready') t.read++
    t.files += p.files
    t.nodes += p.nodes
    t.edges += p.edges
    t.clusters += p.clusters
    t.updatedAt = Math.max(t.updatedAt, p.updatedAt)
  }
  return t
}

/** A project's line when it has nothing to draw. */
export function projectStateWords(p: Pick<MapProjectSummary, 'state' | 'error'>): string {
  switch (p.state) {
    case 'loading':
      return 'Opening…'
    case 'reading':
      return 'Reading…'
    case 'none':
      return 'Not read yet'
    case 'missing':
      return 'Folder not found'
    case 'off':
      return 'Switched off in Settings'
    case 'failed':
      return p.error ? `Could not open its map: ${p.error}` : 'Could not open its map'
    default:
      return ''
  }
}

// ---- Dots that say whose they are ----

/** A group's dot on the all-projects map: "<project id>:<group id>". */
export const projectDotId = (projectId: string, group: number): string => `${projectId}:${group}`
export function parseProjectDotId(id: string): { projectId: string; group: number } | null {
  const k = String(id ?? '').lastIndexOf(':')
  if (k <= 0) return null
  const group = Number(String(id).slice(k + 1))
  return Number.isInteger(group) ? { projectId: String(id).slice(0, k), group } : null
}

// ---- One map, grouped by project ----

export interface AllDot {
  id: string
  projectId: string
  group: MapAllGroup
  x: number
  y: number
  r: number
}
export interface AllRegion {
  projectId: string
  label: string
  /** Under the name when it has nothing to draw ("Not read yet", "Folder not found"). */
  note: string
  x0: number
  y0: number
  x1: number
  y1: number
}

const ALL_ASPECT = 2
const CELL_PAD = 0.08 // of a cell, each side
const CELL_HEAD = 0.2 // of a cell's height, kept for the project's name

/**
 * Every project in a cell of its own on a stage twice as wide as high (the order given: it never jumps as projects
 * arrive), its groups fitted into the cell the way its own map lays them out, scaled the same both ways.
 */
export function allProjectsLayout(list: readonly MapProjectSummary[]): { dots: AllDot[]; regions: AllRegion[] } {
  const n = list.length
  if (!n) return { dots: [], regions: [] }
  const cols = Math.max(1, Math.min(n, Math.ceil(Math.sqrt(n * ALL_ASPECT))))
  const rows = Math.ceil(n / cols)
  const cw = ALL_ASPECT / cols
  const ch = Math.max(cw / 1.6, 1 / rows)
  const dots: AllDot[] = []
  const regions: AllRegion[] = []
  list.forEach((p, i) => {
    const cx0 = -ALL_ASPECT / 2 + (i % cols) * cw
    const cy0 = -(rows * ch) / 2 + Math.floor(i / cols) * ch
    const region: AllRegion = { projectId: p.projectId, label: p.name, note: p.groups.length ? '' : projectStateWords(p), x0: cx0 + cw * 0.02, y0: cy0 + ch * 0.02, x1: cx0 + cw * 0.98, y1: cy0 + ch * 0.98 }
    regions.push(region)
    if (!p.groups.length) return
    let minX = Infinity
    let maxX = -Infinity
    let minY = Infinity
    let maxY = -Infinity
    const radius = (g: MapAllGroup): number => (typeof g.r === 'number' && g.r > 0 ? g.r : 0.03)
    for (const g of p.groups) {
      minX = Math.min(minX, g.x - radius(g))
      maxX = Math.max(maxX, g.x + radius(g))
      minY = Math.min(minY, g.y - radius(g))
      maxY = Math.max(maxY, g.y + radius(g))
    }
    const ix0 = cx0 + cw * CELL_PAD
    const iw = cw * (1 - 2 * CELL_PAD)
    const iy0 = cy0 + ch * CELL_HEAD
    const ih = ch * (1 - CELL_HEAD - CELL_PAD)
    const s = Math.min(iw / Math.max(maxX - minX, 1e-6), ih / Math.max(maxY - minY, 1e-6))
    const ox = ix0 + iw / 2 - ((minX + maxX) / 2) * s
    const oy = iy0 + ih / 2 - ((minY + maxY) / 2) * s
    for (const g of p.groups) dots.push({ id: projectDotId(p.projectId, g.id), projectId: p.projectId, group: g, x: ox + g.x * s, y: oy + g.y * s, r: radius(g) * s })
  })
  return { dots, regions }
}

/** The order projects sit in: the registry's own (so nothing moves as their maps arrive). */
export function orderedSummaries(order: readonly string[], byId: ReadonlyMap<string, MapProjectSummary>): MapProjectSummary[] {
  const out: MapProjectSummary[] = []
  for (const id of order) {
    const s = byId.get(id)
    if (s) out.push(s)
  }
  return out
}

// Evani.Map: which files matter and which belong together (docs/evani-map.md). Run once after a sync that changed
// something, never per file.
//
//   rank      PageRank over the file graph, with Aider's repo-map weights (an approach, no code of theirs): a link from
//             the file that uses a thing to the file that has it, heavier for a long descriptive name, lighter for a
//             private one. The whole project's rank comes from graphology-metrics; the variant ranked around the files
//             in hand (`pagerankOf` with a start vector) is ours, because the library has no such option, and a test
//             holds the two equal when the start vector is even.
//   clusters  Louvain (graphology-communities-louvain) over the same links without their direction, with a fixed seed
//             so the same project gives the same groups; files nothing links to are grouped by their top folder.
//   summary   the top files with their main symbols, as many as fit a token budget, found by binary search.
// Electron-free; tests/evaniMapRank.test.mjs.

import { DirectedGraph, UndirectedGraph } from 'graphology'
import pagerank from 'graphology-metrics/centrality/pagerank.js'
import louvain from 'graphology-communities-louvain'
import type { MapEdgeKind } from '../shared/evaniMap'
import { nameWeight } from './evaniMapResolveCore'
import { dirOf, stemOf } from './evaniMapScanCore'
import type { MapStore } from './evaniMapStoreCore'

/** What one edge adds to the link between its two files. */
export function edgeWeight(kind: MapEdgeKind, spec: string, n: number): number {
  if (kind === 'imports' || kind === 'reexports') return 1
  if (kind === 'links') return 0.5
  if (kind === 'mentions') return 0.2
  return Math.sqrt(Math.max(1, n)) * nameWeight(spec)
}

export interface FileLinks {
  ids: number[] // file ids, by path
  paths: string[]
  at: Map<number, number> // file id -> its place in ids
  src: number[] // places, not ids
  dst: number[]
  w: number[]
}

/** The file graph: one weighted link for each pair of files with resolved edges between them. */
export function loadLinks(store: MapStore): FileLinks {
  const files = store.stmt('SELECT id, path FROM files ORDER BY path').all() as unknown as { id: number; path: string }[]
  const at = new Map<number, number>()
  files.forEach((f, i) => at.set(f.id, i))
  const n = files.length
  const pair = new Map<number, number>()
  for (const e of store.stmt('SELECT src_file, dst_file, kind, spec, n FROM edges WHERE dst_file IS NOT NULL AND dst_file != src_file').iterate() as unknown as Iterable<{ src_file: number; dst_file: number; kind: MapEdgeKind; spec: string; n: number }>) {
    const a = at.get(e.src_file)
    const b = at.get(e.dst_file)
    if (a === undefined || b === undefined) continue
    const k = a * n + b
    pair.set(k, (pair.get(k) ?? 0) + edgeWeight(e.kind, e.spec, e.n))
  }
  const src: number[] = []
  const dst: number[] = []
  const w: number[] = []
  for (const k of [...pair.keys()].sort((x, y) => x - y)) {
    src.push(Math.floor(k / n))
    dst.push(k % n)
    w.push(pair.get(k) as number)
  }
  return { ids: files.map((f) => f.id), paths: files.map((f) => f.path), at, src, dst, w }
}

/**
 * PageRank by power iteration over `n` things and weighted links between them. `personal`: where a random walk starts
 * again (a weight per thing, any scale); none: everywhere alike. A thing with no way out hands its rank back the same way.
 */
export function pagerankOf(n: number, src: ArrayLike<number>, dst: ArrayLike<number>, w: ArrayLike<number>, personal?: ArrayLike<number> | null, o: { alpha?: number; maxIterations?: number; tolerance?: number } = {}): Float64Array {
  const alpha = o.alpha ?? 0.85
  const maxIterations = o.maxIterations ?? 100
  const tolerance = o.tolerance ?? 1e-6
  if (!n) return new Float64Array(0)
  const v = new Float64Array(n)
  let sum = 0
  if (personal) for (let i = 0; i < n; i++) sum += Math.max(0, personal[i] ?? 0)
  for (let i = 0; i < n; i++) v[i] = sum > 0 ? Math.max(0, personal?.[i] ?? 0) / sum : 1 / n
  const out = new Float64Array(n)
  for (let j = 0; j < src.length; j++) out[src[j]] += w[j]
  let x = Float64Array.from(v)
  for (let it = 0; it < maxIterations; it++) {
    const last = x
    x = new Float64Array(n)
    let dangle = 0
    for (let i = 0; i < n; i++) if (out[i] === 0) dangle += last[i]
    for (let j = 0; j < src.length; j++) x[dst[j]] += (alpha * last[src[j]] * w[j]) / out[src[j]]
    let error = 0
    for (let i = 0; i < n; i++) {
      x[i] += (alpha * dangle + (1 - alpha)) * v[i]
      error += Math.abs(x[i] - last[i])
    }
    if (error < n * tolerance) break
  }
  return x
}

/** The whole project's rank from the library; our own iteration if it does not settle. */
export function projectRank(l: FileLinks): Float64Array {
  const n = l.ids.length
  try {
    const g = new DirectedGraph()
    for (let i = 0; i < n; i++) g.addNode(i)
    for (let j = 0; j < l.src.length; j++) g.addDirectedEdge(l.src[j], l.dst[j], { weight: l.w[j] })
    const r = pagerank(g, { getEdgeWeight: 'weight' })
    const x = new Float64Array(n)
    for (let i = 0; i < n; i++) x[i] = r[i] ?? 0
    return x
  } catch {
    return pagerankOf(n, l.src, l.dst, l.w)
  }
}

function seeded(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export interface ClusterOf {
  key: string // its highest-ranked file
  label: string
  members: number[] // places in FileLinks.ids, highest rank first
  rank: number
}

/** Smaller groups than this are folded into their folder's group: a map of two-file islands tells nobody anything. */
const MIN_CLUSTER = 4

const topFolder = (p: string): string => (p.includes('/') ? p.slice(0, p.indexOf('/')) : '')

// The deepest folder that holds at least half of the group.
function sharedFolder(paths: readonly string[]): string {
  const count = new Map<string, number>()
  for (const p of paths) {
    const segs = p.split('/')
    for (let i = 1; i < segs.length; i++) {
      const d = segs.slice(0, i).join('/')
      count.set(d, (count.get(d) ?? 0) + 1)
    }
  }
  let best = ''
  for (const [d, c] of count) if (c * 2 >= paths.length && (d.length > best.length || (d.length === best.length && d < best))) best = d
  return best
}

export function clustersOf(l: FileLinks, rank: Float64Array): ClusterOf[] {
  const n = l.ids.length
  const group = new Int32Array(n).fill(-1)
  const linked = new Uint8Array(n)
  const und = new Map<number, number>()
  for (let j = 0; j < l.src.length; j++) {
    const a = Math.min(l.src[j], l.dst[j])
    const b = Math.max(l.src[j], l.dst[j])
    linked[a] = linked[b] = 1
    und.set(a * n + b, (und.get(a * n + b) ?? 0) + l.w[j])
  }
  let groups = 0
  if (und.size) {
    const g = new UndirectedGraph()
    for (let i = 0; i < n; i++) if (linked[i]) g.addNode(i)
    for (const [k, weight] of und) g.addUndirectedEdge(Math.floor(k / n), k % n, { weight })
    try {
      const found = louvain(g, { getEdgeWeight: 'weight', rng: seeded(20261127), resolution: 1 })
      const sizes = new Map<number, number>()
      for (const c of Object.values(found)) sizes.set(c, (sizes.get(c) ?? 0) + 1)
      const renumber = new Map<number, number>()
      for (let i = 0; i < n; i++) {
        const c = linked[i] ? found[i] : undefined
        if (c === undefined || (sizes.get(c) ?? 0) < MIN_CLUSTER) continue
        if (!renumber.has(c)) renumber.set(c, groups++)
        group[i] = renumber.get(c) as number
      }
    } catch {
      // no groups from links: the folders below
    }
  }
  const linkGroups = groups
  const folder = new Map<string, number>()
  for (let i = 0; i < n; i++) {
    if (group[i] >= 0) continue
    const top = topFolder(l.paths[i])
    if (!folder.has(top)) folder.set(top, groups++)
    group[i] = folder.get(top) as number
  }
  const members: number[][] = Array.from({ length: groups }, () => [])
  for (let i = 0; i < n; i++) members[group[i]].push(i)
  const folderOf = new Map<number, string>([...folder].map(([top, g]) => [g, top]))
  const out: ClusterOf[] = []
  for (let g = 0; g < groups; g++) {
    const m = members[g].sort((a, b) => rank[b] - rank[a] || (l.paths[a] < l.paths[b] ? -1 : 1))
    if (!m.length) continue
    const top = l.paths[m[0]]
    // Named after the folder most of it shares (its top file's folder when no folder holds half) and its top file.
    const where = g < linkGroups ? sharedFolder(m.map((i) => l.paths[i])) || dirOf(top) : (folderOf.get(g) ?? '')
    const label = g < linkGroups ? `${where || 'project folder'} · ${stemOf(top)}` : `${where || 'project folder'} · other files`
    let sum = 0
    for (const i of m) sum += rank[i]
    out.push({ key: g < linkGroups ? top : `folder:${where}`, label, members: m, rank: sum })
  }
  return out.sort((a, b) => b.rank - a.rank || (a.key < b.key ? -1 : 1))
}

/** Step 7 of a sync: every file's rank and cluster, and the clusters themselves, written in one go. */
export function rankAndCluster(store: MapStore): { files: number; clusters: number; links: number } {
  const l = loadLinks(store)
  const rank = projectRank(l)
  const clusters = clustersOf(l, rank)
  store.tx(() => {
    store.stmt('DELETE FROM clusters').run()
    const setFile = store.stmt('UPDATE files SET rank = ?, cluster = ? WHERE id = ?')
    const addCluster = store.stmt('INSERT INTO clusters(id, key, label, size, rank) VALUES (?, ?, ?, ?, ?)')
    clusters.forEach((c, i) => {
      addCluster.run(i + 1, c.key, c.label, c.members.length, c.rank)
      for (const m of c.members) setFile.run(rank[m], i + 1, l.ids[m])
    })
  })
  return { files: l.ids.length, clusters: clusters.length, links: l.src.length }
}

// ---- The summary under a token budget ----

export interface SummaryFile {
  path: string
  symbols: string[]
}
export const tokensOf = (text: string): number => Math.ceil(text.length / 4)

function render(files: readonly SummaryFile[], tags: number, head: string): { text: string; files: number } {
  const lines: string[] = head ? [head] : []
  let left = tags
  let shown = 0
  for (const f of files) {
    if (left <= 0) break
    left-- // the file itself is one tag
    const syms = f.symbols.slice(0, left)
    left -= syms.length
    lines.push(syms.length ? `${f.path}: ${syms.join(', ')}` : f.path)
    shown++
  }
  return { text: lines.join('\n'), files: shown }
}

/**
 * The ranked files with their symbols, as many as fit `budget` tokens. A tag is a file or one of its symbols; the
 * number of tags that fits is found by binary search, as Aider's repo map does.
 */
export function summaryUnderBudget(files: readonly SummaryFile[], budget: number, head = ''): { text: string; files: number; tokens: number; tags: number } {
  const total = files.reduce((n, f) => n + 1 + f.symbols.length, 0)
  let lo = 0
  let hi = total
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (tokensOf(render(files, mid, head).text) <= budget) lo = mid
    else hi = mid - 1
  }
  const r = render(files, lo, head)
  return { text: r.text, files: r.files, tokens: tokensOf(r.text), tags: lo }
}

/** A file's main symbols for the summary: what other files use most, then what it exports, in order. */
export function topSymbols(store: MapStore, file: number, limit = 6): string[] {
  const rows = store
    .stmt(
      "SELECT n.name, n.kind, (SELECT COUNT(*) FROM edges e WHERE e.dst = n.id) AS used FROM nodes n WHERE n.file = ? AND n.kind NOT IN ('file', 'method') ORDER BY (n.kind = 'heading'), used DESC, n.exported DESC, n.line LIMIT ?"
    )
    .all(file, limit) as unknown as { name: string; kind: string; used: number }[]
  return rows.map((r) => r.name)
}

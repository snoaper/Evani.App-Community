// Evani.Map: the questions (docs/evani-map.md, "For helpers" and "For the owner"). One call, one answer, read-only:
//
//   references  what references a file or a symbol: the files, how (imports, uses, links, names it) and how sure
//   neighbours  what it uses and what uses it
//   path        how two things connect: along what one uses first, then either way
//   cluster     the group of files a thing belongs to; with no target, every group
//   explain     one thing in full (what it is, who references it, what it uses, its group, its Disk Clean Up note)
//   report      the most connected things, questions worth asking, imports that point at nothing
//   summary     the most important files and their main symbols under a token budget, ranked around the files in hand
//   status
// A target is a path, a path's ending, a symbol name, path#name or pkg:name. One that matches several things is refused
// with the candidates to pick from; nothing is ever guessed. `view` and `clusterDetail` are the tab's picture: collapsed
// clusters first, one opened on a click, with places worked out here (src/shared/evaniMapLayout.ts, no layout package).
// It only reads the store. Electron-free; tests/evaniMapQuery.test.mjs.

import {
  MAP_SUMMARY_TOKENS, statusText,
  type MapAnswer, type MapClusterDetail, type MapClusterView, type MapConfidence, type MapEdgeKind, type MapEdgeView, type MapNodeKind, type MapNodeRef, type MapQuery, type MapReferrer,
  type MapStatus, type MapView, type MapViewCluster, type MapViewFile
} from '../shared/evaniMap'
import { calmLayout, nameLetters } from '../shared/evaniMapLayout'
import { cleanupNotes } from './evaniMapCleanupCore'
import { loadLinks, pagerankOf, summaryUnderBudget, topSymbols, type FileLinks } from './evaniMapRankCore'
import { baseOf } from './evaniMapScanCore'
import type { EdgeRow, FileRow, MapStore, NodeRow } from './evaniMapStoreCore'

export interface MapQueries {
  ask(q: MapQuery): MapAnswer
  view(): MapView
  clusterDetail(id: number, limit?: number): MapClusterDetail | null
  /** The group each read path belongs to (a folder: the groups with most of its files), for the tab's AI-reading sparks. */
  groupsOf(paths: readonly string[]): { path: string; groups: number[] }[]
}

const KIND_ORDER: MapEdgeKind[] = ['imports', 'reexports', 'references', 'links', 'mentions']
const stronger = (a: MapConfidence, b: MapConfidence): MapConfidence => (a === 'extracted' || b === 'extracted' ? 'extracted' : a === 'inferred' || b === 'inferred' ? 'inferred' : 'unresolved')
const likeEscape = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`)
const clamp = (n: unknown, lo: number, hi: number, dflt: number): number => (typeof n === 'number' && Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.floor(n))) : dflt)

interface Found {
  ref: MapNodeRef
  node: NodeRow
  file: FileRow | null
}

export function createQueries(store: MapStore, o: { status: () => MapStatus; root: string; now?: () => number }): MapQueries {
  const all = <T>(sql: string, ...args: (string | number | null)[]): T[] => store.stmt(sql).all(...args) as unknown as T[]
  const one = <T>(sql: string, ...args: (string | number | null)[]): T | undefined => store.stmt(sql).get(...args) as unknown as T | undefined
  const count = (sql: string, ...args: (string | number | null)[]): number => Number(Object.values(one<Record<string, unknown>>(sql, ...args) ?? { c: 0 })[0] ?? 0)

  let cacheRev = -1
  let links: FileLinks | null = null
  let viewCache: MapView | null = null
  let clusterLinks: { a: number; b: number; weight: number }[] | null = null
  const paths = new Map<number, string>()
  function fresh(): void {
    const rev = o.status().rev
    if (rev === cacheRev) return
    cacheRev = rev
    links = null
    viewCache = null
    clusterLinks = null
    paths.clear()
  }
  const pathOf = (file: number): string => {
    let p = paths.get(file)
    if (p === undefined) paths.set(file, (p = store.fileById(file)?.path ?? ''))
    return p
  }

  // ---- What a thing is called ----
  const fileRef = (path: string): MapNodeRef => ({ key: path, kind: 'file', name: baseOf(path), path })
  function refOf(n: NodeRow): MapNodeRef {
    if (n.file === null) return { key: `pkg:${n.name}`, kind: 'package', name: n.name, path: '' }
    const path = pathOf(n.file)
    if (n.kind === 'file') return fileRef(path)
    const twins = count("SELECT COUNT(*) AS c FROM nodes WHERE file = ? AND name = ? AND kind != 'file'", n.file, n.name)
    return { key: twins > 1 ? `${path}#${n.name}@${n.line}` : `${path}#${n.name}`, kind: n.kind, name: n.name, path, line: n.line }
  }
  const foundNode = (n: NodeRow): Found => ({ ref: refOf(n), node: n, file: n.file === null ? null : (store.fileById(n.file) ?? null) })
  function foundFile(f: FileRow): Found | null {
    const n = one<NodeRow>("SELECT * FROM nodes WHERE file = ? AND kind = 'file'", f.id)
    return n ? { ref: fileRef(f.path), node: n, file: f } : null
  }
  const nodeRef = (id: number | null): MapNodeRef | null => {
    if (id === null) return null
    const n = store.node(id)
    return n ? refOf(n) : null
  }

  // ---- Finding the target: never a guess ----
  function filesFor(p: string): FileRow[] {
    const exact = store.fileByPath(p) ?? one<FileRow>('SELECT * FROM files WHERE path = ? COLLATE NOCASE', p)
    if (exact) return [exact]
    return all<FileRow>("SELECT * FROM files WHERE path LIKE ? ESCAPE '\\' ORDER BY rank DESC LIMIT 40", `%/${likeEscape(p)}`)
  }
  function candidates(raw: string): { found: Found[]; folder?: string } {
    let t = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '')
    const root = o.root.replace(/\\/g, '/').replace(/\/+$/, '')
    if (root && t.toLowerCase().startsWith(`${root.toLowerCase()}/`)) t = t.slice(root.length + 1)
    t = t.replace(/\/+$/, '')
    if (!t) return { found: [] }
    if (t.startsWith('pkg:')) {
      const n = one<NodeRow>("SELECT * FROM nodes WHERE kind = 'package' AND name = ?", t.slice(4))
      return { found: n ? [foundNode(n)] : [] }
    }
    const hash = t.indexOf('#')
    if (hash > 0) {
      const [name, line] = t.slice(hash + 1).split('@')
      const out: Found[] = []
      for (const f of filesFor(t.slice(0, hash))) {
        for (const n of all<NodeRow>("SELECT * FROM nodes WHERE file = ? AND name = ? AND kind != 'file' ORDER BY line", f.id, name)) if (!line || n.line === Number(line)) out.push(foundNode(n))
      }
      return { found: out }
    }
    const pathLike = t.includes('/') || /\.[A-Za-z0-9]{1,10}$/.test(t)
    if (pathLike) {
      const files = filesFor(t)
      if (files.length) return { found: files.map(foundFile).filter((f): f is Found => !!f) }
      if (count('SELECT COUNT(*) AS c FROM files WHERE path >= ? AND path < ?', `${t}/`, `${t}0`)) return { found: [], folder: t }
      return { found: [] }
    }
    // A bare word: a symbol of exactly that name; else a file called that or a symbol in other letter case; else a package.
    const exact = all<NodeRow>("SELECT * FROM nodes WHERE name = ? AND kind NOT IN ('file', 'package', 'heading') LIMIT 60", t)
    if (exact.length) return { found: exact.map(foundNode) }
    const symbols = all<NodeRow>("SELECT * FROM nodes WHERE name = ? COLLATE NOCASE AND kind NOT IN ('file', 'package', 'heading') LIMIT 60", t)
    const stems = all<FileRow>("SELECT * FROM files WHERE name LIKE ? ESCAPE '\\' ORDER BY rank DESC LIMIT 40", `${likeEscape(t)}.%`)
    const found = [...symbols.map(foundNode), ...stems.map(foundFile).filter((f): f is Found => !!f)]
    if (!found.length) {
      const pkg = one<NodeRow>("SELECT * FROM nodes WHERE kind = 'package' AND name = ?", t)
      if (pkg) return { found: [foundNode(pkg)] }
      if (count('SELECT COUNT(*) AS c FROM files WHERE path >= ? AND path < ?', `${t}/`, `${t}0`)) return { found: [], folder: t }
    }
    return { found }
  }
  function suggest(t: string): MapNodeRef[] {
    const word = likeEscape(t.replace(/^.*[/#]/, '')).slice(0, 60)
    if (word.length < 2) return []
    const files = all<FileRow>("SELECT * FROM files WHERE path LIKE ? ESCAPE '\\' ORDER BY rank DESC LIMIT 5", `%${word}%`).map((f) => fileRef(f.path))
    const nodes = all<NodeRow>("SELECT * FROM nodes WHERE name LIKE ? ESCAPE '\\' AND kind NOT IN ('file', 'heading') LIMIT 5", `%${word}%`).map(refOf)
    return [...files, ...nodes]
  }
  function target(raw: string | undefined, what = 'target'): { ok: true; found: Found } | { ok: false; answer: MapAnswer } {
    if (!raw || !raw.trim()) return { ok: false, answer: { ok: false, reason: 'bad-request', text: `Give a ${what}: a path, a symbol name or path#name.` } }
    const c = candidates(raw)
    if (c.found.length === 1) return { ok: true, found: c.found[0] }
    if (c.found.length > 1) {
      const rank = (f: Found): number => f.file?.rank ?? 0
      const list = c.found.sort((a, b) => rank(b) - rank(a) || (a.ref.key < b.ref.key ? -1 : 1))
      return {
        ok: false,
        answer: { ok: false, reason: 'ambiguous', text: `"${raw.trim()}" matches ${list.length}${list.length >= 40 ? ' or more' : ''} things. Nothing was guessed: call again with one of these as the ${what}.`, candidates: list.slice(0, 15).map((f) => f.ref) }
      }
    }
    if (c.folder !== undefined) {
      const top = all<FileRow>('SELECT * FROM files WHERE path >= ? AND path < ? ORDER BY rank DESC LIMIT 6', `${c.folder}/`, `${c.folder}0`)
      return { ok: false, answer: { ok: false, reason: 'not-found', text: `"${c.folder}" is a folder. Name a file in it; its highest-ranked files:`, suggestions: top.map((f) => fileRef(f.path)) } }
    }
    const near = suggest(raw.trim())
    return { ok: false, answer: { ok: false, reason: 'not-found', text: `The map has nothing called "${raw.trim()}".${near.length ? ' Close matches:' : ''}`, suggestions: near } }
  }

  // ---- Who references it ----
  function referrers(f: Found, limit: number): { list: MapReferrer[]; total: number; byConfidence: Record<MapConfidence, number> } {
    const isFile = f.node.kind === 'file'
    type Row = { src_file: number; kind: MapEdgeKind; conf: MapConfidence; line: number; n: number; spec: string }
    const rows: Row[] = isFile
      ? all<Row>("SELECT src_file, kind, conf, line, n, spec FROM edges WHERE dst_file = ? AND src_file != ? AND conf != 'unresolved'", f.node.file, f.node.file)
      : all<Row>("SELECT src_file, kind, conf, line, n, spec FROM edges WHERE dst = ? AND conf != 'unresolved'", f.node.id).filter((r) => r.src_file !== f.node.file)
    if (!isFile && f.node.file !== null) {
      // Files that import it by name, whether or not the map saw them call it (passed along, used as a value).
      for (const e of all<EdgeRow>("SELECT * FROM edges WHERE dst_file = ? AND kind IN ('imports', 'reexports') AND names LIKE ? ESCAPE '\\'", f.node.file, `%"${likeEscape(f.node.name)}%`)) {
        let names: string[] = []
        try {
          names = JSON.parse(e.names ?? '[]')
        } catch {
          // not a list: nothing by name
        }
        if (names.some((n) => n === f.node.name || n.startsWith(`${f.node.name}:`)) && e.src_file !== f.node.file) rows.push({ src_file: e.src_file, kind: e.kind, conf: 'extracted', line: e.line, n: 1, spec: e.spec })
      }
    }
    const by = new Map<number, MapReferrer & { rank: number }>()
    for (const r of rows) {
      let x = by.get(r.src_file)
      if (!x) by.set(r.src_file, (x = { path: pathOf(r.src_file), kinds: [], confidence: r.conf, line: r.line || undefined, count: 0, rank: 0 }))
      if (!x.kinds.includes(r.kind)) x.kinds.push(r.kind)
      x.confidence = stronger(x.confidence, r.conf)
      x.count += r.kind === 'references' ? Math.max(1, r.n) : 1
      if (r.line && (!x.line || r.line < x.line)) x.line = r.line
      if (isFile && r.kind === 'references' && r.spec && !(x.uses ??= []).includes(r.spec)) x.uses.push(r.spec)
    }
    const list = [...by.values()].filter((x) => x.path)
    for (const x of list) x.kinds.sort((a, b) => KIND_ORDER.indexOf(a) - KIND_ORDER.indexOf(b))
    list.sort((a, b) => (a.confidence === b.confidence ? 0 : a.confidence === 'extracted' ? -1 : 1) || KIND_ORDER.indexOf(a.kinds[0]) - KIND_ORDER.indexOf(b.kinds[0]) || b.count - a.count || (a.path < b.path ? -1 : 1))
    const byConfidence: Record<MapConfidence, number> = { extracted: 0, inferred: 0, unresolved: 0 }
    for (const x of list) byConfidence[x.confidence]++
    return { list: list.slice(0, limit).map(({ rank: _rank, ...r }) => r), total: list.length, byConfidence }
  }

  const viewOf = (e: EdgeRow, from?: MapNodeRef): MapEdgeView => ({ from: from ?? fileRef(pathOf(e.src_file)), to: nodeRef(e.dst), kind: e.kind, confidence: e.conf, spec: e.spec, ...(e.line ? { line: e.line } : {}) })
  function uses(f: Found, limit: number): { list: MapEdgeView[]; total: number } {
    if (f.node.file === null) return { list: [], total: 0 }
    const isFile = f.node.kind === 'file'
    const rows = all<EdgeRow>(
      `SELECT * FROM edges WHERE src_file = ? AND NOT (kind = 'mentions' AND conf = 'unresolved') AND (dst_file IS NULL OR dst_file != src_file)${isFile ? '' : ' AND line >= ? AND line <= ?'} ORDER BY line, id`,
      ...(isFile ? [f.node.file] : [f.node.file, f.node.line, Math.max(f.node.line, f.node.end)])
    )
    rows.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || a.line - b.line)
    return { list: rows.slice(0, limit).map((e) => viewOf(e, isFile ? undefined : f.ref)), total: rows.length }
  }
  function usedBy(f: Found, limit: number): { list: MapEdgeView[]; total: number } {
    const rows =
      f.node.kind === 'file'
        ? all<EdgeRow>("SELECT * FROM edges WHERE dst_file = ? AND src_file != ? AND conf != 'unresolved'", f.node.file, f.node.file)
        : all<EdgeRow>("SELECT * FROM edges WHERE dst = ? AND conf != 'unresolved'", f.node.id)
    rows.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || (pathOf(a.src_file) < pathOf(b.src_file) ? -1 : 1))
    return { list: rows.slice(0, limit).map((e) => viewOf(e)), total: rows.length }
  }

  // ---- How two files connect ----
  type Step = { other: number; kind: MapEdgeKind; conf: MapConfidence; forward: boolean }
  function stepsFrom(file: number, mode: 'forward' | 'both'): Step[] {
    const best = new Map<string, Step>()
    const take = (other: number, kind: MapEdgeKind, conf: MapConfidence, forward: boolean): void => {
      const k = `${other}:${forward}`
      const had = best.get(k)
      if (!had || KIND_ORDER.indexOf(kind) < KIND_ORDER.indexOf(had.kind)) best.set(k, { other, kind, conf, forward })
    }
    const skip = mode === 'forward' ? " AND kind != 'mentions'" : ''
    for (const e of all<{ other: number; kind: MapEdgeKind; conf: MapConfidence }>(`SELECT dst_file AS other, kind, conf FROM edges WHERE src_file = ? AND dst_file IS NOT NULL AND dst_file != src_file${skip}`, file)) take(e.other, e.kind, e.conf, true)
    if (mode === 'both') for (const e of all<{ other: number; kind: MapEdgeKind; conf: MapConfidence }>('SELECT src_file AS other, kind, conf FROM edges WHERE dst_file = ? AND src_file != dst_file', file)) take(e.other, e.kind, e.conf, false)
    return [...best.values()].sort((a, b) => Number(b.forward) - Number(a.forward) || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind))
  }
  function walk(from: number, to: number, mode: 'forward' | 'both'): { file: number; via?: Step }[] | null {
    if (from === to) return [{ file: from }]
    const prev = new Map<number, { file: number; via: Step }>()
    const seen = new Set<number>([from])
    let level = [from]
    for (let depth = 0; depth < 8 && level.length && seen.size < 30_000; depth++) {
      const next: number[] = []
      for (const f of level) {
        for (const s of stepsFrom(f, mode)) {
          if (seen.has(s.other)) continue
          seen.add(s.other)
          prev.set(s.other, { file: f, via: s })
          if (s.other === to) {
            const out: { file: number; via?: Step }[] = []
            for (let at = to; at !== from; ) {
              const p = prev.get(at) as { file: number; via: Step }
              out.unshift({ file: at, via: p.via })
              at = p.file
            }
            return [{ file: from }, ...out]
          }
          next.push(s.other)
        }
      }
      level = next
    }
    return null
  }

  // ---- Clusters ----
  interface ClusterRow {
    id: number
    key: string
    label: string
    size: number
    rank: number
  }
  const topOf = (id: number, n: number): { path: string; rank: number }[] => all<{ path: string; rank: number }>('SELECT path, rank FROM files WHERE cluster = ? ORDER BY rank DESC, path LIMIT ?', id, n)
  function linksBetweenClusters(): { a: number; b: number; weight: number }[] {
    fresh()
    if (clusterLinks) return clusterLinks
    const pair = new Map<string, number>()
    for (const r of all<{ a: number; b: number; w: number }>(
      'SELECT f1.cluster AS a, f2.cluster AS b, COUNT(*) AS w FROM edges e JOIN files f1 ON f1.id = e.src_file JOIN files f2 ON f2.id = e.dst_file WHERE e.dst_file IS NOT NULL AND f1.cluster IS NOT NULL AND f2.cluster IS NOT NULL AND f1.cluster != f2.cluster GROUP BY f1.cluster, f2.cluster'
    )) {
      const k = `${Math.min(r.a, r.b)}:${Math.max(r.a, r.b)}`
      pair.set(k, (pair.get(k) ?? 0) + Number(r.w))
    }
    clusterLinks = [...pair].map(([k, weight]) => ({ a: Number(k.split(':')[0]), b: Number(k.split(':')[1]), weight })).sort((x, y) => y.weight - x.weight || x.a - y.a || x.b - y.b)
    return clusterLinks
  }
  function clusterView(c: ClusterRow, withLinks: boolean): MapClusterView {
    const v: MapClusterView = { id: c.id, label: c.label, size: c.size, rank: c.rank, top: topOf(c.id, 3).map((f) => f.path) }
    if (withLinks) {
      const labels = new Map(all<ClusterRow>('SELECT * FROM clusters').map((x) => [x.id, x.label]))
      v.links = linksBetweenClusters()
        .filter((l) => l.a === c.id || l.b === c.id)
        .slice(0, 8)
        .map((l) => ({ id: l.a === c.id ? l.b : l.a, label: labels.get(l.a === c.id ? l.b : l.a) ?? '', weight: l.weight }))
    }
    return v
  }

  // ---- The report's parts (the tab shows them too) ----
  function gods(n: number): { ref: MapNodeRef; referrers: number; rank: number }[] {
    const files = all<{ id: number; path: string; rank: number; c: number }>(
      "SELECT f.id AS id, f.path AS path, f.rank AS rank, COUNT(DISTINCT e.src_file) AS c FROM edges e JOIN files f ON f.id = e.dst_file WHERE e.dst_file != e.src_file AND e.conf != 'unresolved' AND e.kind != 'mentions' GROUP BY e.dst_file ORDER BY c DESC, f.path LIMIT ?",
      n
    )
    const symbols = all<{ dst: number; c: number }>("SELECT dst, COUNT(DISTINCT src_file) AS c FROM edges WHERE kind = 'references' AND dst IS NOT NULL GROUP BY dst ORDER BY c DESC, dst LIMIT ?", n * 3)
      .map((r) => ({ node: store.node(r.dst), c: Number(r.c) }))
      .filter((r): r is { node: NodeRow; c: number } => !!r.node && r.node.kind !== 'file' && r.node.file !== null)
      .slice(0, Math.max(2, Math.floor(n / 2)))
    return [
      ...files.map((f) => ({ ref: fileRef(f.path), referrers: Number(f.c), rank: f.rank })),
      ...symbols.map((s) => ({ ref: refOf(s.node), referrers: s.c, rank: store.fileById(s.node.file as number)?.rank ?? 0 }))
    ]
  }
  function questions(g: ReturnType<typeof gods>, status: MapStatus): string[] {
    const out: string[] = []
    const topFile = g.find((x) => x.ref.kind === 'file')
    const topSymbol = g.find((x) => x.ref.kind !== 'file')
    const clusters = all<ClusterRow>("SELECT * FROM clusters WHERE key NOT LIKE 'folder:%' ORDER BY rank DESC LIMIT 3")
    if (topFile) out.push(`What would a change to ${topFile.ref.path} touch? (references ${topFile.ref.key}: ${topFile.referrers} files use it)`)
    if (topSymbol) out.push(`Which files use ${topSymbol.ref.name}? (references ${topSymbol.ref.key})`)
    if (clusters.length >= 2) out.push(`How does ${clusters[0].key} connect to ${clusters[1].key}? (path ${clusters[0].key} to ${clusters[1].key})`)
    if (clusters[0]) out.push(`What belongs with ${clusters[0].key}? (cluster ${clusters[0].key}: ${clusters[0].size} files)`)
    if (status.byConfidence.unresolved) out.push(`Why do ${status.byConfidence.unresolved} imports and links point at nothing? (report lists them)`)
    if (status.stale + status.failed) out.push(`Which ${status.stale + status.failed} files could not be read in full? (report lists them)`)
    return out
  }

  // ---- The summary ----
  const SKIP_IN_SUMMARY = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|[\w.-]*\.lock|pnpm-lock\.yaml|[\w.-]*\.min\.\w+)$/i
  function summary(inHand: readonly string[] | undefined, budget: number): { text: string; files: number; tokens: number } {
    fresh()
    const rows = all<{ id: number; path: string; rank: number; kind: string }>("SELECT id, path, rank, kind FROM files WHERE kind != 'asset'")
    let rankOf = new Map<number, number>(rows.map((r) => [r.id, r.rank]))
    const hand = new Set<number>()
    for (const raw of inHand ?? []) {
      const t = String(raw).trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
      if (!t) continue
      const files = filesFor(t)
      if (files.length === 1) hand.add(files[0].id)
      else if (!files.length) for (const f of all<{ id: number }>('SELECT id FROM files WHERE path >= ? AND path < ? ORDER BY rank DESC LIMIT 40', `${t}/`, `${t}0`)) hand.add(f.id)
    }
    if (hand.size) {
      links ??= loadLinks(store)
      const l = links
      const n = l.ids.length
      const personal = new Float64Array(n).fill(0.3 / Math.max(1, n))
      for (const id of hand) {
        const i = l.at.get(id)
        if (i !== undefined) personal[i] += 0.7 / hand.size
      }
      const r = pagerankOf(n, l.src, l.dst, l.w, personal)
      rankOf = new Map(l.ids.map((id, i) => [id, r[i]]))
    }
    const top = rows
      .filter((r) => !SKIP_IN_SUMMARY.test(r.path))
      .sort((a, b) => (rankOf.get(b.id) ?? 0) - (rankOf.get(a.id) ?? 0) || (a.path < b.path ? -1 : 1))
      .slice(0, 90)
    return summaryUnderBudget(top.map((f) => ({ path: f.path, symbols: topSymbols(store, f.id, 6) })), budget)
  }

  function ask(q: MapQuery): MapAnswer {
    fresh()
    const status = o.status()
    if (q.query === 'status') return { ok: true, kind: 'status', status }
    if (status.state === 'off') return { ok: false, reason: 'off', text: statusText(status) }
    if (!status.updatedAt || !status.files) return { ok: false, reason: 'not-ready', text: `${statusText(status)} Ask again in a moment.` }
    const limit = clamp(q.limit, 1, 200, 30)
    switch (q.query) {
      case 'summary': {
        const s = summary(q.files, clamp(q.budget, 50, 4000, MAP_SUMMARY_TOKENS))
        return { ok: true, kind: 'summary', text: s.text, files: s.files, tokens: s.tokens, status }
      }
      case 'references': {
        const t = target(q.target)
        if (!t.ok) return t.answer
        const r = referrers(t.found, limit)
        return { ok: true, kind: 'references', target: t.found.ref, referrers: r.list, total: r.total, byConfidence: r.byConfidence }
      }
      case 'neighbours': {
        const t = target(q.target)
        if (!t.ok) return t.answer
        const out = uses(t.found, limit)
        const inn = usedBy(t.found, limit)
        return { ok: true, kind: 'neighbours', target: t.found.ref, out: out.list, in: inn.list, more: out.total - out.list.length + (inn.total - inn.list.length) }
      }
      case 'path': {
        const a = target(q.target)
        if (!a.ok) return a.answer
        const b = target(q.to, '"to"')
        if (!b.ok) return b.answer
        const fa = a.found.node.file
        const fb = b.found.node.file
        if (fa === null || fb === null) return { ok: false, reason: 'bad-request', text: 'A path runs between files or symbols, not packages. Ask "references" for who uses a package.' }
        let hops = walk(fa, fb, 'forward')
        if (!hops) {
          // The other way round: what the second thing uses leads to the first.
          const back = walk(fb, fa, 'forward')
          if (back) hops = back.reverse().map((h, i, list) => (i === 0 ? { file: h.file } : { file: h.file, via: { ...(list[i - 1].via as Step), forward: false } }))
        }
        hops ??= walk(fa, fb, 'both')
        return {
          ok: true,
          kind: 'path',
          from: a.found.ref,
          to: b.found.ref,
          hops: hops ? hops.map((h) => ({ path: pathOf(h.file), ...(h.via ? { via: { kind: h.via.kind, confidence: h.via.conf, forward: h.via.forward } } : {}) })) : null
        }
      }
      case 'cluster': {
        if (!q.target || !q.target.trim()) return { ok: true, kind: 'cluster', clusters: all<ClusterRow>('SELECT * FROM clusters ORDER BY id LIMIT ?', Math.max(limit, 60)).map((c) => clusterView(c, false)) }
        const byId = /^#?(\d+)$/.exec(q.target.trim())
        let row: ClusterRow | undefined
        let ref: MapNodeRef | undefined
        if (byId) row = one<ClusterRow>('SELECT * FROM clusters WHERE id = ?', Number(byId[1]))
        else {
          const t = target(q.target)
          if (!t.ok) return t.answer
          ref = t.found.ref
          if (t.found.file?.cluster != null) row = one<ClusterRow>('SELECT * FROM clusters WHERE id = ?', t.found.file.cluster)
        }
        if (!row) return byId ? { ok: false, reason: 'not-found', text: `There is no cluster #${byId[1]}.` } : { ok: true, kind: 'cluster', ...(ref ? { target: ref } : {}) }
        return { ok: true, kind: 'cluster', ...(ref ? { target: ref } : {}), cluster: clusterView(row, true), members: topOf(row.id, limit) }
      }
      case 'explain': {
        const t = target(q.target)
        if (!t.ok) return t.answer
        const f = t.found
        const lines: string[] = []
        if (f.node.kind === 'package') lines.push(`Package ${f.node.name}: not part of this project’s files.`)
        else if (f.node.kind === 'file' && f.file) {
          const place = count('SELECT COUNT(*) AS c FROM files WHERE rank > ?', f.file.rank) + 1
          lines.push(`${f.file.path}: ${f.file.kind === 'asset' ? 'an' : 'a'} ${f.file.kind} file${['none', 'text'].includes(f.file.lang) ? '' : ` (${f.file.lang})`}, ranked ${place} of ${status.files} by how much of the project leans on it.`)
          const defs = topSymbols(store, f.file.id, 10)
          const total = count("SELECT COUNT(*) AS c FROM nodes WHERE file = ? AND kind != 'file'", f.file.id)
          if (total) lines.push(`Defines ${total} thing${total === 1 ? '' : 's'}: ${defs.join(', ')}${total > defs.length ? ` and ${total - defs.length} more` : ''}.`)
          if (f.file.parse === 'stale') lines.push(`It no longer reads cleanly (${f.file.error ?? 'syntax errors'}): this is its last good read.`)
          else if (f.file.parse === 'failed' || !f.file.clean) lines.push(`It could not be read in full (${f.file.error ?? 'syntax errors'}): some of what it uses may be missing.`)
          else if (f.file.parse === 'none') lines.push('It is listed only: the map does not read pictures, archives, secrets by name or very large files.')
        } else lines.push(`${f.node.kind} ${f.node.name} in ${f.ref.path}, lines ${f.node.line} to ${Math.max(f.node.line, f.node.end)}${f.node.exported ? ', exported' : ''}.`)
        const r = referrers(f, 12)
        const cluster = f.file?.cluster != null ? one<ClusterRow>('SELECT * FROM clusters WHERE id = ?', f.file.cluster) : undefined
        const note = f.node.kind === 'file' && f.file ? cleanupNotes(store, [{ rel: f.file.path, isDir: false }], { root: o.root, status, now: o.now?.() })[0] : undefined
        return {
          ok: true,
          kind: 'explain',
          target: f.ref,
          lines,
          referrers: r.list,
          uses: uses(f, 12).list,
          ...(cluster ? { cluster: { id: cluster.id, label: cluster.label } } : {}),
          ...(f.file ? { parse: f.file.parse } : {}),
          ...(note ? { note } : {})
        }
      }
      case 'report': {
        const g = gods(8)
        return {
          ok: true,
          kind: 'report',
          status,
          gods: g,
          questions: questions(g, status),
          unresolved: all<{ path: string; spec: string; line: number }>(
            "SELECT f.path AS path, e.spec AS spec, e.line AS line FROM edges e JOIN files f ON f.id = e.src_file WHERE e.conf = 'unresolved' AND e.kind != 'mentions' ORDER BY f.rank DESC, f.path, e.line LIMIT ?",
            Math.min(limit, 40)
          ).map((u) => ({ path: u.path, spec: u.spec, ...(u.line ? { line: u.line } : {}) })),
          stale: all<{ path: string; error: string | null }>("SELECT path, error FROM files WHERE parse IN ('stale', 'failed') OR (kind = 'code' AND clean = 0) ORDER BY rank DESC, path LIMIT ?", Math.min(limit, 40)).map((s) => ({ path: s.path, error: s.error ?? 'syntax errors' }))
        }
      }
      default:
        return { ok: false, reason: 'bad-request', text: `Unknown query "${String((q as { query?: unknown }).query)}". Use one of: summary, references, neighbours, path, cluster, explain, report, status.` }
    }
  }

  function view(): MapView {
    fresh()
    if (viewCache) return viewCache
    const status = o.status()
    const rows = all<ClusterRow>('SELECT * FROM clusters ORDER BY id LIMIT 400')
    const at = new Map(rows.map((c, i) => [c.id, i]))
    const between = linksBetweenClusters().filter((l) => at.has(l.a) && at.has(l.b))
    // The calm layout: each dot's real size (its share), each group's strongest links, groups on their own in a row.
    const places = calmLayout(
      rows.map((c) => ({ share: c.rank, files: c.size, name: nameLetters(c.label) })),
      between.map((l) => ({ a: at.get(l.a) as number, b: at.get(l.b) as number, w: l.weight }))
    )
    const clusters: MapViewCluster[] = rows.map((c, i) => ({ ...clusterView(c, false), x: places[i].x, y: places[i].y, r: places[i].r, ...(places[i].alone ? { alone: true } : {}) }))
    const g = status.updatedAt ? gods(8) : []
    const v: MapView = {
      status,
      clusters,
      links: between.slice(0, 500),
      gods: g.map((x) => ({ key: x.ref.key, path: x.ref.path, name: x.ref.kind === 'file' ? x.ref.path : x.ref.name, referrers: x.referrers })),
      questions: status.updatedAt ? questions(g, status) : []
    }
    if (status.state === 'ready') viewCache = v
    return v
  }

  function clusterDetail(id: number, limit = 120): MapClusterDetail | null {
    fresh()
    const row = one<ClusterRow>('SELECT * FROM clusters WHERE id = ?', id)
    if (!row) return null
    const files = all<{ id: number; path: string; rank: number }>('SELECT id, path, rank FROM files WHERE cluster = ? ORDER BY rank DESC, path LIMIT ?', id, clamp(limit, 1, 400, 120))
    const at = new Map(files.map((f, i) => [f.id, i]))
    const pair = new Map<string, { a: number; b: number; confidence: MapConfidence; w: number }>()
    const outOf: number[] = []
    for (const f of files) {
      const out = all<{ dst_file: number; conf: MapConfidence }>("SELECT dst_file, conf FROM edges WHERE src_file = ? AND dst_file IS NOT NULL AND dst_file != src_file AND conf != 'unresolved'", f.id)
      outOf.push(new Set(out.map((e) => e.dst_file)).size)
      for (const e of out) {
        const j = at.get(e.dst_file)
        if (j === undefined) continue
        const i = at.get(f.id) as number
        const k = `${Math.min(i, j)}:${Math.max(i, j)}`
        const had = pair.get(k)
        if (had) {
          had.confidence = stronger(had.confidence, e.conf)
          had.w++
        } else pair.set(k, { a: Math.min(i, j), b: Math.max(i, j), confidence: e.conf, w: 1 })
      }
    }
    const list = [...pair.values()]
    const places = calmLayout(files.map((f) => ({ share: f.rank, files: 1, name: f.path.length - f.path.lastIndexOf('/') - 1 })), list)
    const view: MapViewFile[] = files.map((f, i) => ({
      path: f.path,
      rank: f.rank,
      x: places[i].x,
      y: places[i].y,
      r: places[i].r,
      ...(places[i].alone ? { alone: true } : {}),
      in: count("SELECT COUNT(DISTINCT src_file) AS c FROM edges WHERE dst_file = ? AND src_file != dst_file AND conf != 'unresolved'", f.id),
      out: outOf[i]
    }))
    return { cluster: clusterView(row, true), files: view, links: list.map((l) => ({ a: files[l.a].path, b: files[l.b].path, confidence: l.confidence })), shown: files.length, total: row.size }
  }

  // Read-only, from what is already indexed: never reads the project again. A path the map doesn't know gives no group.
  function groupsOf(paths: readonly string[]): { path: string; groups: number[] }[] {
    const out: { path: string; groups: number[] }[] = []
    for (const raw of paths.slice(0, 200)) {
      const p = String(raw ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
      if (!p || p.length > 400) continue
      const file = one<{ cluster: number | null }>('SELECT cluster FROM files WHERE path = ?', p)
      if (file) {
        if (file.cluster != null) out.push({ path: p, groups: [file.cluster] })
        continue
      }
      // A folder (a search or a list of files under it): the groups holding most of its files, at most two.
      const under = all<{ cluster: number }>("SELECT cluster, COUNT(*) AS c FROM files WHERE cluster IS NOT NULL AND path LIKE ? ESCAPE '\\' GROUP BY cluster ORDER BY c DESC, cluster LIMIT 2", `${likeEscape(p)}/%`)
      if (under.length) out.push({ path: p, groups: under.map((u) => u.cluster) })
    }
    return out
  }

  return { ask, view, clusterDetail, groupsOf }
}

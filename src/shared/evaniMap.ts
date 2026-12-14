// Evani.Map: the project knowledge graph (docs/evani-map.md). What every side shares: the words of the graph (node and
// edge kinds, the confidence tag), what a question returns, the tool's name, the Disk Clean Up note and where a project's
// map is saved. Pure: no fs, no Electron.
//
// The graph is built and asked in a process of its own (src/main/evaniMapProcess.ts); the main process only passes
// questions on (src/main/evaniMap.ts). Its Disk Clean Up note is advice only: it never changes a verdict, a tick or a
// removal (docs/evani-map.md, "Disk Clean Up: advice only").

import { EVANI_MAP_SUMMARY_HEAD, EVANI_MAP_TOOL_HINT } from './bible/tools' // words: the Evani Bible (TOOL-40)

// ---- The graph's words ----

/** How sure an edge is: read from the syntax and found; worked out; or text that points at nothing right now. */
export type MapConfidence = 'extracted' | 'inferred' | 'unresolved'
export const MAP_CONFIDENCES: readonly MapConfidence[] = ['extracted', 'inferred', 'unresolved']

export type MapNodeKind =
  | 'file'
  | 'function'
  | 'class'
  | 'method'
  | 'interface'
  | 'type'
  | 'enum'
  | 'const'
  | 'module'
  | 'struct'
  | 'trait'
  | 'macro'
  | 'heading'
  | 'package'

export type MapEdgeKind = 'imports' | 'reexports' | 'references' | 'links' | 'mentions'

/** How a file was read: cleanly; kept from its last good read after a failure; never readable; words only; not read. */
export type MapParse = 'ok' | 'stale' | 'failed' | 'text' | 'none'

export type MapFileKind = 'code' | 'doc' | 'config' | 'text' | 'asset'

// ---- Limits ----

export const MAP_SCHEMA_VERSION = 1
export const MAP_MAX_FILES = 80_000
/** Bigger code files get imports and words but no symbols. */
export const MAP_MAX_PARSE_BYTES = 1024 * 1024
/** Bigger files, and binary ones, are listed only. */
export const MAP_MAX_TEXT_BYTES = 8 * 1024 * 1024
export const MAP_MAX_MENTIONS = 400
export const MAP_MAX_REFS = 1500
/** A helper's start-up summary: about this many tokens. */
export const MAP_SUMMARY_TOKENS = 500
/** "Nothing links here" needs the item untouched for this long. */
export const MAP_RECENT_DAYS = 14
/** Changing one of these changes how every import resolves: the whole map is rebuilt. */
export const MAP_REBUILD_FILES: readonly string[] = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'bun.lock', 'Cargo.toml', 'Cargo.lock', 'pyproject.toml']
export const isRebuildFile = (rel: string): boolean => {
  const name = rel.slice(rel.lastIndexOf('/') + 1)
  return MAP_REBUILD_FILES.includes(name) || /^(?:ts|js)config(?:\.[\w-]+)?\.json$/.test(name)
}

// ---- Where a project's map is saved ----

/** The folder name of one project's map inside the map folder: its id and 8 hex of its path's hash. */
export const mapFolderName = (projectId: string, pathHash8: string): string => `${String(projectId).replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60) || 'project'}-${pathHash8}`
export const MAP_DB_FILE = 'map.sqlite'

export interface EvaniMapSettings {
  /** Off: nothing is read, the tool and the tab say so. */
  enabled: boolean
  /** The map folder; empty: Evani.App's own data folder (resolved by the main process at run time). */
  dir: string
}
export const EVANI_MAP_DEFAULTS: EvaniMapSettings = { enabled: true, dir: '' }
export function evaniMapSettingsOf(settings: { evaniMap?: Partial<EvaniMapSettings> | null } | null | undefined): EvaniMapSettings {
  const s = settings?.evaniMap
  return { enabled: s?.enabled !== false, dir: typeof s?.dir === 'string' ? s.dir.trim() : '' }
}

// ---- What a question returns ----

export interface MapNodeRef {
  /** What to pass back as a target: a path, `path#name`, or `pkg:name`. */
  key: string
  kind: MapNodeKind
  name: string
  path: string // '' for a package
  line?: number
}

export interface MapStatus {
  state: 'off' | 'none' | 'reading' | 'ready' | 'failed'
  /** While reading: files done and to do. */
  done?: number
  total?: number
  files: number
  nodes: number
  edges: number
  byConfidence: Record<MapConfidence, number>
  clusters: number
  stale: number
  failed: number
  truncated: boolean
  rev: number
  updatedAt: number // 0: never
  rootHash: string
  error?: string
}
export const EMPTY_MAP_STATUS: MapStatus = { state: 'none', files: 0, nodes: 0, edges: 0, byConfidence: { extracted: 0, inferred: 0, unresolved: 0 }, clusters: 0, stale: 0, failed: 0, truncated: false, rev: 0, updatedAt: 0, rootHash: '' }

/** One file that points at the target, with how. */
export interface MapReferrer {
  path: string
  kinds: MapEdgeKind[]
  confidence: MapConfidence // the strongest of its edges
  line?: number
  count: number
  /** For a file target: which of its symbols this file uses. */
  uses?: string[]
}

export interface MapEdgeView {
  from: MapNodeRef
  to: MapNodeRef | null
  kind: MapEdgeKind
  confidence: MapConfidence
  spec: string
  line?: number
}

export interface MapClusterView {
  id: number
  label: string
  size: number
  rank: number // share of the project's rank, 0..1
  top: string[] // its highest-ranked files
  /** Links to other clusters, strongest first. */
  links?: { id: number; label: string; weight: number }[]
}

export type MapQueryKind = 'summary' | 'references' | 'neighbours' | 'path' | 'cluster' | 'explain' | 'report' | 'status'
export const MAP_QUERY_KINDS: readonly MapQueryKind[] = ['summary', 'references', 'neighbours', 'path', 'cluster', 'explain', 'report', 'status']

export interface MapQuery {
  query: MapQueryKind
  target?: string
  to?: string
  /** The files in hand, for a summary ranked around them. */
  files?: string[]
  depth?: number
  limit?: number
  budget?: number
}

export type MapAnswer =
  | { ok: true; kind: 'status'; status: MapStatus }
  | { ok: true; kind: 'summary'; text: string; files: number; tokens: number; status: MapStatus }
  | { ok: true; kind: 'references'; target: MapNodeRef; referrers: MapReferrer[]; total: number; byConfidence: Record<MapConfidence, number> }
  | { ok: true; kind: 'neighbours'; target: MapNodeRef; out: MapEdgeView[]; in: MapEdgeView[]; more: number }
  | { ok: true; kind: 'path'; from: MapNodeRef; to: MapNodeRef; hops: { path: string; via?: { kind: MapEdgeKind; confidence: MapConfidence; forward: boolean } }[] | null }
  | { ok: true; kind: 'cluster'; target?: MapNodeRef; cluster?: MapClusterView; members?: { path: string; rank: number }[]; clusters?: MapClusterView[] }
  | { ok: true; kind: 'explain'; target: MapNodeRef; lines: string[]; referrers: MapReferrer[]; uses: MapEdgeView[]; cluster?: { id: number; label: string }; parse?: MapParse; note?: MapCleanupNote }
  | { ok: true; kind: 'report'; status: MapStatus; gods: { ref: MapNodeRef; referrers: number; rank: number }[]; questions: string[]; unresolved: { path: string; spec: string; line?: number }[]; stale: { path: string; error: string }[] }
  | { ok: false; reason: 'ambiguous'; text: string; candidates: MapNodeRef[] }
  | { ok: false; reason: 'not-found' | 'not-ready' | 'off' | 'bad-request' | 'failed'; text: string; suggestions?: MapNodeRef[] }

// ---- The Disk Clean Up note (advice only) ----

export type MapCleanupVerdict = 'referenced' | 'unknown' | 'unlinked'
export interface MapCleanupNote {
  verdict: MapCleanupVerdict
  /** Why, in plain words; for "referenced" it names who. */
  reason: string
  /** Up to three files that point at it. */
  by?: string[]
  more?: number
}
export const MAP_NOTE_LABEL: Record<MapCleanupVerdict, string> = { referenced: 'still referenced', unknown: 'unknown', unlinked: 'nothing links here' }

/** One line for a row: "Map: still referenced (by a.ts, b.md +2)", "Map: unknown: …", "Map: nothing links here". */
export function mapNoteText(n: MapCleanupNote): string {
  if (n.verdict === 'referenced') {
    const who = (n.by ?? []).join(', ')
    return who ? `${MAP_NOTE_LABEL.referenced} (by ${who}${n.more ? ` +${n.more}` : ''})` : MAP_NOTE_LABEL.referenced
  }
  if (n.verdict === 'unlinked') return MAP_NOTE_LABEL.unlinked
  return n.reason ? `${MAP_NOTE_LABEL.unknown}: ${n.reason}` : MAP_NOTE_LABEL.unknown
}
export const mapNoteTitle = (n: MapCleanupNote): string =>
  `Evani.Map: ${mapNoteText(n)}${n.verdict !== 'unknown' && n.reason ? `. ${n.reason}` : ''}. Advice only: it never ticks or removes anything.`

/** The notes for one Disk Clean Up list (the check `scanId`), by item id. They travel beside the list, never in it. */
export interface MapDiskNotes {
  scanId: string
  notes: Record<string, MapCleanupNote>
}

/** What the window hears while a project's map is read, and when it has been (evaniMap:update). */
export interface MapUpdate {
  event: 'progress' | 'synced' | 'failed'
  done?: number
  total?: number
  changed?: boolean
  error?: string
}

// ---- The tab's picture: collapsed clusters first, one opened on a click ----

export interface MapViewCluster extends MapClusterView {
  /** Its place in the picture (src/shared/evaniMapLayout.ts): a stage 2 wide and 1 high, centred on 0. */
  x: number
  y: number
  /** Its dot's radius in the same units (by its share); absent from older maps, worked out by the tab then. */
  r?: number
  /** No links to any other group: parked in the row under the rest. */
  alone?: boolean
}
export interface MapViewFile {
  path: string
  rank: number
  x: number
  y: number
  r?: number
  alone?: boolean
  in: number
  out: number
}
export interface MapView {
  status: MapStatus
  clusters: MapViewCluster[]
  /** Links between clusters (ids), by weight. */
  links: { a: number; b: number; weight: number }[]
  gods: { key: string; path: string; name: string; referrers: number }[]
  questions: string[]
}
/** One group a helper read in the last quarter second (src/main/evaniMapReadsCore.ts): the tab's AI-reading sparks. */
export interface MapReadItem {
  group: number
  path: string
  helper: { id: string; name: string }
  /** Reads merged into this one (a burst lights its group once, brighter). */
  count: number
}
export interface MapClusterDetail {
  cluster: MapClusterView
  files: MapViewFile[]
  links: { a: string; b: string; confidence: MapConfidence }[]
  shown: number
  total: number
}

// ---- The tool ----

export const EVANI_MAP_TOOL_NAME = 'evani_map'
export const EVANI_MAP_TOOL_FULL_NAME = `mcp__vibedeck__${EVANI_MAP_TOOL_NAME}`

export const EVANI_MAP_TOOL_DESCRIPTION =
  'Ask Evani.Map, this project’s knowledge graph (files, the symbols in them, docs, and what imports, references, links to or names what). One call, one answer; read-only. ' +
  'query: "references" (what references a file or symbol: the files, how, and how sure), "neighbours" (what it uses and what uses it), "path" (how two things connect: target and to), ' +
  '"cluster" (the group of files a thing belongs to; with no target, every group), "explain" (one thing in full), "summary" (the most important files and symbols, ranked around the files you pass in files), ' +
  '"report" (the most connected things, questions worth asking, broken imports), "status". ' +
  'target: a path (src/main/store.ts), a symbol name (orchestratorPrompt) or path#name. A name that matches several things is refused with the candidates: call again with one of them. ' +
  'Each edge says how sure it is: extracted (read from the code), inferred (worked out by name or from text) or unresolved (points at nothing right now). ' +
  EVANI_MAP_TOOL_HINT

// ---- Answers in words (the tool's text; the tab reads the structured answer) ----

const confWord = (c: MapConfidence): string => c
const refLine = (r: MapReferrer): string =>
  `- ${r.path}${r.line ? `:${r.line}` : ''} (${r.kinds.join(', ')}; ${confWord(r.confidence)}${r.count > 1 ? `; ${r.count} times` : ''})${r.uses?.length ? ` uses ${r.uses.slice(0, 6).join(', ')}${r.uses.length > 6 ? ` +${r.uses.length - 6}` : ''}` : ''}`
const nodeWord = (n: MapNodeRef): string => (n.kind === 'file' ? n.path : n.kind === 'package' ? `package ${n.name}` : `${n.kind} ${n.name} (${n.path}${n.line ? `:${n.line}` : ''})`)
const edgeLine = (e: MapEdgeView, outward: boolean): string => {
  const other = outward ? e.to : e.from
  return `- ${e.kind} ${other ? nodeWord(other) : `"${e.spec}"`}${e.line ? ` at line ${e.line}` : ''} (${confWord(e.confidence)})`
}

export function statusText(s: MapStatus): string {
  if (s.state === 'off') return 'Evani.Map is switched off for this project.'
  if (s.state === 'none') return 'Evani.Map has not read this project yet.'
  if (s.state === 'failed') return `Evani.Map could not read this project${s.error ? ` (${s.error})` : ''}.`
  const head = s.state === 'reading' ? `Evani.Map is reading this project (${s.done ?? 0} of ${s.total ?? '?'} files). So far: ` : 'Evani.Map: '
  return (
    `${head}${s.files} files, ${s.nodes} nodes, ${s.edges} edges (${s.byConfidence.extracted} extracted, ${s.byConfidence.inferred} inferred, ${s.byConfidence.unresolved} unresolved), ${s.clusters} clusters.` +
    `${s.stale ? ` ${s.stale} file${s.stale === 1 ? '' : 's'} kept from the last good read.` : ''}${s.failed ? ` ${s.failed} could not be read.` : ''}${s.truncated ? ' The project is larger than the map’s limit: part of it is not in the map.' : ''}`
  )
}

/** The tool's answer as text. */
export function mapAnswerText(a: MapAnswer): string {
  if (!a.ok) {
    const list = a.reason === 'ambiguous' ? a.candidates : (a.suggestions ?? [])
    return list.length ? `${a.text}\n${list.map((c) => `- ${c.key} (${c.kind}${c.line ? `, line ${c.line}` : ''})`).join('\n')}` : a.text
  }
  switch (a.kind) {
    case 'status':
      return statusText(a.status)
    case 'summary':
      return a.text
    case 'references': {
      if (!a.referrers.length) return `Nothing in the map references ${nodeWord(a.target)}. That is not proof it is unused: entry files, tests and files found by name have no referrer.`
      const c = a.byConfidence
      return [`${a.total} file${a.total === 1 ? '' : 's'} reference ${nodeWord(a.target)} (${c.extracted} extracted, ${c.inferred} inferred):`, ...a.referrers.map(refLine), ...(a.total > a.referrers.length ? [`… and ${a.total - a.referrers.length} more (raise limit).`] : [])].join('\n')
    }
    case 'neighbours':
      return [
        `${nodeWord(a.target)}`,
        a.out.length ? `Uses (${a.out.length}):` : 'Uses nothing the map knows of.',
        ...a.out.map((e) => edgeLine(e, true)),
        a.in.length ? `Used by (${a.in.length}):` : 'Nothing in the map uses it.',
        ...a.in.map((e) => edgeLine(e, false)),
        ...(a.more ? [`… and ${a.more} more (raise limit).`] : [])
      ].join('\n')
    case 'path': {
      if (!a.hops) return `The map has no path between ${nodeWord(a.from)} and ${nodeWord(a.to)}.`
      const lines = a.hops.map((h, i) => (i === 0 || !h.via ? h.path : `${h.via.forward ? '→' : '←'} ${h.via.kind} (${confWord(h.via.confidence)}) ${h.path}`))
      return [`${nodeWord(a.from)} to ${nodeWord(a.to)}, ${a.hops.length - 1} step${a.hops.length === 2 ? '' : 's'} (→ uses, ← is used by):`, ...lines].join('\n')
    }
    case 'cluster': {
      if (a.clusters) return [`${a.clusters.length} clusters:`, ...a.clusters.map((c) => `- #${c.id} ${c.label}: ${c.size} files, ${(c.rank * 100).toFixed(1)}% of the project’s rank; top: ${c.top.slice(0, 3).join(', ')}`)].join('\n')
      if (!a.cluster) return 'It is in no cluster yet.'
      return [
        `${a.target ? `${nodeWord(a.target)} is in ` : ''}cluster #${a.cluster.id} ${a.cluster.label} (${a.cluster.size} files):`,
        ...(a.members ?? []).map((m) => `- ${m.path}`),
        ...(a.cluster.size > (a.members?.length ?? 0) ? [`… and ${a.cluster.size - (a.members?.length ?? 0)} more (raise limit).`] : []),
        ...(a.cluster.links?.length ? [`Linked most to: ${a.cluster.links.slice(0, 5).map((l) => `#${l.id} ${l.label}`).join('; ')}`] : [])
      ].join('\n')
    }
    case 'explain':
      return [
        ...a.lines,
        ...(a.cluster ? [`Cluster: #${a.cluster.id} ${a.cluster.label}`] : []),
        a.referrers.length ? `Referenced by (${a.referrers.length}${a.referrers.length >= 12 ? '+' : ''}):` : 'Nothing in the map references it.',
        ...a.referrers.map(refLine),
        ...(a.uses.length ? [`Uses (${a.uses.length}):`, ...a.uses.map((e) => edgeLine(e, true))] : []),
        ...(a.note ? [`Disk Clean Up note (advice only): ${mapNoteText(a.note)}${a.note.verdict !== 'unknown' && a.note.reason ? `. ${a.note.reason}` : ''}`] : [])
      ].join('\n')
    case 'report':
      return [
        statusText(a.status),
        a.gods.length ? 'Most connected:' : '',
        ...a.gods.map((g) => `- ${nodeWord(g.ref)}: referenced by ${g.referrers} files`),
        a.questions.length ? 'Questions worth asking:' : '',
        ...a.questions.map((q) => `- ${q}`),
        a.unresolved.length ? 'Imports that point at nothing:' : '',
        ...a.unresolved.map((u) => `- ${u.path}${u.line ? `:${u.line}` : ''} imports "${u.spec}"`),
        a.stale.length ? 'Could not be read (last good read kept):' : '',
        ...a.stale.map((s) => `- ${s.path}: ${s.error}`)
      ]
        .filter(Boolean)
        .join('\n')
  }
}

/** The line a helper's start-up context carries above the ranked summary (its words: the Evani Bible, TOOL-40). */
export const MAP_SUMMARY_HEAD = EVANI_MAP_SUMMARY_HEAD

// Evani.Map: the incremental sync (docs/evani-map.md, "Incremental sync"). It ties the four cores together: the walk
// (evaniMapScanCore), the readers (evaniMapParseCore), where text points (evaniMapResolveCore) and the map on disk
// (evaniMapStoreCore), then ranks and clusters once per batch (evaniMapRankCore).
//
// One sync:
//   1. walk the folder and compare it with the stored list: same size and modified time is unchanged, a difference is
//      confirmed by content hash;
//   2. deleted files go with their nodes and outgoing edges; edges into them stay, pointing at nothing, with their text;
//   3. a renamed file (a path gone, a new path with the same content) keeps its row and its nodes, and is not read again;
//   4. changed and new files are read; nodes that still exist keep their ids; a file that no longer reads cleanly keeps
//      its last good rows and is marked `stale`;
//   5. other files' edges are resolved again only where this batch could move them: by the names of the paths that
//      came, went or moved (`skey`), and names whose definitions came or went;
//   6. folder hashes are recomputed from the changed files up to the project folder;
//   7. if anything changed: rank and cluster once.
// The map is read again from nothing when its format changes or a file that changes how every import resolves does
// (isRebuildFile). Every row a sync writes or moves carries that sync's `rev`, which is what the tests count.
//
// It works in short slices with a pause between them (about half of one core), and every write is one short
// transaction with no wait inside it, so the map process can answer a question between any two of them.
// Electron-free; tests/evaniMapIndex.test.mjs.

import fs from 'node:fs'
import path from 'node:path'
import { EMPTY_MAP_STATUS, MAP_MAX_TEXT_BYTES, isRebuildFile, type MapConfidence, type MapEdgeKind, type MapNodeKind, type MapStatus } from '../shared/evaniMap'
import { createParsers, extOf, fileKindOf, langOf, looksBinary, type DefFact, type FileFacts, type MapLang, type MapParsers, type RefFact } from './evaniMapParseCore'
import { ancestorsOf, baseOf, dirHash, dirOf, hashOf, scanProject, type ScanFile } from './evaniMapScanCore'
import {
  bindingsOf, emptyIndex, indexAddFile, indexRemoveFile, indexSetDefs, keysOfPath, normalise, reachOf, readAliases, resolveImport, resolveMention, resolveRef,
  type DefRef, type MapIndex, type Target
} from './evaniMapResolveCore'
import { openStore, type EdgeRow, type FileRow, type MapStore, type NewEdge } from './evaniMapStoreCore'
import { rankAndCluster } from './evaniMapRankCore'

/** What the readers give for a file. A change here means every stored fact is out of date: the map is read again. */
export const MAP_FACTS_VERSION = 1

export interface SyncResult {
  /** The map's revision after this sync; the same as before when nothing changed. */
  rev: number
  changed: boolean
  /** Read from nothing: the first read, or a rebuild (then `why` says what caused it). */
  full: boolean
  why?: string
  added: string[]
  edited: string[]
  deleted: string[]
  renamed: { from: string; to: string }[]
  /** Files kept from their last good read because they no longer read cleanly. */
  stale: string[]
  /** Files handed to a reader. */
  parsed: number
  /** Other files' edges looked at again, and how many of them now point somewhere else. */
  resolvedAgain: number
  moved: number
  /** Files whose names were matched to definitions again. */
  refFiles: number
  /** Edges the last check found still pointing at something gone (0 when step 5 caught everything). */
  guarded: number
  truncated: boolean
  ms: number
}

export interface MapDump {
  files: string[]
  nodes: string[]
  edges: string[]
  refs: string[]
  globs: string[]
  dirs: string[]
}

export interface MapIndexer {
  readonly root: string
  readonly store: MapStore
  readonly index: MapIndex
  sync(o?: { onProgress?: (done: number, total: number) => void }): Promise<SyncResult>
  /** A sync is running. */
  busy(): boolean
  status(): MapStatus
  /** Everything in the map by its names, without ids or revisions: equal for two maps of the same folder. */
  dump(): MapDump
  close(): void
}

export interface IndexerOptions {
  root: string
  dbFile: string
  parsers?: MapParsers
  grammarDir?: string
  /** false: the ignore-rule walk even in a git project. */
  git?: boolean
  /** Work for this long, then rest for that long; false: no rest (the tests). */
  throttle?: { workMs?: number; sleepMs?: number } | false
  maxFiles?: number
}

type OutKind = Exclude<MapEdgeKind, 'references'>
interface Want {
  kind: MapEdgeKind
  spec: string
  dst: number | null
  dst_file: number | null
  dst_dir: string | null
  conf: MapConfidence
  skey: string
  names: string | null
  line: number
  n: number
}

const NO_FACTS = (lang: MapLang): FileFacts => ({ lang, parse: 'none', clean: true, defs: [], imports: [], refs: [], mentions: [], globs: [] })
const namesOf = (json: string | null): string[] | null => {
  if (!json) return null
  try {
    const v = JSON.parse(json)
    return Array.isArray(v) ? v.map(String) : null
  } catch {
    return null
  }
}

// The names a file uses, in one row: " name:count:line:member" each (evaniMapStoreCore filesUsingName looks for " name:").
export const encodeRefs = (refs: readonly RefFact[]): string => refs.map((r) => ` ${r.name}:${r.n}:${r.line}:${r.member ? 1 : 0}`).join('')
export function decodeRefs(names: string): RefFact[] {
  const out: RefFact[] = []
  for (const part of names.split(' ')) {
    if (!part) continue
    const [name, n, line, member] = part.split(':')
    if (name) out.push({ name, n: Number(n) || 1, line: Number(line) || 0, ...(member === '1' ? { member: true as const } : {}) })
  }
  return out
}

/**
 * The folders a glob or a computed import covers, from the file it is written in: beside the file, and (when it is not
 * written as ./ or ../) from the project folder too. `pattern` stays as written, so a rename can work them out again.
 */
export function globRows(from: string, raws: readonly string[]): { dir: string; pattern: string }[] {
  const out = new Map<string, { dir: string; pattern: string }>()
  for (const raw of raws) {
    if (raw === '*') {
      out.set(`${dirOf(from)}\n*`, { dir: dirOf(from), pattern: '*' })
      continue
    }
    const segs = raw.split('/')
    const star = segs.findIndex((s) => s.includes('*'))
    const head = (star < 0 ? segs : segs.slice(0, star)).join('/')
    const bases = raw.startsWith('/') ? [''] : raw.startsWith('./') || raw.startsWith('../') ? [dirOf(from)] : [dirOf(from), '']
    for (const b of bases) {
      const dir = normalise(b ? `${b}/${head}` : head)
      if (dir !== null) out.set(`${dir}\n${raw}`, { dir, pattern: raw })
    }
  }
  return [...out.values()]
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * A map's status as its store holds it. The indexer adds whether it is reading now; a read-only look at a saved map
 * (evaniMapProcess.ts 'peek', the all-projects map) passes nothing and gets the map as last saved.
 */
export function storedStatus(store: MapStore, o: { running?: boolean; reading?: { done: number; total: number } | null; lastError?: string } = {}): MapStatus {
  const num = (sql: string): number => Number(Object.values((store.stmt(sql).get() as Record<string, unknown> | undefined) ?? { c: 0 })[0] ?? 0)
  const rev = Number(store.meta('rev') ?? 0)
  const updatedAt = Number(store.meta('updatedAt') ?? 0)
  const lastError = o.lastError ?? ''
  const byConfidence = { ...EMPTY_MAP_STATUS.byConfidence }
  // (A path mention that points at nothing is kept so a later file can answer it; it is not a broken edge.)
  for (const r of store.stmt("SELECT conf, COUNT(*) AS c FROM edges WHERE NOT (kind = 'mentions' AND conf = 'unresolved') GROUP BY conf").all() as unknown as { conf: MapConfidence; c: number }[]) byConfidence[r.conf] = Number(r.c)
  return {
    state: o.running ? 'reading' : lastError ? 'failed' : updatedAt ? 'ready' : 'none',
    ...(o.reading ? { done: o.reading.done, total: o.reading.total } : {}),
    files: num('SELECT COUNT(*) AS c FROM files'),
    nodes: num('SELECT COUNT(*) AS c FROM nodes'),
    edges: byConfidence.extracted + byConfidence.inferred + byConfidence.unresolved,
    byConfidence,
    clusters: num('SELECT COUNT(*) AS c FROM clusters'),
    stale: num("SELECT COUNT(*) AS c FROM files WHERE parse = 'stale'"),
    failed: num("SELECT COUNT(*) AS c FROM files WHERE parse = 'failed'"),
    truncated: store.meta('truncated') === '1',
    rev,
    updatedAt,
    rootHash: (store.stmt("SELECT hash FROM dirs WHERE path = ''").get() as { hash: string } | undefined)?.hash ?? '',
    ...(lastError ? { error: lastError } : {})
  }
}

export async function openIndexer(o: IndexerOptions): Promise<MapIndexer> {
  const root = path.resolve(o.root)
  const store = openStore(o.dbFile)
  const parsers = o.parsers ?? (await createParsers({ grammarDir: o.grammarDir }))
  const ownParsers = !o.parsers
  const ix = emptyIndex()
  const throttle = o.throttle === false ? null : { workMs: o.throttle?.workMs ?? 30, sleepMs: o.throttle?.sleepMs ?? 30 }
  let slice = Date.now()
  const pace = async (): Promise<void> => {
    if (!throttle || Date.now() - slice < throttle.workMs) return
    await sleep(throttle.sleepMs)
    slice = Date.now()
  }

  let running: Promise<SyncResult> | null = null
  let reading: { done: number; total: number } | null = null
  let lastError = ''
  let statusCache: { key: string; status: MapStatus } | null = null
  let closed = false

  // A sync that did not finish (the process ended in the middle) leaves a map nobody can vouch for: read it again.
  if (store.meta('dirty') === '1') store.wipe()
  loadIndex()

  function loadIndex(): void {
    for (const k of ['files', 'lower', 'byBase', 'paths', 'dirs', 'fileNode', 'defs', 'fileDefs', 'reexports'] as const) ix[k].clear()
    for (const f of store.stmt('SELECT id, path FROM files').all() as unknown as { id: number; path: string }[]) indexAddFile(ix, f.id, f.path)
    const byFile = new Map<number, DefRef[]>()
    for (const n of store.stmt('SELECT id, file, kind, name, exported FROM nodes WHERE file IS NOT NULL ORDER BY file, line, id').all() as unknown as { id: number; file: number; kind: MapNodeKind; name: string; exported: number }[]) {
      if (n.kind === 'file') ix.fileNode.set(n.file, n.id)
      else {
        const list = byFile.get(n.file)
        const d = { node: n.id, file: n.file, kind: n.kind, name: n.name, exported: n.exported }
        if (list) list.push(d)
        else byFile.set(n.file, [d])
      }
    }
    for (const [file, defs] of byFile) indexSetDefs(ix, file, defs)
    for (const e of store.stmt("SELECT src_file, names, dst_file FROM edges WHERE kind = 'reexports'").all() as unknown as { src_file: number; names: string | null; dst_file: number | null }[]) {
      const list = ix.reexports.get(e.src_file)
      const r = { names: namesOf(e.names), dst: e.dst_file }
      if (list) list.push(r)
      else ix.reexports.set(e.src_file, [r])
    }
  }

  function setReexports(file: number): void {
    const rows = store.stmt("SELECT names, dst_file FROM edges WHERE src_file = ? AND kind = 'reexports' ORDER BY id").all(file) as unknown as { names: string | null; dst_file: number | null }[]
    if (rows.length) ix.reexports.set(file, rows.map((r) => ({ names: namesOf(r.names), dst: r.dst_file })))
    else ix.reexports.delete(file)
  }

  // tsconfig and jsconfig `paths`, each from its own folder; `baseUrl` from the project folder's own.
  function loadAliases(files: readonly ScanFile[]): void {
    const all: MapIndex['aliases'] = []
    let baseUrl: string | null = null
    for (const f of files) {
      if (!/^(?:ts|js)config(?:\.[\w-]+)?\.json$/.test(baseOf(f.path)) || f.size > 512 * 1024) continue
      let text: string
      try {
        text = fs.readFileSync(path.join(root, f.path), 'utf8')
      } catch {
        continue
      }
      const a = readAliases(text)
      const dir = dirOf(f.path)
      for (const x of a.aliases) all.push({ ...x, targets: x.targets.map((t) => normalise(dir ? `${dir}/${t}` : t) ?? '') })
      if (!dir && a.baseUrl !== null && baseOf(f.path) === 'tsconfig.json') baseUrl = a.baseUrl
    }
    const seen = new Set<string>()
    ix.aliases = all.sort((a, b) => b.prefix.length - a.prefix.length || (a.targets[0] < b.targets[0] ? -1 : 1)).filter((a) => {
      const k = `${a.prefix}\n${a.star}\n${a.targets.join('\n')}`
      return seen.has(k) ? false : (seen.add(k), true)
    })
    ix.baseUrl = baseUrl
  }

  interface Read {
    hash: string
    /** null: listed only (an asset, a secret by its name, too big, or not text). */
    text: string | null
    binary: boolean
  }
  // Assets and secret-looking files are never opened: what the next sync compares is their size and modified time.
  function readOne(rel: string, size: number, mtime: number): Read | null {
    const lang = langOf(rel)
    if (lang === 'none' || size > MAP_MAX_TEXT_BYTES) return { hash: `stat:${size}:${mtime}`, text: null, binary: lang === 'none' }
    let buf: Buffer
    try {
      buf = fs.readFileSync(path.join(root, rel))
    } catch {
      return null
    }
    if (looksBinary(buf)) return { hash: hashOf(buf), text: null, binary: true }
    const text = buf.toString('utf8')
    return { hash: hashOf(buf), text: text.charCodeAt(0) === 0xfeff ? text.slice(1) : text, binary: false }
  }

  function wantOf(t: Target, kind: MapEdgeKind, spec: string, names: string | null, line: number, n: number, rev: number): Want {
    const node = t.file !== null ? (ix.fileNode.get(t.file) ?? null) : null
    if (t.file !== null && node === null) return { kind, spec, dst: null, dst_file: null, dst_dir: null, conf: 'unresolved', skey: t.skey, names, line, n }
    return { kind, spec, dst: node ?? (t.pkg ? store.packageNode(t.pkg, rev) : null), dst_file: t.file, dst_dir: t.dir, conf: t.conf, skey: t.skey, names, line, n }
  }
  const resolveStored = (from: string, lang: MapLang, e: Pick<EdgeRow, 'kind' | 'spec' | 'names'>): Target =>
    e.kind === 'mentions' ? resolveMention(ix, from, e.spec) : resolveImport(ix, from, { spec: e.spec, kind: e.kind, names: namesOf(e.names) }, lang)

  /** Makes a file's edges of the given kinds equal to `want`; an edge that is already right keeps its row and its rev. */
  function writeEdges(file: number, had: readonly EdgeRow[], want: readonly Want[], rev: number): { imports: boolean; reexports: boolean; any: boolean } {
    const src = ix.fileNode.get(file) ?? 0
    const old = new Map<string, EdgeRow>()
    const flags = { imports: false, reexports: false, any: false }
    const mark = (kind: MapEdgeKind): void => {
      flags.any = true
      if (kind === 'imports') flags.imports = true
      if (kind === 'reexports') flags.reexports = true
    }
    for (const e of had) {
      const k = `${e.kind}\n${e.spec}`
      if (old.has(k)) {
        store.deleteEdge(e.id) // never two rows for one text
        mark(e.kind)
      } else old.set(k, e)
    }
    const done = new Set<string>()
    for (const w of want) {
      const k = `${w.kind}\n${w.spec}`
      if (done.has(k)) continue
      done.add(k)
      const e = old.get(k)
      const row: NewEdge = { src, dst: w.dst, src_file: file, dst_file: w.dst_file, dst_dir: w.dst_dir, kind: w.kind, conf: w.conf, spec: w.spec, skey: w.skey, names: w.names, line: w.line, n: w.n }
      if (!e) {
        store.insertEdge(row, rev)
        mark(w.kind)
        continue
      }
      old.delete(k)
      const sameTarget = e.dst === w.dst && e.dst_file === w.dst_file && e.dst_dir === w.dst_dir && e.conf === w.conf
      const sameRest = e.src === src && e.skey === w.skey && e.names === w.names && e.line === w.line && e.n === w.n
      if (sameTarget && sameRest) continue
      store.rewriteEdge(e.id, row, rev)
      if (!sameTarget || e.names !== w.names) mark(w.kind)
      else flags.any = true
    }
    for (const e of old.values()) {
      store.deleteEdge(e.id)
      mark(e.kind)
    }
    return flags
  }

  /** A file's symbols made equal to `defs`: one that is still there (same kind, name and place among its namesakes) keeps its id. */
  function writeNodes(file: number, defs: readonly DefFact[], rev: number, names: Set<string>): boolean {
    const had = new Map<string, { id: number; line: number; end: number; exported: number; name: string }>()
    for (const n of store.nodesOfFile(file)) if (n.kind !== 'file') had.set(`${n.kind}\n${n.name}\n${n.ord}`, n)
    const count = new Map<string, number>()
    const out: DefRef[] = []
    let shape = false
    for (const d of defs) {
      const k0 = `${d.kind}\n${d.name}`
      const ord = count.get(k0) ?? 0
      count.set(k0, ord + 1)
      const key = `${k0}\n${ord}`
      const old = had.get(key)
      let id: number
      if (old) {
        had.delete(key)
        id = old.id
        if (old.line !== d.line || old.end !== d.end || old.exported !== d.exported) store.updateNode(id, { line: d.line, end: d.end, exported: d.exported, rev })
        if (old.exported !== d.exported) shape = true
      } else {
        id = store.insertNode({ file, kind: d.kind, name: d.name, line: d.line, end: d.end, exported: d.exported, ord, rev })
        names.add(d.name)
        shape = true
      }
      out.push({ node: id, file, kind: d.kind, name: d.name, exported: d.exported })
    }
    for (const n of had.values()) {
      store.deleteNode(n.id)
      names.add(n.name)
      shape = true
    }
    indexSetDefs(ix, file, out)
    return shape
  }

  /** A file's names matched to definitions again; true when an edge changed. */
  function writeRefs(file: number, rev: number): boolean {
    const out = store.edgesFrom(file)
    const imports = out.filter((e) => e.kind === 'imports' || e.kind === 'reexports').map((e) => ({ names: namesOf(e.names), dst_file: e.dst_file, kind: e.kind }))
    const bindings = bindingsOf(imports)
    const reach = reachOf(imports)
    const want: Want[] = []
    for (const r of decodeRefs(store.refsOf(file))) {
      const t = resolveRef(ix, file, r.name, !!r.member, bindings, reach)
      if (t) want.push({ kind: 'references', spec: r.name, dst: t.node, dst_file: t.file, dst_dir: null, conf: t.conf, skey: '', names: null, line: r.line, n: r.n })
    }
    return writeEdges(file, out.filter((e) => e.kind === 'references'), want, rev).any
  }

  async function run(onProgress?: (done: number, total: number) => void): Promise<SyncResult> {
    const t0 = Date.now()
    slice = t0
    const scan = await scanProject(root, { git: o.git, maxFiles: o.maxFiles, tick: pace })
    if (closed) throw new Error('closed')

    // ---- What changed how every import resolves? ----
    const rowsByPath = new Map<string, FileRow>(store.allFiles().map((f) => [f.path, f]))
    const stampParts: string[] = [`facts ${MAP_FACTS_VERSION}`]
    const preRead = new Map<string, Read>()
    for (const f of scan.files) {
      if (!isRebuildFile(f.path)) continue
      const row = rowsByPath.get(f.path)
      let hash = row && row.size === f.size && row.mtime === f.mtime ? row.hash : ''
      if (!hash) {
        const r = readOne(f.path, f.size, f.mtime)
        if (!r) continue
        preRead.set(f.path, r)
        hash = r.hash
      }
      stampParts.push(`${f.path} ${hash}`)
    }
    const stamp = hashOf(stampParts.join('\n'))
    const oldStamp = store.meta('stamp')
    let why: string | undefined
    if (oldStamp !== null && oldStamp !== stamp) {
      const before = new Set((store.meta('stampParts') ?? '').split('\n'))
      const moved = stampParts.find((p) => !before.has(p)) ?? [...before].find((p) => p && !stampParts.includes(p)) ?? ''
      why = moved.startsWith('facts ') ? 'the map’s readers changed' : `${moved.split(' ')[0] || 'a project file'} changed`
      store.wipe()
      loadIndex()
      rowsByPath.clear()
      statusCache = null
    }
    const full = rowsByPath.size === 0
    loadAliases(scan.files)

    // ---- 1. Compare with the stored list ----
    const seen = new Set<string>()
    let added: ScanFile[] = []
    const edited: { scan: ScanFile; row: FileRow; read?: Read }[] = []
    let held = 0
    const hold = (r: Read): Read | undefined => {
      held += r.text?.length ?? 0
      return held < 48 * 1024 * 1024 ? r : undefined // a huge batch: read again when its turn comes
    }
    for (const s of scan.files) {
      seen.add(s.path)
      const row = rowsByPath.get(s.path)
      if (!row) added.push(s)
      else if (row.size !== s.size || row.mtime !== s.mtime) {
        const r = preRead.get(s.path) ?? readOne(s.path, s.size, s.mtime)
        if (!r) continue
        if (r.hash === row.hash) store.updateFile(row.id, { size: s.size, mtime: s.mtime }) // touched, not changed
        else edited.push({ scan: s, row, read: hold(r) })
        await pace()
      }
    }
    let gone = [...rowsByPath.values()].filter((f) => !seen.has(f.path))
    const renamed: { row: FileRow; to: ScanFile }[] = []
    const addedRead = new Map<string, Read>()
    if (gone.length && added.length) {
      // 3. A path gone and a new path with the same content: the same file under a new name.
      const byHash = new Map<string, FileRow[]>()
      for (const g of gone) if (g.size > 0 && g.hash) byHash.set(g.hash, [...(byHash.get(g.hash) ?? []), g])
      const still: ScanFile[] = []
      for (const a of added) {
        const r = preRead.get(a.path) ?? readOne(a.path, a.size, a.mtime)
        await pace()
        const twins = r ? (byHash.get(r.hash) ?? []).filter((g) => extOf(g.path) === extOf(a.path)) : []
        const twin = twins.find((g) => g.name === baseOf(a.path)) ?? twins[0]
        if (!r || !twin) {
          const kept = r && hold(r)
          if (kept) addedRead.set(a.path, kept)
          still.push(a)
          continue
        }
        byHash.set(twin.hash, (byHash.get(twin.hash) ?? []).filter((g) => g !== twin))
        renamed.push({ row: twin, to: a })
      }
      added = still
      const took = new Set(renamed.map((r) => r.row.id))
      gone = gone.filter((g) => !took.has(g.id))
    }

    const changed = added.length + edited.length + gone.length + renamed.length > 0
    const result: SyncResult = {
      rev: Number(store.meta('rev') ?? 0), changed, full, ...(why ? { why } : {}),
      added: added.map((a) => a.path), edited: edited.map((e) => e.scan.path), deleted: gone.map((g) => g.path), renamed: renamed.map((r) => ({ from: r.row.path, to: r.to.path })),
      stale: [], parsed: 0, resolvedAgain: 0, moved: 0, refFiles: 0, guarded: 0, truncated: scan.truncated, ms: 0
    }
    if (!changed) {
      if (oldStamp !== stamp || store.meta('updatedAt') === null || (store.meta('truncated') === '1') !== scan.truncated) {
        store.setMeta('stamp', stamp)
        store.setMeta('stampParts', stampParts.join('\n'))
        store.setMeta('truncated', scan.truncated ? '1' : '0')
        if (store.meta('updatedAt') === null) store.setMeta('updatedAt', String(Date.now()))
        statusCache = null
      }
      store.setMeta('checkedAt', String(Date.now()))
      result.ms = Date.now() - t0
      return result
    }

    const rev = result.rev + 1
    result.rev = rev
    store.setMeta('dirty', '1')
    statusCache = null
    const total = added.length + edited.length + renamed.length
    let done = 0
    reading = { done, total }
    const step = (): void => {
      done++
      reading = { done, total }
      if (onProgress && (done % 25 === 0 || done === total)) onProgress(done, total)
    }

    const keys = new Set<string>() // names of the paths and folders that came, went or moved
    const defNames = new Set<string>() // names whose definitions came or went
    const shapeChanged = new Set<number>() // files whose definitions or re-exports changed: their importers match again
    const refFiles = new Set<number>()
    const rewritten = new Set<number>() // files whose own edges this sync wrote: not looked at again in step 5
    const inbound: number[] = [] // edges into files that went or moved
    const touchedDirs = new Set<string>()
    const touch = (rel: string): void => {
      for (const d of ancestorsOf(rel)) touchedDirs.add(d)
    }
    const noteInbound = (file: number): void => {
      for (const e of store.edgesInto(file)) {
        inbound.push(e.id)
        if (e.kind === 'reexports') shapeChanged.add(e.src_file)
      }
    }

    // ---- 2 and 3: what went, what moved, and the new files' rows (so every path is known before anything resolves) ----
    store.tx(() => {
      for (const g of gone) {
        noteInbound(g.id)
        for (const k of keysOfPath(g.path)) keys.add(k)
        for (const d of ix.fileDefs.get(g.id) ?? []) defNames.add(d.name)
        indexSetDefs(ix, g.id, [])
        ix.reexports.delete(g.id)
        ix.fileNode.delete(g.id)
        for (const d of indexRemoveFile(ix, g.id)) keys.add(baseOf(d).toLowerCase())
        store.deleteFile(g.id)
        touch(g.path)
      }
      for (const r of renamed) {
        const id = r.row.id
        noteInbound(id)
        for (const k of [...keysOfPath(r.row.path), ...keysOfPath(r.to.path)]) keys.add(k)
        for (const d of [...indexRemoveFile(ix, id), ...indexAddFile(ix, id, r.to.path)]) keys.add(baseOf(d).toLowerCase())
        const lang = langOf(r.to.path)
        store.updateFile(id, { path: r.to.path, dir: dirOf(r.to.path), name: baseOf(r.to.path), kind: r.row.lang === 'none' ? r.row.kind : fileKindOf(r.to.path, lang), size: r.to.size, mtime: r.to.mtime, rev })
        const node = ix.fileNode.get(id)
        if (node !== undefined) store.updateNode(node, { name: baseOf(r.to.path), rev })
        touch(r.row.path)
        touch(r.to.path)
      }
    })
    const fresh = new Map<string, number>()
    for (let i = 0; i < added.length; i += 400) {
      store.tx(() => {
        for (const a of added.slice(i, i + 400)) {
          const lang = langOf(a.path)
          // mtime -1 and no hash until it is read: a sync cut short here sees it as changed next time.
          const id = store.insertFile({ path: a.path, dir: dirOf(a.path), name: baseOf(a.path), lang, kind: fileKindOf(a.path, lang), size: a.size, mtime: -1, hash: '', parse: 'none', clean: 1, error: null, rev })
          ix.fileNode.set(id, store.insertNode({ file: id, kind: 'file', name: baseOf(a.path), line: 0, end: 0, exported: 0, ord: 0, rev }))
          for (const d of indexAddFile(ix, id, a.path)) keys.add(baseOf(d).toLowerCase())
          for (const k of keysOfPath(a.path)) keys.add(k)
          fresh.set(a.path, id)
          touch(a.path)
        }
      })
      await pace()
    }

    // ---- 3, the rest: a moved file's own edges, resolved from its new place ----
    for (const r of renamed) {
      const id = r.row.id
      const lang = r.row.lang as MapLang
      store.tx(() => {
        const out = store.edgesFrom(id).filter((e) => e.kind !== 'references')
        const want = out.map((e) => wantOf(resolveStored(r.to.path, lang, e), e.kind, e.spec, e.names, e.line, e.n, rev))
        if (writeEdges(id, out, want, rev).reexports) shapeChanged.add(id)
        setReexports(id)
        const raws = (store.stmt('SELECT DISTINCT pattern FROM globs WHERE file = ?').all(id) as unknown as { pattern: string }[]).map((g) => g.pattern)
        store.setGlobs(id, globRows(r.to.path, raws))
      })
      rewritten.add(id)
      refFiles.add(id)
      step()
      await pace()
    }

    // ---- 4. Changed and new files, read ----
    const work: { rel: string; id: number; size: number; mtime: number; prev?: FileRow; read?: Read }[] = [
      ...edited.map((e) => ({ rel: e.scan.path, id: e.row.id, size: e.scan.size, mtime: e.scan.mtime, prev: e.row, read: e.read })),
      ...added.map((a) => ({ rel: a.path, id: fresh.get(a.path) as number, size: a.size, mtime: a.mtime, read: addedRead.get(a.path) }))
    ]
    for (const w of work) {
      await pace()
      if (closed) throw new Error('closed')
      const read = w.read ?? preRead.get(w.rel) ?? readOne(w.rel, w.size, w.mtime)
      w.read = undefined
      if (!read) {
        // Gone since the walk: a new file is taken out again, a changed one is tried on the next sync.
        if (!w.prev) {
          store.tx(() => {
            ix.fileNode.delete(w.id)
            indexRemoveFile(ix, w.id)
            store.deleteFile(w.id)
          })
        }
        step()
        continue
      }
      let facts: FileFacts
      if (read.text === null) facts = NO_FACTS(read.binary ? 'none' : langOf(w.rel))
      else {
        facts = await parsers.parse(w.rel, read.text)
        result.parsed++
      }
      store.tx(() => {
        touch(w.rel)
        const bad = facts.parse === 'failed' || !facts.clean
        const hadGood = !!w.prev && ((w.prev.parse === 'ok' && w.prev.clean === 1) || w.prev.parse === 'stale')
        if (bad && hadGood) {
          // Keep the last good read; try again when it next changes.
          store.updateFile(w.id, { size: w.size, mtime: w.mtime, hash: read.hash, parse: 'stale', clean: 0, error: facts.error ?? 'could not be read', rev })
          store.setWords(w.id, read.text)
          result.stale.push(w.rel)
          return
        }
        store.updateFile(w.id, { lang: facts.lang, kind: fileKindOf(w.rel, facts.lang), size: w.size, mtime: w.mtime, hash: read.hash, parse: facts.parse, clean: facts.clean ? 1 : 0, error: facts.error ?? null, rev })
        if (writeNodes(w.id, facts.defs, rev, defNames)) shapeChanged.add(w.id)
        const want: Want[] = [
          ...facts.imports.map((i) => wantOf(resolveImport(ix, w.rel, i, facts.lang), i.kind as OutKind, i.spec, i.names?.length ? JSON.stringify(i.names) : null, i.line, 1, rev)),
          ...facts.mentions.map((m) => wantOf(resolveMention(ix, w.rel, m.token), 'mentions', m.token, null, m.line, 1, rev))
        ]
        const had = w.prev ? store.edgesFrom(w.id).filter((e) => e.kind !== 'references') : []
        if (writeEdges(w.id, had, want, rev).reexports) shapeChanged.add(w.id)
        setReexports(w.id)
        store.setRefs(w.id, encodeRefs(facts.refs))
        store.setGlobs(w.id, globRows(w.rel, facts.globs))
        store.setWords(w.id, read.text)
        rewritten.add(w.id)
        refFiles.add(w.id)
      })
      step()
    }

    // ---- 5. Other files' edges this batch could move, and only those ----
    const again = async (ids: Iterable<number>): Promise<void> => {
      const reexportsMoved = new Set<number>()
      const langs = new Map<number, MapLang>()
      let n = 0
      for (const id of ids) {
        const e = store.stmt('SELECT * FROM edges WHERE id = ?').get(id) as unknown as EdgeRow | undefined
        if (!e || rewritten.has(e.src_file)) continue
        const from = ix.paths.get(e.src_file)
        if (from === undefined) continue
        if (e.kind === 'references') {
          refFiles.add(e.src_file)
          continue
        }
        let lang = langs.get(e.src_file)
        if (lang === undefined) langs.set(e.src_file, (lang = (store.fileById(e.src_file)?.lang ?? 'text') as MapLang))
        result.resolvedAgain++
        const w = wantOf(resolveStored(from, lang, e), e.kind, e.spec, e.names, e.line, e.n, rev)
        if (w.dst !== e.dst || w.dst_file !== e.dst_file || w.dst_dir !== e.dst_dir || w.conf !== e.conf) {
          store.updateEdge(e.id, w, rev)
          result.moved++
          if (e.kind === 'imports') refFiles.add(e.src_file)
          if (e.kind === 'reexports') {
            reexportsMoved.add(e.src_file)
            shapeChanged.add(e.src_file)
            refFiles.add(e.src_file)
          }
        }
        if (++n % 200 === 0) await pace()
      }
      for (const f of reexportsMoved) setReexports(f)
    }
    if (!full) {
      const look = new Set<number>(inbound)
      if (keys.size) {
        if (keys.size <= 6) {
          for (const k of keys) for (const e of store.edgesByKey(k)) look.add(e.id)
        } else {
          // Many names: one pass over the keyed edges beats a search for each.
          for (const e of store.stmt("SELECT id, skey FROM edges WHERE skey != ''").iterate() as unknown as Iterable<{ id: number; skey: string }>) {
            for (const k of e.skey.split('|')) {
              if (k && keys.has(k)) {
                look.add(e.id)
                break
              }
            }
          }
        }
      }
      await again(look)

      // Names: files that use a name whose definitions came or went, and the importers of files whose definitions or
      // re-exports changed, up through the barrels that pass them on.
      if (defNames.size) {
        if (defNames.size <= 4) {
          for (const n of defNames) for (const f of store.filesUsingName(n)) refFiles.add(f)
        } else {
          for (const r of store.stmt('SELECT file, names FROM refs').iterate() as unknown as Iterable<{ file: number; names: string }>) {
            for (const part of r.names.split(' ')) {
              if (part && defNames.has(part.slice(0, part.indexOf(':')))) {
                refFiles.add(r.file)
                break
              }
            }
          }
        }
      }
      let level = [...shapeChanged]
      const up = new Set(level)
      for (let depth = 0; depth < 4 && level.length; depth++) {
        const next: number[] = []
        for (const f of level) {
          for (const r of store.stmt("SELECT DISTINCT src_file, kind FROM edges WHERE dst_file = ? AND kind IN ('imports', 'reexports')").all(f) as unknown as { src_file: number; kind: string }[]) {
            refFiles.add(r.src_file)
            if (r.kind === 'reexports' && !up.has(r.src_file)) {
              up.add(r.src_file)
              next.push(r.src_file)
            }
          }
        }
        level = next
      }
    } else {
      for (const r of store.stmt('SELECT file FROM refs').all() as unknown as { file: number }[]) refFiles.add(r.file)
    }

    for (const f of refFiles) {
      if (!ix.paths.has(f)) continue
      store.tx(() => writeRefs(f, rev))
      result.refFiles++
      await pace()
    }

    // A last check: nothing may still point at a node or a file that is gone. Step 5 should have left none.
    if (!full && (gone.length || defNames.size)) {
      const dangling = store
        .stmt('SELECT e.id FROM edges e WHERE (e.dst IS NOT NULL AND NOT EXISTS (SELECT 1 FROM nodes n WHERE n.id = e.dst)) OR (e.dst_file IS NOT NULL AND NOT EXISTS (SELECT 1 FROM files f WHERE f.id = e.dst_file))')
        .all() as unknown as { id: number }[]
      result.guarded = dangling.length
      for (const d of dangling) {
        const e = store.stmt('SELECT * FROM edges WHERE id = ?').get(d.id) as unknown as EdgeRow | undefined
        if (!e) continue
        if (e.kind === 'references') store.tx(() => writeRefs(e.src_file, rev))
        else {
          const from = ix.paths.get(e.src_file)
          const lang = (store.fileById(e.src_file)?.lang ?? 'text') as MapLang
          if (from === undefined) store.deleteEdge(e.id)
          else store.updateEdge(e.id, wantOf(resolveStored(from, lang, e), e.kind, e.spec, e.names, e.line, e.n, rev), rev)
        }
      }
    }

    // ---- 6. Folder hashes, from the changed files up ----
    store.tx(() => {
      const dirs = [...touchedDirs].sort((a, b) => b.split('/').length - a.split('/').length || (a < b ? 1 : -1))
      // ('' sorts as one part, like any top folder: it must come last.)
      dirs.sort((a, b) => (a === '' ? 1 : 0) - (b === '' ? 1 : 0))
      for (const d of dirs) {
        const children = [
          ...(store.stmt('SELECT name, hash FROM files WHERE dir = ?').all(d) as unknown as { name: string; hash: string }[]).map((f) => ({ name: f.name, hash: f.hash, dir: false })),
          ...(store.stmt('SELECT path, hash FROM dirs WHERE parent = ? AND path != ?').all(d, d) as unknown as { path: string; hash: string }[]).map((s) => ({ name: baseOf(s.path), hash: s.hash, dir: true }))
        ]
        if (!children.length && d) store.stmt('DELETE FROM dirs WHERE path = ?').run(d)
        else store.stmt('INSERT INTO dirs(path, parent, hash) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET hash = excluded.hash').run(d, dirOf(d), dirHash(children))
      }
      store.stmt("DELETE FROM nodes WHERE kind = 'package' AND NOT EXISTS (SELECT 1 FROM edges e WHERE e.dst = nodes.id)").run()
    })
    await pace()

    // ---- 7. Rank and cluster, once for the batch ----
    rankAndCluster(store)

    store.setMeta('rev', String(rev))
    store.setMeta('stamp', stamp)
    store.setMeta('stampParts', stampParts.join('\n'))
    store.setMeta('truncated', scan.truncated ? '1' : '0')
    store.setMeta('updatedAt', String(Date.now()))
    store.setMeta('checkedAt', String(Date.now()))
    store.setMeta('dirty', '0')
    statusCache = null
    result.ms = Date.now() - t0
    return result
  }

  function status(): MapStatus {
    const rev = Number(store.meta('rev') ?? 0)
    const updatedAt = Number(store.meta('updatedAt') ?? 0)
    const key = `${rev}:${updatedAt}:${running ? 1 : 0}:${reading ? `${reading.done}/${reading.total}` : ''}:${lastError}`
    if (statusCache?.key === key) return statusCache.status
    const s = storedStatus(store, { running: !!running, reading, lastError })
    statusCache = { key, status: s }
    return s
  }

  function dump(): MapDump {
    const paths = new Map<number, string>(ix.paths)
    const nodeKey = new Map<number, string>()
    const nodes: string[] = []
    for (const n of store.stmt('SELECT * FROM nodes').all() as unknown as { id: number; file: number | null; kind: string; name: string; line: number; end: number; exported: number; ord: number }[]) {
      const key = n.file === null ? `pkg:${n.name}` : n.kind === 'file' ? (paths.get(n.file) ?? '?') : `${paths.get(n.file) ?? '?'}#${n.kind}:${n.name}:${n.ord}`
      nodeKey.set(n.id, key)
      nodes.push(n.kind === 'file' || n.file === null ? key : `${key} ${n.line}-${n.end} x${n.exported}`)
    }
    const sorted = (list: string[]): string[] => list.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    return {
      files: sorted(store.allFiles().map((f) => `${f.path} ${f.lang} ${f.kind} ${f.hash} ${f.parse} clean${f.clean}${f.error ? ` (${f.error})` : ''}`)),
      nodes: sorted(nodes),
      edges: sorted(
        (store.stmt('SELECT * FROM edges').all() as unknown as EdgeRow[]).map(
          (e) => `${paths.get(e.src_file) ?? '?'} ${e.kind} ${e.spec} -> ${e.dst === null ? '-' : (nodeKey.get(e.dst) ?? `?${e.dst}`)}${e.dst_dir !== null ? ` [${e.dst_dir}/]` : ''} ${e.conf} ${e.skey} ${e.names ?? ''} L${e.line} n${e.n}`
        )
      ),
      refs: sorted((store.stmt('SELECT file, names FROM refs').all() as unknown as { file: number; names: string }[]).map((r) => `${paths.get(r.file) ?? '?'}:${r.names}`)),
      globs: sorted((store.stmt('SELECT file, dir, pattern FROM globs').all() as unknown as { file: number; dir: string; pattern: string }[]).map((g) => `${paths.get(g.file) ?? '?'}: ${g.dir}/ ${g.pattern}`)),
      dirs: sorted((store.stmt('SELECT path, hash FROM dirs').all() as unknown as { path: string; hash: string }[]).map((d) => `${d.path}/ ${d.hash}`))
    }
  }

  return {
    root,
    store,
    index: ix,
    sync: (opts) => {
      if (closed) return Promise.reject(new Error('closed'))
      running ??= run(opts?.onProgress)
        .then(
          (r) => {
            lastError = ''
            return r
          },
          (e) => {
            lastError = String((e as Error)?.message ?? e).slice(0, 200)
            throw e
          }
        )
        .finally(() => {
          running = null
          reading = null
          statusCache = null
        })
      return running
    },
    busy: () => !!running,
    status,
    dump,
    close: () => {
      if (closed) return
      closed = true
      if (ownParsers) parsers.close()
      try {
        store.close()
      } catch {
        // already closed
      }
    }
  }
}

// Evani.Map: one project's map on disk (docs/evani-map.md, "Storage"). SQLite through node:sqlite, as Evani.Mail's
// archive does (mailStoreCore.ts). Only the map process opens it (evaniMapProcess.ts): one writer, no reader elsewhere.
//
//   files     one row per file: where it is, its size, mtime and content hash (what the next sync compares), how it was
//             read, its rank and its cluster
//   nodes     a file (kind 'file'), a symbol in it, a Markdown heading, or a package the project imports
//   edges     imports, re-exports, references, links and path mentions, each with its confidence. `spec` is the text as
//             written and stays when the edge points at nothing, so a later add, delete or rename can resolve it again;
//             `skey` is what such a change is looked up by (|stem|, |file name|)
//   refs      the names a file uses, in one row (edges exist only for the ones that resolve)
//   globs     folders a computed import or a glob covers
//   words     a contentless full-text index of every text file (is a name written anywhere?); absent without FTS5
//   dirs      a hash per folder from its children (the hash tree)
//   clusters, meta
//
// Electron-free; tests/evaniMapIndex.test.mjs.

import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { MAP_SCHEMA_VERSION, type MapConfidence, type MapEdgeKind, type MapFileKind, type MapNodeKind, type MapParse } from '../shared/evaniMap'

export interface FileRow {
  id: number
  path: string
  dir: string
  name: string
  lang: string
  kind: MapFileKind
  size: number
  mtime: number
  hash: string
  parse: MapParse
  clean: number
  error: string | null
  rev: number
  rank: number
  cluster: number | null
}
export interface NodeRow {
  id: number
  file: number | null
  kind: MapNodeKind
  name: string
  line: number
  end: number
  exported: number
  ord: number
  rev: number
}
export interface EdgeRow {
  id: number
  src: number
  dst: number | null
  src_file: number
  dst_file: number | null
  dst_dir: string | null
  kind: MapEdgeKind
  conf: MapConfidence
  spec: string
  skey: string
  names: string | null
  line: number
  n: number
  rev: number
}
export type NewEdge = Omit<EdgeRow, 'id' | 'rev'>

export interface MapStore {
  readonly file: string
  readonly fts: boolean
  db: DatabaseSync
  /** A prepared statement, kept for the next call with the same text (the other cores' own reads). */
  stmt(sql: string): StatementSync
  tx<T>(fn: () => T): T
  meta(key: string): string | null
  setMeta(key: string, value: string): void
  wipe(): void
  close(): void
  // files
  allFiles(): FileRow[]
  fileById(id: number): FileRow | undefined
  fileByPath(p: string): FileRow | undefined
  insertFile(f: Omit<FileRow, 'id' | 'rank' | 'cluster'>): number
  updateFile(id: number, f: Partial<Omit<FileRow, 'id'>>): void
  deleteFile(id: number): void
  // nodes
  nodesOfFile(file: number): NodeRow[]
  node(id: number): NodeRow | undefined
  insertNode(n: Omit<NodeRow, 'id'>): number
  updateNode(id: number, n: Partial<Omit<NodeRow, 'id'>>): void
  deleteNode(id: number): void
  packageNode(name: string, rev: number): number
  // edges
  edgesFrom(file: number): EdgeRow[]
  edgesInto(file: number): EdgeRow[]
  edgesByKey(key: string): EdgeRow[]
  edgesOfKinds(kinds: readonly MapEdgeKind[]): EdgeRow[]
  insertEdge(e: NewEdge, rev: number): number
  updateEdge(id: number, e: Pick<EdgeRow, 'dst' | 'dst_file' | 'dst_dir' | 'conf'>, rev: number): void
  /** The same edge (its kind and text) with everything else new. */
  rewriteEdge(id: number, e: NewEdge, rev: number): void
  deleteEdge(id: number): void
  // refs, globs, words
  refsOf(file: number): string
  setRefs(file: number, names: string): void
  filesUsingName(name: string): number[]
  setGlobs(file: number, globs: { dir: string; pattern: string }[]): void
  setWords(file: number, text: string | null): void
  filesWithWord(word: string, limit: number): number[] | null
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, dir TEXT NOT NULL, name TEXT NOT NULL, lang TEXT NOT NULL, kind TEXT NOT NULL,
  size INTEGER NOT NULL, mtime INTEGER NOT NULL, hash TEXT NOT NULL, parse TEXT NOT NULL, clean INTEGER NOT NULL DEFAULT 1, error TEXT,
  rev INTEGER NOT NULL DEFAULT 0, rank REAL NOT NULL DEFAULT 0, cluster INTEGER
);
CREATE INDEX IF NOT EXISTS files_dir ON files(dir);
CREATE INDEX IF NOT EXISTS files_hash ON files(hash);
CREATE TABLE IF NOT EXISTS nodes (
  id INTEGER PRIMARY KEY, file INTEGER, kind TEXT NOT NULL, name TEXT NOT NULL, line INTEGER NOT NULL DEFAULT 0, end INTEGER NOT NULL DEFAULT 0,
  exported INTEGER NOT NULL DEFAULT 0, ord INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS nodes_file ON nodes(file);
CREATE INDEX IF NOT EXISTS nodes_name ON nodes(name);
CREATE TABLE IF NOT EXISTS edges (
  id INTEGER PRIMARY KEY, src INTEGER NOT NULL, dst INTEGER, src_file INTEGER NOT NULL, dst_file INTEGER, dst_dir TEXT,
  kind TEXT NOT NULL, conf TEXT NOT NULL, spec TEXT NOT NULL, skey TEXT NOT NULL DEFAULT '', names TEXT, line INTEGER NOT NULL DEFAULT 0,
  n INTEGER NOT NULL DEFAULT 1, rev INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS edges_src ON edges(src_file);
CREATE INDEX IF NOT EXISTS edges_dstfile ON edges(dst_file);
CREATE INDEX IF NOT EXISTS edges_dst ON edges(dst);
CREATE INDEX IF NOT EXISTS edges_dir ON edges(dst_dir) WHERE dst_dir IS NOT NULL;
CREATE TABLE IF NOT EXISTS refs (file INTEGER PRIMARY KEY, names TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS globs (file INTEGER NOT NULL, dir TEXT NOT NULL, pattern TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS globs_file ON globs(file);
CREATE TABLE IF NOT EXISTS dirs (path TEXT PRIMARY KEY, parent TEXT NOT NULL, hash TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS dirs_parent ON dirs(parent);
CREATE TABLE IF NOT EXISTS clusters (id INTEGER PRIMARY KEY, key TEXT NOT NULL, label TEXT NOT NULL, size INTEGER NOT NULL, rank REAL NOT NULL, x REAL NOT NULL DEFAULT 0, y REAL NOT NULL DEFAULT 0);
`
const TABLES = ['files', 'nodes', 'edges', 'refs', 'globs', 'dirs', 'clusters']

const FILE_COLS = ['path', 'dir', 'name', 'lang', 'kind', 'size', 'mtime', 'hash', 'parse', 'clean', 'error', 'rev', 'rank', 'cluster'] as const
const NODE_COLS = ['file', 'kind', 'name', 'line', 'end', 'exported', 'ord', 'rev'] as const

/** Open (and make if missing) a project's map. A map of another format is emptied: the caller reads the project again. */
export function openStore(file: string): MapStore {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -32000;')
  db.exec(SCHEMA)
  let fts = true
  try {
    // (columnsize=0 would be smaller still, but SQLite refuses it together with contentless_delete.)
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(body, content='', contentless_delete=1, detail=none, tokenize="unicode61 tokenchars '_'")`)
  } catch {
    fts = false
  }
  const stmts = new Map<string, StatementSync>()
  const q = (sql: string): StatementSync => {
    let s = stmts.get(sql)
    if (!s) stmts.set(sql, (s = db.prepare(sql)))
    return s
  }
  const meta = (key: string): string | null => (q('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null
  const setMeta = (key: string, value: string): void => void q('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
  const wipe = (): void => {
    for (const t of TABLES) db.exec(`DELETE FROM ${t}`)
    if (fts) db.exec('DELETE FROM words')
    db.exec("DELETE FROM meta WHERE key NOT IN ('schema')")
  }
  if (meta('schema') !== String(MAP_SCHEMA_VERSION)) {
    wipe()
    setMeta('schema', String(MAP_SCHEMA_VERSION))
  }
  let depth = 0
  const tx = <T>(fn: () => T): T => {
    if (depth) return fn()
    db.exec('BEGIN')
    depth++
    try {
      const out = fn()
      db.exec('COMMIT')
      return out
    } catch (e) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // nothing open
      }
      throw e
    } finally {
      depth--
    }
  }
  const setList = (cols: readonly string[]): string => cols.map((c) => `"${c}" = ?`).join(', ')
  const patch = (table: string, id: number, allowed: readonly string[], f: Record<string, unknown>): void => {
    const cols = allowed.filter((c) => f[c] !== undefined)
    if (!cols.length) return
    q(`UPDATE ${table} SET ${setList(cols)} WHERE id = ?`).run(...(cols.map((c) => f[c]) as never[]), id)
  }
  const keyLike = (key: string): string => `%|${key.replace(/[\\%_]/g, (c) => `\\${c}`)}|%`

  return {
    file,
    fts,
    db,
    stmt: q,
    tx,
    meta,
    setMeta,
    wipe,
    close: () => {
      stmts.clear()
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      } catch {
        // a reader elsewhere: the next open folds the log in
      }
      db.close()
    },
    allFiles: () => q('SELECT * FROM files').all() as unknown as FileRow[],
    fileById: (id) => q('SELECT * FROM files WHERE id = ?').get(id) as unknown as FileRow | undefined,
    fileByPath: (p) => q('SELECT * FROM files WHERE path = ?').get(p) as unknown as FileRow | undefined,
    insertFile: (f) =>
      Number(
        q('INSERT INTO files(path, dir, name, lang, kind, size, mtime, hash, parse, clean, error, rev) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(f.path, f.dir, f.name, f.lang, f.kind, f.size, f.mtime, f.hash, f.parse, f.clean, f.error, f.rev)
          .lastInsertRowid
      ),
    updateFile: (id, f) => patch('files', id, FILE_COLS, f as Record<string, unknown>),
    deleteFile: (id) => {
      q('DELETE FROM nodes WHERE file = ?').run(id)
      q('DELETE FROM edges WHERE src_file = ?').run(id)
      q('DELETE FROM refs WHERE file = ?').run(id)
      q('DELETE FROM globs WHERE file = ?').run(id)
      if (fts) q('DELETE FROM words WHERE rowid = ?').run(id)
      q('DELETE FROM files WHERE id = ?').run(id)
    },
    nodesOfFile: (file) => q('SELECT * FROM nodes WHERE file = ? ORDER BY line, id').all(file) as unknown as NodeRow[],
    node: (id) => q('SELECT * FROM nodes WHERE id = ?').get(id) as unknown as NodeRow | undefined,
    insertNode: (n) => Number(q('INSERT INTO nodes(file, kind, name, line, end, exported, ord, rev) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(n.file, n.kind, n.name, n.line, n.end, n.exported, n.ord, n.rev).lastInsertRowid),
    updateNode: (id, n) => patch('nodes', id, NODE_COLS, n as Record<string, unknown>),
    deleteNode: (id) => void q('DELETE FROM nodes WHERE id = ?').run(id),
    packageNode: (name, rev) => {
      const had = q("SELECT id FROM nodes WHERE kind = 'package' AND name = ?").get(name) as { id: number } | undefined
      if (had) return had.id
      return Number(q("INSERT INTO nodes(file, kind, name, rev) VALUES (NULL, 'package', ?, ?)").run(name, rev).lastInsertRowid)
    },
    edgesFrom: (file) => q('SELECT * FROM edges WHERE src_file = ?').all(file) as unknown as EdgeRow[],
    edgesInto: (file) => q('SELECT * FROM edges WHERE dst_file = ?').all(file) as unknown as EdgeRow[],
    edgesByKey: (key) => q("SELECT * FROM edges WHERE skey LIKE ? ESCAPE '\\'").all(keyLike(key)) as unknown as EdgeRow[],
    edgesOfKinds: (kinds) => (kinds.length ? (db.prepare(`SELECT * FROM edges WHERE kind IN (${kinds.map(() => '?').join(',')})`).all(...kinds) as unknown as EdgeRow[]) : []),
    insertEdge: (e, rev) =>
      Number(
        q('INSERT INTO edges(src, dst, src_file, dst_file, dst_dir, kind, conf, spec, skey, names, line, n, rev) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          e.src, e.dst, e.src_file, e.dst_file, e.dst_dir, e.kind, e.conf, e.spec, e.skey, e.names, e.line, e.n, rev
        ).lastInsertRowid
      ),
    updateEdge: (id, e, rev) => void q('UPDATE edges SET dst = ?, dst_file = ?, dst_dir = ?, conf = ?, rev = ? WHERE id = ?').run(e.dst, e.dst_file, e.dst_dir, e.conf, rev, id),
    rewriteEdge: (id, e, rev) =>
      void q('UPDATE edges SET src = ?, dst = ?, dst_file = ?, dst_dir = ?, conf = ?, skey = ?, names = ?, line = ?, n = ?, rev = ? WHERE id = ?').run(e.src, e.dst, e.dst_file, e.dst_dir, e.conf, e.skey, e.names, e.line, e.n, rev, id),
    deleteEdge: (id) => void q('DELETE FROM edges WHERE id = ?').run(id),
    refsOf: (file) => (q('SELECT names FROM refs WHERE file = ?').get(file) as { names: string } | undefined)?.names ?? '',
    setRefs: (file, names) => {
      if (names) q('INSERT INTO refs(file, names) VALUES (?, ?) ON CONFLICT(file) DO UPDATE SET names = excluded.names').run(file, names)
      else q('DELETE FROM refs WHERE file = ?').run(file)
    },
    filesUsingName: (name) => (q("SELECT file FROM refs WHERE instr(names, ?) > 0").all(` ${name}:`) as { file: number }[]).map((r) => r.file),
    setGlobs: (file, globs) => {
      q('DELETE FROM globs WHERE file = ?').run(file)
      for (const g of globs) q('INSERT INTO globs(file, dir, pattern) VALUES (?, ?, ?)').run(file, g.dir, g.pattern)
    },
    setWords: (file, text) => {
      if (!fts) return
      q('DELETE FROM words WHERE rowid = ?').run(file)
      if (text) q('INSERT INTO words(rowid, body) VALUES (?, ?)').run(file, text)
    },
    filesWithWord: (word, limit) => {
      if (!fts) return null
      // A name is one or more words to the index ("viewport-matrix" is viewport and matrix): all of them must be there.
      const terms = (word.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).filter(Boolean)
      if (!terms.length) return []
      try {
        return (q('SELECT rowid AS id FROM words WHERE words MATCH ? LIMIT ?').all(terms.map((t) => `"${t}"`).join(' AND '), limit) as { id: number }[]).map((r) => r.id)
      } catch {
        return null
      }
    }
  }
}

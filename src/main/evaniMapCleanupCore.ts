// Evani.Map: the note Disk Clean Up shows beside an item (docs/evani-map.md, "Disk Clean Up: advice only"). For a file
// or a folder of the project it says one of three things, with why:
//
//   still referenced (by …)  a file outside it imports, re-exports, links to or names something in it; or an import or
//                            link elsewhere is written to exactly its path (an ignored build folder a script starts from);
//   nothing links here       only when all of these hold: no such edge; its name is written in no other file; no glob
//                            or computed import covers it; it is not something tools find by name (an entry, config,
//                            test, instruction or convention file, a dot file or folder); every file that could refer
//                            to it was read cleanly; the map is complete and up to date; untouched for 14 days;
//   unknown                  everything else, with the first of those reasons that applies.
//
// It is advice. Nothing here removes, ticks or decides anything, and Disk Clean Up's own rules never read it
// (tests/evaniMapDisk.test.mjs holds that). Electron-free; tests/evaniMapCleanup.test.mjs.

import fs from 'node:fs'
import path from 'node:path'
import { MAP_RECENT_DAYS, type MapCleanupNote, type MapEdgeKind, type MapStatus } from '../shared/evaniMap'
import { langOf } from './evaniMapParseCore'
import { normalise } from './evaniMapResolveCore'
import { baseOf, dirOf, stemOf } from './evaniMapScanCore'
import type { MapStore } from './evaniMapStoreCore'

export interface CleanupItem {
  /** From the project folder, with / between its parts. */
  rel: string
  isDir: boolean
  /** Its newest change, when the caller knows it (an item the map does not hold). */
  mtime?: number
}
export interface CleanupContext {
  root: string
  status: MapStatus
  now?: number
  /** A file's text for the "is its name written here" check (the tests' stand-in for the disk). */
  readText?: (rel: string) => string | null
}

/** More files than this name it: too common a word to tell anything from. */
const MAX_NAMERS = 40

const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec', 'specs', 'e2e', 'fixtures', '__fixtures__', '__mocks__', 'testdata'])
const NAMED_DIRS = new Set(['src', 'lib', 'bin', 'scripts', 'public', 'static', 'assets', 'resources', 'docs', 'migrations', 'locales', 'i18n', 'android', 'ios', 'examples', 'vendor', 'types'])
const CONFIG_FILE =
  /^(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|(?:ts|js)config(?:\.[\w-]+)?\.json|[\w.-]*\.config\.[cm]?[jt]sx?|Cargo\.(?:toml|lock)|pyproject\.toml|setup\.(?:py|cfg)|requirements[\w.-]*\.txt|Makefile|Dockerfile|docker-compose[\w.-]*\.ya?ml|codemagic\.ya?ml|[\w.-]*\.lock|pnpm-(?:lock|workspace)\.yaml|electron-builder\.\w+|build\.rs|manifest\.json|evani\.(?:json|toml)|go\.(?:mod|sum)|Gemfile|Pipfile|tox\.ini)$/i
const INSTRUCTION_FILE = /^(?:readme|licen[cs]e|notice|changelog|authors|contributing|security|codeowners|claude|agents|third_party_notices|copying|code_of_conduct)(?:[._-][\w.-]*)?(?:\.\w+)?$/i
const ENTRY_STEMS = new Set(['index', 'main', 'lib', 'mod', '__init__', '__main__', 'app', 'server', 'cli', 'preload', 'setup', 'start', 'build'])
const TEST_FILE = /(?:^|[._-])(?:test|tests|spec)(?:[._-]|$)/i

/** Why nothing needs to link to it: tools, builds and people find it by its name or its place. Null: no such reason. */
export function conventionOf(rel: string, isDir: boolean): string | null {
  const segs = rel.split('/')
  const name = segs[segs.length - 1]
  if (segs.some((s) => s.startsWith('.') && s.length > 1)) return 'it is a dot file or inside a dot folder, which tools find by name'
  if (segs.slice(0, isDir ? segs.length : -1).some((s) => TEST_DIRS.has(s.toLowerCase()))) return 'it is a test or a test’s sample files, which a test runner finds by name'
  if (isDir) return NAMED_DIRS.has(name.toLowerCase()) ? 'builds and tools find this folder by its name' : null
  if (CONFIG_FILE.test(name)) return 'it is a config file, which tools find by name'
  if (INSTRUCTION_FILE.test(name)) return 'it is an instruction or convention file, which people and tools find by name'
  if (TEST_FILE.test(name)) return 'it is a test, which a test runner finds by name'
  if (ENTRY_STEMS.has(stemOf(name).toLowerCase()) && langOf(rel) !== 'markdown' && langOf(rel) !== 'none') return 'it looks like an entry file, which is started by name'
  return null
}

const inside = (rel: string, dir: string): boolean => dir === '' || rel === dir || rel.startsWith(`${dir}/`)
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
function globRe(tail: string): RegExp {
  let out = ''
  for (let i = 0; i < tail.length; i++) {
    if (tail.startsWith('**/', i)) {
      out += '(?:.*/)?'
      i += 2
    } else if (tail.startsWith('**', i)) {
      out += '.*'
      i += 1
    } else if (tail[i] === '*') out += '[^/]*'
    else out += escapeRe(tail[i])
  }
  return new RegExp(`^${out}$`, 'i')
}

/** Does a glob (or a computed import, pattern '*') written in `from` reach this item? `dir` is the folder it starts in. */
export function globCovers(g: { dir: string; pattern: string; from: string }, rel: string, isDir: boolean): boolean {
  if (g.pattern === '*') {
    // require(variable) beside it: any code or data file in that folder, never a document or a picture.
    if (isDir) return inside(g.dir, rel)
    return dirOf(rel) === g.dir && rel !== g.from && ['javascript', 'typescript', 'tsx', 'python', 'json'].includes(langOf(rel))
  }
  const segs = g.pattern.replace(/^\/+/, '').split('/').filter((s) => s && s !== '.')
  const star = segs.findIndex((s) => s.includes('*'))
  if (star < 0) return false
  const tail = segs.slice(star)
  if (isDir && g.dir && inside(g.dir, rel)) return true // the pattern starts inside the folder
  if (!inside(rel, g.dir) || rel === g.dir) return isDir && rel === g.dir
  const under = g.dir ? rel.slice(g.dir.length + 1) : rel
  if (!isDir) return globRe(tail.join('/')).test(under)
  // A folder: the pattern reaches into it when its first parts match the folder's own.
  const parts = under.split('/')
  for (let i = 0; i < parts.length; i++) {
    const t = tail[i]
    if (t === undefined) return false
    if (t === '**') return true
    if (!globRe(t).test(parts[i])) return false
  }
  return tail.length > parts.length
}

const KIND_ORDER: MapEdgeKind[] = ['imports', 'reexports', 'references', 'links', 'mentions']
const HOW: Record<MapEdgeKind, string> = { imports: 'imports it', reexports: 're-exports it', references: 'uses what it defines', links: 'links to it', mentions: 'names its path' }
const HOW_DIR: Record<MapEdgeKind, string> = { imports: 'imports a file in it', reexports: 're-exports a file in it', references: 'uses something defined in it', links: 'links into it', mentions: 'names a path in it' }

interface Shared {
  globs?: { dir: string; pattern: string; from: string }[]
  unclean?: Set<number>
  texts: Map<string, string | null>
}

function noteFor(store: MapStore, item: CleanupItem, ctx: CleanupContext, shared: Shared): MapCleanupNote {
  const rel = item.rel.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  const s = ctx.status
  if (s.state !== 'ready') return { verdict: 'unknown', reason: s.state === 'reading' ? 'the map is still reading this project' : s.state === 'off' ? 'the map is switched off' : 'the map has not read this project yet' }
  if (s.truncated) return { verdict: 'unknown', reason: 'the project is larger than the map’s limit, so part of it was not read' }
  if (!rel || rel.startsWith('../')) return { verdict: 'unknown', reason: 'it is outside the project folder' }
  const lo = `${rel}/`
  const hi = `${rel}0` // the character after '/': everything under the folder sorts between the two
  const own = item.isDir ? null : store.fileByPath(rel)
  const within = (p: string): boolean => (item.isDir ? p.startsWith(lo) : p === rel)

  // ---- still referenced: a resolved edge from outside it ----
  type Hit = { path: string; kind: MapEdgeKind }
  const hits: Hit[] = []
  if (own) hits.push(...(store.stmt("SELECT f.path AS path, e.kind AS kind FROM edges e JOIN files f ON f.id = e.src_file WHERE e.dst_file = ? AND e.src_file != ? AND e.conf != 'unresolved' LIMIT 400").all(own.id, own.id) as unknown as Hit[]))
  if (item.isDir) {
    hits.push(
      ...(store
        .stmt("SELECT f.path AS path, e.kind AS kind FROM edges e JOIN files d ON d.id = e.dst_file JOIN files f ON f.id = e.src_file WHERE d.path >= ? AND d.path < ? AND NOT (f.path >= ? AND f.path < ?) AND e.conf != 'unresolved' LIMIT 400")
        .all(lo, hi, lo, hi) as unknown as Hit[]),
      ...(store
        .stmt('SELECT f.path AS path, e.kind AS kind FROM edges e JOIN files f ON f.id = e.src_file WHERE e.dst_dir IS NOT NULL AND (e.dst_dir = ? OR (e.dst_dir >= ? AND e.dst_dir < ?)) AND NOT (f.path >= ? AND f.path < ?) LIMIT 400')
        .all(rel, lo, hi, lo, hi) as unknown as Hit[])
    )
  }

  // ---- who writes its name ----
  const text = (p: string): string | null => {
    if (!shared.texts.has(p)) {
      let t: string | null = null
      if (ctx.readText) t = ctx.readText(p)
      else {
        try {
          const abs = path.join(ctx.root, p)
          t = fs.statSync(abs).size <= 2 * 1024 * 1024 ? fs.readFileSync(abs, 'utf8') : null
        } catch {
          t = null
        }
      }
      if (shared.texts.size > 400) shared.texts.clear()
      shared.texts.set(p, t)
    }
    return shared.texts.get(p) ?? null
  }
  const base = baseOf(rel)
  const stem = stemOf(rel)
  const indexLike = !item.isDir && ENTRY_STEMS.has(stem.toLowerCase())
  // Its name with its ending; without (imports leave it off); for an index file, its folder's name.
  const words = [...new Set([base, ...(!item.isDir && stem !== base && stem.length >= 4 ? [stem] : []), ...(indexLike && dirOf(rel) ? [baseOf(dirOf(rel))] : [])])]
  const namers: string[] = []
  let tooCommon = false
  let noIndex = false
  let uncleanNamer = ''
  shared.unclean ??= new Set((store.stmt("SELECT id FROM files WHERE kind = 'code' AND (clean = 0 OR parse IN ('stale', 'failed'))").all() as unknown as { id: number }[]).map((r) => r.id))
  for (const w of words) {
    const ids = store.filesWithWord(w, MAX_NAMERS + 2)
    if (ids === null) {
      noIndex = true
      continue
    }
    const paths = ids.map((id) => ({ id, path: store.fileById(id)?.path ?? '' })).filter((f) => f.path && !within(f.path))
    if (paths.length > MAX_NAMERS) {
      tooCommon = true
      continue
    }
    const whole = new RegExp(`(?:^|[^A-Za-z0-9_])${escapeRe(w)}(?:[^A-Za-z0-9_]|$)`, 'i')
    for (const f of paths) {
      // An import or a link written to exactly this path, in a file the map could not land it from (an ignored folder).
      if (w === base) {
        for (const e of store.stmt("SELECT spec, kind FROM edges WHERE src_file = ? AND conf = 'unresolved'").all(f.id) as unknown as { spec: string; kind: MapEdgeKind }[]) {
          const spec = e.spec.replace(/[?#].*$/, '')
          const tries = [normalise(`${dirOf(f.path)}/${spec}`), normalise(spec)]
          if (tries.some((t) => t !== null && (t === rel || (item.isDir && t.startsWith(lo))))) hits.push({ path: f.path, kind: e.kind })
        }
      }
      const t = text(f.path)
      if (t !== null && whole.test(t)) {
        if (!namers.includes(f.path)) namers.push(f.path)
        if (shared.unclean.has(f.id)) uncleanNamer ||= f.path
      }
    }
  }

  // A short name without its ending is too common to search everywhere, but a file that could not be read in full and
  // writes it may import it: every possible referrer must have been read cleanly.
  let shortNamer = ''
  if (!item.isDir && stem !== base && stem.length < 4 && shared.unclean.size && !hits.length) {
    const whole = new RegExp(`(?:^|[^A-Za-z0-9_])${escapeRe(stem)}(?:[^A-Za-z0-9_]|$)`, 'i')
    for (const id of store.filesWithWord(stem, 4000) ?? []) {
      if (!shared.unclean.has(id)) continue
      const p = store.fileById(id)?.path ?? ''
      if (!p || within(p)) continue
      const t = text(p)
      if (t !== null && whole.test(t)) {
        shortNamer = p
        break
      }
    }
  }

  if (hits.length) {
    const byPath = new Map<string, MapEdgeKind>()
    for (const h of hits) {
      const had = byPath.get(h.path)
      if (!had || KIND_ORDER.indexOf(h.kind) < KIND_ORDER.indexOf(had)) byPath.set(h.path, h.kind)
    }
    const order = [...byPath].sort((a, b) => KIND_ORDER.indexOf(a[1]) - KIND_ORDER.indexOf(b[1]) || (a[0] < b[0] ? -1 : 1))
    return {
      verdict: 'referenced',
      reason: order.slice(0, 2).map(([p, k]) => `${p} ${(item.isDir ? HOW_DIR : HOW)[k]}`).join('; '),
      by: order.slice(0, 3).map(([p]) => p),
      ...(order.length > 3 ? { more: order.length - 3 } : {})
    }
  }

  // ---- unknown: the first reason that applies ----
  const unknown = (reason: string): MapCleanupNote => ({ verdict: 'unknown', reason })
  const convention = conventionOf(rel, item.isDir)
  if (convention) return unknown(convention)
  if (uncleanNamer) return unknown(`${uncleanNamer} writes its name and could not be read in full, so it may use it`)
  if (namers.length) return unknown(`its name is written in ${namers[0]}${namers.length > 1 ? ` and ${namers.length - 1} more` : ''}`)
  if (tooCommon) return unknown('its name is too common a word to tell whether anything means it')
  if (noIndex) return unknown('this map has no word index, so it cannot tell whether anything names it')
  shared.globs ??= store.stmt('SELECT g.dir AS dir, g.pattern AS pattern, f.path AS "from" FROM globs g JOIN files f ON f.id = g.file').all() as unknown as { dir: string; pattern: string; from: string }[]
  const glob = shared.globs.find((g) => !within(g.from) && globCovers(g, rel, item.isDir))
  if (glob) return unknown(glob.pattern === '*' ? `${glob.from} loads files by a computed path from this folder` : `a pattern in ${glob.from} (${glob.pattern}) covers it`)
  if (shortNamer) return unknown(`${shortNamer} could not be read in full and may use it`)
  const newest = item.isDir
    ? Math.max(item.mtime ?? 0, Number((store.stmt('SELECT MAX(mtime) AS m FROM files WHERE path >= ? AND path < ?').get(lo, hi) as { m: number | null } | undefined)?.m ?? 0))
    : Math.max(item.mtime ?? 0, own?.mtime ?? 0)
  const now = ctx.now ?? Date.now()
  if (!newest) return unknown('the map cannot tell when it last changed')
  if (now - newest < MAP_RECENT_DAYS * 86_400_000) return unknown(`it changed in the last ${MAP_RECENT_DAYS} days`)
  return { verdict: 'unlinked', reason: 'No file imports it, links to it or writes its name, no pattern covers it, and it has not changed in two weeks' }
}

/** The note for each item, in order. Never throws: an item the map cannot judge is "unknown". */
export function cleanupNotes(store: MapStore, items: readonly CleanupItem[], ctx: CleanupContext): MapCleanupNote[] {
  const shared: Shared = { texts: new Map() }
  return items.map((item) => {
    try {
      return noteFor(store, item, ctx, shared)
    } catch (e) {
      return { verdict: 'unknown', reason: `the map could not check it (${String((e as Error)?.message ?? e).slice(0, 80)})` }
    }
  })
}

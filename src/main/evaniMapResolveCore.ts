// Evani.Map: where a piece of text points (docs/evani-map.md, "Resolution"). Pure: it works on an index of the
// project's files and definitions held in memory by the map process (evaniMapIndexCore.ts), never on the disk, so the
// same text resolves the same way in an incremental sync and in a full rebuild.
//
// Every answer carries its confidence (extracted, inferred, unresolved) and `skey`, the names a later add, delete or
// rename is looked up by, so only the edges such a change could move are resolved again.
// Electron-free; tests/evaniMapIndex.test.mjs.

import { builtinModules } from 'node:module'
import type { MapConfidence, MapNodeKind } from '../shared/evaniMap'
import { baseOf, dirOf, stemOf } from './evaniMapScanCore'
import type { MapLang } from './evaniMapParseCore'

export interface DefRef {
  node: number
  file: number
  kind: MapNodeKind
  name: string
  exported: number
}
export interface ReexportRef {
  /** null: `export *`; else the names passed on, as 'name' or 'imported:exported'. */
  names: string[] | null
  dst: number | null
}
export interface MapIndex {
  files: Map<string, number> // path -> file id
  lower: Map<string, number> // lower-case path -> file id
  byBase: Map<string, number[]> // lower-case file name -> file ids
  paths: Map<number, string>
  dirs: Map<string, number> // folder -> how many files are in it or below
  fileNode: Map<number, number> // file id -> its 'file' node
  defs: Map<string, DefRef[]>
  fileDefs: Map<number, DefRef[]>
  reexports: Map<number, ReexportRef[]>
  aliases: { prefix: string; star: boolean; targets: string[] }[]
  baseUrl: string | null
}
export const emptyIndex = (): MapIndex => ({ files: new Map(), lower: new Map(), byBase: new Map(), paths: new Map(), dirs: new Map(), fileNode: new Map(), defs: new Map(), fileDefs: new Map(), reexports: new Map(), aliases: [], baseUrl: null })

export interface Target {
  file: number | null
  dir: string | null
  pkg: string | null
  conf: MapConfidence
  skey: string
}
const NONE = (skey: string): Target => ({ file: null, dir: null, pkg: null, conf: 'unresolved', skey })
const keyOf = (...names: string[]): string => {
  const set = [...new Set(names.map((n) => n.toLowerCase()).filter(Boolean))]
  return set.length ? `|${set.join('|')}|` : ''
}

// ---- Keeping the index in step with the files ----

/** Adds a file; returns the folders that came into being with it. */
export function indexAddFile(ix: MapIndex, id: number, p: string): string[] {
  ix.files.set(p, id)
  ix.lower.set(p.toLowerCase(), id)
  ix.paths.set(id, p)
  const b = baseOf(p).toLowerCase()
  const list = ix.byBase.get(b)
  if (list) list.push(id)
  else ix.byBase.set(b, [id])
  const born: string[] = []
  for (let d = dirOf(p); d; d = dirOf(d)) {
    const n = ix.dirs.get(d) ?? 0
    if (!n) born.push(d)
    ix.dirs.set(d, n + 1)
  }
  return born
}
/** Removes a file; returns the folders that went with it. */
export function indexRemoveFile(ix: MapIndex, id: number): string[] {
  const p = ix.paths.get(id)
  if (p === undefined) return []
  if (ix.files.get(p) === id) ix.files.delete(p)
  if (ix.lower.get(p.toLowerCase()) === id) ix.lower.delete(p.toLowerCase())
  ix.paths.delete(id)
  const b = baseOf(p).toLowerCase()
  const list = (ix.byBase.get(b) ?? []).filter((x) => x !== id)
  if (list.length) ix.byBase.set(b, list)
  else ix.byBase.delete(b)
  const gone: string[] = []
  for (let d = dirOf(p); d; d = dirOf(d)) {
    const n = (ix.dirs.get(d) ?? 1) - 1
    if (n <= 0) {
      ix.dirs.delete(d)
      gone.push(d)
    } else ix.dirs.set(d, n)
  }
  return gone
}
export function indexSetDefs(ix: MapIndex, file: number, defs: DefRef[]): void {
  for (const d of ix.fileDefs.get(file) ?? []) {
    const list = (ix.defs.get(d.name) ?? []).filter((x) => x.node !== d.node)
    if (list.length) ix.defs.set(d.name, list)
    else ix.defs.delete(d.name)
  }
  if (defs.length) ix.fileDefs.set(file, defs)
  else ix.fileDefs.delete(file)
  for (const d of defs) {
    const list = ix.defs.get(d.name)
    if (list) list.push(d)
    else ix.defs.set(d.name, [d])
  }
}

const INDEX_STEMS = new Set(['index', 'mod', '__init__', 'readme', 'lib', 'main'])
/** What a path's arrival, departure or new name is looked up by in other files' edges. */
export function keysOfPath(p: string): string[] {
  const base = baseOf(p).toLowerCase()
  const stem = stemOf(p).toLowerCase()
  const out = new Set([base, stem])
  // "foo.test.ts" is also "foo.test" and "foo" to an import that leaves the ending off.
  if (stem.includes('.')) out.add(stem.slice(0, stem.indexOf('.')))
  if (INDEX_STEMS.has(stem)) {
    const parent = baseOf(dirOf(p)).toLowerCase()
    if (parent) out.add(parent)
  }
  return [...out].filter(Boolean)
}

// ---- Paths ----

/** a/b/../c, ./x, x//y made plain; null when it leaves the project folder. */
export function normalise(p: string): string | null {
  const out: string[] = []
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (!out.length) return null
      out.pop()
    } else out.push(seg)
  }
  return out.join('/')
}
const join = (dir: string, rel: string): string | null => normalise(dir ? `${dir}/${rel}` : rel)

const CODE_EXTS = ['ts', 'tsx', 'd.ts', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'json']
const JS_TO_TS: Record<string, string[]> = { js: ['ts', 'tsx'], jsx: ['tsx'], mjs: ['mts'], cjs: ['cts'] }

function exact(ix: MapIndex, p: string): number | null {
  return ix.files.get(p) ?? ix.lower.get(p.toLowerCase()) ?? null
}
/** A module path as a bundler finds it: as written, .js written for .ts, each ending, then its index file. */
function probeModule(ix: MapIndex, base: string): number | null {
  const hit = exact(ix, base)
  if (hit !== null) return hit
  const m = /\.([cm]?jsx?)$/.exec(base)
  if (m) {
    for (const e of JS_TO_TS[m[1]] ?? []) {
      const swapped = exact(ix, `${base.slice(0, -m[1].length)}${e}`)
      if (swapped !== null) return swapped
    }
  }
  for (const e of CODE_EXTS) {
    const f = exact(ix, `${base}.${e}`)
    if (f !== null) return f
  }
  for (const e of CODE_EXTS) {
    const f = exact(ix, base ? `${base}/index.${e}` : `index.${e}`)
    if (f !== null) return f
  }
  return null
}

const BUILTINS = new Set(builtinModules.map((m) => m.replace(/^node:/, '')))
function packageName(spec: string): string {
  if (spec.startsWith('node:')) return spec
  const parts = spec.split('/')
  const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
  return BUILTINS.has(name) ? `node:${name}` : name
}

// Comments out of JSON text, leaving strings alone ("@/*" in a paths key is not a comment's start).
function stripJsonComments(text: string): string {
  let out = ''
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      out += c
      if (c === '\\') out += text[++i] ?? ''
      else if (c === '"') inString = false
    } else if (c === '"') {
      inString = true
      out += c
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
      out += '\n'
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end < 0 ? text.length : end + 1
    } else out += c
  }
  return out
}

/** tsconfig's paths and baseUrl, read leniently (comments and trailing commas are common in it). */
export function readAliases(tsconfigText: string | null): Pick<MapIndex, 'aliases' | 'baseUrl'> {
  if (!tsconfigText) return { aliases: [], baseUrl: null }
  let cfg: { compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> } }
  try {
    cfg = JSON.parse(stripJsonComments(tsconfigText).replace(/,(\s*[}\]])/g, '$1'))
  } catch {
    return { aliases: [], baseUrl: null }
  }
  const co = cfg?.compilerOptions ?? {}
  const baseUrl = typeof co.baseUrl === 'string' ? (normalise(co.baseUrl) ?? '') : null
  const aliases = Object.entries(co.paths ?? {})
    .filter(([, v]) => Array.isArray(v))
    .map(([k, v]) => ({ prefix: k.replace(/\*$/, ''), star: k.endsWith('*'), targets: v.map((t) => normalise(`${baseUrl ?? ''}/${String(t).replace(/\*$/, '')}`) ?? '') }))
    .sort((a, b) => b.prefix.length - a.prefix.length)
  return { aliases, baseUrl }
}

// ---- Imports and links ----

function resolveJs(ix: MapIndex, from: string, raw: string): Target {
  const spec = raw.replace(/[?#].*$/, '')
  const dir = dirOf(from)
  if (spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../')) {
    const base = join(dir, spec)
    if (base === null) return NONE('')
    const skey = keyOf(stemOf(base) || baseOf(dir), baseOf(base))
    const f = probeModule(ix, base)
    return f === null ? NONE(skey) : { file: f, dir: null, pkg: null, conf: 'extracted', skey }
  }
  if (spec.startsWith('/')) {
    const base = normalise(spec) ?? ''
    const skey = keyOf(stemOf(base), baseOf(base))
    const f = probeModule(ix, base)
    return f === null ? NONE(skey) : { file: f, dir: null, pkg: null, conf: 'inferred', skey }
  }
  for (const a of ix.aliases) {
    if (a.star ? !spec.startsWith(a.prefix) : spec !== a.prefix) continue
    const rest = a.star ? spec.slice(a.prefix.length) : ''
    const skey = keyOf(stemOf(rest || a.targets[0] || ''), baseOf(rest))
    for (const t of a.targets) {
      const f = probeModule(ix, normalise(`${t}/${rest}`) ?? '')
      if (f !== null) return { file: f, dir: null, pkg: null, conf: 'extracted', skey }
    }
    return NONE(skey)
  }
  if (ix.baseUrl !== null) {
    const f = probeModule(ix, normalise(`${ix.baseUrl}/${spec}`) ?? '')
    if (f !== null) return { file: f, dir: null, pkg: null, conf: 'extracted', skey: keyOf(stemOf(spec), baseOf(spec)) }
  }
  return { file: null, dir: null, pkg: packageName(spec), conf: 'extracted', skey: keyOf(stemOf(spec), baseOf(spec)) }
}

// Where a Rust file's child modules live: beside mod.rs, lib.rs and main.rs; under <stem>/ for any other file.
const rustModuleDir = (from: string): string => (['mod', 'lib', 'main'].includes(stemOf(from)) ? dirOf(from) : join(dirOf(from), stemOf(from)) ?? '')
function rustFile(ix: MapIndex, dir: string, name: string): number | null {
  return exact(ix, dir ? `${dir}/${name}.rs` : `${name}.rs`) ?? exact(ix, dir ? `${dir}/${name}/mod.rs` : `${name}/mod.rs`)
}
function crateSrc(ix: MapIndex, from: string): string | null {
  for (let d = dirOf(from); ; d = dirOf(d)) {
    if (ix.files.has(d ? `${d}/Cargo.toml` : 'Cargo.toml')) return d ? `${d}/src` : 'src'
    if (!d) return null
  }
}
function resolveRust(ix: MapIndex, from: string, spec: string): Target {
  if (spec.startsWith('mod:')) {
    const name = spec.slice(4)
    const f = rustFile(ix, rustModuleDir(from), name)
    return f === null ? NONE(keyOf(name)) : { file: f, dir: null, pkg: null, conf: 'extracted', skey: keyOf(name) }
  }
  const segs = spec.slice(4).split('::').filter(Boolean)
  const skey = keyOf(...segs)
  let dir: string | null
  let rest = segs.slice(1)
  if (segs[0] === 'crate') dir = crateSrc(ix, from)
  else if (segs[0] === 'self') dir = rustModuleDir(from)
  else if (segs[0] === 'super') {
    dir = dirOf(rustModuleDir(from))
    while (rest[0] === 'super') {
      dir = dirOf(dir)
      rest = rest.slice(1)
    }
  } else return { file: null, dir: null, pkg: segs[0] ?? spec, conf: 'extracted', skey }
  if (dir === null) return NONE(skey)
  let best: number | null = null
  for (const seg of rest) {
    const f = rustFile(ix, dir, seg)
    if (f === null) break
    best = f
    dir = dir ? `${dir}/${seg}` : seg
  }
  // Nothing deeper: the thing is defined in the module's own file.
  if (best === null && segs[0] === 'crate') best = exact(ix, `${dir}/lib.rs`) ?? exact(ix, `${dir}/main.rs`)
  return best === null ? NONE(skey) : { file: best, dir: null, pkg: null, conf: 'inferred', skey }
}

function pyFile(ix: MapIndex, p: string): number | null {
  return exact(ix, `${p}.py`) ?? exact(ix, `${p}/__init__.py`) ?? exact(ix, `${p}.pyi`)
}
function resolvePython(ix: MapIndex, from: string, spec: string, names: readonly string[]): Target {
  const body = spec.slice(3)
  const dots = /^\.*/.exec(body)?.[0].length ?? 0
  const segs = body.slice(dots).split('.').filter(Boolean)
  const skey = keyOf(...segs, ...names)
  if (dots) {
    let dir = dirOf(from)
    for (let i = 1; i < dots; i++) dir = dirOf(dir)
    const base = [dir, ...segs].filter(Boolean).join('/')
    // "from . import sib": the names may be modules beside it.
    for (const n of segs.length ? [] : names) {
      const f = pyFile(ix, base ? `${base}/${n}` : n)
      if (f !== null) return { file: f, dir: null, pkg: null, conf: 'extracted', skey }
    }
    const f = segs.length ? pyFile(ix, base) : exact(ix, base ? `${base}/__init__.py` : '__init__.py')
    return f === null ? NONE(skey) : { file: f, dir: null, pkg: null, conf: 'extracted', skey }
  }
  for (const root of [dirOf(from), '', 'src', 'lib']) {
    for (let n = segs.length; n >= 1; n--) {
      const f = pyFile(ix, [root, ...segs.slice(0, n)].filter(Boolean).join('/'))
      if (f !== null) return { file: f, dir: null, pkg: null, conf: 'inferred', skey }
    }
  }
  return { file: null, dir: null, pkg: segs[0] ?? body, conf: 'extracted', skey }
}

/** A link written in a document or a package file: beside it, or from the project folder. */
function resolveLink(ix: MapIndex, from: string, spec: string): Target {
  const rooted = spec.startsWith('/')
  const beside = rooted ? null : join(dirOf(from), spec)
  const fromRoot = normalise(spec)
  const skey = keyOf(baseOf(fromRoot ?? spec), stemOf(fromRoot ?? spec))
  for (const [p, conf] of [[beside, 'extracted'], [fromRoot, rooted ? 'extracted' : 'inferred']] as const) {
    if (p === null) continue
    const f = exact(ix, p)
    if (f !== null) return { file: f, dir: null, pkg: null, conf, skey }
    if (p && ix.dirs.has(p)) return { file: exact(ix, `${p}/README.md`) ?? exact(ix, `${p}/index.md`) ?? exact(ix, `${p}/index.html`), dir: p, pkg: null, conf, skey }
  }
  return NONE(skey)
}

export function resolveImport(ix: MapIndex, from: string, fact: { spec: string; kind: string; names?: readonly string[] | null }, lang: MapLang): Target {
  if (fact.kind === 'links') return resolveLink(ix, from, fact.spec)
  if (fact.spec.startsWith('mod:') || fact.spec.startsWith('use:')) return resolveRust(ix, from, fact.spec)
  if (fact.spec.startsWith('py:')) return resolvePython(ix, from, fact.spec, fact.names ?? [])
  if (lang === 'javascript' || lang === 'typescript' || lang === 'tsx') return resolveJs(ix, from, fact.spec)
  return resolveLink(ix, from, fact.spec)
}

// ---- Path mentions ----

/** A path-like token found in a file's text. Always inferred when it lands on something. */
export function resolveMention(ix: MapIndex, from: string, token: string): Target {
  const t = token.replace(/[?#].*$/, '')
  const relative = t.startsWith('./') || t.startsWith('../')
  const rooted = t.startsWith('/')
  const plain = normalise(t)
  const base = baseOf(plain ?? t)
  const skey = keyOf(base, stemOf(base))
  const hasSlash = t.includes('/')
  const tries: (string | null)[] = rooted ? [plain] : relative ? [join(dirOf(from), t)] : [join(dirOf(from), t), plain]
  for (const p of tries) {
    if (!p) continue
    const f = exact(ix, p)
    if (f !== null) return { file: f, dir: null, pkg: null, conf: 'inferred', skey }
    if (ix.dirs.has(p)) return { file: null, dir: p, pkg: null, conf: 'inferred', skey }
    if (hasSlash && !/\.[A-Za-z0-9]{1,10}$/.test(base)) {
      const m = probeModule(ix, p)
      if (m !== null) return { file: m, dir: null, pkg: null, conf: 'inferred', skey }
    }
  }
  if (!relative && !rooted && plain) {
    // The one file whose path ends with it, or (a bare name) the one file called that.
    const same = ix.byBase.get(base.toLowerCase()) ?? []
    const tail = `/${plain.toLowerCase()}`
    const hits = hasSlash ? same.filter((id) => `/${(ix.paths.get(id) ?? '').toLowerCase()}`.endsWith(tail)) : same
    if (hits.length === 1) return { file: hits[0], dir: null, pkg: null, conf: 'inferred', skey }
  }
  return NONE(skey)
}

// ---- Names ----

export interface Binding {
  imported: string // the name in the file it comes from; 'default'; '*' for a namespace
  file: number | null
}
/** What a file's imports bind, by local name. `names` as the parser gives them ('a', 'a:b', 'default:X', '*:ns'). */
export function bindingsOf(imports: readonly { names: readonly string[] | null | undefined; dst_file: number | null; kind: string }[]): Map<string, Binding> {
  const out = new Map<string, Binding>()
  for (const i of imports) {
    if (i.kind !== 'imports') continue
    for (const n of i.names ?? []) {
      const [imported, local = imported] = n.split(':')
      if (local) out.set(local, { imported, file: i.dst_file })
    }
  }
  return out
}

function defIn(ix: MapIndex, file: number, name: string, depth: number): DefRef | null {
  const own = (ix.fileDefs.get(file) ?? []).filter((d) => d.kind !== 'method' && d.kind !== 'heading')
  const hit = name === 'default' ? own.find((d) => d.exported === 2) : own.find((d) => d.name === name)
  if (hit) return hit
  if (depth >= 3) return null
  // A barrel: follow what it passes on.
  for (const r of ix.reexports.get(file) ?? []) {
    if (r.dst === null) continue
    let inner: string | null = null
    if (r.names === null) inner = name === 'default' ? null : name
    else
      for (const n of r.names) {
        const [imported, exported = imported] = n.split(':')
        if (exported === name) inner = imported
        else if (imported === '*' && !n.includes(':')) inner = name
      }
    if (inner === null) continue
    const found = defIn(ix, r.dst, inner, depth + 1)
    if (found) return found
  }
  return null
}

export interface RefTarget {
  node: number
  file: number
  conf: MapConfidence
}
// x.push(), x.slice(): what arrays, strings, maps, promises and streams answer to. Never matched to a project symbol by name.
const EVERYDAY_MEMBERS: ReadonlySet<string> = new Set(
  ('push pop shift unshift slice splice concat join split map filter find findIndex some every includes indexOf forEach reduce flat flatMap fill sort reverse keys values entries has get set add delete clear ' +
    'then catch finally match matchAll replace replaceAll test exec trim trimStart trimEnd startsWith endsWith padStart padEnd repeat toString toFixed toLowerCase toUpperCase localeCompare charAt charCodeAt substring ' +
    'call apply bind emit send write read close open next parse stringify from resolve reject race assign freeze create isArray now floor ceil round random error warn info debug length append remove insert extend update ' +
    'unwrap expect clone iter into as_ref as_str to_string to_owned collect is_some is_none is_ok is_err map_err unwrap_or ok_or contains len is_empty lock await item items strip encode decode format lower upper').split(' ')
)

/** The files a file imports: all of them, and the ones it takes whole (a namespace, a default, a dynamic import, require, a Rust `use`, a Python `import`). */
export interface Reach {
  all: ReadonlySet<number>
  whole: ReadonlySet<number>
}
export function reachOf(imports: readonly { names: readonly string[] | null | undefined; dst_file: number | null; kind: string }[]): Reach {
  const all = new Set<number>()
  const whole = new Set<number>()
  for (const i of imports) {
    if (i.dst_file === null || (i.kind !== 'imports' && i.kind !== 'reexports')) continue
    all.add(i.dst_file)
    if (i.kind === 'imports' && (!i.names?.length || i.names.some((n) => n.startsWith('*:') || n.startsWith('default:')))) whole.add(i.dst_file)
  }
  return { all, whole }
}

/**
 * What a name used in a file means. The file imports that name: the definition it binds (extracted). Otherwise, only
 * among the files it imports, and only when one definition fits (inferred): x.name() may be a method of a class in any
 * of them; a plain name, or x.name of a module taken whole, may be something a whole-imported file defines. A name the
 * file does not get through an import is never matched across the project: `slice` is not the one file that defines a
 * `slice`.
 */
export function resolveRef(ix: MapIndex, fromFile: number, name: string, member: boolean, bindings: ReadonlyMap<string, Binding>, reach: Reach): RefTarget | null {
  const b = member ? undefined : bindings.get(name)
  if (b) {
    if (b.file === null || b.file === fromFile) return null // an outside package, or nothing found: the import edge says it
    if (b.imported !== '*') {
      const d = defIn(ix, b.file, b.imported, 0)
      if (d) return d.file === fromFile ? null : { node: d.node, file: d.file, conf: 'extracted' }
    }
    const fileNode = ix.fileNode.get(b.file)
    return fileNode === undefined ? null : { node: fileNode, file: b.file, conf: 'extracted' }
  }
  if (member && (name.length < 4 || EVERYDAY_MEMBERS.has(name))) return null
  const all =(ix.defs.get(name) ?? []).filter((d) => d.kind !== 'heading' && (member || d.kind !== 'method'))
  if (!all.length || all.some((d) => d.file === fromFile)) return null // its own: nothing to draw
  const hits = all.filter((d) => (d.kind === 'method' ? reach.all.has(d.file) : reach.whole.has(d.file)))
  return hits.length === 1 ? { node: hits[0].node, file: hits[0].file, conf: 'inferred' } : null
}

/** Aider's weights: a long descriptive name counts ten times, one that starts with an underscore a tenth. */
export function nameWeight(name: string): number {
  if (name.startsWith('_')) return 0.1
  return name.length >= 8 && (/[a-z][A-Z]/.test(name) || name.includes('_')) ? 10 : 1
}

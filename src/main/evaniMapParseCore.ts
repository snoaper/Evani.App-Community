// Evani.Map: what one file says (docs/evani-map.md). Given a file's text, the facts the graph is built from:
//
//   defs      what it defines (functions, classes, methods, types, Rust items, Python defs, Markdown headings)
//   imports   what it imports, re-exports or links to, as written (the text is kept so it can be resolved again later)
//   refs      the names it uses (calls, types, JSX elements), counted
//   mentions  path-like text in its strings, comments and prose
//   globs     computed imports and glob patterns, by the folder they cover
//
// Two readers, both local, no AI:
//   es-module-lexer  every JS and TS file first: imports, re-exports and exports in a few ms per MB, whatever the size,
//                    and a template import (import(`./x/${n}.js`)) as the glob ./x/*.js;
//   web-tree-sitter  symbols and names, with small tags.scm-style queries written for this job (@definition.*, @reference.*),
//                    for JS, TS, TSX, Rust, Python and JSON. Markdown is read by a small reader of our own.
// The grammar files are the grammars' own prebuilt .wasm, unchanged (resources/evani-map/grammars; THIRD_PARTY_NOTICES.md).
// Nothing here resolves anything: that is evaniMapResolveCore.ts. Electron-free; tests/evaniMapParse.test.mjs.

import fs from 'node:fs'
import path from 'node:path'
import { Language, Parser, Query, type Node } from 'web-tree-sitter'
import { init as lexerInit, parse as lexerParse } from 'es-module-lexer'
import { MAP_MAX_MENTIONS, MAP_MAX_PARSE_BYTES, MAP_MAX_REFS, type MapFileKind, type MapNodeKind } from '../shared/evaniMap'

export type MapLang = 'javascript' | 'typescript' | 'tsx' | 'rust' | 'python' | 'json' | 'markdown' | 'text' | 'none'

export interface DefFact {
  kind: MapNodeKind
  name: string
  line: number
  end: number
  /** 0 not exported, 1 exported, 2 the default export. */
  exported: 0 | 1 | 2
}
export interface ImportFact {
  /** As written: './store', 'chokidar', 'mod:foo', 'use:crate::a::b', 'py:.mod', 'docs/x.md'. */
  spec: string
  kind: 'imports' | 'reexports' | 'links'
  line: number
  /** What it binds: 'name', 'imported:local', 'default:Local', '*:ns'; for a re-export what it passes on ('*' for all). */
  names?: string[]
  /** Found by a pattern, not the syntax tree (a file too big or too broken for the parser). */
  loose?: boolean
}
export interface RefFact {
  name: string
  n: number
  line: number
  /** Only ever used as x.name(...): it can only mean a method. */
  member?: true
}
export interface MentionFact {
  token: string
  line: number
}
export interface FileFacts {
  lang: MapLang
  /** ok: read; text: words only; none: not read; failed: neither reader could read it. */
  parse: 'ok' | 'text' | 'none' | 'failed'
  /** Its import list is complete (the cleanup rule needs this of every code file). */
  clean: boolean
  error?: string
  defs: DefFact[]
  imports: ImportFact[]
  refs: RefFact[]
  mentions: MentionFact[]
  /** Folder patterns a computed import or a glob covers, as written relative to the file ('./locales/*.js'); '*' alone: its own folder. */
  globs: string[]
}

// ---- What kind of file it is, by its name ----

const CODE_EXT: Record<string, MapLang> = {
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  rs: 'rust', py: 'python', pyi: 'python', json: 'json', jsonc: 'json', md: 'markdown', mdx: 'markdown', markdown: 'markdown'
}
const TEXT_EXT = new Set([
  'css', 'scss', 'sass', 'less', 'html', 'htm', 'xml', 'svg', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'txt', 'sh', 'bash', 'zsh', 'ps1', 'psm1', 'cmd', 'bat', 'java', 'kt', 'kts', 'swift', 'c', 'h',
  'cc', 'cpp', 'hpp', 'cs', 'go', 'rb', 'php', 'lua', 'sql', 'gradle', 'properties', 'plist', 'wsb', 'nsh', 'nsi', 'iss', 'vue', 'svelte', 'astro', 'graphql', 'gql', 'proto', 'tf', 'cmake', 'mk', 'r', 'dart', 'ex',
  'exs', 'erl', 'hs', 'scala', 'clj', 'pl', 'glsl', 'wgsl', 'vert', 'frag', 'hlsl', 'scm', 'lock', 'csv', 'tsv', 'env', 'editorconfig', 'gitignore', 'gitattributes', 'npmrc', 'nvmrc', 'dockerfile', 'webmanifest', 'map', 'log', 'rst', 'adoc', 'tex', 'srt', 'vtt'
])
const ASSET_EXT = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'icns', 'tif', 'tiff', 'psd', 'mp4', 'webm', 'mov', 'mkv', 'avi', 'mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'opus', 'glb', 'gltf', 'fbx', 'obj', 'stl', 'ply', 'blend',
  'ttf', 'otf', 'woff', 'woff2', 'eot', 'zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'jar', 'aar', 'apk', 'aab', 'ipa', 'exe', 'dll', 'so', 'dylib', 'node', 'wasm', 'bin', 'dat', 'db', 'sqlite', 'pdf', 'doc', 'docx', 'xls',
  'xlsx', 'ppt', 'pptx', 'onnx', 'pt', 'safetensors', 'ktx', 'ktx2', 'hdr', 'exr', 'dds', 'msi', 'pdb', 'lib', 'a', 'o', 'class', 'pyc', 'keystore', 'jks', 'pfx', 'p12'
])
/** Extensions a bare name must end with to count as a file name in text ("store.ts", never "path.join"). */
export const KNOWN_EXT: ReadonlySet<string> = new Set([...Object.keys(CODE_EXT), ...TEXT_EXT, ...ASSET_EXT].filter((e) => !['a', 'o', 'r', 'h', 'c', 'pl', 'ex', 'map', 'log', 'env', 'lib', 'bin', 'dat', 'class', 'node', 'lock', 'conf', 'doc', 'pt', 'so', 'hs', 'frag', 'vert', 'tex', 'cc', 'go', 'cs', 'rb', 'db', 'tf', 'mk'].includes(e)))
const CONFIG_NAME = /^(?:package(?:-lock)?\.json|(?:ts|js)config(?:\.[\w-]+)?\.json|[\w.-]*\.config\.[cm]?[jt]s|[\w.-]*rc(?:\.[cm]?js|\.json|\.ya?ml)?|Cargo\.(?:toml|lock)|pyproject\.toml|setup\.(?:py|cfg)|requirements[\w.-]*\.txt|Makefile|Dockerfile|[\w.-]*\.ya?ml|[\w.-]*\.toml|[\w.-]*\.lock|[\w.-]*\.ini|codemagic\.yaml)$/i

export const extOf = (rel: string): string => {
  const name = rel.slice(rel.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

/** Files that hold keys or passwords by their name: listed in the map, never read. */
export const SECRET_NAME = /^(?:\.env(?:\..*)?|.*\.(?:pem|key|pfx|p12|jks|keystore|ppk)|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|(?:.*[._-])?(?:secrets?|credentials?)\.(?:json|ya?ml|toml|txt|env))$/i

export function langOf(rel: string): MapLang {
  const name = rel.slice(rel.lastIndexOf('/') + 1)
  if (SECRET_NAME.test(name)) return 'none'
  const ext = extOf(rel)
  if (CODE_EXT[ext]) return CODE_EXT[ext]
  if (ASSET_EXT.has(ext)) return 'none'
  if (TEXT_EXT.has(ext)) return 'text'
  // No extension, or one nobody listed: text when it looks like text (the caller checks its first bytes).
  return 'text'
}

export function fileKindOf(rel: string, lang: MapLang): MapFileKind {
  const name = rel.slice(rel.lastIndexOf('/') + 1)
  if (lang === 'none') return 'asset'
  if (lang === 'markdown' || /^(?:readme|licen[cs]e|notice|changelog|authors|contributing)(?:\.\w+)?$/i.test(name)) return 'doc'
  if (CONFIG_NAME.test(name) || lang === 'json') return 'config'
  if (lang === 'text') return TEXT_EXT.has(extOf(rel)) && !['txt', 'csv', 'tsv', 'log', 'rst', 'adoc', 'srt', 'vtt'].includes(extOf(rel)) ? 'code' : 'text'
  return 'code'
}

/** Text or not, from its first bytes (a NUL byte: not text). */
export function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 4096)
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true
  return false
}

// ---- Path-like text ----

const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`)>\]]+/gi
const TOKEN_RE = /[\w@~+.*/-]{3,220}/g
const MIME_HEAD = /^(?:text|application|image|audio|video|font|multipart|model|message)\//
const BARE_RE = /^[\w@~+-][\w@~+.-]*\.([A-Za-z][A-Za-z0-9]{0,9})$/

/**
 * The path-like tokens in a piece of text. `loose`: inside code strings, config values and code spans, where a/b is
 * probably a path; otherwise (prose, comments) a token needs a file extension, a ./ start or three segments.
 */
export function pathTokens(text: string, loose: boolean, out: Map<string, number>, lineAt: (index: number) => number, globs?: Set<string>, base = 0): void {
  if (out.size >= MAP_MAX_MENTIONS) return
  const clean = text.includes('://') ? text.replace(URL_RE, (m) => ' '.repeat(m.length)) : text
  TOKEN_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = TOKEN_RE.exec(clean))) {
    let t = m[0]
    if (!t.includes('/') && !t.includes('.')) continue
    if (m.index > 0 && clean[m.index - 1] === ':') continue // the tail of node:assert/strict or C:/Users/…: not a path in this project
    t = t.replace(/^[-+*~]+(?=[\w./])/, '').replace(/[.,;:+~-]+$/, '')
    if (t.length < 3 || /^[\d./-]+$/.test(t) || t.includes('//') || /\.\.\./.test(t)) continue
    if (t.includes('*')) {
      if (globs && t.includes('/') && /[A-Za-z0-9]/.test(t) && globs.size < 60) globs.add(t) // ("/**" alone is a comment's start)
      continue
    }
    if (t.includes('/')) {
      const dir = t.endsWith('/')
      if (dir) t = t.replace(/\/+$/, '')
      const segs = t.split('/')
      const start = segs[0] === '' || segs[0] === '.' || segs[0] === '..' ? 1 : 0
      const real = segs.slice(start).filter((s) => s !== '..' && s !== '.')
      if (!real.length || real.some((s) => !s || s.length > 100)) continue
      if (MIME_HEAD.test(t) && real.length === 2 && !KNOWN_EXT.has(extOf(t))) continue
      if (real.every((s) => /^\d+$/.test(s))) continue
      const last = real[real.length - 1]
      if (segs[0] === '' && real.length === 1 && !KNOWN_EXT.has(extOf(last))) continue // "/div", "/script": the end of a tag, not a path
      const strong = KNOWN_EXT.has(extOf(last)) || segs[0] === '.' || segs[0] === '..' || real.length >= 3
      if (!loose && !strong) continue
      if (!/[A-Za-z]/.test(t)) continue
    } else {
      const b = BARE_RE.exec(t)
      if (!b || !KNOWN_EXT.has(b[1].toLowerCase())) continue
      if (/^\d/.test(t) && /^[\d.]+[A-Za-z]{1,3}$/.test(t)) continue // 1.5x, 2.0s
    }
    if (!out.has(t)) {
      out.set(t, lineAt(base + m.index))
      if (out.size >= MAP_MAX_MENTIONS) return
    }
  }
}

const JOIN_RE = /\b(?:join|resolve)\s*\(([^()]{3,400})\)/g
const ARG_STRING = /^\s*(['"`])([^'"`$\\\n]{1,120})\1\s*$/
/** path.join(root, 'resources', 'workflows') names resources/workflows: runs of string arguments, joined. */
export function joinTokens(text: string, out: Map<string, number>, lineAt: (index: number) => number): void {
  if (!text.includes('join(') && !text.includes('resolve(') && !text.includes('join (')) return
  JOIN_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = JOIN_RE.exec(text)) && out.size < MAP_MAX_MENTIONS) {
    let run: string[] = []
    const flush = (): void => {
      if (run.length >= 2) {
        const t = run.join('/').replace(/\/{2,}/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
        if (t.includes('/') && !t.includes('*') && /[A-Za-z]/.test(t) && !out.has(t)) out.set(t, lineAt(m!.index))
      }
      run = []
    }
    for (const arg of m[1].split(',')) {
      const s = ARG_STRING.exec(arg)
      if (s && /^[\w@~+. /-]+$/.test(s[2]) && s[2] !== '..' && s[2] !== '.') run.push(s[2].trim())
      else flush()
    }
    flush()
  }
}

function lineIndex(text: string): (index: number) => number {
  const starts: number[] = [0]
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1)
  return (index: number): number => {
    let lo = 0
    let hi = starts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (starts[mid] <= index) lo = mid
      else hi = mid - 1
    }
    return lo + 1
  }
}

// ---- JS and TS imports: es-module-lexer ----

// The names an import or re-export clause carries: "a, { b as c, type D }, * as ns".
function clauseNames(clause: string, reexport: boolean): string[] {
  const out: string[] = []
  let body = clause.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ').trim()
  body = body.replace(/^type\s+(?=[\w${*])/, '')
  const ns = /\*\s*(?:as\s+([\w$]+))?/.exec(body)
  if (ns && !body.includes('{')) out.push(reexport ? (ns[1] ? `*:${ns[1]}` : '*') : `*:${ns[1] ?? ''}`)
  else if (ns && body.indexOf('*') < body.indexOf('{')) out.push(`*:${ns[1] ?? ''}`)
  const braces = /\{([^}]*)\}/.exec(body)
  if (braces) {
    for (const part of braces[1].split(',')) {
      const p = part.trim().replace(/^type\s+/, '')
      if (!p) continue
      const as = /^([\w$]+|"[^"]*"|'[^']*')\s+as\s+([\w$]+|"[^"]*"|'[^']*')$/.exec(p)
      if (as) out.push(`${as[1].replace(/['"]/g, '')}:${as[2].replace(/['"]/g, '')}`)
      else if (/^[\w$]+$/.test(p)) out.push(p)
    }
  }
  if (!reexport) {
    const def = /^([\w$]+)\s*(?:,|$)/.exec(body)
    if (def && def[1] !== 'type') out.push(`default:${def[1]}`)
  }
  return out
}

interface LexResult {
  imports: ImportFact[]
  globs: string[]
  exported: Map<string, 1 | 2>
}

function lexJs(text: string, lineAt: (i: number) => number): LexResult {
  const [imports, exports] = lexerParse(text)
  const out: ImportFact[] = []
  const globs: string[] = []
  for (const imp of imports) {
    if (imp.type === 'import-meta') continue
    if (imp.type === 'dynamic') {
      if (imp.probablyTypeOnly && imp.specifier === undefined) continue
      if (imp.specifier === undefined) globs.push('*')
      else if (imp.glob) globs.push(imp.specifier)
      else out.push({ spec: imp.specifier, kind: 'imports', line: lineAt(imp.importStart) })
      continue
    }
    const head = text.slice(imp.importStart, Math.max(imp.importStart, imp.start - 1))
    const reexport = /^export\b/.test(head)
    const clause = head.replace(/^(?:import|export)\b/, '').replace(/\bfrom\s*$/, '')
    const names = clauseNames(clause, reexport)
    out.push({ spec: imp.specifier, kind: reexport ? 'reexports' : 'imports', line: lineAt(imp.importStart), ...(names.length ? { names } : {}) })
  }
  const exported = new Map<string, 1 | 2>()
  for (const e of exports) {
    if (e.type !== 'direct') continue
    const local = e.localName ?? (e.name === 'default' ? undefined : e.name)
    if (local) exported.set(local, e.name === 'default' ? 2 : (exported.get(local) ?? 1))
  }
  return { imports: out, globs, exported }
}

// ---- tree-sitter: the grammars and the queries ----

interface LangSpec {
  wasm: string
  /** tags.scm-style patterns; each is tried alone first, so one a grammar version doesn't know costs only itself. */
  patterns: string[]
  /** Node types that open a scope definitions inside aren't listed from (a function's body). */
  scopes: ReadonlySet<string>
}

const JS_PATTERNS = [
  '(function_declaration name: (identifier) @name) @definition.function',
  '(generator_function_declaration name: (identifier) @name) @definition.function',
  '(class_declaration name: (_) @name) @definition.class',
  '(method_definition name: (property_identifier) @name) @definition.method',
  '(variable_declarator name: (identifier) @name value: [(arrow_function) (function_expression)]) @definition.function',
  '(program (lexical_declaration (variable_declarator name: (identifier) @name) @definition.const))',
  '(program (export_statement declaration: (lexical_declaration (variable_declarator name: (identifier) @name) @definition.const)))',
  '(call_expression function: (identifier) @name) @reference.call',
  '(call_expression function: (member_expression property: (property_identifier) @name)) @reference.member',
  '(new_expression constructor: (identifier) @name) @reference.class',
  '(jsx_opening_element name: (identifier) @name) @reference.jsx',
  '(jsx_self_closing_element name: (identifier) @name) @reference.jsx',
  '(class_heritage (identifier) @name) @reference.class',
  '((call_expression function: (identifier) @fn arguments: (arguments . (string (string_fragment) @spec) .)) @import.require (#eq? @fn "require"))',
  '((call_expression function: (identifier) @fn arguments: (arguments . [(identifier) (template_string) (binary_expression) (call_expression) (member_expression)] .)) @import.computed (#eq? @fn "require"))',
  '(import_statement source: (string (string_fragment) @spec)) @import.static',
  '(export_statement source: (string (string_fragment) @spec)) @import.reexport',
  '(call_expression function: (import) arguments: (arguments . (string (string_fragment) @spec))) @import.dynamic',
  '(comment) @text.comment',
  '(string_fragment) @text.string'
]
const TS_PATTERNS = [
  ...JS_PATTERNS,
  '(interface_declaration name: (type_identifier) @name) @definition.interface',
  '(type_alias_declaration name: (type_identifier) @name) @definition.type',
  '(enum_declaration name: (identifier) @name) @definition.enum',
  '(abstract_class_declaration name: (type_identifier) @name) @definition.class',
  '(internal_module name: (identifier) @name) @definition.module',
  '(function_signature name: (identifier) @name) @definition.function',
  '(extends_clause value: (identifier) @name) @reference.class',
  '(type_identifier) @name @reference.type'
]
const JS_SCOPES = new Set(['function_declaration', 'generator_function_declaration', 'function_expression', 'arrow_function', 'method_definition', 'generator_function'])

const LANGS: Partial<Record<MapLang, LangSpec>> = {
  javascript: { wasm: 'tree-sitter-javascript.wasm', patterns: JS_PATTERNS, scopes: JS_SCOPES },
  typescript: { wasm: 'tree-sitter-typescript.wasm', patterns: TS_PATTERNS, scopes: JS_SCOPES },
  tsx: { wasm: 'tree-sitter-tsx.wasm', patterns: TS_PATTERNS, scopes: JS_SCOPES },
  rust: {
    wasm: 'tree-sitter-rust.wasm',
    patterns: [
      '(function_item name: (identifier) @name) @definition.function',
      '(function_signature_item name: (identifier) @name) @definition.function',
      '(struct_item name: (type_identifier) @name) @definition.struct',
      '(enum_item name: (type_identifier) @name) @definition.enum',
      '(union_item name: (type_identifier) @name) @definition.struct',
      '(trait_item name: (type_identifier) @name) @definition.trait',
      '(type_item name: (type_identifier) @name) @definition.type',
      '(const_item name: (identifier) @name) @definition.const',
      '(static_item name: (identifier) @name) @definition.const',
      '(macro_definition name: (identifier) @name) @definition.macro',
      '(mod_item name: (identifier) @name body: (_)) @definition.module',
      '(call_expression function: (identifier) @name) @reference.call',
      '(call_expression function: (scoped_identifier name: (identifier) @name)) @reference.call',
      '(call_expression function: (field_expression field: (field_identifier) @name)) @reference.member',
      '(macro_invocation macro: (identifier) @name) @reference.call',
      '(type_identifier) @name @reference.type',
      '(mod_item name: (identifier) @spec !body) @import.mod',
      '(use_declaration argument: (_) @spec) @import.use',
      '(line_comment) @text.comment',
      '(block_comment) @text.comment',
      '(string_content) @text.string',
      '(raw_string_literal) @text.string'
    ],
    scopes: new Set(['function_item', 'closure_expression'])
  },
  python: {
    wasm: 'tree-sitter-python.wasm',
    patterns: [
      '(function_definition name: (identifier) @name) @definition.function',
      '(class_definition name: (identifier) @name) @definition.class',
      '(call function: (identifier) @name) @reference.call',
      '(call function: (attribute attribute: (identifier) @name)) @reference.member',
      '(import_statement name: (dotted_name) @spec) @import.py',
      '(import_statement name: (aliased_import name: (dotted_name) @spec)) @import.py',
      '(import_from_statement module_name: (dotted_name) @spec) @import.pyfrom',
      '(import_from_statement module_name: (relative_import) @spec) @import.pyfrom',
      '((call function: (identifier) @fn arguments: (argument_list . [(identifier) (binary_operator) (call) (attribute)])) @import.computed (#any-of? @fn "import_module" "__import__"))',
      '((call function: (attribute attribute: (identifier) @fn) arguments: (argument_list . [(identifier) (binary_operator) (call) (attribute)])) @import.computed (#any-of? @fn "import_module" "__import__"))',
      '(comment) @text.comment',
      '(string_content) @text.string'
    ],
    scopes: new Set(['function_definition', 'lambda'])
  },
  json: { wasm: 'tree-sitter-json.wasm', patterns: ['(string_content) @text.string'], scopes: new Set() }
}

interface Loaded {
  parser: Parser
  query: Query
  spec: LangSpec
}

export interface MapParsers {
  /** The facts of one file. Never throws: a file nothing could read comes back `failed` with why. */
  parse(rel: string, text: string): Promise<FileFacts>
  /** How many files each reader has read (the tests' proof that a rename reads nothing again). */
  counts(): { files: number; trees: number; lexed: number }
  close(): void
}

/** Where the grammar files are: beside the built app's resources, or the checkout's. */
export function grammarDirs(extra: readonly string[] = []): string[] {
  const out = [...extra]
  if (process.env.EVANI_MAP_GRAMMARS) out.push(process.env.EVANI_MAP_GRAMMARS)
  if (typeof __dirname === 'string') out.push(path.join(__dirname, '..', '..', 'resources', 'evani-map', 'grammars'))
  out.push(path.join(process.cwd(), 'resources', 'evani-map', 'grammars'))
  return out
}

let engine: Promise<void> | null = null

export async function createParsers(o: { grammarDir?: string } = {}): Promise<MapParsers> {
  const dir = [...(o.grammarDir ? [o.grammarDir] : []), ...grammarDirs()].find((d) => fs.existsSync(path.join(d, 'tree-sitter-json.wasm')))
  engine ??= Promise.all([Parser.init(), lexerInit()]).then(() => undefined)
  await engine
  const loaded = new Map<MapLang, Loaded | null>()
  const counts = { files: 0, trees: 0, lexed: 0 }

  async function load(lang: MapLang): Promise<Loaded | null> {
    if (loaded.has(lang)) return loaded.get(lang) ?? null
    const spec = LANGS[lang]
    let made: Loaded | null = null
    if (spec && dir) {
      try {
        const language = await Language.load(path.join(dir, spec.wasm))
        const parser = new Parser()
        parser.setLanguage(language)
        // Each pattern alone first: a node name this grammar version doesn't have drops that pattern only.
        const good = spec.patterns.filter((p) => {
          try {
            new Query(language, p).delete()
            return true
          } catch {
            return false
          }
        })
        made = { parser, query: new Query(language, good.join('\n')), spec }
      } catch {
        made = null
      }
    }
    loaded.set(lang, made)
    return made
  }

  async function parse(rel: string, text: string): Promise<FileFacts> {
    counts.files++
    const lang = langOf(rel)
    const facts: FileFacts = { lang, parse: 'text', clean: true, defs: [], imports: [], refs: [], mentions: [], globs: [] }
    if (lang === 'none') return { ...facts, parse: 'none' }
    const lineAt = lineIndex(text)
    const mentions = new Map<string, number>()
    const globs = new Set<string>()
    const isJs = lang === 'javascript' || lang === 'typescript' || lang === 'tsx'
    const isCode = isJs || lang === 'rust' || lang === 'python'

    if (lang === 'markdown') {
      readMarkdown(text, facts, mentions, lineAt)
      finish(facts, mentions, globs)
      facts.parse = 'ok'
      return facts
    }
    if (lang === 'text') {
      const prose = ['txt', 'rst', 'adoc', 'log', 'srt', 'vtt', 'tex'].includes(extOf(rel))
      // A pattern in a script or a config may load files; one in prose or in an ignore list does not.
      pathTokens(text, !prose, mentions, lineAt, prose || /(?:ignore|attributes)$/i.test(rel) ? undefined : globs)
      finish(facts, mentions, globs)
      return facts
    }

    // 1. JS and TS: the lexer's import list, whatever the file's size.
    let lexed: LexResult | null = null
    let lexError = ''
    if (isJs) {
      try {
        lexed = lexJs(text, lineAt)
        counts.lexed++
        facts.imports.push(...lexed.imports)
        for (const g of lexed.globs) globs.add(g)
      } catch (e) {
        lexError = String((e as Error)?.message ?? e).slice(0, 160)
      }
    }

    // 2. The syntax tree: symbols, names, and (when the lexer could not) the imports.
    const l = Buffer.byteLength(text) <= MAP_MAX_PARSE_BYTES ? await load(lang) : null
    let treeClean = false
    let treeError = ''
    if (l) {
      let tree = null
      try {
        tree = l.parser.parse(text)
      } catch (e) {
        treeError = String((e as Error)?.message ?? e).slice(0, 160)
      }
      if (tree) {
        counts.trees++
        try {
          treeClean = !tree.rootNode.hasError
          readTree(l, tree.rootNode, lang, facts, lexed, mentions, globs, lineAt)
        } catch (e) {
          treeError = String((e as Error)?.message ?? e).slice(0, 160)
          treeClean = false
        } finally {
          tree.delete()
        }
      }
    } else if (isCode || lang === 'json') {
      // Too big for the tree (or no grammar): strings by a pattern, so paths in them still count.
      const STR = /(['"`])((?:\\.|(?!\1)[^\\\n]){3,300})\1/g
      let m: RegExpExecArray | null
      while ((m = STR.exec(text)) && mentions.size < MAP_MAX_MENTIONS) pathTokens(m[2], true, mentions, lineAt, globs, m.index + 1)
      if (isJs) {
        const REQ = /\brequire\(\s*(['"])([^'"\n]+)\1\s*\)/g
        while ((m = REQ.exec(text))) facts.imports.push({ spec: m[2], kind: 'imports', line: lineAt(m.index), loose: true })
      }
    }
    if (isJs) joinTokens(text, mentions, lineAt)
    if (rel === 'package.json' || rel.endsWith('/package.json')) packageLinks(text, facts)

    // Read cleanly: the import list is complete. JS and TS: the lexer read it, or the tree has no error. Others: the tree.
    if (isJs) {
      facts.clean = !!lexed || treeClean
      if (!lexed && !l) {
        facts.parse = 'failed'
        facts.error = lexError || treeError || 'could not be read'
      } else {
        facts.parse = 'ok'
        if (!facts.clean) facts.error = lexError || 'syntax errors'
      }
    } else if (isCode) {
      facts.clean = treeClean
      facts.parse = l && !treeError ? 'ok' : 'failed'
      if (!l) facts.error = Buffer.byteLength(text) > MAP_MAX_PARSE_BYTES ? 'too big to read in full' : 'no grammar for it'
      else if (treeError) facts.error = treeError
      else if (!treeClean) facts.error = 'syntax errors'
    } else {
      facts.parse = 'ok' // JSON: its strings are read either way
    }
    finish(facts, mentions, globs)
    return facts
  }

  return {
    parse,
    counts: () => ({ ...counts }),
    close: () => {
      for (const l of loaded.values()) {
        try {
          l?.query.delete()
          l?.parser.delete()
        } catch {
          // already gone
        }
      }
      loaded.clear()
    }
  }
}

function finish(facts: FileFacts, mentions: Map<string, number>, globs: Set<string>): void {
  // An import's own text is an edge already, not a mention as well.
  for (const i of facts.imports) mentions.delete(i.spec)
  facts.mentions = [...mentions].map(([token, line]) => ({ token, line }))
  facts.globs = [...new Set([...facts.globs, ...globs])].slice(0, 80)
  // One import per (kind, spec): the first line, the names together.
  const seen = new Map<string, ImportFact>()
  for (const i of facts.imports) {
    const k = `${i.kind}\n${i.spec}`
    const had = seen.get(k)
    if (!had) seen.set(k, { ...i, ...(i.names ? { names: [...i.names] } : {}) })
    else {
      if (i.names?.length) had.names = [...new Set([...(had.names ?? []), ...i.names])]
      if (!i.loose) delete had.loose
    }
  }
  facts.imports = [...seen.values()]
}

const DEF_KIND: Record<string, MapNodeKind> = {
  function: 'function', class: 'class', method: 'method', interface: 'interface', type: 'type', enum: 'enum', const: 'const', module: 'module', struct: 'struct', trait: 'trait', macro: 'macro'
}
function readTree(l: Loaded, root: Node, lang: MapLang, facts: FileFacts, lexed: LexResult | null, mentions: Map<string, number>, globs: Set<string>, lineAt: (i: number) => number): void {
  const isJs = lang === 'javascript' || lang === 'typescript' || lang === 'tsx'
  const defs = new Map<string, DefFact>()
  const refs = new Map<string, RefFact>()
  const treeImports: ImportFact[] = []
  for (const match of l.query.matches(root)) {
    let tag = ''
    let node: Node | null = null
    let name: Node | null = null
    let spec: Node | null = null
    let fn: Node | null = null
    for (const c of match.captures) {
      if (c.name === 'name') name = c.node
      else if (c.name === 'spec') spec = c.node
      else if (c.name === 'fn') fn = c.node
      else {
        tag = c.name
        node = c.node
      }
    }
    if (!node) continue
    if (tag.startsWith('text.')) {
      if (mentions.size < MAP_MAX_MENTIONS) pathTokens(node.text, tag === 'text.string', mentions, lineAt, tag === 'text.string' ? globs : undefined, node.startIndex)
      continue
    }
    if (tag.startsWith('definition.') && name) {
      const kindWord = tag.slice('definition.'.length)
      let kind = DEF_KIND[kindWord] ?? 'function'
      const id = name.text
      if (!id || id.length > 120) continue
      // Only what the file offers: top-level things and a class's members, never a function's inner helpers.
      if (isScoped(node, l.spec.scopes)) continue
      if (lang === 'python' && kind === 'function' && hasAncestor(node, 'class_definition')) kind = 'method'
      if (lang === 'rust' && kind === 'function' && (hasAncestor(node, 'impl_item') || hasAncestor(node, 'trait_item'))) kind = 'method'
      let exported: 0 | 1 | 2 = 0
      if (isJs) exported = lexed ? (lexed.exported.get(id) ?? 0) : exportedByTree(node)
      else if (lang === 'rust') exported = node.namedChildren.some((c) => c?.type === 'visibility_modifier') ? 1 : 0
      else if (lang === 'python') exported = !id.startsWith('_') && kind !== 'method' ? 1 : 0
      if (kind === 'method') exported = 0
      // A constant only another file can use: an unexported one is the file's own business.
      if (kind === 'const' && !exported) continue
      // "const f = () => …" matches as a function and as a constant: the function wins, whichever came first.
      const key = `${id}\n${node.startPosition.row}\n${kind === 'const' || kind === 'function' ? 'value' : kind}`
      if (defs.get(key)?.kind === 'function') continue
      defs.set(key, { kind, name: id, line: node.startPosition.row + 1, end: node.endPosition.row + 1, exported })
      continue
    }
    if (tag.startsWith('reference.') && name) {
      const id = name.text
      if (id.length < 3 || id.length > 120 || id === 'require') continue
      if (tag === 'reference.jsx' && !/^[A-Z]/.test(id)) continue // <div>: an HTML tag, not a component
      const member = tag === 'reference.member'
      const had = refs.get(id)
      if (had) {
        had.n++
        if (!member) delete had.member
      } else if (refs.size < MAP_MAX_REFS) refs.set(id, { name: id, n: 1, line: name.startPosition.row + 1, ...(member ? { member: true as const } : {}) })
      continue
    }
    if (tag === 'import.computed') {
      globs.add('*') // require(variable), importlib.import_module(name): it may load anything beside it
      continue
    }
    if (tag === 'import.require') {
      if (fn?.text === 'require' && spec) treeImports.push({ spec: spec.text, kind: 'imports', line: node.startPosition.row + 1 })
      continue
    }
    if (!spec) continue
    const line = node.startPosition.row + 1
    if (tag === 'import.static' || tag === 'import.reexport' || tag === 'import.dynamic') {
      // Only when the lexer could not read the file: it is the import list otherwise.
      if (lexed) continue
      const reexport = tag === 'import.reexport'
      const stmt = node.text
      const clause = tag === 'import.dynamic' ? '' : stmt.slice(0, Math.max(0, spec.startIndex - node.startIndex - 1)).replace(/^(?:import|export)\b/, '').replace(/\bfrom\s*$/, '')
      const names = clause ? clauseNames(clause, reexport) : []
      treeImports.push({ spec: spec.text, kind: reexport ? 'reexports' : 'imports', line, ...(names.length ? { names } : {}) })
    } else if (tag === 'import.mod') {
      treeImports.push({ spec: `mod:${spec.text}`, kind: 'imports', line })
    } else if (tag === 'import.use') {
      for (const u of rustUses(spec.text)) treeImports.push({ spec: `use:${u}`, kind: 'imports', line })
    } else if (tag === 'import.py') {
      treeImports.push({ spec: `py:${spec.text}`, kind: 'imports', line })
    } else if (tag === 'import.pyfrom') {
      const names = (node.childrenForFieldName('name') ?? []).map((c) => (c?.type === 'aliased_import' ? (c.childForFieldName('name')?.text ?? '') : (c?.text ?? ''))).filter((s) => /^[\w.]+$/.test(s))
      treeImports.push({ spec: `py:${spec.text.replace(/\s+/g, '')}`, kind: 'imports', line, ...(names.length ? { names } : {}) })
    }
  }
  facts.imports.push(...treeImports)
  facts.defs = [...defs.values()].sort((a, b) => a.line - b.line || a.name.localeCompare(b.name))
  facts.refs = [...refs.values()]
}

function hasAncestor(node: Node, type: string): boolean {
  for (let p = node.parent; p; p = p.parent) if (p.type === type) return true
  return false
}
// Inside a function's body (a method's own node is a scope; its parents must not be).
function isScoped(node: Node, scopes: ReadonlySet<string>): boolean {
  for (let p = node.parent; p; p = p.parent) if (scopes.has(p.type)) return true
  return false
}
function exportedByTree(node: Node): 0 | 1 | 2 {
  for (let p: Node | null = node; p; p = p.parent) {
    if (p.type === 'export_statement') return p.text.startsWith('export default') ? 2 : 1
    if (p.type === 'program') break
  }
  return 0
}

/** `crate::a::{B, c::D}` gives crate::a::B and crate::a::c::D; `x as y` loses its alias; std and friends are left out. */
export function rustUses(arg: string): string[] {
  const out: string[] = []
  const walk = (prefix: string, rest: string): void => {
    const s = rest.trim()
    const brace = s.indexOf('{')
    if (brace < 0) {
      const p = (prefix + s).replace(/\s+as\s+\w+$/, '').replace(/::\*$/, '').replace(/\s+/g, '')
      if (p) out.push(p)
      return
    }
    const head = prefix + s.slice(0, brace).replace(/\s+/g, '')
    const close = s.lastIndexOf('}')
    const inner = s.slice(brace + 1, close < 0 ? s.length : close)
    let depth = 0
    let start = 0
    for (let i = 0; i <= inner.length; i++) {
      const ch = inner[i]
      if (ch === '{') depth++
      else if (ch === '}') depth--
      else if ((ch === ',' && depth === 0) || i === inner.length) {
        const part = inner.slice(start, i).trim()
        if (part === 'self') out.push(head.replace(/::$/, ''))
        else if (part) walk(head, part)
        start = i + 1
      }
    }
  }
  walk('', arg)
  return [...new Set(out)].filter((p) => !/^(?:std|core|alloc)(?:::|$)/.test(p)).slice(0, 40)
}

// ---- package.json: its entry fields are links ----

function packageLinks(text: string, facts: FileFacts): void {
  let pkg: Record<string, unknown>
  try {
    pkg = JSON.parse(text)
  } catch {
    return
  }
  const out = new Set<string>()
  const take = (v: unknown, depth = 0): void => {
    if (typeof v === 'string') {
      if (/^\.{0,2}\/?[\w@~+./-]+$/.test(v) && (v.includes('/') || KNOWN_EXT.has(extOf(v))) && !v.includes('*')) out.add(v)
    } else if (v && typeof v === 'object' && depth < 5) for (const x of Object.values(v as object)) take(x, depth + 1)
  }
  for (const k of ['main', 'module', 'types', 'typings', 'browser', 'bin', 'exports']) take(pkg?.[k])
  for (const spec of out) facts.imports.push({ spec, kind: 'links', line: 1 })
}

// ---- Markdown: headings, links, and paths named in code spans and prose ----

const MD_LINK = /!?\[(?:[^\]\\]|\\.)*\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g
const MD_REF = /^ {0,3}\[[^\]]+\]:\s*<?(\S+?)>?(?:\s|$)/
const HTML_ATTR = /\b(?:src|href)\s*=\s*["']([^"']+)["']/g

function linkTarget(raw: string): string | null {
  let t = raw.trim()
  if (!t || t.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(t) || t.startsWith('//')) return null
  t = t.replace(/[?#].*$/, '')
  try {
    t = decodeURIComponent(t)
  } catch {
    // as written
  }
  return t && t.length <= 300 ? t : null
}

// (A pattern written in a document loads nothing: no globs from here.)
function readMarkdown(text: string, facts: FileFacts, mentions: Map<string, number>, lineAt: (i: number) => number): void {
  const lines = text.split('\n')
  let fence = ''
  let offset = 0
  const links = new Map<string, number>()
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const at = offset
    offset += line.length + 1
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (f) {
      if (!fence) fence = f[1][0]
      else if (f[1][0] === fence) fence = ''
      continue
    }
    if (fence) {
      pathTokens(line, true, mentions, lineAt, undefined, at)
      continue
    }
    const h = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (h) {
      const name = h[2].replace(/[`*_]/g, '').trim().slice(0, 120)
      if (name) facts.defs.push({ kind: 'heading', name, line: i + 1, end: i + 1, exported: 0 })
    }
    let m: RegExpExecArray | null
    MD_LINK.lastIndex = 0
    while ((m = MD_LINK.exec(line))) {
      const t = linkTarget(m[1])
      if (t && !links.has(t)) links.set(t, i + 1)
    }
    const r = MD_REF.exec(line)
    if (r) {
      const t = linkTarget(r[1])
      if (t && !links.has(t)) links.set(t, i + 1)
    }
    HTML_ATTR.lastIndex = 0
    while ((m = HTML_ATTR.exec(line))) {
      const t = linkTarget(m[1])
      if (t && !links.has(t)) links.set(t, i + 1)
    }
    // Code spans are read as code (a/b is a path); the prose around them needs a stronger sign.
    let prose = ''
    let last = 0
    const SPAN = /`([^`\n]+)`/g
    while ((m = SPAN.exec(line))) {
      prose += line.slice(last, m.index) + ' '.repeat(m[0].length)
      last = m.index + m[0].length
      pathTokens(m[1], true, mentions, lineAt, undefined, at + m.index + 1)
    }
    prose += line.slice(last)
    pathTokens(prose.replace(MD_LINK, (s) => ' '.repeat(s.length)), false, mentions, lineAt, undefined, at)
  }
  for (const [spec, line] of links) facts.imports.push({ spec, kind: 'links', line })
}

// Evani.commons: a version's code change (patch.diff), read strictly, and the rules its code is held to
// (docs/evani-commons.md 2.2 and 2.5). Pure: no file, clock, process or network, so the website, Evani.App, the check
// worker and the tests all read a patch the same way.
//
// Why strict (the independent security review of 10 Dec 2026, findings N1 and N2). The old reader started a file only
// at a "diff --git" line and let every later "--- "/"+++ " line rename the section, so one section could carry a second,
// hidden file (a build.rs, a .cargo/config.toml) that `git apply` creates and no check saw. And the code filter matched
// words such as `include_bytes!` only when written out, so a one-line macro read a file of the building PC into a page.
// Now:
//   - splitPatch accepts only what `git diff` itself writes for plain text files: one file per "diff --git a/P b/P"
//     section, its own "--- "/"+++ " pair naming that same file, hunks whose lengths match their headers exactly, and
//     nothing at all between or after the sections. Anything else (a second pair, a traditional patch, a rename, a copy,
//     a mode change, an executable, a link, a binary, an empty file, a carriage return, a line git would skip) throws.
//     What it accepts, git reads the same way; whatever git might read differently, it refuses.
//   - patchProblems holds every file to the engine folders and to the file kinds a version may change, and added Rust
//     code to a deny-by-default filter (rustCodeProblem): only Rust's own harmless macros and attributes and the engine's
//     own reviewed macros, and no path, import or macro that reaches files, the environment, processes, the network or
//     the browser, by any name. The code is lexed as rustc lexes it, so comments and literals' text neither trigger a
//     refusal nor hide code (the false-positive review of 10 Dec 2026: a variable named env, fs, os or net, the engine's
//     stripped! and basic!, a cfg_attr adding allow, and "as column" in a comment were refused although honest).
//   - gitTouchProblem lets a caller that is about to run `git apply` hold git's own account of the patch
//     (`git apply --numstat --summary`) to what splitPatch read, so the checks and git can never disagree on what it
//     touches.
//
//   splitPatch        the patch, file by file (throws plain words when it isn't one `git diff` would write)
//   patchProblems     every reason the patch can't be taken, in plain words (empty: fine)
//   rustCodeProblem   the first reason a .rs file's added code can't be taken, or null
//   cargoSectionProblem  a Cargo.toml's changed lines held to its [features] section, as the hunk (or a base copy that
//                     matches it) shows it, or the first reason
//   cargoChangeProblem   the engine's own Cargo.toml before and after a change: only [features] may differ (the build
//                     paths' ground truth, commonsPatchGate.ts), or the first reason
//   gitTouchProblem   git's numstat and summary held to the files splitPatch read, or null
//   serverBuildPatch  the part of the patch the render build applies: everything but the dev scene
//
// What it can't promise (the trust boundary, docs/evani-commons.md 2.5): a version's Rust is a full programming
// language compiled on the building PC. The filter keeps added code away from compile-time file and environment reads,
// build scripts, procedural macros, its own macros, linking, unsafe code, processes, the file system, the network and
// the browser. It can't see what the engine's own functions do when the code calls them, and code that compiles natively
// (the engine's checks and tests) runs with the rights of the user who builds it. So another maker's version is still
// code from someone else: the owner's approval and a read of what it changes stay part of taking it in.

// Paths a patch may change. examples/proc-field/** is the dev scene: kept for adopters, never in the server's build.
export const PATCH_PATHS = [
  'crates/evani-procedural-lib/',
  'crates/evani-procedural/',
  'crates/evani-material-recipes/',
  'crates/evani-material-nature/',
  'crates/evani-material-proc/',
  'crates/evani-material-layers/',
  'crates/evani-grass/',
  'catalog/procedural/library.json',
  'examples/proc-field/'
] as const
export const DEV_SCENE_PREFIX = 'examples/proc-field/'
export const LIBRARY_JSON = 'catalog/procedural/library.json'
// The most files one patch may change (today's largest changes a few dozen).
export const MAX_PATCH_FILES = 200

// Each part of a path: letters, digits, "_", "-" and ".", never starting with a dot (so never "..", "." or a hidden
// folder such as .cargo or .git), never empty.
const SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/
export const allowedPath = (p: string): boolean => PATCH_PATHS.some((a) => (a.endsWith('/') ? p.startsWith(a) : p === a)) && p.split('/').every((s) => SEGMENT_RE.test(s))

// The kinds of file a version may change: Rust and WGSL sources, a crate's Cargo.toml (its features only) and the
// library's catalogue. Nothing else, so no Trunk.toml (its hooks run programs), no page (index.html copies files), no
// cargo config, toolchain file, script or data a build tool reads as instructions.
export const PATCH_FILE_KINDS = 'Rust (.rs) and shader (.wgsl) files, a Cargo.toml’s features and catalog/procedural/library.json'
function kindProblem(p: string): string | null {
  const name = p.slice(p.lastIndexOf('/') + 1)
  if (name === 'build.rs') return `The patch adds or changes ${p}: build scripts aren’t allowed.`
  if (name === 'Cargo.lock') return 'The patch changes Cargo.lock, which isn’t allowed.'
  if (p === LIBRARY_JSON || name === 'Cargo.toml' || /\.(?:rs|wgsl)$/.test(name)) return null
  return `The patch changes ${p}: an Evani.commons version may change only ${PATCH_FILE_KINDS}.`
}

// ---- The patch, read strictly ----

export interface PatchLine {
  mark: ' ' | '-' | '+'
  text: string
}
export interface PatchHunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: PatchLine[]
}
export interface PatchFile {
  path: string // the file this section changes (the same before and after: a version never renames)
  oldPath: string // the same path (kept for older callers)
  status: 'added' | 'modified' | 'deleted'
  text: string // this file's whole section of the diff, exactly as written
  added: string[]
  removed: string[]
  hunks: PatchHunk[]
}

const HEAD_RE = /^diff --git a\/(\S+) b\/(\S+)$/
const HUNK_RE = /^@@ -(\d{1,9})(?:,(\d{1,9}))? \+(\d{1,9})(?:,(\d{1,9}))? @@(?: .*)?$/
const INDEX_RE = /^index [0-9a-f]{7,64}\.\.[0-9a-f]{7,64}(?: 100644)?$/
const PATH_CHARS = /^[A-Za-z0-9._/-]+$/
const short = (s: string, n = 80): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

// Splits a unified git diff into its files. Throws plain words when it isn't exactly what `git diff` writes for plain
// text files (see the top of this file).
export function splitPatch(diff: string): PatchFile[] {
  if (!diff.trim()) return []
  if (diff.includes('\r')) throw new Error('patch.diff must use plain line ends (no carriage returns), as git diff writes it.')
  if (!diff.endsWith('\n')) throw new Error('patch.diff must end with a line end, as git diff writes it.')
  const lines = diff.slice(0, -1).split('\n')
  const files: PatchFile[] = []
  const seen = new Set<string>()
  let i = 0
  while (i < lines.length) {
    const start = i
    const head = HEAD_RE.exec(lines[i])
    if (!head) {
      if (i === 0) throw new Error('patch.diff must be a git diff: every file starts with "diff --git a/<path> b/<path>", and nothing comes before it.')
      throw new Error(`patch.diff line ${i + 1} isn’t the start of a file’s change ("diff --git a/<path> b/<path>"): nothing may come between or after the files’ changes, so no file can hide inside another’s section.`)
    }
    const [, a, b] = head
    if (a !== b) throw new Error(`patch.diff renames or copies ${short(a)} to ${short(b)}, which an Evani.commons version may not do.`)
    const p = a
    if (!PATH_CHARS.test(p)) throw new Error(`patch.diff names a path with characters a version may not use (${short(p)}).`)
    if (seen.has(p)) throw new Error(`patch.diff changes ${short(p)} twice.`)
    seen.add(p)
    i++
    // The extended header: only an index line and a plain file's creation or removal (mode 100644).
    let status: PatchFile['status'] = 'modified'
    let indexSeen = false
    while (i < lines.length && !lines[i].startsWith('--- ') && !lines[i].startsWith('diff --git ')) {
      const l = lines[i]
      if (INDEX_RE.test(l) && !indexSeen) indexSeen = true
      else if (l === 'new file mode 100644' && status === 'modified' && !indexSeen) status = 'added'
      else if (l === 'deleted file mode 100644' && status === 'modified' && !indexSeen) status = 'deleted'
      else if (/^(?:GIT binary patch|Binary files )/.test(l)) throw new Error(`The patch has a binary change in ${short(p)}, which isn’t allowed.`)
      else if (/^(?:new file mode|deleted file mode|old mode|new mode) 12/.test(l)) throw new Error(`The patch makes ${short(p)} a link, which isn’t allowed.`)
      else throw new Error(`patch.diff changes ${short(p)} in a way an Evani.commons version may not (“${short(l, 50)}”): only plain text files, never a rename, a copy, a mode change, an executable, a link or a binary file.`)
      i++
    }
    if (i >= lines.length || !lines[i].startsWith('--- ')) throw new Error(`patch.diff names no changed lines for ${short(p)} (an empty file, a mode change or a binary file), which a version may not carry.`)
    const want = status === 'added' ? ['--- /dev/null', `+++ b/${p}`] : status === 'deleted' ? [`--- a/${p}`, '+++ /dev/null'] : [`--- a/${p}`, `+++ b/${p}`]
    if (lines[i] !== want[0] || lines[i + 1] !== want[1]) throw new Error(`patch.diff’s section for ${short(p)} names another file than its header (“${short(lines[i], 60)}”${lines[i + 1] !== undefined ? `, “${short(lines[i + 1], 60)}”` : ''}): each section changes exactly the one file it starts with.`)
    i += 2
    const hunks: PatchHunk[] = []
    const added: string[] = []
    const removed: string[] = []
    while (i < lines.length && lines[i].startsWith('@@')) {
      const m = HUNK_RE.exec(lines[i])
      if (!m) throw new Error(`patch.diff has a hunk header it can’t read in ${short(p)} (line ${i + 1}).`)
      const h: PatchHunk = { oldStart: Number(m[1]), oldLines: m[2] === undefined ? 1 : Number(m[2]), newStart: Number(m[3]), newLines: m[4] === undefined ? 1 : Number(m[4]), lines: [] }
      if ((status === 'added' && (h.oldLines !== 0 || h.oldStart !== 0)) || (status === 'deleted' && (h.newLines !== 0 || h.newStart !== 0))) throw new Error(`patch.diff has a hunk in ${short(p)} that doesn’t fit a ${status === 'added' ? 'new' : 'removed'} file (line ${i + 1}).`)
      i++
      let olds = 0
      let news = 0
      let changed = 0
      let lastWasLine = false
      // Exactly the lines its header counts, as git reads them: a "\ No newline at end of file" only right after a
      // line (and once after the hunk's last line).
      const noEol = (l: string | undefined): boolean => l !== undefined && l.startsWith('\\ ') && l.length >= 12
      while (olds < h.oldLines || news < h.newLines) {
        if (i >= lines.length) throw new Error(`patch.diff ends inside a hunk of ${short(p)}.`)
        const l = lines[i]
        if (l.startsWith('\\')) {
          if (!noEol(l) || !lastWasLine) throw new Error(`patch.diff has a line it can’t read in a hunk of ${short(p)} (line ${i + 1}).`)
          lastWasLine = false
          i++
          continue
        }
        // An empty context line written without its space, which git also reads as context.
        const mark = l === '' ? ' ' : l[0]
        if (mark !== ' ' && mark !== '-' && mark !== '+') throw new Error(`patch.diff has a line it can’t read in a hunk of ${short(p)} (line ${i + 1}).`)
        const text = l.slice(1)
        h.lines.push({ mark, text })
        if (mark !== '+') olds++
        if (mark !== '-') news++
        if (mark === '+') {
          added.push(text)
          changed++
        } else if (mark === '-') {
          removed.push(text)
          changed++
        }
        lastWasLine = true
        i++
      }
      if (olds !== h.oldLines || news !== h.newLines) throw new Error(`patch.diff has a hunk of ${short(p)} whose length doesn’t match its header.`)
      if (lastWasLine && noEol(lines[i])) i++
      if (changed === 0) throw new Error(`patch.diff has a hunk of ${short(p)} that changes nothing.`)
      hunks.push(h)
    }
    if (hunks.length === 0) throw new Error(`patch.diff names no changed lines for ${short(p)}.`)
    if (i < lines.length && !lines[i].startsWith('diff --git ')) throw new Error(`patch.diff line ${i + 1} comes after ${short(p)}’s change but isn’t another file’s change ("diff --git"): nothing may come between or after the files’ changes, so no file can hide inside another’s section.`)
    files.push({ path: p, oldPath: p, status, text: lines.slice(start, i).join('\n') + '\n', added, removed, hunks })
    if (files.length > MAX_PATCH_FILES) throw new Error(`patch.diff changes more than ${MAX_PATCH_FILES} files.`)
  }
  return files
}

// ---- Added Rust code: deny by default ----
//
// Each hunk is read as the file reads after it (its context and added lines in order) and lexed as rustc lexes it
// (readRust): comments, and the insides of string and character literals, become spaces (every offset kept), so they
// can neither trigger a refusal nor hide code. A hunk that may start inside an engine string or block comment (any hunk
// git doesn't pin to the file's first line) is read from every start that could be true (in code, in a string, in a raw
// string with each count of "#" its text could close, in a block comment at each depth its text could close), and any
// reading's refusal counts. Only what touches an added line counts. The rules (docs/evani-commons.md 2.5):
//   - a macro call: only Rust's own harmless ones (ALLOWED_MACROS) and the engine's own reviewed ones (ENGINE_MACROS),
//     called by their bare name; `stripped!` only with "../shaders/<name>.wgsl" literals (it is include_str!);
//   - an attribute: only a plain name on ALLOWED_ATTRIBUTES; `cfg_attr` only when every attribute it adds is too;
//   - std::process, std::fs, std::net, std::os, std::ffi and std::env: refused as a path's later part (`::fs`), as a
//     path's start (`fs::`; in a file the patch adds whole, allowed only when that file binds the name itself from crate,
//     self or super and has no glob import), and as an import's piece (`use std::{io, fs}`); a plain name (`let env`,
//     `(end, fs, u)`, `net: &Net`) is just a name;
//   - in an import: no piece renamed to an allowed macro's or attribute's name, and no engine macro's name at all;
//   - the words below (BANNED_CODE) in code, and a block comment.

// The macros added code may call: Rust's own, none of which reads a file, the environment or anything outside the code.
export const ALLOWED_MACROS: ReadonlySet<string> = new Set(['assert', 'assert_eq', 'assert_ne', 'debug_assert', 'debug_assert_eq', 'debug_assert_ne', 'format', 'format_args', 'vec', 'matches', 'write', 'writeln', 'print', 'println', 'eprint', 'eprintln', 'panic', 'unreachable', 'unimplemented', 'todo', 'concat', 'stringify', 'cfg', 'line', 'column', 'dbg', 'compile_error'])
// The engine's own macros (every macro_rules! in the crates a version may change, read from the engine's source; the
// test commonsEngineMacros holds this list to that source when the engine's checkout is on the PC). Each was read by
// hand; a version can't define or import a macro, so these names can only mean the engine's own.
export const ENGINE_MACROS: ReadonlyMap<string, string> = new Map([
  ['basic', 'crates/evani-procedural-lib/src/lib.rs: registers one generator behind its Cargo feature; its arguments are ordinary code, read like any other'],
  ['glow_read', 'crates/evani-material-proc/src/shader.rs: concat! of its two literals into WGSL text'],
  ['stripped', 'crates/evani-material-recipes/src/shader.rs: include_str! of a WGSL file with its comments stripped, so only with "../shaders/<name>.wgsl" literals']
])
// The one argument shape `stripped!` takes: one or two plain string literals naming a WGSL file in the crate's own shaders
// folder (every call in the engine has this shape).
const SHADER_LITERAL = /^\.\.\/shaders\/[A-Za-z0-9_-]+\.wgsl$/
// The attributes added code may use (#[…] and #![…]): none of them links, renames a symbol, loads a module from a path
// or turns on an unstable feature. `cfg_attr` is read apart: allowed only when every attribute it adds is on this list.
export const ALLOWED_ATTRIBUTES: ReadonlySet<string> = new Set(['cfg', 'derive', 'inline', 'allow', 'warn', 'deny', 'forbid', 'expect', 'test', 'ignore', 'should_panic', 'must_use', 'repr', 'doc', 'cold', 'track_caller', 'non_exhaustive', 'deprecated', 'rustfmt', 'clippy'])
// The modules that reach files, the environment, processes or the network.
export const SYSTEM_MODULES: readonly string[] = ['process', 'fs', 'net', 'os', 'ffi', 'env']
const SYSTEM_WORDS = 'std::process, std::fs, std::net, std::os, std::ffi or std::env'
// Words that come before "!(" without being a macro's name (`if !(a)`, `return !(b)`).
const NOT_MACROS = new Set(['if', 'while', 'return', 'match', 'in', 'else', 'break', 'yield', 'move', 'let', 'for', 'loop', 'where', 'as', 'mut', 'ref', 'box', 'dyn', 'impl', 'continue', 'async', 'static', 'const', 'type', 'use', 'pub', 'crate', 'super', 'self', 'Self', 'await'])

// Refused in code (never in a comment or a literal's text), whatever surrounds them.
const BANNED_CODE: readonly [RegExp, string][] = [
  [/\bconcat_idents\b/, 'concat_idents!'],
  [/\b(?:macro_rules|macro)\b/, 'a macro of its own (macro_rules!)'],
  [/\bproc_macro\b/, 'proc_macro'],
  [/\bunsafe\b/, 'unsafe'],
  [/\bextern\b/, 'extern'],
  [/\b(?:global_|naked_)?asm\b/, 'asm!'],
  [/\b(?:wasm_bindgen|web_sys|js_sys|gloo)\b/, 'wasm_bindgen, web_sys or js_sys (the browser around the page)'],
  [/\b(?:Command|TcpStream|TcpListener|UdpSocket|OpenOptions)\b/, 'Command, TcpStream, TcpListener, UdpSocket or OpenOptions']
]
const MODULE_ALT = SYSTEM_MODULES.join('|')
// `::fs` (a later part of a path) and `fs::` (a path's start). Rust allows spaces around `::`.
const MODULE_AFTER_PATH = new RegExp(String.raw`::\s*(?:${MODULE_ALT})\b`, 'g')
const MODULE_PATH_START = new RegExp(String.raw`(?<![A-Za-z0-9_])(${MODULE_ALT})\s*::`, 'g')
// A macro call: its name, "!", then "(", "[" or "{" (spaces and line ends between; comments are already spaces).
const MACRO_RE = /(?<![A-Za-z0-9_])([A-Za-z_][A-Za-z0-9_]*)\s*!\s*[(\[{]/g
// An attribute's start: "#", an optional "!", then "[".
const ATTRIBUTE_START = /#\s*!?\s*\[/g
// A "#", "#!", "#[" or "#![" that nothing but spaces follows to the end of the hunk (not a raw string's closing `"#`):
// the attribute's name is out of sight. And a "name!" likewise: its "(" is out of sight. And a hunk whose first code is
// "!(": its macro's name is out of sight.
const TRAILING_HASH = /(?<!")#\s*!?\s*\[?\s*$/
const TRAILING_BANG = /[A-Za-z0-9_]\s*!\s*$/
const LEADING_BANG = /^\s*!\s*(?:[(\[{]|$)/
const ID_START = /[\p{XID_Start}_]/u
const ID_CONTINUE = /\p{XID_Continue}/u
// Rust's own whitespace that a JavaScript \s doesn't cover (NEL, left-to-right and right-to-left marks).
const RUST_ONLY_SPACE = /[\u0085‎‏]/g

// Where a reading starts: in code, inside a string ("…", b"…" or c"…"), inside a raw string closed by `"` and `hashes`
// times "#", or inside a block comment `depth` deep.
export type RustStart = { at: 'code' } | { at: 'string' } | { at: 'raw'; hashes: number } | { at: 'comment'; depth: number }
export interface RustReading {
  code: string // the text with comments, literals' insides and raw identifiers' `r#` turned to spaces (line ends kept)
  blocks: [number, number][] // the block comments
  raw: ReadonlySet<number> // where each raw identifier's name starts (`r#let` is a name, not a keyword)
}

// Lexes Rust as rustc's lexer does (rustc_lexer: comments nest, strings take escapes, raw strings close on `"` and their
// count of "#", `'` opens a character literal unless a lifetime's name follows). Pure; the offsets are the text's.
export function readRust(s: string, start: RustStart = { at: 'code' }): RustReading {
  const out = s.replace(RUST_ONLY_SPACE, ' ').split('')
  const n = s.length
  const blank = (a: number, b: number): void => {
    for (let k = Math.max(0, a); k < Math.min(b, n); k++) if (out[k] !== '\n') out[k] = ' '
  }
  const blocks: [number, number][] = []
  const raw = new Set<number>()
  const charAt = (i: number): string => {
    const cp = s.codePointAt(i)
    return cp === undefined ? '' : String.fromCodePoint(cp)
  }
  const idEnd = (j: number): number => {
    while (j < n) {
      const d = charAt(j)
      if (!ID_CONTINUE.test(d)) break
      j += d.length
    }
    return j
  }
  // From just after an opening quote: the closing quote's index (n when there is none).
  const quoted = (i: number): number => {
    while (i < n) {
      if (s[i] === '"') return i
      i += s[i] === '\\' ? 2 : 1
    }
    return n
  }
  const rawClose = (i: number, hashes: number): number => {
    const k = s.indexOf('"' + '#'.repeat(hashes), i)
    return k < 0 ? n : k
  }
  // From just after a block comment's opening: the index after its closing (n when there is none).
  const blockEnd = (i: number, depth: number): number => {
    while (i < n) {
      if (s.startsWith('/*', i)) {
        depth++
        i += 2
      } else if (s.startsWith('*/', i)) {
        depth--
        i += 2
        if (depth === 0) return i
      } else i++
    }
    return n
  }
  // At a "'": a lifetime (`'a`, `'static`) or a character literal (`'x'`, `'\''`, `'"'`). Returns the index after it.
  const quote = (i: number): number => {
    const a = charAt(i + 1)
    if (a === '') return n
    const b = s[i + 1 + a.length]
    if (b !== "'" && (ID_START.test(a) || /[0-9]/.test(a))) {
      let j = i + 1
      if (s.startsWith('r#', j) && ID_START.test(charAt(j + 2))) j += 2
      j = idEnd(j)
      if (s[j] === "'") {
        blank(i + 1, j)
        return j + 1
      }
      return j
    }
    if (a !== '\\' && b === "'") {
      blank(i + 1, i + 1 + a.length)
      return i + 2 + a.length
    }
    let j = i + 1
    while (j < n) {
      const c = s[j]
      if (c === "'") {
        blank(i + 1, j)
        return j + 1
      }
      if (c === '/' || (c === '\n' && s[j + 1] !== "'")) break
      j += c === '\\' ? 2 : 1
    }
    blank(i + 1, j)
    return j
  }
  let i = 0
  if (start.at === 'string') {
    const e = quoted(0)
    blank(0, e)
    i = e + 1
  } else if (start.at === 'raw') {
    const e = rawClose(0, start.hashes)
    blank(0, e)
    i = e + 1 + start.hashes
  } else if (start.at === 'comment') {
    const e = blockEnd(0, start.depth)
    blank(0, e)
    i = e
  }
  while (i < n) {
    const c = s[i]
    if (c === '/' && s[i + 1] === '/') {
      const e = s.indexOf('\n', i)
      blank(i, e < 0 ? n : e)
      i = e < 0 ? n : e
    } else if (c === '/' && s[i + 1] === '*') {
      const e = blockEnd(i + 2, 1)
      blank(i, e)
      blocks.push([i, e])
      i = e
    } else if (c === '"') {
      const e = quoted(i + 1)
      blank(i + 1, e)
      i = e + 1
    } else if (c === "'") i = quote(i)
    else if (c >= '0' && c <= '9') {
      i++
      while (i < n && /[A-Za-z0-9_]/.test(s[i])) i++
    } else {
      const ch = charAt(i)
      if (!ID_START.test(ch)) {
        i += ch.length || 1
        continue
      }
      const j = idEnd(i + ch.length)
      const w = s.slice(i, j)
      if ((w === 'r' || w === 'br' || w === 'cr') && (s[j] === '"' || s[j] === '#')) {
        let h = 0
        while (s[j + h] === '#') h++
        if (s[j + h] === '"') {
          const e = rawClose(j + h + 1, h)
          blank(j + h + 1, e)
          i = e + 1 + h
          continue
        }
        if (w === 'r' && h === 1 && ID_START.test(charAt(j + 1))) {
          blank(i, j + 1)
          raw.add(j + 1)
          i = j + 1
          continue
        }
      }
      if ((w === 'b' || w === 'c') && s[j] === '"') {
        const e = quoted(j + 1)
        blank(j + 1, e)
        i = e + 1
      } else if (w === 'b' && s[j] === "'") i = quote(j)
      else i = j
    }
  }
  return { code: out.join(''), blocks, raw }
}

// Every start a hunk's reading could truly have. A hunk git pins to the file's first line (an old start of 0 or 1:
// git apply must match it at the beginning) starts in code; any other may start inside an engine string or comment.
function rustStarts(oldStart: number, text: string): RustStart[] {
  if (oldStart <= 1) return [{ at: 'code' }]
  const starts: RustStart[] = [{ at: 'code' }, { at: 'string' }]
  let hashes = -1
  for (const m of text.matchAll(/"(#*)/g)) hashes = Math.max(hashes, m[1].length)
  for (let k = 0; k <= hashes; k++) starts.push({ at: 'raw', hashes: k })
  const closes = text.split('*/').length - 1
  for (let d = 1; d <= closes; d++) starts.push({ at: 'comment', depth: d })
  return starts
}

// A reading's tokens, for the import reader: names, "::", and single marks (an attribute `#[…]` as one token).
interface Tok {
  t: string
  at: number
  end: number
  name: boolean
}
function tokens(r: RustReading): Tok[] {
  const s = r.code
  const out: Tok[] = []
  let i = 0
  while (i < s.length) {
    const c = s[i]
    if (/\s/.test(c)) {
      i++
      continue
    }
    const cp = String.fromCodePoint(s.codePointAt(i)!)
    if (ID_START.test(cp)) {
      let j = i + cp.length
      while (j < s.length) {
        const d = String.fromCodePoint(s.codePointAt(j)!)
        if (!ID_CONTINUE.test(d)) break
        j += d.length
      }
      out.push({ t: s.slice(i, j), at: i, end: j, name: true })
      i = j
    } else if (s.startsWith('::', i)) {
      out.push({ t: '::', at: i, end: i + 2, name: false })
      i += 2
    } else if (c === '#' && /^#\s*!?\s*\[/.test(s.slice(i, i + 64))) {
      // An attribute as one token, to its matching "]" (the readings' literals are blank, so brackets are code's).
      let j = s.indexOf('[', i) + 1
      let depth = 1
      while (j < s.length && depth > 0) {
        if (s[j] === '[') depth++
        else if (s[j] === ']') depth--
        j++
      }
      out.push({ t: '#[]', at: i, end: j, name: false })
      i = j
    } else {
      out.push({ t: c, at: i, end: i + cp.length, name: false })
      i += cp.length
    }
  }
  return out
}

// Rust's keywords that can't stand in an import (`crate`, `self`, `super`, `as` and `_` can).
const NOT_IN_IMPORTS = new Set(['break', 'const', 'continue', 'else', 'enum', 'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'static', 'struct', 'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while', 'async', 'await', 'dyn', 'abstract', 'become', 'box', 'do', 'final', 'macro', 'override', 'priv', 'typeof', 'unsized', 'virtual', 'yield', 'try', 'Self'])
// What may follow what inside an import (`use a::{b as c, d::*, e::{f}};`), a little wider than Rust's grammar so a
// real import is never cut short. "start": a hunk's first token, which may be anywhere inside an import out of sight.
const IMPORT_NEXT: Record<string, ReadonlySet<string>> = {
  start: new Set(['name', 'as', '::', '{', '}', ',', '*', '#[]']),
  use: new Set(['name', '::', '{', '*']),
  name: new Set(['::', ',', '}', 'as', ';']),
  alias: new Set([',', '}', ';']),
  as: new Set(['name']),
  '::': new Set(['name', '{', '*']),
  '{': new Set(['name', '::', '{', '}', '*', '#[]']),
  ',': new Set(['name', '::', '{', '}', '*', '#[]']),
  '}': new Set([',', '}', ';']),
  '*': new Set([',', '}', ';']),
  '#[]': new Set(['name', '::', '{', '*', '#[]'])
}
interface ImportName {
  tok: Tok
  renamed: boolean // the name after `as`
}
// The names of one import, read from token `from` (a `use`, or a hunk's first token with `start`) to its ";" or to the
// first token no import could hold; a name that token follows wasn't in an import (`basic!(`, `Foo {`) and is dropped.
// Also whether it holds a glob ("*"), its first name (its root) and how many `super::` it starts with.
function readImport(toks: Tok[], from: number, raw: ReadonlySet<number>, start: boolean): { names: ImportName[]; glob: boolean; root: string | null; supers: number } {
  const names: ImportName[] = []
  let glob = false
  let root: string | null = null
  let supers = 0
  let counting = !start
  let prev = start ? 'start' : 'use'
  for (let k = start ? from : from + 1; k < toks.length; k++) {
    const tok = toks[k]
    let kind = tok.t
    if (tok.name) kind = tok.t === 'as' && !raw.has(tok.at) ? 'as' : NOT_IN_IMPORTS.has(tok.t) && !raw.has(tok.at) ? 'stop' : prev === 'as' ? 'alias' : 'name'
    const want = kind === 'alias' ? 'name' : kind
    if (!IMPORT_NEXT[prev]?.has(want)) {
      if ((prev === 'name' || prev === 'alias') && names.length) names.pop()
      break
    }
    if (kind === ';') {
      break
    }
    if (kind === 'name' || kind === 'alias') {
      names.push({ tok, renamed: kind === 'alias' })
      if (root === null && prev !== 'start') root = tok.t
      if (counting && tok.t === 'super' && !raw.has(tok.at)) supers++
      else counting = false
    } else if (kind !== '::') counting = false
    if (kind === '::' && root === null && prev === 'use') root = '::'
    if (kind === '*') glob = true
    prev = kind
  }
  return { names, glob, root, supers }
}

// cfg_attr's own list, `cfg_attr(<predicate>, <attribute>, …)`, read from the "(" at `open`: the first attribute it adds
// that isn't allowed, or null. Its ")" out of sight is refused.
function cfgAttrProblem(code: string, open: number): string | null {
  let depth = 0
  const parts: string[] = []
  let from = open + 1
  for (let i = open; i < code.length; i++) {
    const c = code[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') {
      depth--
      if (depth === 0) {
        parts.push(code.slice(from, i))
        // parts[0] is the predicate; the rest are the attributes it adds (a trailing comma leaves an empty one).
        const attrs = parts.slice(1).filter((p, k, all) => !(k === all.length - 1 && p.trim() === ''))
        if (attrs.length === 0) return 'cfg_attr with no attribute'
        for (const a of attrs) {
          const m = /^\s*([\p{XID_Start}_][\p{XID_Continue}]*)/u.exec(a)
          if (!m) return `cfg_attr adding “${short(a.trim(), 30)}”`
          if (m[1] === 'cfg_attr') {
            const inner = a.indexOf('(', m.index + m[0].length)
            if (inner < 0 || a.slice(m.index + m[0].length, inner).trim() !== '') return 'cfg_attr adding a cfg_attr with no list'
            const why = cfgAttrProblem(a, inner)
            if (why) return why
            continue
          }
          if (!ALLOWED_ATTRIBUTES.has(m[1])) return `cfg_attr adding #[${m[1]}]`
        }
        return null
      }
    } else if (c === ',' && depth === 1) {
      parts.push(code.slice(from, i))
      from = i + 1
    }
  }
  return 'cfg_attr whose “)” is out of sight'
}

// One reading of one hunk: the first reason, or null. `touches(a, b)`: whether [a, b) overlaps an added line.
function readingProblem(text: string, r: RustReading, touches: (a: number, b: number) => boolean, file: { added: boolean; atTop: boolean }): string | null {
  const code = r.code
  for (const [a, b] of r.blocks) if (touches(a, b)) return 'a block comment (/* */; use // comments)'
  // Cut between two hunks: what lies between them can't be seen.
  const tail = TRAILING_HASH.exec(code)
  if (tail && touches(tail.index, tail.index + 1)) return 'an attribute whose name is out of sight (a "#" or "#[" with nothing after it)'
  const bang = TRAILING_BANG.exec(code)
  if (bang && touches(bang.index, bang.index + bang[0].length)) return 'a macro call whose "(" is out of sight (a "name!" with nothing after it)'
  const lead = LEADING_BANG.exec(code)
  if (lead && touches(lead.index, lead.index + lead[0].length)) return 'a macro call whose name is out of sight (a line that starts with "!(")'
  if (file.atTop && /^﻿?#!(?!\s*\[)/.test(text)) return 'a first line that starts with "#!" (a shebang)'
  for (const [re, what] of BANNED_CODE) for (const m of code.matchAll(new RegExp(re.source, 'g'))) if (touches(m.index, m.index + m[0].length)) return what
  // Imports: every `use` in sight, and the hunk's first token (an import whose `use` is out of sight).
  const toks = tokens(r)
  // Each import with how many inline modules (`mod name { … }`) of this text hold it.
  const imports: { names: ImportName[]; glob: boolean; root: string | null; supers: number; at: number; start: boolean; mods: number }[] = []
  const braces: boolean[] = []
  toks.forEach((t, k) => {
    if (t.t === '{') braces.push(k >= 2 && toks[k - 2].t === 'mod' && !r.raw.has(toks[k - 2].at) && toks[k - 1].name)
    else if (t.t === '}') braces.pop()
    else if (t.t === 'use' && !r.raw.has(t.at)) imports.push({ ...readImport(toks, k, r.raw, false), at: t.at, start: false, mods: braces.filter(Boolean).length })
  })
  if (toks.length && !file.atTop) imports.push({ ...readImport(toks, 0, r.raw, true), at: toks[0].at, start: true, mods: 0 })
  for (const imp of imports) {
    for (const { tok, renamed } of imp.names) {
      if (!touches(imp.at, tok.end)) continue
      const where = imp.start ? ' (an import’s piece whose start is out of sight)' : ''
      if (!renamed && SYSTEM_MODULES.includes(tok.t)) return `${SYSTEM_WORDS} (under any name)${where}`
      if (ENGINE_MACROS.has(tok.t)) return `the engine macro’s name ${tok.t} in an import (it could stand in for another macro)${where}`
      if (renamed && (ALLOWED_MACROS.has(tok.t) || ALLOWED_ATTRIBUTES.has(tok.t))) return `an import renamed to ${tok.t} (it could stand in for another macro)${where}`
    }
  }
  // Paths through those modules.
  for (const m of code.matchAll(MODULE_AFTER_PATH)) if (touches(m.index, m.index + m[0].length)) return `${SYSTEM_WORDS} (under any name)`
  // A path that starts with one: fine only in a file the patch adds whole, that binds the name itself (`use crate::…
  // as fs`, from crate, self or super) and has no glob import of anything outside the file (which could bring std's in
  // from out of sight).
  const own = new Set<string>()
  let glob = false
  if (file.added) {
    for (const imp of imports) {
      if (imp.start) continue
      // A glob is fine only when it reads this file itself: `self::*`, or `super::*` from inside as many of its inline
      // modules (the usual `mod tests { use super::*; }`).
      if (imp.glob && !(imp.root === 'self' || (imp.root === 'super' && imp.supers <= imp.mods))) glob = true
      if (imp.root === 'crate' || imp.root === 'self' || imp.root === 'super') for (const x of imp.names) if (x.renamed) own.add(x.tok.t)
    }
  }
  for (const m of code.matchAll(MODULE_PATH_START)) {
    if (!touches(m.index, m.index + m[0].length)) continue
    if (file.added && !glob && own.has(m[1])) continue
    return `${SYSTEM_WORDS} (a path that starts with ${m[1]}::, which may be std’s)`
  }
  // Macro calls.
  for (const m of code.matchAll(MACRO_RE)) {
    const name = m[1]
    if (NOT_MACROS.has(name) || ALLOWED_MACROS.has(name) || !touches(m.index, m.index + m[0].length)) continue
    if (ENGINE_MACROS.has(name)) {
      if (/::\s*$/.test(code.slice(0, m.index))) return `a call of ${name}! through a path (only the engine’s own ${name}!, called by its bare name)`
      if (name === 'stripped') {
        // One or two plain string literals, then the closing bracket.
        const args = /^\s*"(\s*)"\s*(?:,\s*"(\s*)"\s*)?,?\s*[)\]}]/.exec(code.slice(m.index + m[0].length))
        if (!args) return 'a call of the macro stripped! with something other than "../shaders/<name>.wgsl" (it reads the file it names)'
        const lits = [...code.slice(m.index + m[0].length, m.index + m[0].length + args[0].length).matchAll(/"(\s*)"/g)].map((q) => text.substr(m.index + m[0].length + q.index + 1, q[1].length))
        if (!lits.every((l) => SHADER_LITERAL.test(l))) return 'a call of the macro stripped! with something other than "../shaders/<name>.wgsl" (it reads the file it names)'
      }
      continue
    }
    return `a call of the macro ${name}! (only Rust’s own ${['assert!', 'format!', 'vec!', 'matches!'].join(', ')} and the like, and the engine’s own ${[...ENGINE_MACROS.keys()].map((k) => `${k}!`).join(', ')})`
  }
  // Attributes: a plain allowed name; cfg_attr only with allowed attributes.
  for (const m of code.matchAll(ATTRIBUTE_START)) {
    const after = code.slice(m.index + m[0].length)
    const name = /^\s*([\p{XID_Start}_][\p{XID_Continue}]*)/u.exec(after)
    const end = m.index + m[0].length + (name ? name[0].length : 0)
    if (!touches(m.index, end)) continue
    if (!name) return 'an attribute that doesn’t start with a plain name (#[::…])'
    if (name[1] === 'cfg_attr') {
      const open = end + (/^\s*/.exec(code.slice(end))?.[0].length ?? 0)
      if (code[open] !== '(') return 'the attribute #[cfg_attr] with no list'
      const why = cfgAttrProblem(code, open)
      if (why) return `the attribute ${why} (cfg_attr may add only cfg, derive, inline, allow, test, repr, doc and the like)`
      continue
    }
    if (!ALLOWED_ATTRIBUTES.has(name[1])) return `the attribute #[${name[1]}] (only cfg, derive, inline, allow, test, repr, doc and the like)`
  }
  return null
}

// The first reason a .rs file's added code can't be taken (plain words), or null.
export function rustCodeProblem(f: Pick<PatchFile, 'path' | 'hunks'> & { status?: PatchFile['status'] }): string | null {
  const no = (what: string) => `The patch adds ${what} in ${f.path}, which an Evani.commons version may not use.`
  for (const h of f.hunks) {
    // The hunk as the file reads afterwards, with the spans of its added lines.
    let text = ''
    const spans: [number, number][] = []
    for (const l of h.lines) {
      if (l.mark === '-') continue
      const at = text.length
      text += l.text + '\n'
      if (l.mark === '+') spans.push([at, at + l.text.length + 1])
    }
    if (spans.length === 0) continue
    const touches = (s: number, e: number): boolean => spans.some(([a, b]) => s < b && e > a)
    const file = { added: f.status === 'added', atTop: h.oldStart <= 1 }
    for (const start of rustStarts(h.oldStart, text)) {
      const why = readingProblem(text, readRust(text, start), touches, file)
      if (why) return no(why)
    }
  }
  return null
}

// Cargo.toml may change only its features: every changed line is a feature list line inside the [features] section, and
// no section header is added or removed. Every line that starts with "[" is a header ([[bin]] too); only `[features]`
// itself is the features section.
const FEATURES_HEADER = /^\s*\[\s*features\s*\]\s*(?:#.*)?$/
const isCargoHeader = (l: string): boolean => /^\s*\[/.test(l)
// The section a hunk starts in is read from its own lines (git apply holds them to the file it changes); failing that,
// from `base` (the package's code/base copy of the file before the change), but only where the hunk's old lines are that
// copy's very lines at the place its header names. A changed line whose section neither tells is refused. The base copy
// is the maker's own, so this alone can't be trusted: every path that changes the engine's copy also holds that copy
// before and after to cargoChangeProblem, which nothing in the package can steer.
export function cargoSectionProblem(f: Pick<PatchFile, 'path' | 'hunks'>, base: string | null): string | null {
  const baseLines = base === null ? null : base.split('\n').map((l) => l.replace(/\r$/, ''))
  const startsIn = (h: PatchFile['hunks'][number]): string | null => {
    if (baseLines === null) return null
    const from = h.oldLines === 0 ? h.oldStart : h.oldStart - 1
    const old = h.lines.filter((l) => l.mark !== '+').map((l) => l.text)
    if (from < 0 || old.some((t, i) => baseLines[from + i] !== t)) return null
    for (let i = Math.min(from, baseLines.length) - 1; i >= 0; i--) if (isCargoHeader(baseLines[i])) return baseLines[i].trim()
    return null
  }
  for (const h of f.hunks) {
    let section: string | null | undefined
    for (const l of h.lines) {
      if (isCargoHeader(l.text)) {
        if (l.mark !== ' ') return `The patch ${l.mark === '+' ? 'adds' : 'removes'} the section header ${l.text.trim()} in ${f.path}: a version may change only the lines inside its [features] section.`
        section = l.text.trim()
        continue
      }
      if (l.mark === ' ') continue
      if (section === undefined) section = startsIn(h)
      if (section === null) return `The patch changes ${f.path} where the section can’t be told (no [features] header above the change in its hunk, and no base copy that matches the hunk): a version may change only its [features] section.`
      if (!FEATURES_HEADER.test(section)) return `The patch changes ${f.path} outside its [features] section (${section}).`
    }
  }
  return null
}

// The engine's own Cargo.toml before a package's change and after it (as a build path applies or merges it): they may
// differ only inside [features]. Every other section, the lines before the first header and the order of the sections
// stay exactly as they were. The ground truth behind cargoSectionProblem: it reads the engine's copy, not the package.
// One plain reason, or null.
export function cargoChangeProblem(p: string, before: string, after: string): string | null {
  const rest = (t: string): { header: string | null; lines: string[] }[] => {
    const out: { header: string | null; lines: string[] }[] = [{ header: null, lines: [] }]
    for (const raw of t.split('\n')) {
      const l = raw.replace(/\r$/, '')
      if (isCargoHeader(l)) out.push({ header: l.trim(), lines: [] })
      else out[out.length - 1].lines.push(l)
    }
    return out.filter((s) => s.header === null || !FEATURES_HEADER.test(s.header))
  }
  const a = rest(before)
  const b = rest(after)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i]
    const y = b[i]
    if (x === undefined || y === undefined || x.header !== y.header) return `The change to ${p} adds, removes or moves a section (${(x ?? y).header ?? 'its top'}): a version may change only its [features] section.`
    if (x.lines.join('\n').replace(/\n+$/, '') !== y.lines.join('\n').replace(/\n+$/, '')) return `The change to ${p} reaches outside its [features] section (${x.header ?? 'the lines before its first section'}).`
  }
  return null
}
const FEATURE_LINE = /^\s*(?:#.*|\[features\]|[A-Za-z0-9_-]+\s*=\s*\[[^\]{}=]*\]?\s*,?\s*(?:#.*)?|"[^"]*"\s*,?\s*(?:#.*)?|\]\s*,?|)$/

// Every reason the patch can't be taken, in plain words (empty: fine). `baseOf`: the package's code/base copy of a file
// (a whole package's check gives it; null or left out: the patch alone, so a Cargo.toml hunk must show its own section).
export function patchProblems(diff: string, baseOf: (path: string) => string | null = () => null): string[] {
  let files: PatchFile[]
  try {
    files = splitPatch(diff)
  } catch (e) {
    return [(e as Error).message]
  }
  const out: string[] = []
  for (const f of files) {
    if (!allowedPath(f.path)) {
      out.push(`The patch changes ${f.path}, which is outside the engine folders an Evani.commons version may change.`)
      continue
    }
    const kind = kindProblem(f.path)
    if (kind) {
      out.push(kind)
      continue
    }
    const name = f.path.slice(f.path.lastIndexOf('/') + 1)
    if (name === 'Cargo.toml' && [...f.added, ...f.removed].some((l) => !FEATURE_LINE.test(l))) out.push(`The patch changes more than the features in ${f.path}.`)
    else if (name === 'Cargo.toml') {
      const why = cargoSectionProblem(f, baseOf(f.path))
      if (why) out.push(why)
    }
    if (/\.rs$/.test(f.path)) {
      const why = rustCodeProblem(f)
      if (why) out.push(why)
    }
  }
  return [...new Set(out)]
}

// The part of the patch the server's render build applies: everything but the dev scene. Throws as splitPatch does, so
// a patch the checks can't read is never applied.
export function serverBuildPatch(diff: string): string {
  return splitPatch(diff)
    .filter((f) => !f.path.startsWith(DEV_SCENE_PREFIX))
    .map((f) => f.text)
    .join('')
}

// ---- git's own account of the patch ----

// The command a caller runs (in a clean environment: no global or system git config, outside any repository) on the
// exact file it is about to apply. It only reads the patch; nothing is applied.
export const GIT_TOUCH_ARGS = ['apply', '--numstat', '--summary'] as const

// What `git apply --numstat --summary <file>` printed, held to the files splitPatch read from that same text: the same
// files, each with the same counts of added and removed lines, a new file only where splitPatch read one (mode 100644),
// a removal only where it read one, and nothing else (no rename, copy, mode change or binary). One plain reason, or null.
export function gitTouchProblem(output: string, files: readonly Pick<PatchFile, 'path' | 'status' | 'added' | 'removed'>[]): string | null {
  const lines = output.replace(/\r\n/g, '\n').split('\n').filter((l) => l !== '')
  const counts = new Map<string, string>()
  const made = new Map<string, string>()
  for (const l of lines) {
    const n = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(l)
    if (n) {
      if (counts.has(n[3])) return `git reads the patch as changing ${short(n[3])} twice`
      counts.set(n[3], `${n[1]}/${n[2]}`)
      continue
    }
    const s = /^ (create|delete) mode (\d{6}) (.+)$/.exec(l)
    if (s && !made.has(s[3])) {
      made.set(s[3], `${s[1]} ${s[2]}`)
      continue
    }
    return `git reads the patch differently from Evani.App’s check (“${short(l.trim(), 60)}”)`
  }
  const want = new Map(files.map((f) => [f.path, f]))
  for (const p of counts.keys()) if (!want.has(p)) return `git reads the patch as changing ${short(p)}, which Evani.App’s check didn’t see in it`
  for (const [p, f] of want) {
    const c = counts.get(p)
    if (c === undefined) return `git doesn’t read the patch as changing ${short(p)}, which Evani.App’s check saw in it`
    if (c !== `${f.added.length}/${f.removed.length}`) return `git counts other lines in ${short(p)} than Evani.App’s check (${c.replace('/', ' added, ')} removed)`
    const m = made.get(p)
    const wantMade = f.status === 'added' ? 'create 100644' : f.status === 'deleted' ? 'delete 100644' : undefined
    if (m !== wantMade) return `git reads ${short(p)} as ${m ?? 'a changed file'}, and Evani.App’s check as ${wantMade ?? 'a changed file'}`
  }
  for (const p of made.keys()) if (!want.has(p)) return `git reads the patch as making or removing ${short(p)}, which Evani.App’s check didn’t see in it`
  return null
}

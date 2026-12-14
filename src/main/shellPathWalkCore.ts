// Where a shell step's paths really are, for the guards that protect places (dataGuardCore.ts): every word of a Bash or
// PowerShell command that can be a path, placed from the folder it runs in (a `cd`, Set-Location or pushd earlier in
// the command moves it, a link included), with what the command does with it (reads, writes, lists, searches, copies or
// makes a link or a drive letter to it), and each program it runs with the folder it runs in and the pipeline it is in.
// The words are read the way the keys folder guard reads them (src/shared/keyFolder.ts: one reader for both); this file
// only places them. Where a placed path really leads (links, junctions, 8.3 short names, device and share spellings) is
// the caller's business: it gets the path as written, made absolute, and looks it up on the disk itself.
//
// Not seen, as before: a path built from pieces at run time or read by a script the command runs (that needs a
// sandbox). After a `cd` whose folder can't be pinned, relative words are listed in `unplaced` with what is done to
// them, and programs run there have no folder (here: null): the caller refuses writes and changes there.
//
// No Electron (tests/dataGuardLinks.test.mjs).

import path from 'node:path'
import { candidates, copyDestination, innerCommand, isAssignment, kindOf, programName, tokenize, WRAPPERS, type Dialect, type Kind } from '../shared/keyFolder'

export type PathUse = 'read' | 'write' | 'list' | 'search' | 'copy' | 'link'

export interface PathWord {
  word: string // the word as written (variables it could fill in, filled in)
  path: string // absolute, as written (no disk lookups): \\?\ and share spellings kept for the caller
  head: string // a wildcard's fixed folder (the path itself when there is no wildcard)
  wild: boolean
  use: PathUse
  prog: string
  seq: number // its stage in the command (every stage, nested commands included, has its own number)
  pipe: number // its pipeline: stages joined by | share one
  nested: boolean // inside brackets, a script block or a sub-shell
}

export interface ProgramRun {
  prog: string
  kind: Kind
  here: string | null // the folder it runs in; null: a `cd` earlier that couldn't be pinned
  seq: number
  pipe: number
  nested: boolean
  toFile: boolean // its output is written to a file (> or >>, not a null device)
}

export interface ShellWalk {
  words: PathWord[]
  runs: ProgramRun[]
  unplaced: { word: string; use: PathUse }[] // relative words after a `cd` that couldn't be pinned
  tooDeep: boolean // wrappers inside wrappers past what is read
}

export interface WalkOptions {
  home?: string
  env?: Record<string, string | undefined>
  posix?: boolean // POSIX paths (a Mac): no drives, shares or \ (default: Windows')
}

const MAX_DEPTH = 4
const NULL_SINKS = /^(\/dev\/null|nul|\$null|nul:)$/i
const SHELLS = /^(bash|sh|zsh|dash|ksh|pwsh|powershell|cmd)$/
// Programs that run text they are given as commands: shells, and PowerShell's and Bash's own evaluators.
const EVALUATORS = /^(bash|sh|zsh|dash|ksh|fish|pwsh|powershell|cmd|wsl|iex|invoke-expression|eval|source)$/

const envOf = (env: Record<string, string | undefined>, name: string): string | undefined => {
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase())
  return key ? env[key] : undefined
}

// Programs that make a link (a junction, a symbolic or hard link) or a drive letter (subst, net use, New-PSDrive) onto
// what they are given: each place they name is judged as a link to it.
function makesLink(prog: string, args: string[]): boolean {
  if (prog === 'mklink' || prog === 'junction' || prog === 'ln' || prog === 'subst' || prog === 'new-psdrive' || prog === 'ndr' || prog === 'mount') return true
  if (prog === 'net') return /^use$/i.test(args[0] ?? '')
  if (prog === 'fsutil') return args.some((a) => /^hardlink$/i.test(a))
  if (prog === 'new-item' || prog === 'ni') {
    const i = args.findIndex((a) => /^-(itemtype|type|it)$/i.test(a))
    const inline = args.find((a) => /^-(itemtype|type|it):/i.test(a))
    const v = inline ? inline.slice(inline.indexOf(':') + 1) : i >= 0 ? (args[i + 1] ?? '') : ''
    return /^(symboliclink|junction|hardlink)$/i.test(v)
  }
  return false
}

// A stage that may run text as commands: any of its words is a shell or an evaluator (bash <<EOF, cat <<EOF | sh,
// timeout 5 "C:\Program Files\Git\bin\bash.exe" <<EOF, nice -n 5 bash, iex @'…'@, @'…'@ | powershell -Command -), by
// program name, wherever it stands (wrappers and their options can't hide it); or PowerShell making a script block.
// On the safe side: a shell's name as a plain argument counts too.
const stageEvaluates = (words: string[], raw: string): boolean =>
  words.some((w) => EVALUATORS.test(programName(w))) || words[0] === '.' || /scriptblock\]\s*::\s*create/i.test(raw)

// Whether a command hands text to a shell or an evaluator anywhere in it.
function feedsShell(text: string, dialect: Dialect): boolean {
  // Read with and without comments: a shell named either way counts.
  const t = text.replace(/<<[-<]?/g, ' ')
  return [true, false].some((comments) => tokenize(t, dialect, { comments }).segments.some((s) => stageEvaluates(s.words, s.raw)))
}

// Here-documents (<<EOF … EOF, <<-'EOF'), here-strings (bash <<< "…", PowerShell @' … '@ and @" … "@): their text is
// handed to a program, not words of the command. Taken out before the words are read, but only an opener outside
// quotes, comments and arithmetic (their state carried across lines) whose end line is there; anything else stays and is
// read as words. When the command hands text to a shell or an evaluator anywhere in it (bash <<EOF, cat <<EOF | sh,
// iex @'…'@, bash <<< "…", or `evaluated`: the text of a shell's own -c), every such text is a script: given back in
// `scripts`, to be read as a command of its own (on the safe side: one meant as data is read too). The data folder's
// names in any of it are still seen by the text check (dataGuardCore.ts shellRefusal).
export function splitHereText(command: string, dialect: Dialect, evaluated = false): { text: string; scripts: { body: string; dialect: Dialect }[] } {
  const bodies: { body: string; dialect: Dialect }[] = []
  const lineAt = (at: number) => {
    const from = command.lastIndexOf('\n', at - 1) + 1
    const to = command.indexOf('\n', at)
    return command.slice(from, to < 0 ? command.length : to)
  }
  if (dialect === 'win') {
    const text = command.replace(/@(['"])[ \t]*\r?\n([\s\S]*?)\r?\n\1@/g, (all: string, _q: string, body: string, offset: number) => {
      const around = lineAt(offset) + ' ' + lineAt(offset + all.length - 1)
      bodies.push({ body, dialect: /\b(bash|sh|wsl)\b/i.test(around) ? 'bash' : 'win' })
      return "''"
    })
    return { text, scripts: evaluated || feedsShell(text, 'win') ? bodies : [] }
  }
  let out = ''
  let q: string | null = null
  let arith = 0
  let openers: { end: string; tabs: boolean }[] = []
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (q) {
      out += c
      if (c === '\\' && q === '"' && i + 1 < command.length) out += command[++i]
      else if (c === q) q = null
      continue
    }
    if (c === '\n') {
      out += c
      if (!openers.length) continue
      // The texts opened on the line just ended, one after another, each up to its end line.
      let at = i + 1
      let taken = true
      const found: string[] = []
      for (const o of openers) {
        let e = at
        let end = -1
        while (e <= command.length) {
          const nl = command.indexOf('\n', e)
          const l = command.slice(e, nl < 0 ? command.length : nl).replace(/\r$/, '')
          if ((o.tabs ? l.replace(/^\t+/, '') : l) === o.end) {
            end = nl < 0 ? command.length : nl
            break
          }
          if (nl < 0) break
          e = nl + 1
        }
        if (end < 0) {
          taken = false // no end line: nothing taken out, the rest is read as words
          break
        }
        found.push(command.slice(at, e))
        at = end + 1
      }
      openers = []
      if (taken) {
        for (const body of found) bodies.push({ body, dialect: 'bash' })
        i = at - 1
      }
      continue
    }
    if (c === '\\') {
      out += c + (command[i + 1] ?? '')
      i++
      continue
    }
    if (c === "'" || c === '"') {
      q = c
      out += c
      continue
    }
    // A comment, from a # that starts a word to the end of its line: no quote or opener in it counts.
    if (c === '#' && (i === 0 || /[\s;&|(]/.test(command[i - 1]))) {
      const nl = command.indexOf('\n', i)
      const to = nl < 0 ? command.length : nl
      out += command.slice(i, to)
      i = to - 1
      continue
    }
    if (command.startsWith('((', i)) {
      arith++
      out += '(('
      i++
      continue
    }
    if (arith && command.startsWith('))', i)) {
      arith--
      out += '))'
      i++
      continue
    }
    if (!arith && command.startsWith('<<<', i)) {
      // bash <<< "text": a one-word here-string.
      const m = /^<<<[ \t]*(?:'([^']*)'|"((?:[^"\\]|\\.)*)"|(\S+))/.exec(command.slice(i))
      if (m) bodies.push({ body: m[1] ?? m[2] ?? m[3] ?? '', dialect: 'bash' })
      out += '<<<'
      i += 2
      continue
    }
    if (!arith && command.startsWith('<<', i)) {
      const m = /^<<(-?)[ \t]*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][\w.-]*))/.exec(command.slice(i))
      if (m) {
        openers.push({ end: m[2] ?? m[3] ?? m[4], tabs: m[1] === '-' })
        out += m[0]
        i += m[0].length - 1
        continue
      }
    }
    out += c
  }
  return { text: out, scripts: evaluated || feedsShell(out, 'bash') ? bodies : [] }
}

export function shellWalk(command: string, cwd: string, dialect: Dialect, opts: WalkOptions = {}): ShellWalk {
  const out: ShellWalk = { words: [], runs: [], unplaced: [], tooDeep: false }
  walk(String(command ?? ''), cwd, dialect, opts, out, { depth: 0, n: { seq: 0, pipe: 0 }, inside: false, evaluated: false, blind: null, cmd: false })
  return out
}

// Where a walk stands: how deep in shells it is, the stage numbers so far, whether it is inside brackets or a script,
// whether its text is run by a shell (its here-texts are scripts too), and, after a cd only known when it runs, the
// folder words written after it ('' right after it: cd "$(…)/key-vault" leaves "key-vault").
interface WalkAt {
  depth: number
  n: { seq: number; pipe: number }
  inside: boolean
  evaluated: boolean
  blind: string | null
  cmd: boolean // text cmd.exe runs: # starts no comment there
}

// The part of a folder word after the last piece only known when it runs ($x, $(…), %X%, `…`).
function literalTail(word: string): string {
  const parts = word.split(/[\\/]/)
  let last = -1
  parts.forEach((p, i) => {
    if (/[$%`()]/.test(p)) last = i
  })
  return parts.slice(last + 1).filter(Boolean).join('/')
}

function walk(command: string, cwd: string | null, dialect: Dialect, opts: WalkOptions, out: ShellWalk, st: WalkAt): void {
  if (st.depth > MAX_DEPTH) {
    out.tooDeep = true
    return
  }
  const { n, inside } = st
  const env = opts.env ?? {}
  const vars = new Map<string, string>()
  let here: string | null = cwd
  let blind: string | null = cwd === null ? (st.blind ?? '') : null
  let at = { seq: 0, pipe: 0, nested: inside }
  // Text run as a command of its own (a shell's -c, eval, a here-text or a stage piped into a shell), from where this
  // command stands now.
  const script = (text: string, d: Dialect, nested = true, cmd = false) => walk(text, here, d, opts, out, { depth: st.depth + 1, n, inside: nested, evaluated: true, blind, cmd })
  // A word with what it can be filled in with: ~ and $HOME, the command's own variables, environment variables.
  // null: something in it is only known when it runs.
  const fill = (w: string): string | null => {
    let s = w
    if (opts.home) s = s.replace(/^(~|\$home|\$\{home\}|\$env:userprofile|\$\{env:userprofile\}|%userprofile%)(?=[\\/]|$)/i, opts.home.replace(/\$/g, '$$$$'))
    s = s.replace(/^\$pwd(?=[\\/]|$)/i, () => here ?? '$pwd')
    s = s.replace(/%([A-Za-z_][\w()]*)%/g, (all, v: string) => envOf(env, v) ?? all)
    s = s.replace(/\$\{env:([A-Za-z_]\w*)\}|\$env:([A-Za-z_]\w*)/gi, (all, a, b) => envOf(env, String(a ?? b)) ?? all)
    s = s.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (all, a, b) => {
      const v = String(a ?? b)
      return vars.get(v.toLowerCase()) ?? envOf(env, v) ?? all
    })
    // A $ that starts no variable (an admin share's C$) is plain text.
    return /\$[A-Za-z_{(]|%[A-Za-z_][\w()]*%/.test(s) ? null : s
  }
  const isRelative = (s: string): boolean => (opts.posix ? !s.startsWith('/') : !/^([a-z]:|[\\/])/i.test(s))
  // A word as an absolute path from `from` (no disk lookups). null: not a path here (a Unix-only root on Windows, a
  // web address), or a relative one from a folder that couldn't be pinned.
  const abs = (w: string, from: string | null): string | null => {
    let s = w.trim().replace(/^file:\/\/\/?/i, '')
    if (!s || /^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return null
    // POSIX paths (a Mac): / only, no drives or shares.
    if (opts.posix) return s.startsWith('/') ? path.posix.resolve(s) : from ? path.posix.resolve(from, s) : null
    s = s.replace(/\//g, '\\')
    if (/^(\\\\[?.]\\|\\\?\?\\)/.test(s)) return s // a device spelling: kept for the disk
    if (/^\\\\[^\\]/.test(s)) return path.win32.normalize(s) // a share
    const gitBash = /^\\([a-z])(\\.*)?$/i.exec(s)
    if (gitBash && dialect === 'bash') return path.win32.resolve(`${gitBash[1].toUpperCase()}:${gitBash[2] ?? '\\'}`)
    if (/^[a-z]:\\/i.test(s)) return path.win32.resolve(s)
    const driveRel = /^([a-z]):(.*)$/i.exec(s)
    if (driveRel) {
      if (from && from[0]?.toLowerCase() === driveRel[1].toLowerCase()) return path.win32.resolve(from, driveRel[2] || '.')
      return path.win32.resolve(`${driveRel[1]}:\\${driveRel[2]}`)
    }
    if (s.startsWith('\\')) {
      // Bash: a Unix root (/tmp, /usr) is no Windows folder; PowerShell and cmd: the top of the current drive.
      if (dialect === 'bash' || !from || !/^[a-z]:/i.test(from)) return null
      return path.win32.resolve(`${from.slice(0, 2)}${s}`)
    }
    if (!from) return null
    return path.win32.resolve(from, s)
  }
  const push = (w: Omit<PathWord, 'seq' | 'pipe' | 'nested'>) => out.words.push({ ...w, ...at })
  const add = (raw: string, use: PathUse, prog: string, from: string | null = here) => {
    if (dialect === 'win' && /^\/[A-Za-z?]{1,15}(:.*)?$/.test(raw)) return // a switch (/s, /c:x)
    for (const c of candidates(raw)) {
      if (NULL_SINKS.test(c)) continue
      const w = fill(c)
      if (w === null) continue
      // A wildcard (its ? not a device prefix's): placed by the folder before it.
      const lead = /^(\\\\[?.]\\|\\\?\?\\|\/\/[?.]\/)/.exec(w)?.[0] ?? ''
      const body = w.slice(lead.length)
      const parts = body.split(/[\\/]/)
      const wildAt = parts.findIndex((p) => /[*?]|\[[^\]]*\]/.test(p))
      const wild = wildAt >= 0
      const p = abs(w, from)
      if (p === null) {
        // Relative to a folder only known when it runs: with the folder words written after that cd, if any.
        if (!from && isRelative(w)) out.unplaced.push({ word: from === here && blind ? `${blind}/${w}` : w, use })
        continue
      }
      const headWord = wild ? lead + (parts.slice(0, wildAt).join('\\') || '.') : w
      const head = wild ? (abs(headWord, from) ?? p) : p
      push({ word: w, path: p, head, wild, use, prog })
    }
  }
  const { text, scripts } = splitHereText(command, dialect, st.evaluated)
  const tokens = tokenize(text, dialect, { comments: !st.cmd })
  // cmd.exe runs some of it (… | cmd, cmd <<EOF): text handed on is read without comments.
  const viaCmd = st.cmd || tokens.segments.some((g) => g.words.some((w) => programName(w) === 'cmd'))
  // Stages whose output a later stage of their pipeline runs as commands (… | bash, … | iex, … | powershell -Command -):
  // their words are read as scripts too.
  const fed = new Set<number>()
  let first = 0
  tokens.segments.forEach((seg, i) => {
    if (!seg.pipeIn) first = i
    else if (stageEvaluates(seg.words, seg.raw)) for (let j = first; j < i; j++) fed.add(j)
  })
  tokens.segments.forEach((seg, segAt) => {
    if (!seg.pipeIn) n.pipe++
    at = { seq: ++n.seq, pipe: n.pipe, nested: inside || seg.depth > 0 }
    for (const o of seg.outs) add(o, 'write', '>')
    for (const i of seg.ins) add(i, 'read', '<')
    const words = seg.words
    if (fed.has(segAt)) for (const w of words) script(w, dialect, at.nested, viaCmd)
    const toFile = seg.outs.some((o) => !NULL_SINKS.test(o))
    let k = 0
    while (k < words.length && isAssignment(words[k])) {
      const eq = words[k].indexOf('=')
      const name = words[k].slice(0, eq).replace(/^\$/, '').replace(/^env:/i, '').toLowerCase()
      const v = fill(words[k].slice(eq + 1))
      if (v !== null) vars.set(name, v)
      k++
    }
    if (k < words.length && /^\$/.test(words[k]) && words[k + 1] === '=') {
      const name = words[k].replace(/^\$/, '').replace(/^env:/i, '').toLowerCase()
      const rest = words.slice(k + 2)
      const v = rest.length === 1 ? fill(rest[0]) : null
      if (v !== null) vars.set(name, v)
      else vars.delete(name)
      for (const w of rest) add(w, 'read', '=')
      return
    }
    while (k < words.length && WRAPPERS.has(programName(words[k]))) {
      k++
      while (k < words.length && (/^-/.test(words[k]) || isAssignment(words[k]))) k++
    }
    if (k >= words.length) return
    const prog = programName(words[k])
    const args = words.slice(k + 1)
    if (SHELLS.test(prog) || prog === 'wsl') {
      const inner = innerCommand(prog, args)
      if (inner) {
        script(inner.text, inner.dialect, at.nested, prog === 'cmd')
        return
      }
    }
    // Text an evaluator is given to run: a command of its own.
    if (prog === 'eval' || prog === 'iex' || prog === 'invoke-expression') {
      const given = args.filter((a) => !/^-command$/i.test(a))
      out.runs.push({ prog, kind: 'read', here, toFile, ...at })
      if (given.length) script(given.join(' '), prog === 'eval' ? 'bash' : 'win', at.nested)
      return
    }
    // A program named by its path: it reads that file.
    if (/[\\/]/.test(words[k])) add(words[k].replace(/^&/, ''), 'read', prog)
    const kind = kindOf(prog, args, dialect)
    const isSwitch = (a: string) => /^-/.test(a) || (dialect === 'win' && /^\/[A-Za-z?]{1,15}(:.*)?$/.test(a))
    if (kind === 'cd') {
      const to = args.find((a) => !isSwitch(a))
      if (to === undefined) {
        // Bash: `cd` alone goes home; PowerShell's stays.
        if (dialect === 'bash' && opts.home) {
          here = opts.home
          blind = null
        }
        return
      }
      // pushd/Set-Location to a folder: later relative words are placed from there (a link included: the caller
      // looks up where each placed path really is). A folder only known when it runs: its literal end is kept.
      const filled = fill(to)
      if (filled === null) {
        here = null
        blind = literalTail(to)
      } else if (here === null && isRelative(filled)) {
        blind = [blind, filled.replace(/\\/g, '/')].filter(Boolean).join('/')
      } else {
        here = abs(filled, here)
        blind = here === null ? '' : null
      }
      return
    }
    if (prog === 'git') {
      // git -C <folder>: it runs there. Every other word counts as a place it may write (init, clone, worktree, bundle,
      // submodule, -o/--output, --work-tree): a word that lands in the data folder outside the work places is refused.
      let gitHere = here
      const skip = new Set<number>()
      for (let i = 0; i < args.length - 1; i++) {
        if (args[i] === '-C') {
          const f = fill(args[i + 1])
          gitHere = f === null ? null : abs(f, gitHere)
          skip.add(i)
          skip.add(i + 1)
          i++
        }
      }
      out.runs.push({ prog, kind: 'write', here: gitHere, toFile, ...at })
      // A message, a search pattern or a format is text, not a place.
      args.forEach((a, i) => {
        if (/^(-m|--message|--grep|--format|--pretty|--author|--committer|-S|-G)$/.test(a)) skip.add(i + 1)
      })
      args.forEach((a, i) => {
        if (!skip.has(i) && !/^--(message|grep|format|pretty|author|committer)=/.test(a)) add(a, 'write', prog, gitHere)
      })
      return
    }
    out.runs.push({ prog, kind, here, toFile, ...at })
    if (makesLink(prog, args)) {
      for (const a of args) if (!isSwitch(a) && !/^(symboliclink|junction|hardlink|create|use|filesystem)$/i.test(a)) add(a, 'link', prog)
      return
    }
    const dest = kind === 'copy' ? copyDestination(prog, args) : -1
    const moves = prog === 'robocopy' && args.some((x) => /^\/(mov|move|purge|mir)$/i.test(x))
    // A listing with no folder named lists where it runs.
    if (kind === 'list' && here && !args.some((a) => !isSwitch(a))) push({ word: '.', path: here, head: here, wild: false, use: 'list', prog })
    args.forEach((a, idx) => {
      const use: PathUse =
        kind === 'list' ? 'list'
        : kind === 'delete' || kind === 'move' || kind === 'write' ? 'write'
        : kind === 'copy' ? (idx === dest || moves ? 'write' : 'copy')
        : kind === 'archive' ? 'copy'
        : kind === 'search' ? 'search'
        : 'read'
      add(a, use, prog)
    })
    // A search may search where it runs (its words can't tell a pattern from a file without the disk): counted always.
    if (kind === 'search' && here) push({ word: '.', path: here, head: here, wild: false, use: 'search', prog })
  })
  // Text handed to a shell: a command of its own, run from where this one ended up.
  for (const s of scripts) script(s.body, s.dialect, true, viaCmd)
}

// The Files tab's live picture, as plain logic (fileActivity.ts runs it): which
// files Claude is reading or editing, from its tool-call hook events; what git
// says is changed; and which changes have landed in a commit. Deterministic and
// free: no model, no API, only the events and git's own output. No Electron
// imports, so tests/fileActivity.test.mjs loads it directly.
//
//   toolTouches      a tool call -> the files it reads or edits (Read, Edit,
//                    MultiEdit, Write, NotebookEdit, Glob, Grep, and the common
//                    shell file commands in Bash and PowerShell, best effort)
//   toProjectRel     a path as the agent wrote it -> relative to the project
//   parseStatusV2 / parseNumstat / parseNameList   git's -z output
//   committedPaths   which changes a new commit took
//   FileActivityCore every project's marks, git picture and green "committed"
//                    files (each fades after five minutes), kept apart per project

import path from 'node:path'
import { COMMITTED_FADE_MS, type ChangedFile, type ChangeStatus, type FileActivityView, type FileGitView, type FileMark, type TouchKind } from '../shared/fileActivity'

// ---- A tool call -> the files it touches ----

export interface RawTouch {
  raw: string // the path as written
  kind: TouchKind
  cwd: string // the folder it's relative to
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

export function toolTouches(toolName: string, input: any, cwd: string): RawTouch[] {
  const t = input && typeof input === 'object' ? input : {}
  const one = (raw: string, kind: TouchKind): RawTouch[] => (raw ? [{ raw, kind, cwd }] : [])
  switch (toolName) {
    case 'Read':
      return one(str(t.file_path), 'read')
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
      return one(str(t.file_path), 'edit')
    case 'NotebookEdit':
      return one(str(t.notebook_path), 'edit')
    case 'Glob':
    case 'Grep':
      // A search inside a folder (or one file): it's being read.
      return one(str(t.path), 'read')
    case 'Bash':
      return shellTouches(str(t.command), 'bash', cwd)
    case 'PowerShell':
      return shellTouches(str(t.command), 'powershell', cwd)
    default:
      return []
  }
}

// ---- Shell commands (best effort) ----

type Flavour = 'bash' | 'powershell'

// Split a command line into simple commands and their words, honouring quotes.
// Separators (&&, ||, ;, |, &, new lines) end a command; redirects (>, >>, 2>,
// <) become their own words.
export function shellWords(command: string, flavour: Flavour): string[][] {
  const commands: string[][] = []
  let words: string[] = []
  let word = ''
  let quoted = false // the current word had quotes (so '' is a word)
  const endWord = () => {
    if (word || quoted) words.push(word)
    word = ''
    quoted = false
  }
  const endCommand = () => {
    endWord()
    if (words.length) commands.push(words)
    words = []
  }
  const escape = flavour === 'powershell' ? '`' : '\\'
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (c === "'") {
      const end = command.indexOf("'", i + 1)
      word += end < 0 ? command.slice(i + 1) : command.slice(i + 1, end)
      quoted = true
      i = end < 0 ? command.length : end
    } else if (c === '"') {
      let j = i + 1
      for (; j < command.length && command[j] !== '"'; j++) {
        if (command[j] === escape && (command[j + 1] === '"' || command[j + 1] === escape || command[j + 1] === '$')) j++
        word += command[j]
      }
      quoted = true
      i = j
    } else if (c === escape && flavour === 'bash' && /[\s'"&|;<>()\\]/.test(command[i + 1] ?? '')) {
      // Bash: an escaped space or symbol. A backslash before a letter is
      // kept (a Windows path written in Git Bash).
      word += command[++i]
    } else if (c === escape && flavour === 'powershell') {
      word += command[++i] ?? ''
    } else if (c === '\n' || c === ';' || c === '|' || c === '(' || c === ')') {
      endCommand()
      if (c === '|' && command[i + 1] === '|') i++
    } else if (c === '&') {
      if (command[i + 1] === '&') {
        endCommand()
        i++
      } else if (command[i + 1] === '>') {
        // &> or &>>: both streams to a file
        endWord()
        const two = command[i + 2] === '>'
        words.push(two ? '>>' : '>')
        i += two ? 2 : 1
      } else if (word.endsWith('>')) word += c // 2>&1
      else endCommand()
    } else if (c === '>' || c === '<') {
      // 2> / 2>> keep their stream number; the target becomes the next word.
      const stream = /^\d$/.test(word) && !quoted ? word : ''
      if (stream) word = ''
      endWord()
      let op = c
      if (c === '>' && command[i + 1] === '>') {
        op = '>>'
        i++
      }
      if (command[i + 1] === '&') {
        // 2>&1, >&2: a stream, not a file
        let j = i + 2
        while (j < command.length && /\w/.test(command[j])) j++
        i = j - 1
        continue
      }
      words.push(stream + op)
    } else if (/\s/.test(c)) endWord()
    else word += c
  }
  endCommand()
  return commands
}

const NOT_A_FILE = /[$*?`{}\[\]]|:\/\/|^-$|^\/dev\/|^nul$|^\$null$/i
const usable = (w: string) => !!w && !NOT_A_FILE.test(w) && w.length < 400

// Commands that read the files named after their options.
const READERS = new Set(['cat', 'head', 'tail', 'less', 'more', 'nl', 'wc', 'bat', 'stat', 'file', 'md5sum', 'sha1sum', 'sha256sum', 'xxd', 'od', 'hexdump', 'strings'])
const SEARCHERS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'findstr'])
// Options that take a value (the next word) for these commands.
const VALUE_OPTIONS: Record<string, Set<string>> = {
  head: new Set(['-n', '-c', '--lines', '--bytes']),
  tail: new Set(['-n', '-c', '--lines', '--bytes', '-s', '--pid', '--sleep-interval']),
  grep: new Set(['-e', '-f', '-m', '-A', '-B', '-C', '-d', '-D', '--max-count', '--context', '--after-context', '--before-context', '--label', '--color', '--colour']),
  rg: new Set(['-e', '-f', '-g', '-m', '-A', '-B', '-C', '-t', '-T', '-j', '-M', '--glob', '--type', '--max-count', '--context', '--max-depth', '--type-not', '--iglob', '--threads', '--max-columns', '--sort', '--sortr']),
  sed: new Set(['-e', '-f', '-l', '--expression', '--file', '--line-length']),
  wc: new Set(),
  cat: new Set(),
  cp: new Set(['-t', '--target-directory', '-S', '--suffix']),
  mv: new Set(['-t', '--target-directory', '-S', '--suffix'])
}
VALUE_OPTIONS.egrep = VALUE_OPTIONS.fgrep = VALUE_OPTIONS.grep
VALUE_OPTIONS.ag = VALUE_OPTIONS.rg

// The words after the command that aren't options (and the values options took).
function operands(cmd: string, args: string[]): { operands: string[]; given: Set<string> } {
  const takes = VALUE_OPTIONS[cmd] ?? new Set<string>()
  const out: string[] = []
  const given = new Set<string>()
  let options = true
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (options && a === '--') {
      options = false
      continue
    }
    if (options && a.startsWith('-') && a.length > 1) {
      const name = a.includes('=') ? a.slice(0, a.indexOf('=')) : a
      given.add(name)
      // -n5 / --lines=5 carry their value; "-n 5" takes the next word.
      if (takes.has(name) && !a.includes('=') && !(name.length > 2 && !name.startsWith('--') && takes.has(name.slice(0, 2)))) {
        i++
        given.add(`${name}=`)
      }
      continue
    }
    out.push(a)
  }
  return { operands: out, given }
}

// PowerShell: named parameters, switches and the rest (positional).
const PS_SWITCHES = new Set([
  '-raw', '-force', '-nonewline', '-recurse', '-append', '-wait', '-noclobber', '-passthru', '-confirm', '-whatif', '-simplematch',
  '-casesensitive', '-list', '-quiet', '-notmatch', '-allmatches', '-asbytestream', '-container', '-includeemptylines'
])
const PS_PATHS = new Set(['-path', '-literalpath', '-lp', '-pspath', '-filepath', '-destination', '-fullname'])
function psArgs(args: string[]): { named: Map<string, string[]>; positional: string[] } {
  const named = new Map<string, string[]>()
  const positional: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (/^-[a-z]/i.test(a)) {
      const colon = a.indexOf(':')
      const name = (colon > 0 ? a.slice(0, colon) : a).toLowerCase()
      if (colon > 0) named.set(name, [...(named.get(name) ?? []), a.slice(colon + 1)])
      else if (!PS_SWITCHES.has(name) && i + 1 < args.length) {
        // "-Path a, b" arrives as "a," "b": a list.
        const values = [args[++i]]
        while (values[values.length - 1].endsWith(',') && i + 1 < args.length) values.push(args[++i])
        named.set(name, [...(named.get(name) ?? []), ...values.flatMap((v) => v.split(',')).filter(Boolean)])
      }
      continue
    }
    positional.push(...a.split(',').filter(Boolean))
  }
  return { named, positional }
}
const psPaths = (named: Map<string, string[]>, names: string[]) => names.flatMap((n) => named.get(n) ?? [])

// PowerShell's names (and their usual aliases) for the commands we follow.
const PS_ALIAS: Record<string, string> = {
  gc: 'get-content', type: 'get-content', 'get-content': 'get-content',
  sc: 'set-content', 'set-content': 'set-content', ac: 'add-content', 'add-content': 'add-content',
  'out-file': 'out-file', 'tee-object': 'tee-object',
  copy: 'copy-item', cpi: 'copy-item', 'copy-item': 'copy-item',
  move: 'move-item', mi: 'move-item', 'move-item': 'move-item',
  sls: 'select-string', 'select-string': 'select-string',
  'import-csv': 'get-content', 'get-filehash': 'get-content'
}

export function shellTouches(command: string, flavour: Flavour, startCwd: string): RawTouch[] {
  const out: RawTouch[] = []
  let cwd = startCwd
  const add = (raw: string, kind: TouchKind) => {
    if (usable(raw)) out.push({ raw, kind, cwd })
  }
  for (const all of shellWords(command.slice(0, 20_000), flavour)) {
    // Redirects first: > and >> write a file, < reads one.
    const words: string[] = []
    for (let i = 0; i < all.length; i++) {
      const w = all[i]
      const redirect = /^\d?(>>?|<)$/.exec(w)
      if (redirect) {
        const target = all[++i]
        if (target !== undefined) add(target, redirect[1] === '<' ? 'read' : 'edit')
      } else words.push(w)
    }
    // Leading "FOO=bar", "sudo", "command", "time", "&".
    while (words.length && (/^[A-Za-z_]\w*=/.test(words[0]) || ['sudo', 'command', 'time', 'exec', 'nohup', '&', '.'].includes(words[0]))) words.shift()
    if (!words.length) continue
    const name = words[0].replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase()
    const args = words.slice(1)

    // cd changes what later relative paths mean.
    if (name === 'cd' || name === 'pushd' || name === 'set-location' || name === 'sl' || name === 'chdir') {
      const ps = psArgs(args)
      const target = flavour === 'powershell' ? (psPaths(ps.named, ['-path', '-literalpath'])[0] ?? ps.positional[0]) : args.find((a) => !a.startsWith('-'))
      if (target && usable(target) && target !== '~') cwd = joinCwd(cwd, target)
      continue
    }

    const ps = PS_ALIAS[name]
    // PowerShell's commands (and its aliases when the shell is PowerShell;
    // in Bash "type" and "copy" mean something else).
    if (ps && (flavour === 'powershell' || name.includes('-'))) {
      const { named, positional } = psArgs(args)
      if (ps === 'get-content') for (const p of [...psPaths(named, ['-path', '-literalpath', '-lp', '-pspath']), ...positional]) add(p, 'read')
      else if (ps === 'select-string') {
        const given = psPaths(named, ['-path', '-literalpath', '-lp'])
        for (const p of given.length ? given : named.has('-pattern') ? positional : positional.slice(1)) add(p, 'read')
      } else if (ps === 'set-content' || ps === 'add-content') {
        const given = psPaths(named, ['-path', '-literalpath', '-lp', '-pspath'])
        for (const p of given.length ? given : positional.slice(0, 1)) add(p, 'edit')
      } else if (ps === 'out-file' || ps === 'tee-object') {
        const given = psPaths(named, ['-filepath', '-literalpath', '-lp', '-path'])
        for (const p of given.length ? given : positional.slice(0, 1)) add(p, 'edit')
      } else if (ps === 'copy-item' || ps === 'move-item') {
        const sources = psPaths(named, ['-path', '-literalpath', '-lp'])
        const dest = psPaths(named, ['-destination'])
        const pos = [...positional]
        if (!sources.length && pos.length) sources.push(pos.shift()!)
        if (!dest.length && pos.length) dest.push(pos.shift()!)
        for (const s of sources) add(s, ps === 'move-item' ? 'edit' : 'read')
        for (const d of dest) add(d, 'edit')
      }
      continue
    }

    if (READERS.has(name) || (name === 'type' && flavour === 'powershell')) {
      for (const f of operands(name, args).operands) add(f, 'read')
    } else if (SEARCHERS.has(name)) {
      if (name === 'findstr') {
        const words2 = args.filter((a) => !a.startsWith('/'))
        for (const f of words2.slice(1)) add(f, 'read')
        continue
      }
      const { operands: ops, given } = operands(name, args)
      // The pattern comes first unless -e / -f gave it.
      const files = given.has('-e=') || given.has('-f=') || given.has('--regexp') || given.has('--file') ? ops : ops.slice(1)
      for (const f of files) add(f, 'read')
    } else if (name === 'sed') {
      const { operands: ops, given } = operands('sed', args)
      const inPlace = [...given].some((g) => g === '-i' || g.startsWith('-i') || g === '--in-place' || (/^-[a-z]+$/.test(g) && g.includes('i') && !g.startsWith('--')))
      const files = given.has('-e=') || given.has('-f=') || given.has('--expression') || given.has('--file') ? ops : ops.slice(1)
      for (const f of files) add(f, inPlace ? 'edit' : 'read')
    } else if (name === 'cp' || name === 'mv') {
      const { operands: ops } = operands(name, args)
      if (ops.length < 2) continue
      const dest = ops[ops.length - 1]
      for (const s of ops.slice(0, -1)) add(s, name === 'mv' ? 'edit' : 'read')
      add(dest, 'edit')
    } else if (name === 'tee') {
      for (const f of operands('tee', args).operands) add(f, 'edit')
    } else if (name === 'touch') {
      for (const f of operands('touch', args).operands) add(f, 'edit')
    }
  }
  return out
}

// Where "cd <target>" from `cwd` lands (kept as text; resolved later).
function joinCwd(cwd: string, target: string): string {
  const t = gitBashPath(target)
  return path.win32.isAbsolute(t) || t.startsWith('/') ? t : `${cwd.replace(/[\\/]+$/, '')}/${t}`
}

// Git Bash writes C:\x as /c/x.
export function gitBashPath(p: string): string {
  const m = /^\/([a-zA-Z])(\/.*)?$/.exec(p)
  return m ? `${m[1].toUpperCase()}:${m[2] ?? '/'}` : p
}

// A path as an agent wrote it -> relative to the project folder (forward
// slashes), or null when it's outside the project (or is the project itself).
export function toProjectRel(raw: string, cwd: string, root: string, windows = process.platform === 'win32'): string | null {
  if (!raw || /^~/.test(raw)) return null
  const p = windows ? path.win32 : path.posix
  const fix = (s: string) => (windows ? gitBashPath(s) : s)
  const base = p.resolve(fix(root))
  const full = p.resolve(base, fix(cwd || root), fix(raw))
  const rel = p.relative(base, full)
  if (!rel || rel.startsWith('..') || p.isAbsolute(rel)) return null
  return rel.split(p.sep).join('/').replace(/\/+$/, '')
}

// ---- git's output (all -z) ----

export interface GitSnapshot {
  isRepo: boolean
  head: string | null // null: no commits yet
  branch: string
  changed: Map<string, ChangedFile> // by project-relative path
}

// Strip the project's folder inside the repository ("" when they're the same).
const withinPrefix = (prefix: string, repoPath: string): string | null => {
  if (!prefix) return repoPath
  return repoPath === prefix ? '' : repoPath.startsWith(prefix + '/') ? repoPath.slice(prefix.length + 1) : null
}

const statusOf = (xy: string): ChangeStatus => {
  if (xy.includes('U') || xy === 'AA' || xy === 'DD') return 'conflict'
  if (xy.includes('R') || xy.includes('C')) return 'renamed'
  if (xy.includes('A')) return 'added'
  if (xy.includes('D')) return 'deleted'
  return 'modified'
}

// `git status --porcelain=v2 -z --branch`.
export function parseStatusV2(out: string, prefix = ''): Omit<GitSnapshot, 'isRepo'> {
  let head: string | null = null
  let branch = ''
  const changed = new Map<string, ChangedFile>()
  const fields = out.split('\0')
  const put = (repoPath: string, status: ChangeStatus) => {
    const rel = withinPrefix(prefix, repoPath)
    if (rel === null || rel === '') return
    const dir = rel.endsWith('/')
    const p = rel.replace(/\/+$/, '')
    changed.set(p, dir ? { path: p, status, dir: true } : { path: p, status })
  }
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i]
    if (!f) continue
    if (f.startsWith('# branch.oid ')) {
      const oid = f.slice(13).trim()
      head = oid === '(initial)' ? null : oid
    } else if (f.startsWith('# branch.head ')) {
      const b = f.slice(14).trim()
      branch = b === '(detached)' ? 'detached' : b
    } else if (f.startsWith('1 ')) {
      // 1 XY sub mH mI mW hH hI path
      const parts = f.split(' ')
      put(parts.slice(8).join(' '), statusOf(parts[1]))
    } else if (f.startsWith('2 ')) {
      // 2 XY sub mH mI mW hH hI Xscore path \0 origPath
      const parts = f.split(' ')
      put(parts.slice(9).join(' '), 'renamed')
      i++ // the original path
    } else if (f.startsWith('u ')) {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      const parts = f.split(' ')
      put(parts.slice(10).join(' '), 'conflict')
    } else if (f.startsWith('? ')) put(f.slice(2), 'untracked')
  }
  return { head, branch, changed }
}

// `git diff --numstat -z`: added/deleted lines per file (binary files: none).
export function parseNumstat(out: string, prefix = ''): Map<string, { added?: number; deleted?: number }> {
  const counts = new Map<string, { added?: number; deleted?: number }>()
  const fields = out.split('\0')
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i]
    if (!f) continue
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(f)
    if (!m) continue
    let repoPath = m[3]
    if (!repoPath) {
      // A rename: "a\td\t\0old\0new".
      i += 2
      repoPath = fields[i] ?? ''
    }
    const rel = withinPrefix(prefix, repoPath)
    if (!rel) continue
    counts.set(rel, m[1] === '-' ? {} : { added: Number(m[1]), deleted: Number(m[2]) })
  }
  return counts
}

// `git diff --name-only -z` (and similar): project-relative paths.
export function parseNameList(out: string, prefix = ''): string[] {
  return out
    .split('\0')
    .filter(Boolean)
    .map((p) => withinPrefix(prefix, p.trim()))
    .filter((p): p is string => !!p)
}

// A new commit (the head moved): the changes it took are the files it changed
// that were changed-not-committed before (or Claude edited since), and aren't
// changed any more. Saving a file isn't enough: it has to be in the commit.
export function committedPaths(o: { before: Set<string>; edited: Set<string>; inCommits: string[]; stillChanged: Set<string> }): string[] {
  const out: string[] = []
  for (const p of new Set(o.inCommits)) if ((o.before.has(p) || o.edited.has(p)) && !o.stillChanged.has(p)) out.push(p)
  return out.sort()
}

// ---- "Find a file" ----

// Paths whose name (best) or path contains every word of `query`, case aside.
export function matchFiles(paths: readonly string[], query: string, limit = 60): string[] {
  const words = query.toLowerCase().split(/[\s/\\]+/).filter(Boolean)
  if (!words.length) return []
  const scored: { p: string; score: number }[] = []
  for (const p of paths) {
    const lower = p.toLowerCase()
    if (!words.every((w) => lower.includes(w))) continue
    const name = lower.slice(lower.lastIndexOf('/') + 1)
    const last = words[words.length - 1]
    const stem = name.includes('.') ? name.slice(0, name.indexOf('.')) : name
    const score = (name === last || stem === last ? 0 : name.startsWith(last) ? 1 : name.includes(last) ? 2 : 3) * 1000 + Math.min(p.length, 999)
    scored.push({ p, score })
  }
  return scored
    .sort((a, b) => a.score - b.score || a.p.localeCompare(b.p))
    .slice(0, limit)
    .map((s) => s.p)
}

// ---- Every project's picture ----

export interface HookContext {
  root: string // the project folder
  agentLabel: string // "Orchestrator" or the worker's task
  windows?: boolean
  // Hidden from the tree (.gitignore, node_modules); .git itself never counts.
  ignored?: (rel: string, isDir: boolean) => boolean
  isDir?: (rel: string) => boolean
}

interface Mark extends FileMark {
  agentId: string
}

interface ProjectFiles {
  marks: Map<string, Mark>
  activeBy: Map<string, string[]> // agent -> the paths it's on now
  committed: Map<string, number> // path -> when its change was committed
  git: GitSnapshot | null
  gitCheckedAt: number
  head: string | null | undefined // undefined: not known yet
  edited: Set<string> // edited since the head we know
  version: number
}

export interface CoreOptions {
  now?: () => number
  fadeMs?: number // committed files stay green this long
  activeMs?: number // a touch with no next step stops shimmering after this
  maxMarks?: number
  maxChanged?: number
}

export class FileActivityCore {
  private projects = new Map<string, ProjectFiles>()
  readonly now: () => number
  readonly fadeMs: number
  readonly activeMs: number
  private maxMarks: number
  private maxChanged: number

  constructor(o: CoreOptions = {}) {
    this.now = o.now ?? Date.now
    this.fadeMs = o.fadeMs ?? COMMITTED_FADE_MS
    this.activeMs = o.activeMs ?? 120_000
    this.maxMarks = o.maxMarks ?? 300
    this.maxChanged = o.maxChanged ?? 3000
  }

  private project(id: string): ProjectFiles {
    let p = this.projects.get(id)
    if (!p) {
      p = { marks: new Map(), activeBy: new Map(), committed: new Map(), git: null, gitCheckedAt: 0, head: undefined, edited: new Set(), version: 0 }
      this.projects.set(id, p)
    }
    return p
  }

  version(projectId: string): number {
    return this.projects.get(projectId)?.version ?? 0
  }

  // The agent moved on (its next step, or it stopped): nothing of its shimmers.
  private release(p: ProjectFiles, agentId: string): boolean {
    const paths = p.activeBy.get(agentId)
    if (!paths) return false
    p.activeBy.delete(agentId)
    for (const path of paths) {
      const m = p.marks.get(path)
      if (m && m.agentId === agentId) m.active = false
    }
    return paths.length > 0
  }

  // A hook event. Returns whether anything the panel shows changed.
  applyHook(projectId: string, event: string, input: any, ctx: HookContext): boolean {
    const p = this.project(projectId)
    const agentId: string = input?.agent_id || 'orchestrator'
    let changed = false
    if (event === 'PreToolUse') {
      changed = this.release(p, agentId)
      const now = this.now()
      const cwd = str(input?.cwd) || ctx.root
      const seen = new Map<string, TouchKind>()
      for (const t of toolTouches(str(input?.tool_name), input?.tool_input, cwd)) {
        const rel = toProjectRel(t.raw, t.cwd, ctx.root, ctx.windows)
        if (!rel || rel === '.git' || rel.startsWith('.git/') || rel.includes('/.git/')) continue
        if (seen.get(rel) !== 'edit') seen.set(rel, t.kind)
      }
      const active: string[] = []
      for (const [rel, kind] of seen) {
        const dir = ctx.isDir?.(rel) ?? false
        const old = p.marks.get(rel)
        const mark: Mark = {
          path: rel,
          kind: old?.kind === 'edit' || kind === 'edit' ? 'edit' : 'read',
          lastKind: kind,
          active: true,
          at: now,
          agent: ctx.agentLabel,
          agentId,
          ...(dir ? { dir: true } : {}),
          ...(ctx.ignored?.(rel, dir) ? { hidden: true } : {}),
          ...(old?.committedAt && kind !== 'edit' ? { committedAt: old.committedAt } : {})
        }
        // Claude is editing it again: it isn't the committed version any more.
        if (kind === 'edit') {
          p.committed.delete(rel)
          p.edited.add(rel)
        }
        p.marks.delete(rel) // newest last
        p.marks.set(rel, mark)
        active.push(rel)
      }
      if (active.length) {
        p.activeBy.set(agentId, active)
        this.trim(p)
        changed = true
      }
    } else if (event === 'SubagentStop' || event === 'Stop' || event === 'SessionEnd') {
      changed = this.release(p, agentId)
      // The orchestrator's turn ended: its workers have too.
      if (event === 'Stop' && !input?.agent_id) for (const id of [...p.activeBy.keys()]) changed = this.release(p, id) || changed
    }
    if (changed) p.version++
    return changed
  }

  private trim(p: ProjectFiles): void {
    if (p.marks.size <= this.maxMarks) return
    for (const [path, m] of p.marks) {
      if (p.marks.size <= this.maxMarks) break
      if (!m.active) p.marks.delete(path)
    }
  }

  // Did Claude edit anything here we haven't a head for yet? (fileActivity.ts
  // then notes the head, so a later commit can be recognised.)
  needsHead(projectId: string): boolean {
    const p = this.projects.get(projectId)
    return !!p && p.head === undefined && p.edited.size > 0
  }

  headOf(projectId: string): string | null | undefined {
    return this.projects.get(projectId)?.head
  }

  // The head before any snapshot (a cheap `git rev-parse HEAD`).
  noteHead(projectId: string, head: string | null): void {
    const p = this.project(projectId)
    if (p.head === undefined) p.head = head
  }

  // A fresh look at git. `inCommits`: the files changed between the head we
  // knew and the new one (only needed when the head moved). Returns whether
  // anything the panel shows changed.
  applyGit(projectId: string, snap: GitSnapshot, inCommits: string[] | null = null): boolean {
    const p = this.project(projectId)
    const now = this.now()
    let changed = false
    const before = new Set(p.git?.changed.keys() ?? [])
    if (p.head !== undefined && snap.head !== p.head && inCommits) {
      for (const path of committedPaths({ before, edited: p.edited, inCommits, stillChanged: new Set(snap.changed.keys()) })) {
        p.committed.set(path, now)
        p.edited.delete(path)
        const m = p.marks.get(path)
        if (m) m.committedAt = now
        changed = true
      }
    }
    if (snap.head !== p.head) {
      // Anything still edited but not committed carries on to the next commit.
      for (const path of [...p.edited]) if (!snap.changed.has(path) && !inCommits?.includes(path)) p.edited.delete(path)
    }
    p.head = snap.isRepo ? snap.head : null
    if (!changed) changed = !p.git || !sameGit(p.git, snap)
    p.git = snap
    p.gitCheckedAt = now
    if (changed) p.version++
    return changed
  }

  // Drop green marks older than the fade and touches past their time.
  // Returns whether anything changed.
  expire(projectId: string): boolean {
    const p = this.projects.get(projectId)
    if (!p) return false
    const now = this.now()
    let changed = false
    for (const [path, at] of p.committed) {
      if (now - at >= this.fadeMs) {
        p.committed.delete(path)
        changed = true
      }
    }
    for (const [agentId, paths] of [...p.activeBy]) {
      const latest = Math.max(...paths.map((x) => p.marks.get(x)?.at ?? 0))
      if (now - latest >= this.activeMs) changed = this.release(p, agentId) || changed
    }
    if (changed) p.version++
    return changed
  }

  // When the next green mark fades or touch times out (for a timer), or null.
  nextExpiry(projectId: string): number | null {
    const p = this.projects.get(projectId)
    if (!p) return null
    let next = Infinity
    for (const at of p.committed.values()) next = Math.min(next, at + this.fadeMs)
    for (const paths of p.activeBy.values()) for (const x of paths) next = Math.min(next, (p.marks.get(x)?.at ?? 0) + this.activeMs)
    return Number.isFinite(next) ? next : null
  }

  view(projectId: string): FileActivityView {
    const p = this.projects.get(projectId)
    const now = this.now()
    if (!p) return { projectId, marks: [], committed: [], git: null, fadeMs: this.fadeMs, now }
    const marks: FileMark[] = []
    for (const m of p.marks.values()) {
      const shown: FileMark = { path: m.path, kind: m.kind, lastKind: m.lastKind, active: m.active && now - m.at < this.activeMs, at: m.at, agent: m.agent }
      if (m.dir) shown.dir = true
      if (m.hidden) shown.hidden = true
      if (m.committedAt) shown.committedAt = m.committedAt
      marks.push(shown)
    }
    marks.reverse()
    const committed = [...p.committed].filter(([, at]) => now - at < this.fadeMs).map(([path, at]) => ({ path, at }))
    let git: FileGitView | null = null
    if (p.git) {
      const all = [...p.git.changed.values()].sort((a, b) => a.path.localeCompare(b.path))
      git = { isRepo: p.git.isRepo, branch: p.git.branch, changed: all.slice(0, this.maxChanged), truncated: all.length > this.maxChanged, checkedAt: p.gitCheckedAt }
    }
    return { projectId, marks, committed, git, fadeMs: this.fadeMs, now }
  }
}

function sameGit(a: GitSnapshot, b: GitSnapshot): boolean {
  if (a.isRepo !== b.isRepo || a.head !== b.head || a.branch !== b.branch || a.changed.size !== b.changed.size) return false
  for (const [path, x] of a.changed) {
    const y = b.changed.get(path)
    if (!y || y.status !== x.status || y.added !== x.added || y.deleted !== x.deleted) return false
  }
  return true
}

// Is a step plainly read-only? A strict, local, instant answer for when Evani.App's own checks on a step are slow
// (the safety list or the guard endpoint didn't answer in time on a busy PC: support report e7a9a230, 5 Dec 2026,
// where a Codex worker's `git status`-style steps were refused twice and its job was stopped by the repair ladder).
// Only then does it matter: a step it calls read-only goes ahead instead of being refused for the timeout alone;
// everything else keeps today's answer (refused, or the check asked again). It never refuses anything itself and
// never replaces an answer the checks did give.
//
// "Plainly" means: false whenever in doubt. A command is read-only only if every part of it is a program on the
// list below with arguments that can't write, delete, run another program, reach the network or read secrets:
//   - no redirection (`>`, `<`; only `2>&1`, `2>/dev/null`, `2>$null`, `2>nul` are stripped first), no `$` outside
//     single quotes (variables, `$(...)`, `$env:`), no backticks, no `( ) { }` outside quotes (subshells, PowerShell
//     script blocks), no lone `&` (PowerShell's call operator, a background job), no line breaks;
//   - parts joined only by `|`, `;`, `&&`, `||`, each starting with a listed program by its bare name (no path, so
//     nothing the project put there runs), except Evani's own `cd` into a folder;
//   - nothing naming a secret or Evani.App's own data: keys, tokens, passwords, credentials, .env, .ssh, .aws, the
//     Roaming folder, .codex/.claude, a PowerShell drive such as Env: or HKLM:.
// Writing, deleting, network, publish, spend and credential commands are never on it (TRUSTED_MODELS, REPO-09 and
// TOOL-39 aren't touched by it). Pure, no Electron (tests/readOnlyCommand.test.mjs).

const SENSITIVE =
  /key|token|secret|passw|credential|\.env\b|\.ssh|\.aws|\.gnupg|\.npmrc|\.netrc|\.pypirc|\.docker|id_rsa|id_ed25519|\.pem\b|\.pfx\b|\.p12\b|roaming|appdata|\.codex|\.claude|codex_home|vault|keychain|cookie|login data|wallet|\bhist(?:ory|file)\b/i

// A PowerShell drive other than a disk (Env:, Cert:, HKLM:, Variable:, Function: ...) or a provider path (`::`):
// reading it can show secrets. A web address is no read of the project either.
const PS_DRIVE = /(?:^|[\s'"=,])(?:env|cert|hk(?:lm|cu|cr|u|cc)|variable|function|alias|wsman|registry|https?|ftp|ssh|file):|::/i

// Programs that only read, with the arguments that would make them do more refused.
type ArgCheck = (args: string[]) => boolean
const any: ArgCheck = () => true
const none = (...bad: RegExp[]): ArgCheck => (args) => !args.some((a) => bad.some((b) => b.test(a)))

const READERS: Record<string, ArgCheck> = {
  ls: any, dir: any, pwd: any, cat: any, type: any, head: any, tail: any, wc: any, echo: any, tree: any, du: any,
  stat: any, file: any, realpath: any, basename: any, dirname: any, which: any, 'where.exe': any, cut: any, nl: any,
  diff: none(/^--?(?:to-file|from-file)/), cmp: any, grep: any, egrep: any, fgrep: any, findstr: any,
  sort: none(/^-o/, /^--output/, /^-[a-z]*o/i),
  // ripgrep's --pre runs a program on each file.
  rg: none(/^--pre/),
  // find: -exec/-ok run programs, -delete deletes, -fprint* writes (Windows find.exe only searches text).
  find: none(/^-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/i),
  'write-output': any, 'get-content': any, gc: any, 'get-childitem': any, gci: any, 'get-item': any, gi: any,
  'get-location': any, gl: any, 'resolve-path': any, 'test-path': any, 'measure-object': any, measure: any,
  'select-object': any, 'sort-object': any, 'format-table': any, ft: any, 'format-list': any, fl: any,
  'select-string': any, sls: any, 'get-filehash': any, 'get-command': any, 'where-object': any,
  // A syntax check only: `node --check file.js` runs nothing.
  node: (args) => args.length === 2 && (args[0] === '--check' || args[0] === '-c') && !args[1].startsWith('-'),
  // A type-check that emits nothing (no build mode, watch, trace or output folder).
  tsc: (args) => args.includes('--noEmit') && none(/^--?(?:b|build|w|watch|generateTrace|outDir|outFile|declaration(?:Dir)?|incremental|tsBuildInfoFile)\b/i)(args)
}

const CD = new Set(['cd', 'set-location', 'sl', 'chdir'])

// git: only subcommands that read, without the options that write a file, run a pager or program, or name secrets.
const GIT_READS = new Set([
  'status', 'log', 'diff', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'blame', 'describe', 'shortlog', 'cat-file',
  'grep', 'merge-base', 'rev-list', 'name-rev', 'show-ref', 'for-each-ref', 'diff-tree', 'diff-files', 'diff-index',
  'whatchanged', 'count-objects', 'check-ignore', 'version', 'help'
])
const GIT_BAD_ARG = /^(?:--output|-O|--open-files-in-pager|--ext-diff|--exec|--upload-pack|--receive-pack)/
const GIT_GLOBAL_OK = /^(?:--no-pager|--no-optional-locks|-P|--literal-pathspecs|--no-replace-objects)$/

function gitReads(args: string[]): boolean {
  let i = 0
  // Global options before the subcommand: -C <dir> and a few harmless switches; never -c (config: a pager or program).
  while (i < args.length && args[i].startsWith('-')) {
    if (args[i] === '-C' && i + 1 < args.length) i += 2
    else if (GIT_GLOBAL_OK.test(args[i])) i += 1
    else return args.length === 1 && (args[0] === '--version' || args[0] === '-v')
  }
  const sub = args[i]
  const rest = args.slice(i + 1)
  if (!sub) return false
  if (rest.some((a) => GIT_BAD_ARG.test(a))) return false
  if (GIT_READS.has(sub)) return true
  // Listing forms of commands that can also change things.
  if (sub === 'branch') return rest.every((a) => /^(?:-a|-r|-v|-vv|--all|--remotes|--list|-l|--show-current|--no-color|--color|--verbose|--merged|--no-merged|--contains|--no-contains|--points-at|--sort=.*|--format=.*|--column|--no-column)$/.test(a) || (!a.startsWith('-') && rest.some((f) => /^(?:--list|-l|--merged|--no-merged|--contains|--no-contains|--points-at)$/.test(f))))
  if (sub === 'tag') return rest.every((a) => /^(?:-l|--list|-n\d*|--sort=.*|--contains|--merged|--points-at|--format=.*)$/.test(a) || (!a.startsWith('-') && rest.some((f) => /^(?:-l|--list|--contains|--merged|--points-at)$/.test(f))))
  if (sub === 'stash') return rest[0] === 'list' || rest[0] === 'show'
  if (sub === 'worktree') return rest[0] === 'list'
  if (sub === 'reflog') return !rest.length || rest[0] === 'show' || (rest[0]?.startsWith('-') ?? false)
  return false
}

// The words of a command and how it is joined, or null when it holds anything this check won't read.
interface Part {
  words: string[]
}

function split(command: string): Part[] | null {
  // Only the harmless stderr redirects are taken out; any other redirect stays and refuses below.
  const text = command.replace(/\s2>&1\b/g, ' ').replace(/\s2>\s*(?:\/dev\/null|\$null|nul)\b/gi, ' ').trim()
  if (!text || text.length > 2000 || /[\r\n]/.test(text)) return null
  const parts: Part[] = []
  let words: string[] = []
  let word = ''
  let has = false
  let quote: "'" | '"' | null = null
  const endWord = () => {
    if (has) words.push(word)
    word = ''
    has = false
  }
  const endPart = (): boolean => {
    endWord()
    if (!words.length) return false
    parts.push({ words })
    words = []
    return true
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote === "'") {
      if (c === "'") quote = null
      else word += c
      continue
    }
    if (c === '`') return null
    if (quote === '"') {
      // `$` expands inside double quotes in both shells (a lone `$` before the closing quote doesn't).
      if (c === '$' && text[i + 1] !== '"') return null
      if (c === '"') quote = null
      else word += c
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      has = true
      continue
    }
    if (c === '$' || c === '>' || c === '<' || c === '(' || c === ')' || c === '{' || c === '}' || (c === '@' && /[({]/.test(text[i + 1] ?? ''))) return null
    if (c === '|' || c === ';') {
      if (!endPart()) return null
      if (c === '|' && text[i + 1] === '|') i++
      continue
    }
    if (c === '&') {
      if (text[i + 1] !== '&') return null
      i++
      if (!endPart()) return null
      continue
    }
    if (/\s/.test(c)) {
      endWord()
      continue
    }
    word += c
    has = true
  }
  if (quote) return null
  if (!endPart()) return null
  return parts
}

// A program by its bare name (no folder: nothing the project put there), lower case, without .exe/.cmd.
function program(word: string): string | null {
  if (/[\\/]/.test(word)) return /^(?:\.[\\/])?node_modules[\\/]\.bin[\\/]tsc(?:\.cmd)?$/i.test(word) ? 'tsc' : null
  const name = word.toLowerCase()
  if (name === 'where.exe') return name
  return name.replace(/\.(?:exe|cmd)$/, '')
}

/** A shell command (Bash or PowerShell) that plainly only reads. False whenever in doubt. */
export function plainlyReadOnlyCommand(command: string): boolean {
  const text = String(command ?? '')
  if (SENSITIVE.test(text) || PS_DRIVE.test(text)) return false
  const parts = split(text)
  if (!parts) return false
  return parts.every(({ words }) => {
    const name = program(words[0])
    const args = words.slice(1)
    if (!name) return false
    if (CD.has(name)) return args.length <= 1
    if (name === 'git') return gitReads(args)
    // npx only when it can't install anything: `npx --no-install tsc ...` / `npx --no tsc ...`.
    if (name === 'npx') return (args[0] === '--no-install' || args[0] === '--no') && args[1] === 'tsc' && READERS.tsc(args.slice(2))
    const check = READERS[name]
    return !!check && check(args)
  })
}

const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS'])

/**
 * One checked step (a Claude-shaped hook input: tool_name, tool_input) that plainly only reads: a shell command on
 * the list above (not one that asked to leave Codex's sandbox), or a file read, search or listing naming no secret.
 */
export function plainlyReadOnlyStep(step: { tool_name?: unknown; tool_input?: unknown } | null | undefined): boolean {
  const tool = String(step?.tool_name ?? '')
  const input = (step?.tool_input && typeof step.tool_input === 'object' ? step.tool_input : {}) as Record<string, unknown>
  if (tool === 'Bash' || tool === 'PowerShell') return input.escalated !== true && typeof input.command === 'string' && plainlyReadOnlyCommand(input.command)
  if (READ_TOOLS.has(tool)) return !SENSITIVE.test(JSON.stringify(input))
  return false
}

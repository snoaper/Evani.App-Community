// The command lines a runner runs for a name (CEO mode's step guards, OWN-13; the third security review's M2 and S3):
// `npm run ship`, `pnpm release`, `yarn deploy`, `bun run renew`, `npm test`, `npm version` and `npm publish` (their
// lifecycle scripts), `deno task x`, `make ship`, `just ship`, and the command a scheduled task runs later
// (`schtasks /create ... /tr "npm run renew"`, `at`, `New-ScheduledTaskAction -Execute ... -Argument ...`). The push,
// money and owner-step guards (pushGuard.ts, moneyGuard.ts, ownerSteps.ts) read each line as a command of its own, so a
// push, a payment or a send hidden behind a script name is seen.
//
// Fail closed: a runner whose file can't be read (no package.json, a damaged one, no Makefile) says so (`unreadable`),
// and each guard then asks when the line's own words are about what it guards. Deny-only: nothing here ever allows.
// Pure (no Electron, no node modules: src/shared is also read by the window), so tests/ceoModeReview3.test.mjs runs it.

import { programOf } from './bypassGate'

export interface ScriptReader {
  // A file's text (bounded), or undefined when it can't be read.
  readFile?: (file: string) => string | undefined
  cwd?: string // the folder the step runs in (a helper's worktree)
  projectPath?: string
}

export interface InnerLines {
  via: string // plain words: what runs them ("the package script “ship”", "the make target “ship”", "a scheduled task")
  lines: string[] // the command lines it runs, in order
  unreadable?: string // why the runner's file couldn't be read (the guards ask when the step's words are about what they guard)
}

const MAX_LINES = 60

const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '')
const isAbs = (p: string) => /^([A-Za-z]:[\\/]|[\\/]{1,2})/.test(p)
const join = (a: string, b: string) => (isAbs(b) ? norm(b) : `${norm(a)}/${b.replace(/^\.[\\/]/, '')}`)
// The folder above, stopping below a drive's root (a package.json there is never the project's).
const parent = (p: string): string | null => {
  const n = norm(p)
  const i = n.lastIndexOf('/')
  if (i <= 0) return null
  const up = n.slice(0, i)
  return /^[A-Za-z]:$/.test(up) ? null : up
}

function read(ctx: ScriptReader, file: string): string | undefined {
  try {
    return ctx.readFile?.(file)
  } catch {
    return undefined
  }
}

// The folder a runner works in: its own flag (--prefix, -C, --cwd, --dir) against the step's folder, else the step's
// folder, else the project's.
function baseDir(ctx: ScriptReader, flagDir?: string): string | null {
  const root = ctx.cwd?.trim() || ctx.projectPath?.trim() || ''
  if (flagDir) return root || isAbs(flagDir) ? join(root || '', flagDir) : null
  return root || null
}

// The nearest file of these names, from the folder up (as npm looks for package.json), at most 6 folders up.
function nearest(ctx: ScriptReader, dir: string, names: readonly string[]): { file: string; text: string } | null {
  let d: string | null = dir
  for (let i = 0; d && i < 7; i++) {
    for (const n of names) {
      const file = `${d}/${n}`
      const text = read(ctx, file)
      if (text !== undefined) return { file, text }
    }
    d = parent(d)
  }
  return null
}

const valueAfter = (args: string[], re: RegExp): string | undefined => {
  for (let i = 0; i < args.length; i++) {
    if (re.test(args[i])) return args[i + 1]
    const eq = new RegExp(`^(${re.source.replace(/^\^\(?|\)?\$$/g, '')})=(.*)$`).exec(args[i])
    if (eq) return eq[2]
  }
  return undefined
}

// ---- package.json scripts ----

// Commands of the package managers that are their own, not a script's name (pnpm, yarn and bun run a script by its bare
// name otherwise).
const PM_OWN = new Set([
  'install', 'i', 'ci', 'add', 'remove', 'rm', 'uninstall', 'un', 'update', 'up', 'upgrade', 'why', 'info', 'view', 'init', 'create', 'dlx', 'exec', 'x', 'link', 'ln', 'unlink',
  'pack', 'config', 'cache', 'store', 'audit', 'outdated', 'list', 'ls', 'help', 'login', 'logout', 'patch', 'patch-commit', 'rebuild', 'rb', 'import', 'env', 'set', 'workspaces',
  'workspace', 'plugin', 'node', 'bin', 'global', 'fetch', 'prune', 'dedupe', 'licenses', 'setup', 'whoami', 'owner', 'access', 'search', 'doctor', 'explain', 'fund', 'npm',
  'publish', 'version', 'deploy', 'root', 'prefix', 'completion', 'server', 'dist-tag', 'stars', 'docs', 'repo', 'bugs', 'edit', 'explore', 'shrinkwrap', 'sbom', 'query'
])
const NPM_SHORT = new Set(['test', 't', 'tst', 'start', 'stop', 'restart'])
// What `npm version`, `npm publish`, `npm pack` and a bare `npm install` run of the project's own scripts.
const LIFECYCLE: Record<string, readonly string[]> = {
  version: ['preversion', 'version', 'postversion'],
  publish: ['prepublishOnly', 'prepublish', 'prepack', 'prepare', 'postpack', 'publish', 'postpublish'],
  pack: ['prepack', 'prepare', 'postpack'],
  install: ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare']
}

function packageScripts(ctx: ScriptReader, dir: string | null, workspace?: string): { scripts: Record<string, string> } | { unreadable: string } {
  if (!dir) return { unreadable: 'the folder it runs in isn’t known' }
  const start = workspace ? join(dir, workspace) : dir
  const found = nearest(ctx, start, ['package.json'])
  if (!found) return { unreadable: 'its package.json can’t be read' }
  try {
    const pkg = JSON.parse(found.text) as { scripts?: Record<string, unknown> }
    const scripts: Record<string, string> = {}
    for (const [k, v] of Object.entries(pkg?.scripts ?? {})) if (typeof v === 'string') scripts[k] = v
    return { scripts }
  } catch {
    return { unreadable: 'its package.json can’t be read' }
  }
}

function packageRun(argv: string[], ctx: ScriptReader): InnerLines | null {
  const pm = programOf(argv[0] ?? '')
  if (!['npm', 'pnpm', 'yarn', 'bun'].includes(pm)) return null
  const args = argv.slice(1)
  const VALUE = /^(--prefix|-C|--cwd|--dir|-w|--workspace|--filter|-F|--loglevel|--registry|--tag|--access|--otp|--userconfig|--globalconfig)$/
  const pos: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') break
    if (VALUE.test(a)) {
      i++
      continue
    }
    if (a.startsWith('-')) continue
    pos.push(a)
  }
  const flagDir = valueAfter(args, /^(--prefix|-C|--cwd|--dir)$/)
  const workspace = valueAfter(args, /^(-w|--workspace)$/)
  // pnpm --filter / -r runs a script in several packages: can't tell which, so it reads as unreadable when it pushes.
  const many = args.some((a) => /^(--filter|-F|-r|--recursive|--workspaces|-ws)$/.test(a) || /^--filter=/.test(a))
  const sub = (pos[0] ?? '').toLowerCase()
  let names: string[] = []
  let label = ''
  if (['run', 'run-script', 'rs', 'urn'].includes(sub)) {
    const name = pos[1]
    if (!name) return null
    // bun run a file is a script file, read by the script layers (scriptsOf), not package.json.
    if (pm === 'bun' && (/\.(m?[jt]sx?|c[jt]s)$/i.test(name) || /^\.{0,2}[\\/]/.test(name))) return null
    names = [`pre${name}`, name, `post${name}`]
    label = name
  } else if (pm === 'npm' && NPM_SHORT.has(sub)) {
    const name = sub === 't' || sub === 'tst' ? 'test' : sub
    names = [`pre${name}`, name, `post${name}`]
    label = name
  } else if (LIFECYCLE[sub] || (sub === 'ci' || sub === 'i')) {
    const phase = sub === 'ci' || sub === 'i' ? 'install' : sub
    // `npm install <a package>` doesn't run the project's own install scripts; a bare one does.
    if (phase === 'install' && pos.length > 1) return null
    names = [...LIFECYCLE[phase]]
    label = `${pm} ${sub}`
  } else if (pm !== 'npm' && sub && !PM_OWN.has(sub)) {
    if (pm === 'bun' && (/\.(m?[jt]sx?|c[jt]s)$/i.test(sub) || /^\.{0,2}[\\/]/.test(sub))) return null
    names = [`pre${sub}`, sub, `post${sub}`]
    label = sub
  } else if (pm === 'yarn' && sub === 'npm' && /^publish$/i.test(pos[1] ?? '')) {
    names = [...LIFECYCLE.publish]
    label = 'yarn npm publish'
  } else return null
  const via = LIFECYCLE[label.split(' ').pop() ?? ''] && label.includes(' ') ? `the scripts “${label}” runs` : `the package script “${label}”`
  if (many) return { via, lines: [], unreadable: 'it runs the script in several packages, which can’t all be read' }
  const got = packageScripts(ctx, baseDir(ctx, flagDir), workspace)
  if ('unreadable' in got) return { via, lines: [], unreadable: got.unreadable }
  const lines = names.map((n) => got.scripts[n]).filter((s): s is string => !!s && !!s.trim())
  return { via, lines: lines.slice(0, MAX_LINES) }
}

// ---- deno tasks ----

function denoTask(argv: string[], ctx: ScriptReader): InnerLines | null {
  if (programOf(argv[0] ?? '') !== 'deno' || argv[1] !== 'task') return null
  const name = argv.slice(2).find((a) => !a.startsWith('-'))
  if (!name) return null
  const via = `the deno task “${name}”`
  const dir = baseDir(ctx, valueAfter(argv, /^(--cwd)$/))
  const found = dir ? nearest(ctx, dir, ['deno.json', 'deno.jsonc']) : null
  if (!found) return { via, lines: [], unreadable: 'its deno.json can’t be read' }
  try {
    const raw = found.text.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
    const tasks = (JSON.parse(raw) as { tasks?: Record<string, unknown> }).tasks ?? {}
    const t = tasks[name]
    const line = typeof t === 'string' ? t : t && typeof t === 'object' && typeof (t as { command?: unknown }).command === 'string' ? String((t as { command: string }).command) : ''
    return { via, lines: line ? [line] : [] }
  } catch {
    return { via, lines: [], unreadable: 'its deno.json can’t be read' }
  }
}

// ---- Makefile and justfile targets ----

function recipeLines(text: string, target: string | null, kind: 'make' | 'just', depth = 0, seen = new Set<string>()): string[] | null {
  const lines = text.replace(/\r/g, '').split('\n')
  const head = kind === 'make' ? /^([A-Za-z0-9_./%$(){}-][^:=#\s]*(?:\s+[^:=#\s]+)*)\s*::?(?!=)\s*(.*)$/ : /^@?([A-Za-z0-9_-]+)(?:\s+[^:]*)?:(?!=)\s*(.*)$/
  type Rule = { names: string[]; deps: string[]; body: string[] }
  const rules: Rule[] = []
  let cur: Rule | null = null
  for (const l of lines) {
    if (/^\s*#/.test(l)) continue
    const m = /^\S/.test(l) ? head.exec(l) : null
    if (m) {
      const names = m[1].split(/\s+/).filter(Boolean)
      if (names.some((n) => n.startsWith('.') && n.toUpperCase() === n)) {
        cur = null // .PHONY and other special targets
        continue
      }
      cur = { names, deps: (m[2] ?? '').split(/[;|]/)[0].split(/\s+/).filter((d) => d && !d.includes('=')), body: [] }
      // make: a recipe after ";" on the same line
      const inline = kind === 'make' ? /;(.*)$/.exec(m[2] ?? '') : null
      if (inline?.[1]?.trim()) cur.body.push(inline[1].trim())
      rules.push(cur)
      continue
    }
    if (cur && (kind === 'make' ? /^\t/.test(l) : /^\s+\S/.test(l))) cur.body.push(l.trim().replace(/^[@+-]+/, '').replace(/^\[[^\]]*\]\s*/, ''))
    else if (/^\S/.test(l)) cur = null
  }
  if (!rules.length) return []
  const rule = target ? rules.find((r) => r.names.includes(target)) : rules[0]
  if (!rule) return target ? [] : null
  const key = rule.names.join(' ')
  if (seen.has(key) || depth > 4) return []
  seen.add(key)
  const out: string[] = []
  for (const d of rule.deps.slice(0, 20)) out.push(...(recipeLines(text, d, kind, depth + 1, seen) ?? []))
  out.push(...rule.body)
  return out.slice(0, MAX_LINES)
}

function makeRun(argv: string[], ctx: ScriptReader): InnerLines | null {
  const name = programOf(argv[0] ?? '')
  const kind = name === 'make' || name === 'gmake' || name === 'mingw32-make' || name === 'nmake' ? 'make' : name === 'just' ? 'just' : null
  if (!kind) return null
  const args = argv.slice(1)
  const flagFile = valueAfter(args, kind === 'make' ? /^(-f|--file|--makefile)$/ : /^(-f|--justfile)$/)
  const flagDir = valueAfter(args, kind === 'make' ? /^(-C|--directory)$/ : /^(-d|--working-directory)$/)
  const targets: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (/^(-f|--file|--makefile|-C|--directory|-d|--working-directory|--justfile|-j|--jobs|-I|--include-dir|-o|-W|--set)$/.test(a)) {
      i++
      continue
    }
    if (a.startsWith('-') || a.includes('=')) continue
    targets.push(a)
    if (kind === 'just') break // just: the rest are the recipe's own arguments
  }
  const via = `the ${kind === 'make' ? 'make target' : 'just recipe'} “${targets.join(' ') || 'default'}”`
  const dir = baseDir(ctx, flagDir)
  const names = kind === 'make' ? ['GNUmakefile', 'makefile', 'Makefile'] : ['justfile', 'Justfile', '.justfile']
  const found = flagFile && dir ? (() => { const f = join(dir, flagFile); const t = read(ctx, f); return t === undefined ? null : { file: f, text: t } })() : dir ? nearest(ctx, dir, names) : null
  if (!found) return { via, lines: [], unreadable: `its ${kind === 'make' ? 'Makefile' : 'justfile'} can’t be read` }
  const lines: string[] = []
  for (const t of targets.length ? targets : [null]) {
    const got = recipeLines(found.text, t, kind)
    if (got === null) return { via, lines: [], unreadable: `its ${kind === 'make' ? 'Makefile' : 'justfile'} can’t be read` }
    lines.push(...got)
  }
  return { via, lines: lines.slice(0, MAX_LINES) }
}

// ---- Taskfile tasks (task, go-task; the third review's S1) ----

/** The command lines of one task in a Taskfile (its cmds, the tasks it calls and its deps first), or null if unreadable. */
export function taskfileLines(text: string, target: string | null, depth = 0, seen = new Set<string>()): string[] | null {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
  const at = lines.findIndex((l) => /^tasks:\s*$/.test(l))
  if (at < 0) return null
  // The tasks' own indent: the first key line under tasks:.
  const first = lines.slice(at + 1).find((l) => /^\s+[^\s#-][^:]*:/.test(l))
  if (!first) return []
  const indent = /^(\s+)/.exec(first)?.[1].length ?? 2
  const name = target ?? 'default'
  if (seen.has(name) || depth > 4) return []
  seen.add(name)
  const start = lines.findIndex((l, i) => i > at && new RegExp(`^\\s{${indent}}(['"]?)${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\1:\\s*(.*)$`).test(l))
  if (start < 0) return target ? [] : null
  const head = /:\s*(.*)$/.exec(lines[start])?.[1]?.trim() ?? ''
  const out: string[] = []
  if (head && !/^[|>]/.test(head)) out.push(head.replace(/^['"]|['"]$/g, ''))
  let block: number | null = null
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i]
    if (!l.trim() || /^\s*#/.test(l)) continue
    const ind = /^(\s*)/.exec(l)?.[1].length ?? 0
    if (ind <= indent) break
    // A block scalar (cmd: | ...) keeps its lines.
    if (block !== null) {
      if (ind > block) {
        out.push(l.trim())
        continue
      }
      block = null
    }
    const t = l.trim()
    const dep = /^(?:-\s*)?task:\s*['"]?([\w:.-]+)['"]?/.exec(t)
    if (dep) {
      out.push(...(taskfileLines(text, dep[1], depth + 1, seen) ?? []))
      continue
    }
    const deps = /^deps:\s*\[(.*)\]/.exec(t)
    if (deps) {
      for (const d of deps[1].split(',').map((x) => x.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)) out.push(...(taskfileLines(text, d, depth + 1, seen) ?? []))
      continue
    }
    const cmd = /^(?:-\s*)?(?:cmd:\s*)?(.*)$/.exec(t)?.[1] ?? ''
    if (/^[|>][-+]?$/.test(cmd)) {
      block = ind
      continue
    }
    if (/^-\s/.test(t) || /^cmd:/.test(t)) out.push(cmd.replace(/^['"]|['"]$/g, ''))
  }
  return out.slice(0, MAX_LINES)
}

function taskRun(argv: string[], ctx: ScriptReader): InnerLines | null {
  const name = programOf(argv[0] ?? '')
  if (name !== 'task' && name !== 'go-task') return null
  const args = argv.slice(1)
  const flagFile = valueAfter(args, /^(-t|--taskfile)$/)
  const flagDir = valueAfter(args, /^(-d|--dir)$/)
  const targets: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (/^(-t|--taskfile|-d|--dir|-o|--output|-c|--concurrency)$/.test(a)) {
      i++
      continue
    }
    if (a === '--') break
    if (a.startsWith('-') || a.includes('=')) continue
    targets.push(a)
  }
  const via = `the task “${targets.join(' ') || 'default'}”`
  const dir = baseDir(ctx, flagDir)
  const found = flagFile && dir ? (() => { const f = join(dir, flagFile); const t = read(ctx, f); return t === undefined ? null : { file: f, text: t } })() : dir ? nearest(ctx, dir, ['Taskfile.yml', 'taskfile.yml', 'Taskfile.yaml', 'taskfile.yaml', 'Taskfile.dist.yml', 'taskfile.dist.yml']) : null
  if (!found) return { via, lines: [], unreadable: 'its Taskfile can’t be read' }
  const lines: string[] = []
  for (const t of targets.length ? targets : [null]) {
    const got = taskfileLines(found.text, t)
    if (got === null) return { via, lines: [], unreadable: 'its Taskfile can’t be read' }
    lines.push(...got)
  }
  return { via, lines: lines.slice(0, MAX_LINES) }
}

// ---- Commands set to run later ----

/** The command a scheduled task runs later (schtasks /tr, at, New-ScheduledTaskAction, Register-ScheduledTask). */
export function scheduledLinesOf(argv: string[]): string[] {
  const name = programOf(argv[0] ?? '')
  const args = argv.slice(1)
  if (name === 'schtasks') {
    const tr = valueAfter(args, /^\/tr$/i)
    return tr ? [tr] : []
  }
  if (name === 'at' && args.length >= 2) return [args.filter((a) => !a.startsWith('/') && !/^\d{1,2}:\d{2}$/.test(a)).join(' ')].filter(Boolean)
  if (name === 'new-scheduledtaskaction' || name === 'register-scheduledtask') {
    const exe = valueAfter(args, /^-Execute$/i) ?? ''
    const arg = valueAfter(args, /^-Argument$/i) ?? ''
    const line = `${exe} ${arg}`.trim()
    return line ? [line] : []
  }
  if (name === 'crontab' && args.length === 0) return []
  return []
}

/**
 * What one command runs behind a name: a package script (with its pre and post scripts), a lifecycle phase, a deno
 * task, a make target or a just recipe, or a scheduled task's command. Null when the command is none of these.
 */
export function innerLinesOf(argv: string[], ctx: ScriptReader): InnerLines | null {
  try {
    const later = scheduledLinesOf(argv)
    if (later.length) return { via: 'a scheduled task', lines: later }
    return packageRun(argv, ctx) ?? denoTask(argv, ctx) ?? makeRun(argv, ctx) ?? taskRun(argv, ctx)
  } catch {
    const words = argv.join(' ')
    return /^(npm|pnpm|yarn|bun|deno|make|gmake|just|task|go-task|schtasks)\b/i.test(programOf(argv[0] ?? '')) ? { via: `“${words.slice(0, 60)}”`, lines: [], unreadable: 'it couldn’t be read' } : null
  }
}

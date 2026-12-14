// Recursive deletes through a link, stopped before the step runs (see SAFE-48 for the rule and its story; the disk
// side is src/main/linkedDepsGuard.ts). Example of what it stops: `robocopy <empty> <copy> /MIR` where <copy>/node_modules
// is a junction to the project's packages. Plain data and helpers, no imports: the disk is reached through `LinkFs`
// (tests/linkedDepsBlock.test.mjs).

export interface LinkEntry {
  name: string
  link: boolean // a junction or symbolic link (never followed)
  dir: boolean // a plain folder (not a link)
}

export interface LinkFs {
  // null: not there (or can't be read). link: the path itself is a link.
  lstat(p: string): { dir: boolean; link: boolean } | null
  readdir(p: string): LinkEntry[] | null
  // Where a path really is (links followed); null when it can't be resolved.
  realpath(p: string): string | null
  now?(): number
}

export interface LinkedDepsOptions {
  cwd: string
  env?: Record<string, string | undefined>
  home?: string
  // Dependency folders in use (a project's node_modules its working copies link to): never deleted by a step.
  protectedDeps?: readonly string[]
  maxDepth?: number // folders below the target looked into (default 4)
  maxDirs?: number // folders read at most (default 4000)
  budgetMs?: number // time at most (default 1500)
}

export type DeleteHow = 'rm' | 'remove-item' | 'rmdir' | 'del' | 'robocopy-mirror' | 'robocopy-move' | 'rimraf' | 'dotnet-delete'

export interface DeleteTarget {
  how: DeleteHow
  path: string // as written, variables expanded
  // The folder it was named from when a cd (Set-Location, pushd) earlier in the command moved there: as written, from
  // the step's own folder (later cds joined on). Left out: the step's own folder.
  dir?: string
}

export interface LinkedDepsHit {
  target: string
  kind: 'is-link' | 'holds-link' | 'protected'
  links: string[] // the links found (is-link: the target; holds-link: up to 5 inside it)
  into?: string // protected: the dependency folder
}

// ---- Reading the command ----

// The command's pieces, split where a shell starts a new command: new lines, ; && || | and PowerShell's { }. Quotes kept.
export function commandPieces(command: string): string[] {
  const out: string[] = []
  let cur = ''
  let q: string | null = null
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (q) {
      cur += c
      if (c === q && !(q === '"' && command[i - 1] === '\\' && command[i - 2] !== '\\')) q = null
      continue
    }
    if (c === '"' || c === "'") {
      q = c
      cur += c
      continue
    }
    if (c === '\n' || c === '\r' || c === ';' || c === '|' || c === '{' || c === '}' || (c === '&' && command[i + 1] === '&')) {
      if (cur.trim()) out.push(cur.trim())
      cur = ''
      if (c === '&') i++
      continue
    }
    cur += c
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

// One piece as words, quotes taken off (a quoted word stays one word).
export function words(piece: string): string[] {
  const out: string[] = []
  let cur = ''
  let has = false
  let q: string | null = null
  for (let i = 0; i < piece.length; i++) {
    const c = piece[i]
    if (q) {
      if (c === q) q = null
      else cur += c
      continue
    }
    if (c === '"' || c === "'") {
      q = c
      has = true
      continue
    }
    if (/\s/.test(c)) {
      if (has || cur) out.push(cur)
      cur = ''
      has = false
      continue
    }
    cur += c
    has = true
  }
  if (has || cur) out.push(cur)
  return out
}

// Variables the command sets itself: PowerShell `$p = '...'` and shell `p='...'`.
function assignments(command: string): Map<string, string> {
  const vars = new Map<string, string>()
  for (const piece of commandPieces(command)) {
    const m = /^\$([A-Za-z_][\w]*)\s*=\s*(['"])(.*)\2\s*$/.exec(piece) ?? /^([A-Za-z_][\w]*)=(['"])(.*)\2\s*$/.exec(piece)
    if (m) vars.set(m[1].toLowerCase(), m[3])
  }
  return vars
}

function expand(word: string, vars: Map<string, string>, env: Record<string, string | undefined>): string {
  const envOf = (name: string): string | undefined => {
    const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase())
    return key ? env[key] : undefined
  }
  return word
    .replace(/%([A-Za-z_][\w]*)%/g, (all, n) => envOf(n) ?? all)
    .replace(/\$\{?env:([A-Za-z_][\w]*)\}?/gi, (all, n) => envOf(n) ?? all)
    .replace(/\$\{([A-Za-z_][\w]*)\}|\$([A-Za-z_][\w]*)/g, (all, a, b) => {
      const n = String(a ?? b)
      return vars.get(n.toLowerCase()) ?? envOf(n) ?? all
    })
}

const base = (w: string): string => w.replace(/\\/g, '/').split('/').pop()!.toLowerCase().replace(/\.exe$/, '')
const PS_VALUE_PARAMS = /^-(include|exclude|filter|erroraction|ea|warningaction|wa|credential|stream)$/i

// What a step deletes recursively, as written (variables it sets, and environment variables, expanded).
export function deleteTargets(command: string, env: Record<string, string | undefined> = {}): DeleteTarget[] {
  if (typeof command !== 'string' || !command) return []
  const vars = assignments(command)
  const out: DeleteTarget[] = []
  const seen = new Set<string>()
  // Where the command is after its cds (a link included: the disk side follows it), as written.
  let dir: string | undefined
  const add = (how: DeleteHow, p: string) => {
    const path = expand(p, vars, env)
    const key = `${how}\0${dir ?? ''}\0${path}`
    if (!path || seen.has(key)) return
    seen.add(key)
    out.push(dir === undefined ? { how, path } : { how, path, dir })
  }
  // [System.IO.Directory]::Delete('x', $true)
  for (const m of command.matchAll(/directory\]::delete\(\s*(['"]?)([^'",)]+)\1\s*,\s*\$true\s*\)/gi)) add('dotnet-delete', m[2])
  const pieces = [...commandPieces(command)]
  for (let k = 0; k < pieces.length; k++) {
    let w = words(pieces[k])
    // Wrappers: cmd /c ..., powershell -Command "...", & ..., sudo-like prefixes.
    while (w.length) {
      const b = base(w[0])
      if (b === '&' || b === 'call' || b === 'exec' || b === 'command' || b === 'start-process') w = w.slice(1)
      else if (b === 'cmd' && w.length > 1 && /^\/[ck]$/i.test(w[1])) w = words(w.slice(2).join(' '))
      else if ((b === 'powershell' || b === 'pwsh') && w.length > 1) {
        const i = w.findIndex((x) => /^-(c|command)$/i.test(x))
        if (i >= 0) pieces.push(...commandPieces(w.slice(i + 1).join(' ')))
        w = []
      } else if ((b === 'bash' || b === 'sh') && w[1] === '-c' && w[2]) {
        pieces.push(...commandPieces(w.slice(2).join(' ')))
        w = []
      } else if (b === 'npx' || b === 'pnpx') w = w.slice(1).filter((x) => !/^-/.test(x))
      else break
    }
    if (!w.length) continue
    const cmd = base(w[0])
    const args = w.slice(1)
    if (cmd === 'cd' || cmd === 'chdir' || cmd === 'pushd' || cmd === 'set-location' || cmd === 'sl' || cmd === 'push-location') {
      const to = args.find((a) => !/^-/.test(a) && !/^\/d$/i.test(a))
      if (to) {
        const t = expand(to, vars, env)
        const absolute = /^([a-zA-Z]:[\\/]|[\\/]{2}|~([\\/]|$)|\/[a-zA-Z](\/|$))/.test(t)
        dir = dir === undefined || absolute ? t : `${dir.replace(/[\\/]+$/, '')}/${t}`
      }
      continue
    }
    if (cmd === 'rm' || cmd === 'remove-item' || cmd === 'ri' || cmd === 'rd' || cmd === 'rmdir' || cmd === 'del' || cmd === 'erase') {
      // Short flags (-r, -rf, -Rfv); PowerShell's long ones (-Force, -ErrorAction) have five letters or more.
      const unixRecursive = args.some((a) => /^-[a-zA-Z]{1,4}$/.test(a) && /[rR]/.test(a)) || args.includes('--recursive')
      const psRecursive = args.some((a) => /^-rec(u(r(s(e)?)?)?)?(:\$true)?$/i.test(a) || /^-r$/i.test(a))
      const cmdRecursive = args.some((a) => /^\/s$/i.test(a))
      if (!(unixRecursive || psRecursive || cmdRecursive)) continue
      const how: DeleteHow = cmd === 'rm' && unixRecursive ? 'rm' : cmdRecursive && (cmd === 'del' || cmd === 'erase') ? 'del' : cmdRecursive ? 'rmdir' : 'remove-item'
      for (let i = 0; i < args.length; i++) {
        const a = args[i]
        if (/^-(literalpath|path|lp)$/i.test(a)) {
          if (args[i + 1]) add(how, args[++i])
          continue
        }
        if (PS_VALUE_PARAMS.test(a)) {
          i++
          continue
        }
        if (/^--?[a-z]/i.test(a) || /^\/[a-z]$/i.test(a) || a === '--') continue
        add(how, a)
      }
      continue
    }
    if (cmd === 'robocopy') {
      const pos = args.filter((a) => !/^\/[a-z]/i.test(a))
      const flags = args.filter((a) => /^\/[a-z]/i.test(a)).map((a) => a.toLowerCase())
      if (pos.length >= 2 && flags.some((f) => f === '/mir' || f === '/purge')) add('robocopy-mirror', pos[1])
      if (pos.length >= 1 && flags.some((f) => f === '/move')) add('robocopy-move', pos[0])
      continue
    }
    if (cmd === 'rimraf' || cmd === 'del-cli' || cmd === 'trash') {
      for (const a of args) if (!/^-/.test(a)) add('rimraf', a)
    }
  }
  return out
}

// ---- Looking at the disk ----

// A path as Windows reads it, from what the command wrote.
export function plainPath(p: string, cwd: string, home?: string): string {
  let s = p.replace(/\\/g, '/')
  // \\?\, \\.\ and \??\ off a drive path; \\?\UNC\ off a share. Any other device path (a volume) is kept whole: the
  // disk side reads it as it is.
  s = s.replace(/^(?:\/\/[?.]\/|\/\?\?\/)(?=[a-zA-Z]:|unc\/)(unc\/)?/i, (_m: string, unc?: string) => (unc ? '//' : ''))
  const device = /^(?:\/\/[?.]\/|\/\?\?\/)/.exec(s)?.[0] ?? ''
  s = s.slice(device.length)
  if (!device && home && /^~(\/|$)/.test(s)) s = home.replace(/\\/g, '/') + s.slice(1)
  const msys = device ? null : /^\/([a-zA-Z])(\/|$)/.exec(s)
  if (msys) s = `${msys[1].toUpperCase()}:/${s.slice(3)}`
  // A wildcard deletes what is inside the folder before it.
  const parts = s.split('/')
  const wild = parts.findIndex((x) => /[*?]/.test(x))
  if (wild >= 0) s = parts.slice(0, wild).join('/') || '.'
  const abs = device || /^[a-zA-Z]:\//.test(s) || /^\/\//.test(s) ? s : `${cwd.replace(/\\/g, '/').replace(/\/+$/, '')}/${s}`
  // A share keeps both its slashes; a device path its prefix.
  const lead = device ? '//?/' : /^\/\//.test(abs) ? '//' : ''
  // Take "." and ".." out (never above the drive, share or volume).
  const out: string[] = []
  for (const part of abs.slice(device ? 0 : lead.length).split('/')) {
    if (part === '.' || part === '') continue
    if (part === '..') {
      if (out.length > 1) out.pop()
      continue
    }
    out.push(part)
  }
  return lead + out.join('/')
}

const key = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
const within = (p: string, dir: string): boolean => {
  const a = key(p)
  const d = key(dir)
  return a === d || a.startsWith(d + '/')
}

// The dependency folder in use that `p` is (or is inside), see SAFE-48: `<project>/node_modules` when
// `<project>/.git/worktrees` lists any copy. null: none.
export function depInUse(p: string, fsx: LinkFs): string | null {
  const parts = p.replace(/\\/g, '/').replace(/\/+$/, '').split('/')
  const i = parts.findIndex((x) => x.toLowerCase() === 'node_modules')
  if (i < 1) return null
  const project = parts.slice(0, i).join('/')
  const worktrees = fsx.readdir(`${project}/.git/worktrees`)
  return worktrees && worktrees.length ? `${project}/${parts[i]}` : null
}

// Why deleting this folder could reach outside it, or null.
export function linkHit(target: string, fsx: LinkFs, opts: LinkedDepsOptions): LinkedDepsHit | null {
  const st = fsx.lstat(target)
  if (!st) return null
  const real = fsx.realpath(target)
  // A link to a folder: removing the link alone is the safe way, whatever it points to.
  if (st.link) return st.dir || (real && fsx.lstat(real)?.dir) ? { target, kind: 'is-link', links: [target] } : null
  for (const dep of opts.protectedDeps ?? []) {
    const realDep = fsx.realpath(dep) ?? dep
    if (within(target, dep) || (real && within(real, realDep))) return { target, kind: 'protected', links: [], into: dep }
  }
  const inUse = (real && depInUse(real, fsx)) || depInUse(target, fsx)
  if (inUse) return { target, kind: 'protected', links: [], into: inUse }
  if (!st.dir) return null
  // A folder that is there but whose real place can't be read: nothing is deleted through it on a guess.
  if (!real) return { target, kind: 'is-link', links: [target] }
  const maxDepth = opts.maxDepth ?? 4
  const maxDirs = opts.maxDirs ?? 4000
  const clock = fsx.now ?? (() => Date.now())
  const until = clock() + (opts.budgetMs ?? 1500)
  const links: string[] = []
  const queue: Array<{ p: string; depth: number }> = [{ p: target, depth: 0 }]
  let read = 0
  while (queue.length && read < maxDirs && links.length < 5) {
    const { p, depth } = queue.shift()!
    const list = fsx.readdir(p)
    read++
    if (!list) continue
    for (const e of list) {
      const child = `${p.replace(/[\\/]+$/, '')}/${e.name}`
      if (e.link) {
        const to = fsx.realpath(child)
        if (to && !within(to, real) && fsx.lstat(to)?.dir) links.push(child)
        if (links.length >= 5) break
      } else if (e.dir && depth + 1 < maxDepth) queue.push({ p: child, depth: depth + 1 })
    }
    if (clock() > until) break
  }
  return links.length ? { target, kind: 'holds-link', links } : null
}

// Every deleted folder that could reach outside itself through a link.
export function linkedDepsHits(command: string, fsx: LinkFs, opts: LinkedDepsOptions): LinkedDepsHit[] {
  const hits: LinkedDepsHit[] = []
  for (const t of deleteTargets(command, opts.env ?? {})) {
    // A variable we can't read: nothing is refused on a guess. (A $ that starts no variable, an admin share's C$, is text.)
    if (/\$[A-Za-z_{(]|%[A-Za-z_]/.test(t.path)) continue
    // Judged from the step's own folder, as before, and also from where an earlier cd moved it (when that can be read:
    // a cd to a variable or a command's output is left to the step's own folder).
    const froms = [opts.cwd]
    if (t.dir !== undefined && !/\$[A-Za-z_{(]|%[A-Za-z_]/.test(t.dir)) froms.push(plainPath(t.dir, opts.cwd, opts.home))
    for (const from of froms) {
      const hit = linkHit(plainPath(t.path, from, opts.home), fsx, opts)
      if (hit) {
        hits.push(hit)
        break
      }
    }
  }
  return hits
}

// The words the agent gets.
export function linkedDepsMessage(hits: LinkedDepsHit[]): string {
  const h = hits[0]
  const show = (p: string) => p.replace(/\//g, '\\')
  const what =
    h.kind === 'protected'
      ? `it deletes ${show(h.into!)}, a dependency folder that this project's working copies and checks use right now (every helper's check and the merge line run on it)`
      : h.kind === 'is-link'
        ? `${show(h.target)} is a link (junction) to another folder, and a recursive delete or mirror goes through it and empties the folder it points to`
        : `${show(h.target)} holds a link (junction) to a folder outside it (${h.links.map(show).join(', ')}), and a recursive delete or mirror goes through it and empties that folder`
  const safe =
    h.kind === 'protected'
      ? 'Leave it in place. To refresh it, run `npm ci --include=dev` in the project (it replaces the packages in one go); if it really must go, ask the orchestrator first.'
      : `Remove each link on its own first: \`cmd /c rmdir "${show(h.links[0])}"\` removes only the link and leaves what it points to. Then delete the folder. For a working copy, \`git -c core.longpaths=true worktree remove --force <folder>\` from the project folder also works.`
  return `Evani.App did not run this step: ${what}. A mirror onto an old working copy once emptied the whole project's packages this way (SAFE-48). ${safe}`
}

export function linkedDepsDenial(tool: string, input: unknown, fsx: LinkFs, opts: LinkedDepsOptions): string | null {
  if (tool !== 'Bash' && tool !== 'PowerShell') return null
  const command = (input as { command?: unknown } | null)?.command
  if (typeof command !== 'string' || !command) return null
  const hits = linkedDepsHits(command, fsx, opts)
  return hits.length ? linkedDepsMessage(hits) : null
}

// A retry of a deploy step you already allowed doesn't ask again.
//
// On Bypass permissions a deploy or publish step shows an Allow card (src/shared/bypassGate.ts).
// When it fails and the thread runs the very same step again, a second identical card is
// pointless: you already said yes to it. So your own click on Allow is remembered, for that
// step only:
//   - same project, same thread (the orchestrator, or one worker);
//   - the same commands once trivial differences are set aside (retryKey below): output
//     piping (| Select-Object -Last 25, | tail), redirections (2>&1), a cd into the project
//     itself, a bare "exit $LASTEXITCODE", a script path written relative or absolute,
//     npx -y or a package version, and a changed temp build folder for the same file;
//   - within RETRY_WINDOW_MS of your click, and at most RETRY_MAX automatic re-runs.
// Everything else asks as before: another destination, script, flag or extra command,
// another thread or project, after the window or the cap, anything that deletes, removes,
// terminates or touches DNS, anything that spends money, and any step you refused (a "No"
// drops the grant). Only your own click grants: Evani.App's decisions while you're away or in
// Burn mode never do. Kept in memory only: a restart forgets them all.
//
// Pure, so tests/retryGrant.test.mjs checks it without Electron. Wired in chat.ts canUseTool.

import { gateOf, splitShell } from '../shared/bypassGate'

export const RETRY_WINDOW_MS = 60 * 60_000
export const RETRY_MAX = 5

const MAX_DEPTH = 4

const verbOf = (w: string) => ((w.split(/[\\/]/).pop() ?? w).toLowerCase()).replace(/\.(exe|cmd|bat|com)$/, '')
const slash = (s: string) => s.replace(/\\/g, '/')

// Words that delete, remove, stop or tear down something, or change DNS: never re-run unasked.
const DESTRUCTIVE =
  /(^|[^a-z])(rm|rmdir|rd|del|erase|delete|destroy|terminate|purge|drop|remove|uninstall|unpublish|deprecate|yank|teardown|tear-down|wipe|truncate|rollback|dns|route53|record-sets?|resource-record-sets?)([^a-z]|$)/i

// Commands that only shape output, or end the line: they don't change what is deployed or where.
const OUTPUT_ONLY = new Set([
  'select-object', 'select', 'out-string', 'out-host', 'out-null', 'out-default', 'format-table', 'format-list', 'ft', 'fl',
  'tee-object', 'tee', 'head', 'tail', 'more', 'less', 'write-host', 'write-output', 'echo', 'exit', 'true', ':'
])
const CD = new Set(['cd', 'chdir', 'pushd', 'set-location', 'sl', 'push-location'])
const UNCD = new Set(['popd', 'pop-location'])

// A local path (not a bucket key or URL): absolute, ./ or ../, or a temp folder.
const LOCAL = /^([a-z]:\/|\.{1,2}\/|\/tmp\/|\$env:te?mp|%te?mp%|\$\{?tmpdir|\.tmp)/i
const TEMP = /(^|\/)(\.tmp[^/]*|te?mp)(\/|$)|^(\$env:te?mp|%te?mp%|\$\{?tmpdir)/i

// Other words (a bucket key, a URL, a flag) stay exactly as written.
function normPath(word: string, project: string): string {
  // A Windows path (bucket keys and web addresses use forward slashes).
  const windows = word.includes('\\') && !/^[a-z][a-z0-9+.-]*:\/\//i.test(word)
  let w = slash(word)
  if (!windows && !LOCAL.test(w)) return word
  w = w.toLowerCase()
  if (project && w.startsWith(project + '/')) w = w.slice(project.length + 1)
  w = w.replace(/^(\.\/)+/, '')
  // The same file built in another temp folder: only its name counts.
  if (TEMP.test(w)) w = `<temp>/${w.split('/').pop()}`
  return w
}

function normWord(word: string, project: string): string {
  const eq = /^(-{1,2}[\w-]+[=:])(.+)$/.exec(word) ?? /^([A-Za-z_][A-Za-z0-9_]*=)(.+)$/.exec(word)
  if (eq) return eq[1] + normPath(eq[2], project)
  return normPath(word, project)
}

// Redirections (> out.txt, 2>&1, 2>/dev/null) aren't part of what runs.
function dropRedirections(words: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < words.length; i++) {
    const w = words[i]
    if (w === '') continue
    if (/^\d?>&\d$/.test(w)) continue
    if (/^(\d|&|\*)?>>?$|^<$/.test(w)) {
      i++
      continue
    }
    if (/^(\d|&|\*)?>>?.|^<./.test(w)) continue
    out.push(w)
  }
  return out
}

// The commands a line runs, each as normalised words; null when it can't be a retry.
function commandsOf(text: string, project: string, depth: number): string[][] | null {
  if (depth > MAX_DEPTH) return null
  const out: string[][] = []
  for (const raw of splitShell(text)) {
    const argv = dropRedirections(raw)
    if (!argv.length) continue
    const verb = verbOf(argv[0])
    const args = argv.slice(1)
    if (OUTPUT_ONLY.has(verb) || UNCD.has(verb)) continue
    // A lone value (a variable, or a quoted line such as "exit $LASTEXITCODE"): PowerShell only prints it.
    if (argv.length === 1 && (/^\$\w+$/.test(argv[0]) || (/\s/.test(argv[0]) && !/[\\/]/.test(argv[0])))) continue
    if (CD.has(verb)) {
      const to = args.filter((w) => !w.startsWith('-'))[0]
      // Into the project itself: the same place the step runs anyway.
      if (!to || slash(to).toLowerCase().replace(/\/+$/, '') === project) continue
      out.push([verb, normWord(to, project)])
      continue
    }
    // A shell that runs a line: the line.
    if (['powershell', 'pwsh'].includes(verb)) {
      const c = args.findIndex((w) => /^-(c|co|com|comm|comma|comman|command)$/i.test(w))
      if (c >= 0 && args.slice(0, c).every((w) => /^-/.test(w) || /^(bypass|unrestricted|remotesigned|hidden|normal)$/i.test(w))) {
        const inner = commandsOf(args.slice(c + 1).join(' '), project, depth + 1)
        if (!inner) return null
        out.push(...inner)
        continue
      }
    }
    if (verb === 'cmd') {
      const c = args.findIndex((w) => /^\/[ck]$/i.test(w))
      if (c >= 0) {
        const inner = commandsOf(args.slice(c + 1).join(' '), project, depth + 1)
        if (!inner) return null
        out.push(...inner)
        continue
      }
    }
    if (['bash', 'sh'].includes(verb) && args[0] === '-c' && args.length === 2) {
      const inner = commandsOf(args[1], project, depth + 1)
      if (!inner) return null
      out.push(...inner)
      continue
    }
    // npx -y wrangler@3 ... is wrangler ...
    if (['npx', 'bunx', 'pnpx'].includes(verb)) {
      let i = 0
      while (i < args.length && /^(-y|--yes|--no-install|-q|--quiet)$/.test(args[i])) i++
      if (i < args.length && !args[i].startsWith('-')) {
        const pkg = args[i].replace(/^(@?[^@]+)@.*$/, '$1')
        out.push([verbOf(pkg), ...args.slice(i + 1).map((w) => normWord(w, project))])
        continue
      }
    }
    out.push([verb, ...args.map((w) => normWord(w, project))])
  }
  return out
}

const quote = (w: string) => (/[\s"'`;&|()<>$]/.test(w) ? `'${w.replace(/'/g, "''")}'` : w)

// The step as a retry sees it, or null when a retry of it must always ask: only Bash and
// PowerShell steps the Bypass gate calls a live publish or deploy, nothing destructive,
// nothing that spends money.
export function retryKey(tool: string, input: unknown, projectPath: string): string | null {
  if (tool !== 'Bash' && tool !== 'PowerShell') return null
  const command = String((input && typeof input === 'object' ? (input as Record<string, unknown>).command : '') ?? '')
  if (!command.trim()) return null
  if (gateOf(tool, { command }, projectPath).kind !== 'publish-live') return null
  const project = slash(projectPath).toLowerCase().replace(/\/+$/, '')
  const cmds = commandsOf(command, project, 0)
  if (!cmds || !cmds.length) return null
  for (const argv of cmds) {
    if (argv.some((w) => DESTRUCTIVE.test(w))) return null
    // Each command on its own: a payment anywhere in the line never re-runs unasked.
    if (gateOf(tool, { command: argv.map(quote).join(' ') }, projectPath).kind === 'spend') return null
  }
  return `${tool}\n${cmds.map((a) => a.join(' ')).join('\n')}`
}

interface Grant {
  at: number
  used: number
}

export type RetryUse = { ok: true; left: number } | { ok: false; why: 'none' | 'expired' | 'used-up' }

export function createRetryGrants(now: () => number = Date.now, windowMs = RETRY_WINDOW_MS, max = RETRY_MAX) {
  const grants = new Map<string, Grant>()
  const id = (projectId: string, agentId: string, key: string) => `${projectId}\u0000${agentId}\u0000${key}`
  const tidy = () => {
    const t = now()
    for (const [k, g] of grants) if (t - g.at > windowMs) grants.delete(k)
  }
  return {
    // You clicked Allow on this step's card: its retries in this thread go ahead for a while.
    allowed(projectId: string, agentId: string, key: string | null): void {
      if (!key) return
      tidy()
      grants.set(id(projectId, agentId, key), { at: now(), used: 0 })
    },
    // You refused it (or it was declined): its retries ask again.
    refused(projectId: string, agentId: string, key: string | null): void {
      if (key) grants.delete(id(projectId, agentId, key))
    },
    // A new step: whether it is a retry you already allowed (one re-run used if so).
    use(projectId: string, agentId: string, key: string | null): RetryUse {
      if (!key) return { ok: false, why: 'none' }
      const k = id(projectId, agentId, key)
      const g = grants.get(k)
      if (!g) return { ok: false, why: 'none' }
      if (now() - g.at > windowMs) {
        grants.delete(k)
        return { ok: false, why: 'expired' }
      }
      if (g.used >= max) {
        grants.delete(k)
        return { ok: false, why: 'used-up' }
      }
      g.used++
      return { ok: true, left: max - g.used }
    },
    // A project removed, or everything (tests).
    forget(projectId?: string): void {
      if (!projectId) return grants.clear()
      for (const k of [...grants.keys()]) if (k.startsWith(`${projectId}\u0000`)) grants.delete(k)
    },
    size: () => grants.size
  }
}

export type RetryGrants = ReturnType<typeof createRetryGrants>

export const RETRY_NOTE = 'Retrying a step you already allowed'

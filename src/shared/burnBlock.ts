// Burn mode's block (see burn.ts): what a burning project's orchestrator and
// workers may not do. Steps run with nobody watching, and even a step that
// would deploy or post only goes as far as "ready for review", so these are
// refused while the project burns (src/main/burnGate.ts, a PreToolUse hook):
//
//   git      commits, pushes, tags, merges, rebases, history rewrites
//   release  publishing and deploying: npm publish, "npm run deploy:pages",
//            scripts named deploy/publish/release..., wrangler/vercel/firebase
//            deploys, cloud and cluster changes (terraform apply, kubectl apply)
//   outward  anything that reaches past this computer or wipes data: sending
//            data to other sites (curl -X POST...), email, ssh/scp, payments,
//            destructive database commands, other MCP tools that publish, post,
//            send, buy or delete, and clicking or typing in Chrome on real
//            websites (local pages are fine)
//   ask      questions to the user (nobody is there: assume and note it)
//   restart  restarting or closing Evani.App
//
// Pure (no imports), so tests/burn.test.mjs checks it directly. Cautious where
// it can't tell: a refused step is noted and the worker carries on without it.

import { publishKind } from './publishGuard'

export type BurnBlockKind = 'git' | 'release' | 'outward' | 'ask' | 'restart'

export interface BurnBlock {
  kind: BurnBlockKind
  what: string // "git commit", "npm run deploy:pages", "sending data to api.stripe.com"
}

// ---- Reading a command line ----

const SEPARATORS = new Set([';', '&&', '||', '|', '&', '\n', '(', ')', '{', '}'])

// Quoted text that is itself a command line: bash -c '...', cmd /c "...", powershell -Command "...".
const RUNS_TEXT = /(?:^|\s)(?:-c|-lc|-ic|\/c|\/k|\/s|-command|-encodedcommand|eval|iex|invoke-expression)\s*$/i

interface Token {
  text: string
  sep: boolean // ; && || | & ( ) { } or a new line
}

// The words of a command line, with the separators as words of their own.
// Quoted text stays one word ("C:\Program Files\Git\cmd\git.exe", rg "a|b"),
// except after bash -c, cmd /c and the like, where it's read as commands too.
function tokens(command: string): Token[] {
  const kept: string[] = []
  const marked = command.replace(/(["'`])([^"'`]*)\1/g, (_m, _q, inner: string, offset: number, whole: string) => {
    if (RUNS_TEXT.test(whole.slice(0, offset))) return ` ${inner} `
    kept.push(inner)
    return ` \u0000${kept.length - 1}\u0000 `
  })
  const spaced = marked.replace(/["'`]/g, ' ').replace(/(&&|\|\||[;|&(){}\n])/g, ' $1 ')
  return spaced
    .split(/[ \t\r]+/)
    .filter(Boolean)
    .map((w) => {
      const k = /^\u0000(\d+)\u0000$/.exec(w)
      return k ? { text: kept[Number(k[1])], sep: false } : { text: w, sep: SEPARATORS.has(w) }
    })
}

// "C:\Program Files\Git\cmd\git.exe" -> "git"; "wrangler@latest" -> "wrangler"; "$r=Invoke-RestMethod" -> "invoke-restmethod".
const base = (word: string) =>
  (word.split(/[\\/]/).pop() ?? '')
    .toLowerCase()
    .replace(/^\$?[\w:]+=/, '')
    .replace(/(.)@.*$/, '$1')
    .replace(/\.(exe|cmd|bat)$/, '')

// Words that run what follows them, and the flags and values they take on the way.
const LAUNCHERS = new Set([
  'sudo', 'npx', 'pnpx', 'bunx', 'dlx', 'exec', 'call', 'start', 'nohup', 'time', 'env', 'xargs', 'wsl', 'cmd', 'powershell', 'pwsh',
  'bash', 'sh', 'zsh', 'node', 'nodejs', 'deno', 'tsx', 'ts-node', 'vite-node', 'python', 'python3', 'py', 'ruby', '.', 'source'
])
const SKIPPABLE = (w: string) => w.startsWith('-') || /^\/[a-z]$/i.test(w) || /^\w+=/.test(w) || /^(bypass|unrestricted|remotesigned|run)$/i.test(w)

// Does word i start a command (first word, after a separator, an assignment or a launcher)?
function startsCommand(list: Token[], i: number): boolean {
  let j = i - 1
  while (j >= 0 && !list[j].sep && SKIPPABLE(list[j].text)) j--
  return j < 0 || list[j].sep || list[j].text === '=' || LAUNCHERS.has(base(list[j].text))
}

// ---- Scripts that deploy or publish ----

const SCRIPT_EXT = /\.(m?[jt]s|c[jt]s|sh|bash|ps1|psm1|py|rb)$/i
const OUTWARD_PARTS = new Set(['deploy', 'deployment', 'redeploy', 'publish', 'ship', 'upload', 'submit', 'promote', 'tweet', 'announce', 'golive'])
const DRY_PARTS = new Set(['dry', 'dryrun', 'check', 'checks', 'verify', 'test', 'tests', 'spec', 'lint', 'plan'])
const RELEASE_SAFE_NEXT = new Set(['notes', 'note', 'map', 'context', 'audit', 'archive', 'history', 'status', 'info', 'list', 'log', 'changelog'])

// A script name that deploys or publishes ("deploy:pages", "publish-google-play-alpha.mjs",
// "release"), but not checks or dry runs ("release:check", "deploy.test.mjs").
export function isOutwardScript(name: string): boolean {
  const parts = base(name)
    .replace(SCRIPT_EXT, '')
    .split(/[:._\-\s]+/)
    .filter(Boolean)
  if (!parts.length || parts.some((p) => DRY_PARTS.has(p))) return false
  if (parts.some((p) => OUTWARD_PARTS.has(p))) return true
  return parts[0] === 'release' && (parts.length === 1 || !RELEASE_SAFE_NEXT.has(parts[1]))
}

// ---- git ----

// git's options before the command that take a value of their own.
const GIT_VALUE_OPTIONS = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix'])

// Commands that make commits, move branches or rewrite history (only --abort/--quit undo).
const GIT_COMMIT_LIKE = new Set(['commit', 'merge', 'rebase', 'cherry-pick', 'revert', 'am', 'pull', 'commit-tree', 'update-ref', 'filter-branch', 'filter-repo'])

function gitBlock(args: string[]): BurnBlock | null {
  let i = 0
  while (i < args.length && args[i].startsWith('-')) {
    const opt = args[i]
    i += GIT_VALUE_OPTIONS.has(opt) ? 2 : 1
  }
  const sub = (args[i] ?? '').toLowerCase()
  const rest = args.slice(i + 1)
  if (!sub) return null
  if (sub === 'push') return { kind: 'git', what: 'git push' }
  if (sub === 'send-email') return { kind: 'outward', what: 'git send-email' }
  if (sub === 'commit') return { kind: 'git', what: rest.includes('--amend') ? 'git commit --amend' : 'git commit' }
  if (GIT_COMMIT_LIKE.has(sub)) {
    if (rest.some((a) => a === '--abort' || a === '--quit')) return null
    return { kind: 'git', what: `git ${sub}` }
  }
  if (sub === 'tag') {
    // Listing tags is fine; making, moving or deleting one isn't.
    const listing = rest.length === 0 || rest.some((a) => a === '-l' || a.startsWith('--list'))
    const writes = rest.some((a) => /^-[asfdmuF]$|^--(annotate|sign|force|delete|message|file|local-user)\b/.test(a))
    const valueOpts = new Set(['--contains', '--no-contains', '--points-at', '--merged', '--no-merged', '--sort', '--format', '-n'])
    const positional = rest.filter((a, k) => !a.startsWith('-') && !valueOpts.has(rest[k - 1]))
    if (writes || (!listing && positional.length)) return { kind: 'git', what: 'git tag' }
  }
  return null
}

// ---- Sending data to other sites ----

const LOCAL_HOST = /^(localhost|[\w.-]+\.localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[?::1\]?)$/i

// A page or address on this computer (a dev server, a file): fine to use while burning.
export function isLocalUrl(url: string): boolean {
  try {
    const u = new URL(url)
    if (/^(file|about|data|blob|chrome|chrome-extension|edge):$/i.test(u.protocol)) return true
    return LOCAL_HOST.test(u.hostname)
  } catch {
    return false
  }
}

// The addresses a command names: http(s) URLs, and local ones without a scheme ("localhost:3000/api").
function targets(args: string[]): string[] {
  const out: string[] = []
  for (const a of args) {
    if (/^https?:\/\//i.test(a)) out.push(a)
    else if (/^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\])(:\d+)?(\/|$)/i.test(a)) out.push(`http://${a}`)
  }
  return out
}

const WRITE_METHOD = /^(post|put|patch|delete)$/i

// curl, wget, Invoke-WebRequest/RestMethod and HTTPie that send data (POST, PUT, PATCH, DELETE, a body or a file).
function networkWrite(tool: string, args: string[]): BurnBlock | null {
  let write = false
  for (let k = 0; k < args.length; k++) {
    const a = args[k]
    const next = args[k + 1] ?? ''
    if (tool === 'curl') {
      if ((a === '-X' || a === '--request') && WRITE_METHOD.test(next)) write = true
      if (/^-X(post|put|patch|delete)$/i.test(a) || /^--request=(post|put|patch|delete)$/i.test(a)) write = true
      if (/^(-d|--data(-\w+)?|-F|--form(-string)?|-T|--upload-file|--json)$/.test(a) || /^-[dFT]./.test(a) || /^--(data|form|json|upload-file)[=-]/.test(a)) write = true
    } else if (tool === 'wget') {
      if (/^--(post-data|post-file|body-data|body-file)\b/.test(a) || /^--method=(post|put|patch|delete)$/i.test(a)) write = true
    } else if (tool === 'http' || tool === 'https' || tool === 'xh') {
      if (WRITE_METHOD.test(a)) write = true
    } else {
      // PowerShell: -Method Post, -Body, -InFile.
      if (/^-method$/i.test(a) && WRITE_METHOD.test(next)) write = true
      if (/^-method:(post|put|patch|delete)$/i.test(a) || /^-(body|infile)$/i.test(a)) write = true
    }
  }
  if (!write) return null
  const urls = targets(args)
  const away = urls.find((u) => !isLocalUrl(u))
  if (urls.length && !away) return null
  let host = ''
  try {
    host = away ? new URL(away).hostname : ''
  } catch {
    // Not a readable address: still blocked.
  }
  return { kind: 'outward', what: host ? `sending data to ${host}` : 'sending data over the network' }
}

// ---- Commands, tool by tool ----

const DB_TOOLS = new Set(['psql', 'mysql', 'mariadb', 'sqlite3', 'sqlcmd', 'mongosh', 'mongo', 'redis-cli', 'cqlsh', 'clickhouse-client'])
const DESTRUCTIVE_SQL = /\b(drop\s+(table|database|schema|collection|keyspace|user)|truncate(\s+table)?\s+\w|delete\s+from|flushall|flushdb|dropdatabase)\b/i
const NET_TOOLS = new Set(['curl', 'wget', 'invoke-webrequest', 'invoke-restmethod', 'iwr', 'irm', 'http', 'https', 'xh'])
const VERCEL_LOCAL = new Set(['dev', 'build', 'logs', 'ls', 'list', 'inspect', 'whoami', 'help', 'login', 'link', 'pull'])
const HEROKU_READ = new Set(['logs', 'info', 'status', 'help', 'version', 'whoami', 'apps', 'apps:info', 'config', 'config:get', 'releases'])
const AWS_WRITE = /^(deploy|publish|invoke|send-|create-|delete-|update-|put-|terminate-|remove-|start-|stop-|reboot-|modify-|upload-|import-|restore-|reset-|replace-|cancel-)|^(rm|rb|mb|mv|sync|cp)$/

function toolBlock(tool: string, args: string[]): BurnBlock | null {
  const lower = args.map((a) => a.toLowerCase())
  const has = (...names: string[]) => lower.some((a) => names.includes(a))
  const positional = lower.filter((a) => !a.startsWith('-'))
  const first = positional[0] ?? ''
  const release = (what: string): BurnBlock => ({ kind: 'release', what })
  const outward = (what: string): BurnBlock => ({ kind: 'outward', what })
  switch (tool) {
    case 'git':
      return gitBlock(args)
    case 'npm':
    case 'pnpm':
    case 'yarn':
    case 'bun': {
      if (has('--dry-run', '--dryrun')) return null
      if (has('publish')) return release(`${tool} publish`)
      if (first === 'version' && positional.length > 1) return release(`${tool} version`)
      // "npm run deploy:pages"; yarn, pnpm and bun also run scripts without "run".
      const script = first === 'run' || first === 'run-script' ? positional[1] : tool === 'npm' ? undefined : first
      return script && isOutwardScript(script) ? release(`${tool} run ${script}`) : null
    }
    case 'vercel':
      return VERCEL_LOCAL.has(first) ? null : release('vercel')
    case 'surge':
    case 'gh':
    case 'fastlane':
      return release(tool)
    case 'netlify':
    case 'firebase':
    case 'fly':
    case 'flyctl':
    case 'wrangler':
      return lower.some((a) => /(^|:)(deploy|publish)$/.test(a)) ? release(`${tool} deploy`) : null
    case 'docker':
    case 'gem':
      return first === 'push' ? release(`${tool} push`) : null
    case 'cargo':
      return first === 'publish' ? release('cargo publish') : null
    case 'twine':
      return first === 'upload' ? release('twine upload') : null
    case 'eas':
      return first === 'submit' || first === 'update' ? release(`eas ${first}`) : null
    case 'expo':
      return first === 'publish' ? release('expo publish') : null
    case 'gradle':
    case 'gradlew':
      return positional.some((a) => /(^|:)publish/.test(a)) ? release(`${tool} publish`) : null
    case 'dotnet':
      return has('nuget') && has('push') ? release('dotnet nuget push') : null
    case 'terraform':
    case 'tofu':
      return ['apply', 'destroy', 'import'].includes(first) ? release(`${tool} ${first}`) : null
    case 'pulumi':
      return ['up', 'update', 'destroy', 'import'].includes(first) ? release(`pulumi ${first}`) : null
    case 'kubectl':
      return ['apply', 'create', 'delete', 'replace', 'patch', 'rollout', 'scale', 'set', 'edit', 'run', 'expose', 'drain'].includes(first) ? release(`kubectl ${first}`) : null
    case 'helm':
      return ['install', 'upgrade', 'uninstall', 'delete', 'rollback'].includes(first) ? release(`helm ${first}`) : null
    case 'aws':
      return positional.some((a) => AWS_WRITE.test(a)) ? release('aws (changes in the cloud)') : null
    case 'gcloud':
    case 'gsutil':
    case 'az':
      return positional.some((a) => ['deploy', 'create', 'delete', 'update', 'publish', 'up', 'upload', 'upload-batch', 'rm', 'cp', 'mv', 'rsync', 'set', 'purge', 'swap'].includes(a))
        ? release(`${tool} (changes in the cloud)`)
        : null
    case 'heroku':
      return HEROKU_READ.has(first) ? null : release('heroku')
    case 'railway':
      return ['up', 'deploy', 'redeploy', 'down', 'delete'].includes(first) ? release(`railway ${first}`) : null
    case 'supabase':
      if (has('deploy') || (first === 'db' && has('push'))) return release('supabase deploy')
      return first === 'db' && has('reset') && has('--linked') ? outward('supabase db reset (wipes the database)') : null
    case 'stripe':
      return ['listen', 'logs', 'help', 'version', 'login'].includes(first) ? null : outward('stripe (payments)')
    case 'ssh':
    case 'scp':
    case 'sftp':
      return outward(`${tool} (another computer)`)
    case 'rsync':
      return args.some((a) => /^([\w.-]+@)?[\w-]+(\.[\w-]+)*:/.test(a) && !/^[a-z]:[\\/]/i.test(a)) ? outward('rsync to another computer') : null
    case 'sendmail':
    case 'mail':
    case 'mailx':
    case 'msmtp':
    case 'send-mailmessage':
      return outward('sending email')
    case 'dropdb':
    case 'dropuser':
      return outward(`${tool} (deletes data)`)
    case 'prisma':
      return (has('migrate') && has('reset')) || has('--force-reset', '--accept-data-loss') ? outward('prisma (wipes the database)') : null
    default:
      if (NET_TOOLS.has(tool)) return networkWrite(tool, args)
      if (DB_TOOLS.has(tool)) return DESTRUCTIVE_SQL.test(args.join(' ')) ? outward(`${tool} (deletes data)`) : null
      return null
  }
}

// Is this command line blocked while burning? Looks at every command in it
// (after ; && || |, after npx, sudo and the like, inside bash -c '...' and
// cmd /c "..."), and at scripts it runs ("node scripts/deploy.mjs", ".\publish.ps1").
export function burnCommandBlock(command: string): BurnBlock | null {
  const list = tokens(String(command ?? ''))
  for (let i = 0; i < list.length; i++) {
    if (list[i].sep || !startsCommand(list, i)) continue
    const word = list[i].text
    if (SCRIPT_EXT.test(word) && isOutwardScript(word)) return { kind: 'release', what: `running ${base(word)}` }
    let end = i + 1
    while (end < list.length && !list[end].sep) end++
    const block = toolBlock(
      base(word),
      list.slice(i + 1, end).map((t) => t.text)
    )
    if (block) return block
  }
  return null
}

// ---- Tool calls ----

const ASK_TOOLS = new Set(['mcp__vibedeck__ask_user', 'mcp__vibedeck__x_sign_in'])
const RESTART_TOOLS = new Set(['mcp__vibedeck__restart_and_update', 'mcp__vibedeck__pause_and_quit'])
// Servers whose tools are checked one by one above (Evani.App's), or only draft (Share to X).
const OWN_SERVERS = new Set(['vibedeck', 'x-share', 'tess'])
// Another MCP server's tool that publishes, posts, sends, buys or deletes ("mcp__shop__delete_order").
const MCP_OUTWARD =
  /^(publish|deploy|release|promote|resume|post|tweet|retweet|send|email|mail|notify|submit|ship|upload|delete|remove|drop|destroy|purge|wipe|erase|buy|purchase|pay|charge|refund|transfer|withdraw|trade|order|place|go_?live|set_live|make_live)(_|$)/

const CHROME_PREFIX = 'mcp__claude-in-chrome__'
// Chrome tools that only look (or open a tab); everything else clicks, types or runs script in a page.
const CHROME_LOOKS = new Set([
  'navigate', 'read_page', 'get_page_text', 'find', 'tabs_context_mcp', 'tabs_create_mcp', 'tabs_close_mcp', 'read_console_messages',
  'read_network_requests', 'resize_window', 'gif_creator', 'list_connected_browsers', 'select_browser', 'switch_browser', 'shortcuts_list'
])
const COMPUTER_LOOKS = new Set(['screenshot', 'scroll', 'scroll_to', 'zoom', 'wait', 'mouse_move', 'hover', 'cursor_position'])

function chromeActs(action: string, input: any): boolean {
  if (action === 'computer') return !COMPUTER_LOOKS.has(String(input?.action ?? ''))
  if (action === 'browser_batch') return Array.isArray(input?.actions) && input.actions.some((a: any) => chromeActs(String(a?.name ?? ''), a?.input))
  return !CHROME_LOOKS.has(action)
}

export interface BurnToolContext {
  // The address of the page a Chrome call acts on, if known (src/main/chrome.ts).
  chromeUrl?(toolName: string, input: unknown): string | undefined
}

// A tool call (from a PreToolUse hook) that's blocked while burning, or null.
export function burnToolBlock(toolName: string, input: unknown, context: BurnToolContext = {}): BurnBlock | null {
  if (toolName === 'Bash' || toolName === 'PowerShell') return burnCommandBlock(String((input as { command?: unknown } | null)?.command ?? ''))
  if (ASK_TOOLS.has(toolName)) return { kind: 'ask', what: toolName.endsWith('x_sign_in') ? 'signing in to X' : 'a question to the user' }
  if (RESTART_TOOLS.has(toolName)) return { kind: 'restart', what: 'restarting Evani.App' }
  // Claude Code's Artifact tool puts pages on claude.ai (publishGuard.ts).
  if (publishKind(toolName, input)) return { kind: 'release', what: 'publishing to claude.ai' }
  if (toolName.startsWith(CHROME_PREFIX)) {
    if (!chromeActs(toolName.slice(CHROME_PREFIX.length), input)) return null
    const url = context.chromeUrl?.(toolName, input)
    if (url && isLocalUrl(url)) return null
    let host = ''
    try {
      host = url ? new URL(url).hostname : ''
    } catch {
      // Unreadable: still blocked.
    }
    return { kind: 'outward', what: host ? `clicking or typing on ${host} in Chrome` : 'clicking or typing on a website in Chrome' }
  }
  const mcp = /^mcp__([^_].*?)__(.+)$/.exec(toolName)
  if (mcp && !OWN_SERVERS.has(mcp[1]) && MCP_OUTWARD.test(mcp[2].toLowerCase())) return { kind: 'outward', what: `${mcp[1]}: ${mcp[2]}` }
  return null
}

// What the agent is told when its step is refused.
export function burnDenyReason(block: BurnBlock): string {
  switch (block.kind) {
    case 'ask':
      return (
        "Burn mode is on: the user started it to work through the Next steps list while they're away, so questions are switched off. " +
        "Don't ask. Make a sensible, low-risk assumption, list it under \"Assumptions\" in your report, and carry on. If you truly can't go on " +
        'without them (a decision only they can make, a login or key you don\'t have), stop that part and say why in your report.'
      )
    case 'restart':
      return "Burn mode is on, so Evani.App won't restart or close now. Don't retry; mention in your report that it's needed."
    case 'outward':
      return (
        `Burn mode is on, so "${block.what}" was blocked: while it runs nothing is posted, sent, paid for, deleted or changed outside this computer. ` +
        "Don't retry it or work around it. Take the work as far as you can without it (a draft, a script, the exact steps), and say in your report what's left for the user to do after they review."
      )
    default:
      return (
        `Burn mode is on, so "${block.what}" was blocked: nothing is committed, pushed, tagged, merged, released, published or deployed while it runs. ` +
        "Don't retry it or work around it. Leave the changes uncommitted and ready, and say in your report exactly what the user should run after they review."
      )
  }
}

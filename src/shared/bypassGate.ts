// The two steps that still ask on Bypass permissions.
//
// The user's rule for a project on Bypass: the agent has full permission, except
//   publish-live  publishing to a live website, or publishing a package or public release. Detected:
//                 deploy commands aimed at a live target (wrangler deploy / pages deploy, cdk deploy,
//                 sam / serverless / firebase / fly / eb deploy, terraform apply, pulumi up,
//                 kubectl apply, helm install/upgrade, vercel/netlify --prod), unless the target names
//                 a test, staging, preview or dev one (notLive); package and release publishing
//                 (npm/pnpm/yarn/bun publish, cargo publish, twine upload, vsce publish, docker push,
//                 electron-builder --publish, gh release create, gh workflow run, gh run rerun); uploads to online storage and live
//                 cloud updates (aws s3 cp/sync to s3://, CloudFormation deploy, Lambda code updates,
//                 CloudFront, Amplify); git push to a deploy remote or a site branch (gh-pages,
//                 production, live); deploy or publish scripts and package scripts by name; MCP tools
//                 named publish, deploy, go-live, promote or tweet.
//   spend         making a payment. Detected: purchases, credits, top-ups, subscriptions and orders
//                 (MCP tools named buy, purchase, pay, checkout, charge, subscribe, top-up, billing,
//                 place/create/submit order); Stripe charges and payment calls (the stripe CLI and
//                 writes to payment services' APIs: Stripe, PayPal, Square, Adyen, Paddle, ...);
//                 paid cloud resources (aws run-instances, create-db-instance, register-domain, ...;
//                 gcloud / az / doctl creating machines, clusters or databases); domain buys (vercel domains buy,
//                 registrar APIs, MCP tools that register, create or renew a domain or place an order); paid
//                 add-ons and plans (heroku addons:create, Cloudflare zone plans and subscriptions, Vercel billing);
//                 GitHub sponsorships. The stripe CLI is read past its flags (stripe --api-key ... charges create).
// Everything else goes ahead without a card: all deletes (rm -rf, git reset --hard, build output,
// installers, source), installs, builds, tests, git and shell commands, web requests, archive moves.
// Ambiguous steps go ahead unless they clearly publish live or spend money.
//
// gateOf maps one tool call (its name and input) to one of those two kinds, or allow. It is
// deterministic and cheap (no model, no network): a shell command is split into the commands it
// runs (&&, ;, |, subshells, $(...), cmd /c, powershell -Command / -EncodedCommand, bash -c, ssh,
// npx, xargs, Start-Process, inline node/python code), and each is checked; the first gated one
// decides. A clear rehearsal (an explicit --dry-run passed to the deploy command or script itself,
// see rehearsal()) changes nothing live and goes ahead. Each gated step asks on its own: one card per deploy, package or payment, never an
// "allow the rest" grant (permissionDedupeCore.ts keys answers by the step's own id).
//
// Not decided here: Evani.App's own card-backed tools (Evani library publish, mail, X drafts) keep
// their own cards and count as allow, so the user is never asked twice. The folder lock, the data
// guard, the safety list's blocks and Burn mode still refuse as before.
//
// Pure, so tests/bypassGate.test.mjs checks it without Electron. Used by src/shared/bypass.ts
// (the card decision) and the Bypass hook in chat.ts.

export type GateKind = 'spend' | 'publish-live' | 'allow'
export type GatedKind = Exclude<GateKind, 'allow'>
export const GATED_KINDS: readonly GatedKind[] = ['spend', 'publish-live']

export interface GateVerdict {
  kind: GateKind
  why: string // plain words: what the step does
  question?: string // a plain question for its card (gated steps only)
  consequence?: string // one plain line under it
}

const QUESTION: Record<GatedKind, string> = {
  spend: 'Shall we spend money on this?',
  'publish-live': 'Shall we put this live?'
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

function verdict(kind: GateKind, why: string): GateVerdict {
  if (kind === 'allow') return { kind, why }
  return { kind, why, question: QUESTION[kind], consequence: `${cap(why)}.` }
}

const ALLOW: GateVerdict = { kind: 'allow', why: 'an ordinary step' }
const spend = (why: string) => verdict('spend', why)
const live = (why: string) => verdict('publish-live', why)

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {})

// ---- Splitting a command line into the commands it runs ----

// Each command's words, quotes removed, nothing expanded. Separators (outside quotes): new lines,
// ; & && | || ( ) { } and backticks; $( starts a command of its own.
export function splitShell(text: string): string[][] {
  const cmds: string[][] = []
  let words: string[] = []
  let cur = ''
  let started = false
  let quote = ''
  const endWord = () => {
    if (started || cur) words.push(cur)
    cur = ''
    started = false
  }
  const endCmd = () => {
    endWord()
    if (words.length) cmds.push(words)
    words = []
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    const next = text[i + 1] ?? ''
    if (quote) {
      if (c === quote) quote = ''
      else if (quote === '"' && c === '\\' && (next === '"' || next === '\\' || next === '$' || next === '`')) {
        cur += next
        i++
      } else cur += c
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      started = true
    } else if (c === '\\') {
      if (next === '\n') i++
      else if (next && ';&|()<> \t"\''.includes(next)) {
        cur += next
        started = true
        i++
      } else cur += c
    } else if (c === ' ' || c === '\t' || c === '\r') endWord()
    else if (c === '#' && !cur && !started) {
      while (i < text.length && text[i] !== '\n') i++
      endCmd()
    } else if (c === '&' && (cur.endsWith('>') || next === '>')) cur += c // 2>&1, &>
    else if (c === '{' && cur.endsWith('$')) {
      const end = text.indexOf('}', i)
      const stop = end < 0 ? text.length : end + 1
      cur += text.slice(i, stop)
      i = stop - 1
    } else if ('\n;|&(){}`'.includes(c)) {
      if (c === '(' && /[$@]$/.test(cur)) cur = cur.slice(0, -1)
      endCmd()
    } else cur += c
  }
  endCmd()
  return cmds
}

// ---- Helpers ----

interface Ctx {
  projectPath: string
  depth: number
  moved: boolean // a cd came first: relative paths can't be placed
}

const MAX_DEPTH = 6

const baseName = (w: string) => (w.split(/[\\/]/).pop() ?? w).toLowerCase()
const verbOf = (w: string) => baseName(w).replace(/\.(exe|cmd|bat|com)$/, '')
/** A command's program as the gate reads it (its file name, lower case, without .exe/.cmd/.bat/.com). */
export const programOf = verbOf
const isFlag = (w: string) => w.startsWith('-')
const positional = (args: string[]) => args.filter((w) => !isFlag(w))
const has = (args: string[], re: RegExp) => args.some((w) => re.test(w))
const valueOf = (args: string[], re: RegExp): string | undefined => {
  for (let i = 0; i < args.length; i++) {
    const eq = /^(-{1,2}[\w-]+)[=:](.*)$/.exec(args[i])
    if (eq && re.test(eq[1])) return eq[2]
    if (re.test(args[i])) return args[i + 1]
  }
  return undefined
}
const DRY = /^(--dry-?run|-whatif|--whatif|-n|--noop|--plan|--help|-h)$/i

// Words that say "not the live one": a test, staging, preview or dev target, or a dry run.
const NOT_LIVE = /(^|[^a-z])(test|tests|testing|staging|stage|stg|dev|develop|preview|sandbox|dry-?run|check|verify|smoke|plan|diff|status|whatif|local|draft)([^a-z]|$)/i
const LIVE = /(^|[^a-z])(prod|production|live)([^a-z]|$)/i
export function notLive(text: string): boolean {
  return NOT_LIVE.test(text) && !LIVE.test(text)
}

// A live-looking branch name.
const LIVE_BRANCH = /^(main|master|production|prod|live|release([/_-].*)?|gh-pages|pages|deploy|stable|trunk)$/i
// A branch whose push publishes a website (git push).
const DEPLOY_BRANCH = /^(gh-pages|pages|production|prod|live|deploy)$/i

// ---- Inline code ----

const INTERPRETERS = new Set(['node', 'nodejs', 'tsx', 'ts-node', 'bun', 'deno', 'python', 'python3', 'py', 'ruby', 'perl', 'php'])

function codeRule(code: string, ctx: Ctx): GateVerdict {
  // Commands the code starts (execSync('npm publish'), subprocess.run("rm -rf x")).
  for (const m of code.matchAll(/'([^'\n]*\s[^'\n]*)'|"([^"\n]*\s[^"\n]*)"|`([^`]*\s[^`]*)`/g)) {
    const v = classifyText(m[1] ?? m[2] ?? m[3] ?? '', { ...ctx, depth: ctx.depth + 1, moved: true })
    if (v.kind !== 'allow') return v
  }
  return ALLOW
}

// ---- Rehearsals ----

// A rehearsal that changes nothing live: an explicit dry-run flag among this command's own
// arguments (--dry-run, --dryrun, --dry-run=true), and not switched off (--dry-run=false,
// --dry-run false, --no-dry-run). Each command of a line is checked on its own, so a chained
// command (node deploy.mjs --dry-run && node deploy.mjs) or a flag elsewhere (echo --dry-run &&
// node deploy.mjs, node --dry-run deploy.mjs) never counts for another. If unsure: not a rehearsal.
const DRY_ON = /^--dry-?run([=:](true|1|yes))?$/i
const DRY_OFF = /^(--no-dry-?run|--dry-?run[=:].*)$/i
export function rehearsal(args: string[]): boolean {
  let on = false
  for (let i = 0; i < args.length; i++) {
    const w = args[i]
    if (DRY_ON.test(w)) {
      if (/^(false|0|no|off)$/i.test(args[i + 1] ?? '')) return false
      on = true
    } else if (DRY_OFF.test(w)) return false
  }
  return on
}

// ---- Scripts and package scripts by name ----

function scriptRule(file: string, args: string[]): GateVerdict {
  if (rehearsal(args)) return ALLOW
  const base = baseName(file)
  const all = [base, ...args].join(' ')
  if (/deploy|publish|go-?live|(^|[^a-z])ship([^a-z]|$)/i.test(base) && !notLive(all)) return live('it runs a deploy or publish script that may put something live')
  return ALLOW
}

// scriptArgs: the words the script itself gets (npm: only those after --).
function packageScriptRule(name: string, args: string[], scriptArgs: string[] = args): GateVerdict {
  if (rehearsal(scriptArgs)) return ALLOW
  const all = [name, ...args].join(' ')
  if (/deploy|publish|release|go-?live|(^|[^a-z])ship([^a-z]|$)/i.test(name) && !notLive(all)) return live('it runs a deploy, release or publish script that may put something live')
  return ALLOW
}

const SCRIPT_FILE = /\.(sh|bash|ps1|mjs|cjs|js|ts|mts|py|rb|pl|bat|cmd)$/i

// ---- One command ----

// Every command on the line is read: a payment anywhere on it wins over a publish before it, so a spend is never let
// through as a publish ("vercel deploy --prod && vercel domains buy x": the publish switch never covers spending, ASK-25).
function classifyText(text: string, ctx: Ctx): GateVerdict {
  if (ctx.depth > MAX_DEPTH) return ALLOW // nested past reading: not clearly a publish or a payment
  let first: GateVerdict | null = null
  for (const argv of splitShell(text)) {
    const v = classifyArgv(argv, ctx)
    if (v.kind === 'spend') return v
    if (v.kind !== 'allow' && !first) first = v
  }
  return first ?? ALLOW
}

const deeper = (ctx: Ctx): Ctx => ({ ...ctx, depth: ctx.depth + 1 })

function decodePowerShell(b64: string): string | null {
  try {
    const bin = atob(b64.trim())
    let s = ''
    for (let i = 0; i + 1 < bin.length; i += 2) s += String.fromCharCode(bin.charCodeAt(i) | (bin.charCodeAt(i + 1) << 8))
    return s
  } catch {
    return null
  }
}

const CD = new Set(['cd', 'chdir', 'pushd', 'popd', 'set-location', 'sl', 'push-location'])
const SHELL_WORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', 'function', 'try', 'finally'])

// A command's words without redirections (> out.txt, 2>/dev/null, 2>&1), variable settings or shell keywords in front.
function cleanArgv(raw: string[]): string[] {
  let argv: string[] = []
  const words = raw.filter((w) => w !== '')
  for (let i = 0; i < words.length; i++) {
    const w = words[i]
    if (/^\d?>&\d$/.test(w)) continue
    if (/^(\d|&)?>>?$|^<$/.test(w)) {
      i++
      continue
    }
    if (/^(\d|&)?>>?.|^<./.test(w)) continue
    argv.push(w)
  }
  while (argv.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0]) || SHELL_WORDS.has(argv[0].toLowerCase()))) argv = argv.slice(1)
  return argv
}

/**
 * Every command a command line would run, wrappers and shells opened (sudo, env, timeout, xargs, start, bash -c,
 * cmd /c, powershell -Command / -EncodedCommand, eval, iex, wsl, ssh, npx, npm exec, pnpm dlx, bunx, pipx run, uvx,
 * python -m, $(...)): each as its words, the wrapper's own words too. For CEO mode's money block (src/shared/moneyGuard.ts:
 * nested AI sessions, scripts and commands in a variable). Bounded; never throws.
 */
export function commandsOf(text: string, depth = 0, out: string[][] = []): string[][] {
  if (depth > MAX_DEPTH || out.length > 200) return out
  let cmds: string[][]
  try {
    cmds = splitShell(String(text ?? ''))
  } catch {
    return out
  }
  for (const raw of cmds) {
    for (const w of raw) {
      const k = w.indexOf('$(')
      if (k >= 0) commandsOf(w.slice(k + 2), depth + 1, out)
    }
    const argv = cleanArgv(raw)
    if (!argv.length) continue
    out.push(argv)
    unwrap(argv, depth, out)
  }
  return out
}

function unwrap(argv: string[], depth: number, out: string[][]): void {
  const name = verbOf(argv[0])
  const args = argv.slice(1)
  const pos = positional(args)
  const sub = (pos[0] ?? '').toLowerCase()
  const again = (rest: string[]) => {
    const a = cleanArgv(rest)
    if (a.length && depth < MAX_DEPTH) {
      out.push(a)
      unwrap(a, depth + 1, out)
    }
  }
  const text = (t: string) => commandsOf(t, depth + 1, out)
  const skipFlags = (from = 0, takes: RegExp = /^$/) => {
    let i = from
    while (i < args.length && (isFlag(args[i]) || /^\d+$/.test(args[i]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(args[i]))) i += takes.test(args[i]) ? 2 : 1
    return i
  }
  if (['sudo', 'doas', 'nohup', 'time', 'exec', 'command', 'builtin', 'nice', 'stdbuf', 'call', 'caffeinate', 'unbuffer', 'env', 'runas', 'gsudo'].includes(name)) return again(args.slice(skipFlags(0, /^-(u|g|C|p|s|n)$/)))
  if (name === 'timeout') return again(args.slice(skipFlags() + 1))
  if (name === 'xargs') return again(args.slice(skipFlags(0, /^-[IinPLdEsa]$/)))
  if (name === 'start' || name === 'start-process' || name === 'saps') {
    const file = valueOf(args, /^-(filepath|file|f)$/i)
    const list = valueOf(args, /^-(argumentlist|args|a)$/i)
    if (file !== undefined || list !== undefined) return void text(`${file ?? pos[0] ?? ''} ${(list ?? '').replace(/,/g, ' ')}`)
    let i = 0
    while (i < args.length && /^\/\w+$/.test(args[i])) i++
    return again(args.slice(i))
  }
  if (['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'git-bash'].includes(name)) {
    const c = args.findIndex((w) => /^-[a-z]*c[a-z]*$/.test(w))
    if (c >= 0) return void text(args[c + 1] ?? '')
    return
  }
  if (name === 'cmd') {
    const c = args.findIndex((w) => /^\/[ck]$/i.test(w))
    if (c >= 0) text(args.slice(c + 1).join(' '))
    return
  }
  if (['powershell', 'pwsh', 'powershell_ise'].includes(name)) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (/^-(c|co|com|comm|comma|comman|command)$/i.test(a)) return void text(args.slice(i + 1).join(' '))
      if (/^-(e|ec|en|enc|enco|encod|encode|encoded|encodedc\w*)$/i.test(a)) {
        const decoded = decodePowerShell(args[i + 1] ?? '')
        if (decoded !== null) text(decoded)
        return
      }
      if (/^-(executionpolicy|ep|ex|windowstyle|w|version|v|inputformat|outputformat|of|workingdirectory|wd|configurationname|file|f)$/i.test(a)) {
        i++
        continue
      }
      if (!isFlag(a)) return void text(args.slice(i).join(' '))
    }
    return
  }
  if (['iex', 'invoke-expression', 'eval', 'source', '.'].includes(name)) return void text(args.join(' '))
  if (name === 'wsl') return again(args.slice(skipFlags(0, /^(-d|--distribution|-u|--user|--cd)$/)))
  if (name === 'ssh') {
    const i = skipFlags(0, /^-[bcDEeFIiJLlmOopQRSWw]$/)
    if (args.length > i + 1) text(args.slice(i + 1).join(' '))
    return
  }
  if (['npx', 'bunx', 'pnpx', 'uvx', 'pipx'].includes(name)) {
    let i = 0
    if (name === 'pipx' && /^(run|runpip)$/.test(args[0] ?? '')) i = 1
    while (i < args.length && isFlag(args[i])) {
      if (/^(-c|--call)$/.test(args[i])) return void text(args[i + 1] ?? '')
      i += /^(-p|--package|--from|--spec|--python|--with)$/.test(args[i]) ? 2 : 1
    }
    const pkg = (args[i] ?? '').replace(/^(@?[^@]+)@.*$/, '$1')
    return pkg ? again([pkg, ...args.slice(i + 1)]) : undefined
  }
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(name) && ['exec', 'x', 'dlx'].includes(sub)) {
    const dd = args.indexOf('--')
    return again(dd >= 0 ? args.slice(dd + 1) : pos.slice(1))
  }
  if (name === 'uv' && (sub === 'run' || (sub === 'tool' && pos[1] === 'run'))) return again(pos.slice(sub === 'tool' ? 2 : 1))
  if (INTERPRETERS.has(name)) {
    const m = args.indexOf('-m')
    if (m >= 0 && /^py/.test(name)) again(args.slice(m + 1))
  }
}

function classifyArgv(raw: string[], ctx: Ctx): GateVerdict {
  // $( ... ) inside a quoted word still runs.
  for (const w of raw) {
    const k = w.indexOf('$(')
    if (k >= 0) {
      const v = classifyText(w.slice(k + 2), deeper(ctx))
      if (v.kind !== 'allow') return v
    }
  }
  const argv = cleanArgv(raw)
  if (!argv.length) return ALLOW
  const first = argv[0]
  const name = verbOf(first)
  const args = argv.slice(1)
  const pos = positional(args)
  const sub = (pos[0] ?? '').toLowerCase()
  const again = (rest: string[]) => (rest.length ? classifyArgv(rest, deeper(ctx)) : ALLOW)
  const text = (t: string) => classifyText(t, deeper(ctx))

  if (CD.has(name)) {
    ctx.moved = true
    return ALLOW
  }

  // Wrappers: the command they run.
  if (['sudo', 'doas', 'nohup', 'time', 'exec', 'command', 'builtin', 'nice', 'stdbuf', 'call', 'caffeinate', 'unbuffer'].includes(name)) {
    let i = 0
    while (i < args.length && (isFlag(args[i]) || /^\d+$/.test(args[i]))) i++
    return again(args.slice(i))
  }
  if (name === 'env') {
    let i = 0
    while (i < args.length && (isFlag(args[i]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(args[i]))) i++
    return again(args.slice(i))
  }
  if (name === 'timeout' && !has(args, /^\/t$/i)) {
    let i = 0
    while (i < args.length && isFlag(args[i])) i++
    return again(args.slice(i + 1))
  }
  if (name === 'xargs') {
    let i = 0
    while (i < args.length && isFlag(args[i])) i += /^-[IinPLdEsa]$/.test(args[i]) ? 2 : 1
    return again(args.slice(i))
  }
  if (name === 'start' || name === 'start-process' || name === 'saps') {
    const file = valueOf(args, /^-(filepath|file|f)$/i)
    const list = valueOf(args, /^-(argumentlist|args|a)$/i)
    if (file !== undefined || list !== undefined) return text(`${file ?? pos[0] ?? ''} ${(list ?? '').replace(/,/g, ' ')}`)
    let i = 0
    while (i < args.length && /^\/\w+$/.test(args[i])) i++
    return again(args.slice(i))
  }

  // Shells and evaluators: the text they run.
  if (['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'git-bash'].includes(name)) {
    const c = args.findIndex((w) => /^-[a-z]*c[a-z]*$/.test(w))
    if (c >= 0) return text(args[c + 1] ?? '')
    const file = pos[0]
    return file ? scriptRule(file, args.slice(args.indexOf(file) + 1)) : ALLOW
  }
  if (name === 'cmd') {
    const c = args.findIndex((w) => /^\/[ck]$/i.test(w))
    return c >= 0 ? text(args.slice(c + 1).join(' ')) : ALLOW
  }
  if (['powershell', 'pwsh', 'powershell_ise'].includes(name)) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (/^-(c|co|com|comm|comma|comman|command)$/i.test(a)) return text(args.slice(i + 1).join(' '))
      if (/^-(e|ec|en|enc|enco|encod|encode|encoded|encodedc\w*)$/i.test(a)) {
        const decoded = decodePowerShell(args[i + 1] ?? '')
        return decoded === null ? ALLOW : text(decoded)
      }
      if (/^-(f|file)$/i.test(a)) return scriptRule(args[i + 1] ?? '', args.slice(i + 2))
      if (/^-(executionpolicy|ep|ex|windowstyle|w|version|v|inputformat|outputformat|of|workingdirectory|wd|configurationname)$/i.test(a)) {
        i++
        continue
      }
      if (!isFlag(a)) return text(args.slice(i).join(' '))
    }
    return ALLOW
  }
  if (['iex', 'invoke-expression', 'eval'].includes(name)) return text(args.join(' '))
  if (name === 'wsl') {
    let i = 0
    while (i < args.length && isFlag(args[i])) i += /^(-d|--distribution|-u|--user|--cd)$/.test(args[i]) ? 2 : 1
    return again(args.slice(i))
  }
  if (name === 'ssh') {
    let i = 0
    while (i < args.length && isFlag(args[i])) i += /^-[bcDEeFIiJLlmOopQRSWw]$/.test(args[i]) ? 2 : 1
    return args.length > i + 1 ? text(args.slice(i + 1).join(' ')) : ALLOW
  }
  if (['npx', 'bunx', 'pnpx'].includes(name)) {
    let i = 0
    while (i < args.length && isFlag(args[i])) {
      if (/^(-c|--call)$/.test(args[i])) return text(args[i + 1] ?? '')
      i += /^(-p|--package)$/.test(args[i]) ? 2 : 1
    }
    const pkg = (args[i] ?? '').replace(/^(@?[^@]+)@.*$/, '$1')
    return pkg ? again([pkg, ...args.slice(i + 1)]) : ALLOW
  }

  // Interpreters: inline code, a module, or a script file.
  if (INTERPRETERS.has(name)) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      const inline = /^py/.test(name) ? /^-c$/ : name === 'php' ? /^-r$/ : /^(-e|--eval|-p|--print)$/
      if (inline.test(a) || (name === 'deno' && a === 'eval')) return codeRule(args.slice(i + 1).join(' '), ctx)
      if (a === '-m' && /^py/.test(name)) return again(args.slice(i + 1))
      if (/^(--require|--import|--loader|--experimental-loader|-W|-X)$/.test(a) || (a === '-r' && name !== 'php')) {
        i++
        continue
      }
      if (name === 'bun' && ['publish', 'x', 'run', 'pm'].includes(a)) return bunLike(name, args.slice(i), again)
      if (name === 'deno' && ['run', 'task'].includes(a)) continue
      if (!isFlag(a)) return scriptRule(a, args.slice(i + 1))
    }
    return ALLOW
  }
  if (SCRIPT_FILE.test(first) || /^\.{1,2}[\\/]/.test(first)) {
    const v = scriptRule(first, args)
    if (v.kind !== 'allow') return v
  }

  // ---- Git ----
  if (name === 'git') return gitRule(args)

  // ---- Packages, releases and deploys ----
  if (['npm', 'pnpm', 'yarn'].includes(name)) return bunLike(name, args, again)
  if (name === 'electron-builder' || name === 'electron-forge') {
    const p = valueOf(args, /^(--publish|-p)$/)
    if ((p !== undefined && !/^never$/i.test(p)) || sub === 'publish') return live('it publishes a release of the app')
    return ALLOW
  }
  if (['cargo', 'poetry', 'flit', 'hatch', 'vsce', 'ovsx', 'twine', 'gem', 'dotnet', 'nuget'].includes(name)) {
    if (has(args, DRY)) return ALLOW
    const publishes = name === 'cargo' ? sub === 'publish' : name === 'dotnet' ? sub === 'nuget' && pos[1] === 'push' : /^(publish|upload|push)$/.test(sub)
    return publishes ? live('it publishes a package for everyone') : ALLOW
  }
  if (name === 'gh') {
    if (sub === 'release' && /^(create|upload|edit)$/.test(pos[1] ?? '')) return live('it publishes a release')
    // A GitHub Actions run can deploy, tag or publish a release (the fourth CEO review's M1): it follows the publish
    // switch like any other deploy. Listing, watching or viewing runs is a read.
    if ((sub === 'workflow' && /^run$/.test(pos[1] ?? '')) || (sub === 'run' && /^rerun$/.test(pos[1] ?? ''))) return live('it starts a GitHub Actions run, which can deploy or publish a release')
    // Sponsoring someone or buying a Marketplace plan through the API spends money.
    // (Only a write: -X POST/PUT/PATCH, or fields, which make gh api send a POST. Listing sponsorships is a read.)
    const ghWrites = /^(POST|PUT|PATCH)$/i.test(valueOf(args, /^(-X|--method)$/) ?? '') || has(args, /^-X(POST|PUT|PATCH)$/i) || has(args, /^(-f|-F|--field|--raw-field|--input)$|^--(field|raw-field|input)=/) || /createSponsorship/i.test(args.join(' '))
    if (sub === 'api' && ghWrites && has(args, /sponsorships?|createSponsorship|marketplace_listing|marketplace\/purchases|purchases?/i)) return spend('it sponsors someone or buys a plan on GitHub')
    return ALLOW
  }
  if (name === 'wrangler') return wranglerRule(args, pos)
  if (name === 'cdk') {
    if (sub === 'deploy' && !notLive(args.join(' '))) return live('it deploys a cloud stack, which may be the live site')
    return ALLOW
  }
  if (name === 'terraform' || name === 'tofu') {
    if (sub === 'apply' && !notLive(args.join(' '))) return live('it changes live cloud resources')
    return ALLOW
  }
  if (name === 'pulumi') {
    if ((sub === 'up' || sub === 'update') && !notLive(args.join(' '))) return live('it changes live cloud resources')
    return ALLOW
  }
  if (name === 'sam' || name === 'serverless' || name === 'sls') {
    if ((sub === 'deploy' || sub === 'sync') && !notLive(args.join(' '))) return live('it deploys a cloud app, which may be the live one')
    return ALLOW
  }
  if (name === 'vercel' || name === 'netlify') {
    // Buying or transferring a domain is a purchase (vercel domains buy, also through npx).
    if (/^domains?$/.test(sub) && /^(buy|purchase|transfer-in|renew)$/i.test(pos[1] ?? '')) return spend('it buys a domain')
    if (has(args, /^--(prod|production|prod-if-unlocked)$/) || sub === 'promote' || sub === 'alias') return live('it puts a website live')
    return ALLOW
  }
  if (name === 'firebase') {
    if (sub === 'deploy' && !notLive(args.join(' '))) return live('it deploys to the live site')
    return ALLOW
  }
  if (name === 'fly' || name === 'flyctl') {
    // More or bigger machines, volumes and databases are billed (the third review's S3: fly scale count 3).
    if (sub === 'scale' && /^(count|vm|memory)$/i.test(pos[1] ?? '')) return spend('it adds or grows paid machines')
    if (/^(machine|machines|m)$/.test(sub) && /^(run|clone|create|update)$/i.test(pos[1] ?? '')) return spend('it starts paid machines')
    if (/^(volumes?|vol)$/.test(sub) && /^(create|extend|fork)$/i.test(pos[1] ?? '')) return spend('it creates paid storage')
    if (/^(postgres|pg|mpg|redis|ext|extensions|mysql|tigris|upstash|litefs-cloud)$/.test(sub) && /^(create|attach|launch)$/i.test(pos[1] ?? '')) return spend('it creates a paid database or add-on')
    if (sub === 'launch' && !has(args, DRY)) return spend('it creates a new app with paid machines')
    if (sub === 'deploy' && !notLive(args.join(' '))) return live('it deploys a live app')
    return ALLOW
  }
  // Cloud servers billed by the hour (S3): creating, resizing or adding storage.
  if (name === 'hcloud') {
    if (/^(server|volume|load-balancer|floating-ip|primary-ip|certificate|storage-box)$/.test(sub) && /^(create|change-type|resize|enable-backup)$/i.test(pos[1] ?? '')) return spend('it creates or grows a paid cloud server or service')
    return ALLOW
  }
  if (name === 'linode-cli' || name === 'linode') {
    if (/^(linodes|volumes|nodebalancers|lke|databases|images|objects|object-storage)$/.test(sub) && /^(create|resize|cluster-create|pool-create|mysql-create|postgresql-create|clone|upgrade|enable|backups-enable)$/i.test(pos[1] ?? '')) return spend('it creates or grows a paid cloud server or service')
    return ALLOW
  }
  if (name === 'vultr-cli' || name === 'vultr') {
    if (/^(instance|bare-metal|block-storage|kubernetes|load-balancer|database|object-storage|reserved-ip|snapshot)$/.test(sub) && /^(create|upgrade|plan|attach)$/i.test(pos[1] ?? '')) return spend('it creates or grows a paid cloud server or service')
    return ALLOW
  }
  if (name === 'railway') {
    if (/^(add|scale)$/.test(sub) || (sub === 'volume' && /^(add|create)$/i.test(pos[1] ?? ''))) return spend('it adds a paid service, database or more resources')
    return ALLOW
  }
  if (name === 'heroku') {
    // A paid add-on or a bigger (paid) dyno.
    if (/^(addons:create|addons:add|addons:upgrade|ps:resize|ps:type|ps:scale|domains:buy)$/.test(sub)) return spend('it adds a paid add-on or a paid plan')
    if (/^(releases:rollback|container:release)$/.test(sub)) return live('it changes the live app')
    return ALLOW
  }
  if (name === 'eb') return sub === 'deploy' && !notLive(args.join(' ')) ? live('it deploys a live app') : ALLOW
  if (name === 'amplify') return sub === 'publish' ? live('it publishes a live app') : ALLOW
  if (name === 'surge' || name === 'gh-pages') return notLive(args.join(' ')) ? ALLOW : live('it publishes a website')
  if (name === 'gcloud' || name === 'az' || name === 'doctl') {
    if (has(args, /^(deploy|up|create-deployment)$/) && !notLive(args.join(' '))) return live('it deploys to a live cloud service')
    if (has(args, /^(create|register)$/) && has(args, /^(instances|vm|droplet|databases|kubernetes|aks|clusters|registrations|sql)$/)) return spend('it creates paid cloud resources')
    return ALLOW
  }
  if (name === 'docker' || name === 'podman') {
    if (sub === 'push') return live('it publishes an image to a registry')
    return ALLOW
  }
  if (name === 'kubectl' || name === 'helm') {
    if (/^(apply|rollout|set|scale|install|upgrade|replace|patch|create)$/.test(sub) && !notLive(args.join(' '))) return live('it changes a live cluster')
    return ALLOW
  }
  if (name === 'rsync' || name === 'scp') {
    const dest = pos[pos.length - 1] ?? ''
    if (pos.length > 1 && /^[^\s/\\:]+:/.test(dest) && !/^[a-z]:[\\/]/i.test(dest)) return live('it copies files to another computer, which may be a live server')
    return ALLOW
  }

  // ---- Cloud and payment services ----
  if (name === 'aws') return awsCli(args)
  if (name === 'stripe') return stripeCli(args)
  // Crypto wallets: a transfer or send moves money.
  if (((name === 'solana' || name === 'spl-token') && sub === 'transfer') || (name === 'cast' && /^(send|s)$/.test(sub)) || (/^(bitcoin|litecoin|dogecoin)-cli$/.test(name) && /^send/.test(sub)))
    return spend('it sends cryptocurrency')
  if (['curl', 'wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'http', 'https', 'xh'].includes(name)) return webRule(name, args)

  return ALLOW
}

function bunLike(name: string, args: string[], again: (rest: string[]) => GateVerdict): GateVerdict {
  const pos = positional(args)
  const sub = (pos[0] ?? '').toLowerCase()
  // A dry run only counts for publish itself: npm run deploy --dry-run still runs the script.
  if (sub === 'publish' || (sub === 'npm' && pos[1] === 'publish')) return rehearsal(args) ? ALLOW : live('it publishes a package for everyone')
  if (['exec', 'x', 'dlx'].includes(sub)) {
    const dd = args.indexOf('--')
    const rest = dd >= 0 ? args.slice(dd + 1) : pos.slice(1)
    return again(rest)
  }
  if (['run', 'run-script', 'rs'].includes(sub)) {
    if (!pos[1]) return ALLOW
    const after = args.slice(args.indexOf(pos[1]) + 1)
    const dd = after.indexOf('--')
    return packageScriptRule(pos[1], after, name === 'npm' ? (dd >= 0 ? after.slice(dd + 1) : []) : after)
  }
  // yarn, pnpm and bun run a package script by its bare name too.
  if (name !== 'npm' && sub) return packageScriptRule(sub, args.slice(args.indexOf(pos[0]) + 1))
  return ALLOW
}

function gitRule(args: string[]): GateVerdict {
  let i = 0
  while (i < args.length && isFlag(args[i])) i += /^(-C|-c|--git-dir|--work-tree|--namespace)$/.test(args[i]) ? 2 : 1
  const sub = (args[i] ?? '').toLowerCase()
  const rest = args.slice(i + 1)
  return sub === 'push' ? gitPush(rest) : ALLOW
}

function gitPush(rest: string[]): GateVerdict {
  if (has(rest, /^(-n|--dry-run)$/)) return ALLOW
  const pos: string[] = []
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i]
    if (/^(-o|--push-option|--repo|--receive-pack|--exec)$/.test(w)) i++
    else if (!isFlag(w)) pos.push(w)
  }
  // Only a push that clearly deploys: to a deploy remote (heroku, dokku, production, live, ...) or to a
  // branch that hosts a site (gh-pages, pages, production, live, deploy). A push to main, a feature
  // branch, a tag or a bare `git push` is ordinary work: no card.
  const remote = pos[0]
  if (remote && /^(heroku|dokku|production|prod|live|deploy)$/i.test(remote)) return live('it pushes to a remote that deploys the live site')
  for (const ref of pos.slice(1)) {
    const dst = (ref.includes(':') ? ref.split(':').pop()! : ref).replace(/^\+/, '').replace(/^refs\/heads\//, '')
    if (DEPLOY_BRANCH.test(dst)) return live('it pushes to a branch that publishes a website')
  }
  return ALLOW
}

function wranglerRule(args: string[], pos: string[]): GateVerdict {
  const words = pos.map((w) => w.toLowerCase())
  const deploying = words[0] === 'deploy' || words[0] === 'publish' || (words[0] === 'pages' && /^(deploy|publish)$/.test(words[1] ?? '')) || (/^(versions|triggers)$/.test(words[0] ?? '') && words[1] === 'deploy') || words[0] === 'rollback'
  if (!deploying) return ALLOW
  // wrangler deploy --dry-run builds without uploading (Workers only; Pages has no dry run).
  if ((words[0] === 'deploy' || words[0] === 'publish') && rehearsal(args)) return ALLOW
  const branch = valueOf(args, /^--branch$/)
  if (branch && !LIVE_BRANCH.test(branch)) return ALLOW
  const target = [valueOf(args, /^--project-name$/), valueOf(args, /^(--env|-e)$/), valueOf(args, /^--name$/)].filter(Boolean).join(' ')
  if (target && notLive(target)) return ALLOW
  return live('it deploys a website, which may be the live one')
}

// An AWS operation, as the CLI names it (delete-table) or boto3 does (DeleteTable).
export function awsOperation(service: string, op: string): GateVerdict {
  const s = service.toLowerCase()
  const o = op.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()
  if (/^(s3|s3api)$/.test(s) && /^(put-object|put-bucket-policy|put-bucket-acl|put-object-acl|put-bucket-website|put-public-access-block|delete-public-access-block|copy-object|upload-part|complete-multipart-upload)$/.test(o))
    return live('it uploads to online storage, which may be a live site')
  if (/^(cloudformation)$/.test(s) && /^(deploy|create-stack|update-stack|execute-change-set|create-stack-set|update-stack-set)$/.test(o)) return live('it deploys a live cloud stack')
  if (s === 'lambda' && /^(update-function-code|update-function-configuration|publish-version|update-alias)$/.test(o)) return live('it updates a live cloud function')
  if ((s === 'amplify' && /^start-(deployment|job)$/.test(o)) || (s === 'ecs' && o === 'update-service') || (/^apigateway/.test(s) && o === 'create-deployment') || (s === 'cloudfront' && /^(update|create)-distribution$/.test(o)) || (s === 'elasticbeanstalk' && o === 'update-environment'))
    return live('it changes a live cloud service')
  if (/^(run-instances|start-instances|purchase|register-domain|transfer-domain|renew-domain|request-spot|allocate-hosts|create-(db-instance|db-cluster|cluster|replication-group|cache-cluster|nat-gateway|domain|endpoint|notebook-instance|training-job|savings-plan|reserved|capacity-reservation|fleet|file-system|vpn-connection|transit-gateway|load-balancer|elasticsearch-domain|workspaces?|directory|serverless-cache|instances?|global-cluster|broker))/.test(o))
    return spend('it creates or starts paid cloud resources')
  if (/^marketplace/.test(s) && /^(accept-agreement|create-agreement|subscribe|purchase)/.test(o)) return spend('it buys something on AWS Marketplace')
  return ALLOW
}

function awsCli(args: string[]): GateVerdict {
  const pos: string[] = []
  for (let i = 0; i < args.length; i++) {
    const w = args[i]
    if (/^--(profile|region|output|endpoint-url|query|page-size|cli-read-timeout|cli-connect-timeout|exclude|include|acl|cache-control|content-type|content-encoding|storage-class|metadata-directive|sse|sse-kms-key-id|expires|grants|metadata|stack-name|template-file|bucket|key|body|function-name|zip-file|distribution-id|paths)$/.test(w)) i++
    else if (!isFlag(w)) pos.push(w)
  }
  if (has(args, /^--dry-?run$/) && !/^s3$/.test(pos[0] ?? '')) return ALLOW
  const [service = '', op = ''] = pos
  if (service === 's3' && /^(cp|mv|sync)$/.test(op)) {
    if (has(args, /^--dryrun$/)) return ALLOW
    const [src = '', ...dests] = pos.slice(2)
    if (dests.some((d) => /^s3:\/\//i.test(d))) return live('it uploads files to online storage, which may be a live site')
    return ALLOW
  }
  return awsOperation(service, op)
}

// Flags (and their values: --api-key sk_live_x) can come before the resource, so every resource-action pair in the
// line counts, wherever it is.
const STRIPE_RESOURCE = /^(charges|payment_intents|paymentintents|subscriptions|subscription_schedules|invoices|checkout|checkout_sessions|sessions|payouts|transfers|topups|refunds|payment_links|setup_intents|payment_methods|invoice_items|invoiceitems|orders|quotes|credit_notes|treasury|issuing)$/
const STRIPE_ACTION = /^(create|confirm|pay|capture|attach|finalize|send|accept|update)$/
function stripeCli(args: string[]): GateVerdict {
  const words = args.filter((w) => !isFlag(w)).map((w) => w.toLowerCase())
  if (words.includes('post')) return spend('it charges or moves money')
  for (let i = 0; i + 1 < words.length; i++) if (STRIPE_RESOURCE.test(words[i]) && STRIPE_ACTION.test(words[i + 1])) return spend('it charges or moves money')
  return ALLOW
}

// Payment services' APIs: a POST, PUT or PATCH there charges, subscribes or moves money.
const PAYMENT_API =
  /^https?:\/\/(api\.stripe\.com|api(-m)?\.(sandbox\.)?paypal\.com|api\.braintreegateway\.com|connect\.squareup\.com|[^/]*\.adyen\.com|api\.paddle\.com|api\.lemonsqueezy\.com|api\.mollie\.com|api\.razorpay\.com|api\.checkout\.com|api\.commerce\.coinbase\.com)\//i

// Other services' paid endpoints: a POST, PUT or PATCH there buys a domain, switches on a paid plan or creates a paid
// machine (Cloudflare zone plans and subscriptions, registrars, Vercel's registrar and billing, cloud servers).
export const SPEND_API =
  /^https?:\/\/(api\.cloudflare\.com\/client\/v4\/(zones\/[^/?#]+\/(subscription|argo|load_balancers|rate_plan)|accounts\/[^/?#]+\/(subscriptions?|registrar\/domains\/[^/?#]+\/(register|transfer|renew)|workers\/subscription|billing)|user\/(subscriptions|billing)|memberships\/[^/?#]+\/subscription)|api\.vercel\.com\/(v\d+\/)?(registrar\/domains\/[^/?#]*buy|registrar\/domains\/[^/?#]+\/(renew|transfer)|domains\/(buy|[^/?#]+\/(buy|renew|transfer))|teams\/[^/?#]+\/(billing|plan|upgrade)|billing)|api\.github\.com\/(user|orgs\/[^/?#]+)\/(sponsorships?|marketplace_purchases?)|api(\.sandbox)?\.namecheap\.com\/xml\.response[^#]*command=namecheap\.domains\.(create|renew|transfer)|api\.(ote-)?godaddy\.com\/v\d+\/domains\/(purchase|[^/?#]+\/renew)|(api\.)?porkbun\.com\/api\/json\/v\d+\/domain\/(create|renew)|api\.name\.com\/v\d+\/domains(:purchase|\/[^/?#]+:renew)?|api\.digitalocean\.com\/v2\/(droplets|databases|kubernetes\/clusters|apps|volumes|load_balancers|registry|reserved_ips)|api\.hetzner\.cloud\/v\d+\/(servers|volumes|load_balancers|primary_ips)|api\.linode\.com\/v4\/(linode\/instances|databases|lke\/clusters|volumes)|api\.vultr\.com\/v2\/(instances|bare-metals|kubernetes|load-balancers)|api\.openai\.com\/(v1\/)?(dashboard\/)?billing|api\.fly\.io\/v1\/apps\/[^/?#]+\/machines)/i

const LOCAL_URL = /^https?:\/\/(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|[^/:]*\.localhost|[^/:]*\.local)([:/]|$)/i

function webRule(name: string, args: string[]): GateVerdict {
  const url = args.find((w) => /^https?:\/\//i.test(w)) ?? valueOf(args, /^-(uri|url)$/i) ?? ''
  if (!url || LOCAL_URL.test(url)) return ALLOW
  // curl's -x is a proxy and -D dumps headers: its flags are case-sensitive; PowerShell's aren't.
  let method = (valueOf(args, /^(-X|--request|--method)$/) ?? valueOf(args, /^-method$/i) ?? args.find((w) => /^-X[A-Z]+$/.test(w))?.slice(2) ?? '').toUpperCase()
  if (!method && (name === 'http' || name === 'https' || name === 'xh')) method = (args.find((w) => /^(GET|POST|PUT|PATCH|DELETE)$/.test(w)) ?? '').toUpperCase()
  if (!method && (has(args, /^(-d|--data.*|-F|--form.*|--json|-T|--upload-file|--post-data|--post-file)$/) || has(args, /^-(body|infile)$/i))) method = 'POST'
  if (!method) method = 'GET'
  // Any other web request (a POST to an API, a webhook, a download) is not clearly a publish or a payment.
  if (!/^(POST|PUT|PATCH)$/.test(method)) return ALLOW
  if (PAYMENT_API.test(url)) return spend('it charges or moves money through a payment service')
  if (SPEND_API.test(url)) return spend('it buys a domain, a paid plan or a paid server through a service’s API')
  return ALLOW
}

/** A payment service's API or another paid endpoint (for CEO mode's text checks, src/shared/moneyGuard.ts). */
export const paysThrough = (url: string): boolean => PAYMENT_API.test(url) || SPEND_API.test(url)

// ---- MCP tools ----

// Evani.App's own tools that show their own card (Evani library publish, mail send and delete,
// X drafts) or only change reversible things in Evani.App: never a second card here.
const OWN_CARD = /^mcp__(vibedeck|x-share)__/
const SPEND_WORDS = new Set(['buy', 'purchase', 'pay', 'payment', 'payments', 'checkout', 'charge', 'subscribe', 'subscription', 'topup', 'billing'])
const PUBLISH_WORDS = new Set(['publish', 'deploy', 'golive', 'promote', 'tweet'])

// ---- Spending through a connected tool, read from its input and its server too (the sixth review's M1) ----

// Paid advertising, by a word of the tool's or its server's name (meta_ads, google_ads, boost_post, sponsor_listing).
const AD_WORD = /^(ads|adset|adsets|adgroup|adgroups|adwords|advert|adverts|advertise|advertising|advertisement|advertisements|sponsor|sponsored|sponsorship|boost|boosted|promoted)$/
// A budget or a bid in a tool's input (its field's name, any depth): setting one spends money.
const BUDGET_FIELD = /^(budget|budgets|daily_?budget|lifetime_?budget|total_?budget|budget_?amount|budget_?micros|amount_?micros|spend_?cap|spend_?limit|spending_?limit|bid|bids|bid_?amount|max_?bid|bid_?cap|cpc|max_?cpc|cpm|max_?cpm|cost_?per_?click)$/i
// A transaction on a paid blockchain network (gas, a value, a main network).
const CHAIN_FIELD = /^(gas|gas_?price|gas_?limit|max_?fee_?per_?gas|max_?priority_?fee_?per_?gas|priority_?fee|value_?wei|wei|lamports)$/i
const CHAIN_VALUE = /^(mainnet|main|homestead|ethereum|eth|polygon|matic|base|arbitrum|arbitrum-one|optimism|bsc|bnb|avalanche|avax|solana|solana-mainnet|mainnet-beta|bitcoin|btc|tron|celo|gnosis|linea|zksync|scroll|fantom)$/i
const CHAIN_NAME = /^(contract|contracts|nft|nfts|mint|token|tokens|transaction|transactions|tx|wallet|swap|bridge|stake|transfer)$/
const READS_ONLY = /^(get|list|read|search|find|fetch|show|describe|status|track|lookup|check|count|view|query|cancel|availability|available|whois|info|insights|report|reports|stats|estimate|preview|validate|history)$/
const WRITING = /^(POST|PUT|PATCH)$/i

function fieldsOf(value: unknown, out: [string, unknown][] = [], depth = 0): [string, unknown][] {
  if (!value || typeof value !== 'object' || depth > 5 || out.length > 400) return out
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out.push([k, v])
    if (v && typeof v === 'object') fieldsOf(v, out, depth + 1)
  }
  return out
}
const given = (v: unknown): boolean => v !== undefined && v !== null && v !== '' && v !== false && v !== 0

/**
 * Why a connected (MCP) tool's step spends money, read from its name, its server's name and its input, or null: paid
 * advertising (ads, sponsored or boosted posts, a campaign with a budget or bid), a write to a payment service or paid
 * endpoint in its input, a transaction on a paid blockchain network. Checked before the publish words, so a step that
 * both publishes and spends is a spend (OWN-13). `strict` (CEO mode's money block): an address of a payment service
 * with no method at all counts as a write too.
 */
export function connectorSpendWhy(tool: string, input: unknown, strict = false): string | null {
  const m = /^mcp__(.+?)__(.+)$/.exec(String(tool ?? ''))
  if (!m || OWN_CARD.test(tool) || /^mcp__claude-in-chrome__/.test(tool)) return null
  const split = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  const server = split(m[1])
  const words = split(m[2])
  const reads = words.length > 0 && READS_ONLY.test(words[0]) && !words.some((w) => /^(create|update|set|start|launch|run|publish|promote|boost|enable|resume|activate)$/.test(w))
  const fields = fieldsOf(input)
  // A write to a payment service or a paid endpoint the tool is pointed at (a fetch or HTTP tool, a webhook tool): an
  // address in its url, endpoint or path field, not one quoted inside code or text it carries.
  const urls = fields.flatMap(([k, v]) => (typeof v === 'string' && /^(url|uri|href|endpoint|address|target|base_?url|request_?url|webhook_?url|link|path)$/i.test(k) ? [...v.matchAll(/https?:\/\/[^\s"'<>`]+/gi)].map((x) => x[0]) : []))
  if (urls.some(paysThrough)) {
    const method = fields.find(([k]) => /^(method|http_?method|verb)$/i.test(k))?.[1]
    const body = fields.some(([k, v]) => /^(body|data|payload|json|form|form_?data|params)$/i.test(k) && given(v))
    if ((typeof method === 'string' && WRITING.test(method)) || body || (strict && (method === undefined || method === ''))) return 'it sends a write to a payment service or a paid endpoint through a connected tool'
  }
  if (reads) return null
  // Paid advertising: an ads server or an ad word in the tool's name, or a campaign with a budget or bid.
  if ([...server, ...words].some((w) => AD_WORD.test(w)) || (words.includes('ad') && words.some((w) => /^(campaign|campaigns|creative|creatives|set|sets|group|groups)$/.test(w)))) return 'it runs or changes paid advertising'
  const budget = fields.find(([k, v]) => BUDGET_FIELD.test(k.replace(/[-\s]/g, '_')) && given(v))
  if (budget) return `it sets a budget or a bid (${String(budget[0]).slice(0, 40)}), which spends money`
  // A transaction on a paid network: gas or a value field, or a main network named for a contract, mint or transfer.
  if (fields.some(([k, v]) => CHAIN_FIELD.test(k.replace(/[-\s]/g, '_')) && given(v))) return 'it sends a transaction on a paid blockchain network'
  if (fields.some(([k, v]) => /^(network|chain|chain_?id|cluster|net)$/i.test(k) && typeof v === 'string' && CHAIN_VALUE.test(v.trim())) && (words.some((w) => CHAIN_NAME.test(w)) || words.some((w) => /^(deploy|send|sign|submit|broadcast|execute)$/.test(w))))
    return 'it sends a transaction on a paid blockchain network'
  return null
}

function mcpGate(tool: string, input: Record<string, unknown>, ctx: Ctx): GateVerdict {
  if (OWN_CARD.test(tool) || /^mcp__claude-in-chrome__/.test(tool)) return ALLOW
  // AWS's own tool: the operations its script calls, or the CLI command it runs.
  if (/^mcp__aws-mcp__/.test(tool)) {
    const code = String(input.code ?? '')
    if (code) {
      let service = ''
      for (const m of code.matchAll(/service_name\s*=\s*['"]([\w-]+)['"]|operation_name\s*=\s*['"](\w+)['"]/g)) {
        if (m[1]) service = m[1]
        else {
          const v = awsOperation(service === 's3' ? 's3api' : service, m[2])
          if (v.kind !== 'allow') return v
        }
      }
      const c = codeRule(code, ctx)
      if (c.kind !== 'allow') return c
    }
  }
  for (const key of ['command', 'cli_command', 'cmd']) {
    const c = input[key]
    if (typeof c === 'string' && c.trim()) {
      const v = classifyText(c, ctx)
      if (v.kind !== 'allow') return v
    }
  }
  const name = tool.split('__').pop() ?? tool
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  const joined = words.join('_')
  if (words.some((w) => SPEND_WORDS.has(w)) || /top_up|(place|create|submit)_order/.test(joined)) return spend('it buys, pays or charges for something')
  // An order (not reading one), a renewal, a domain registered or created (shop__order, registrar_domain_register,
  // namecheap__domains_create, renew_domain).
  const reads = words.some((w) => /^(get|list|read|search|find|fetch|show|describe|status|track|lookup|check|count|view|query|cancel|availability|available|whois|info)$/.test(w))
  if (words.includes('order') && !reads) return spend('it places an order')
  if (words.includes('renew') && !reads) return spend('it renews something paid')
  if (words.some((w) => /^(domains?|registrar)$/.test(w)) && words.some((w) => /^(register|registration|create|purchase|transfer|buy)$/.test(w)) && !reads) return spend('it registers or buys a domain')
  // Spending read from the input and the server (paid ads, a budget or bid, a payment API, a paid network), before the
  // publish words: a step that publishes and spends is a spend (the sixth review's M1).
  const paid = connectorSpendWhy(tool, input)
  if (paid) return spend(paid)
  if (words.some((w) => PUBLISH_WORDS.has(w)) || /go_live/.test(joined)) return live('it publishes or deploys something live')
  return ALLOW
}

// ---- The decision ----

export function gateOf(tool: string, input: unknown, projectPath = ''): GateVerdict {
  const i = rec(input)
  const ctx: Ctx = { projectPath, depth: 0, moved: false }
  if (tool === 'Bash' || tool === 'PowerShell') {
    const command = String(i.command ?? '')
    if (!command.trim()) return ALLOW
    const v = classifyText(command, ctx)
    if (v.kind !== 'allow') return v
    // Code fed to an interpreter through a heredoc (node <<'EOF' ... EOF).
    if (/<</.test(command) && splitShell(command).some((a) => INTERPRETERS.has(verbOf(a[0] ?? '')))) return codeRule(command, ctx)
    return ALLOW
  }
  if (tool.startsWith('mcp__')) return mcpGate(tool, i, ctx)
  return ALLOW
}

export const isGated = (v: GateVerdict): boolean => v.kind !== 'allow'

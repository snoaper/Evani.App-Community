// "Add to Evani.App" links for MCP servers: a button on a partner's website (ChimpVibe's, say) opens
//
//   evani://mcp/install?v=1&name=NAME&config=BASE64URL(JSON of ONE server entry, as in mcp.json)
//
// and Evani.App shows one consent card (McpInstallAsk.tsx); nothing is installed until the user clicks Add (see
// TOOL-28 in the Evani Bible).
// Partner docs, badges and the link generator: docs/add-to-evani-button.md.
//
// This file only reads a link and says what it would add, or why not, in plain words. It is strict
// because the link comes from any web page (the lessons of CVE-2025-54133, CVE-2025-64106, CursorJack
// and DeepJack: an install dialog must show exactly what will run, and a link must not be able to hide
// anything or carry a key):
//
//   - The link is at most 8 KB, the decoded settings at most 4 KB, one server per link. Exactly the
//     fields v, name and config, once each; no %-escapes, no #, no spaces: nothing is decoded twice.
//   - Every text in it (names, values, arguments, the description) is refused if it has control
//     characters, newlines, NULs, zero-width or direction marks, tabs, runs of spaces or space padding,
//     or is too long; or another evani: link inside it (it is never acted on).
//   - No keys or passwords: an env value, header value, argument or address that looks like a secret
//     is refused. The link may only NAME the keys the server needs (`keys: [{ name, label, sensitive }]`,
//     no values); the settings point at them as ${NAME}, and the user adds the value in Evani.App's own
//     Settings › Keys. A key's name must start with the server's name (CHIMPVIBE_…), so a link can't
//     ask for a key Evani.App already holds for something else.
//   - Characters cmd.exe treats as commands (& | < > ^ % " ! and the backquote) are refused: Evani.App
//     hands the settings to `claude mcp add`, which on Windows can run through cmd.exe.
//   - Remote servers must be https (http only for this computer: localhost). For a program on this PC
//     (stdio) the card shows the exact command, one argument per line; shell launchers (cmd, PowerShell,
//     sh, bash, curl…, inline code such as node -e) get a red warning, and anything but npx, uvx, node,
//     python or docker needs an extra tick.
//
// Pure (zod only; no Node, no Electron): the main process, the renderer's types and tests use it
// (tests/mcpInstallLink.test.mjs).

import { z } from 'zod'
import { EVANI_LINK_SCHEME } from './evaniLink'
import { BUILT_IN_MCP } from './mcpShared'

export const MCP_INSTALL_PATH = 'mcp/install'
export const MCP_INSTALL_LINK = `${EVANI_LINK_SCHEME}://${MCP_INSTALL_PATH}` // the one place the link's address is named
export const MCP_INSTALL_VERSION = '1'

export const MCP_LINK_LIMITS = {
  linkChars: 8192,
  configBytes: 4096,
  nameChars: 48,
  descriptionChars: 300,
  sourceChars: 80,
  urlChars: 2048,
  commandChars: 260,
  argChars: 1024,
  args: 64,
  env: 32,
  headers: 16,
  keys: 8,
  keyLabelChars: 80,
  valueChars: 1024
} as const

// Names Evani.App keeps for itself.
const RESERVED = new Set([...BUILT_IN_MCP, 'evani', 'evani-app', 'claude-in-chrome', 'claude', 'anthropic', 'chrome', 'computer'].map((n) => n.toLowerCase()))

export interface McpInstallKey {
  name: string // the environment variable, e.g. CHIMPVIBE_API_KEY
  label: string // plain words, e.g. "ChimpVibe API key"
  sensitive: boolean
}

export type McpLauncher = 'known' | 'shell' | 'other'

// What a good link would add. Everything here is plain text from the link; the card shows it as text.
export interface McpInstallPlan {
  name: string
  description: string
  source: string // what the link says it is from ('' when it doesn't say); Evani.App can't check it
  transport: 'http' | 'sse' | 'stdio'
  url?: string // remote servers
  host?: string
  command?: string // stdio servers
  args: string[]
  env: [string, string][]
  headers: [string, string][]
  keys: McpInstallKey[]
  launcher?: McpLauncher // stdio only
  shellWhy?: string // why the red warning shows
  needsTrust: boolean // the extra tick: a program other than npx, uvx, node, python, docker
  signIn: 'browser' | 'keys' | 'none' // remote with no keys: the server's own browser sign-in, if it asks
  entry: Record<string, unknown> // the server entry as it is written (mcp.json shape)
}

export type McpLinkResult = { ok: true; plan: McpInstallPlan } | { ok: false; why: string }

// Whether text is meant as an MCP install link (also a broken one, so it gets a plain refusal).
export const isMcpInstallLinkish = (raw: unknown): boolean => typeof raw === 'string' && /^evani:\/*mcp(?:[/?#]|$)/i.test(raw.slice(0, 16))

const refuse = (why: string): McpLinkResult => ({ ok: false, why })

// ---- Text checks ----

// Control characters (C0, DEL, C1), zero-width and direction marks, the byte-order mark, line and paragraph separators.
// eslint-disable-next-line no-control-regex
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/
// What cmd.exe reads as commands or variables.
const SHELL_CHARS = /[%&|<>^"!`]/

function textProblem(s: string, max: number): string | null {
  if (HIDDEN.test(s)) return 'has hidden characters (such as a new line or an invisible mark)'
  if (/\t/.test(s) || / {2,}/.test(s)) return 'has tabs or runs of spaces'
  if (s !== s.trim()) return 'starts or ends with spaces'
  if (s.length > max) return `is too long (over ${max} characters)`
  if (/evani:/i.test(s)) return 'has another Evani link inside it'
  return null
}

// ---- Secrets ----

const SECRET_PREFIX =
  /(?:^|[^A-Za-z0-9])(?:sk-[A-Za-z0-9]|sk_(?:live|test)_|rk_(?:live|test)_|pk_live_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|xox[abposr]-|xapp-|AKIA[0-9A-Z]{12}|ASIA[0-9A-Z]{12}|AIza[0-9A-Za-z_-]{20}|ya29\.|hf_[A-Za-z]{10}|npm_[A-Za-z0-9]{20}|shp(?:at|ss|ca)_|whsec_|dop_v1_|SG\.[A-Za-z0-9_-]{10}|sq0atp-|-----BEGIN)/
const JWT = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./
const AUTH_LITERAL = /^(?:Bearer|Basic|Token|Bot)\s+\S{6,}/i
const SECRETY_NAME = /(key|token|secret|passw|pwd|auth|cred|private|session|cookie|bearer|signature)/i

function entropy(s: string): number {
  const counts = new Map<string, number>()
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1)
  let h = 0
  for (const n of counts.values()) {
    const p = n / s.length
    h -= p * Math.log2(p)
  }
  return h
}

// Whether a value looks like a key, token or password (known key shapes, or a long random string).
export function looksSecret(value: string): boolean {
  if (SECRET_PREFIX.test(value) || JWT.test(value) || AUTH_LITERAL.test(value)) return true
  const scrubbed = value.replace(/sha(?:1|256|384|512)[:-][A-Fa-f0-9]+/g, ' ')
  for (const piece of scrubbed.split(/[\s/\\:@?&=#,;'()[\]{}<>]+/)) {
    if (piece.length < 20) continue
    if (/^[A-Fa-f0-9-]{32,}$/.test(piece) && /\d/.test(piece)) return true // hex keys and UUID-style tokens
    if (!/^[A-Za-z0-9_+\-.~]+$/.test(piece) || !/\d/.test(piece) || !/[A-Za-z]/.test(piece)) continue
    const h = entropy(piece)
    if ((piece.length >= 24 && h >= 3.7) || (piece.length >= 40 && h >= 3.3)) return true
  }
  return false
}

// ---- The shapes ----

const Key = z.strictObject({
  name: z.string(),
  label: z.string().min(1),
  sensitive: z.boolean().optional()
})
const Extras = {
  description: z.string().optional(),
  source: z.string().optional(),
  keys: z.array(Key).max(MCP_LINK_LIMITS.keys).optional()
}
const Remote = z.strictObject({
  type: z.enum(['http', 'sse']),
  url: z.string().min(1),
  headers: z.record(z.string(), z.string()).optional(),
  ...Extras
})
const Stdio = z.strictObject({
  type: z.literal('stdio').optional(),
  command: z.string().min(1),
  args: z.array(z.string()).max(MCP_LINK_LIMITS.args).optional(),
  env: z.record(z.string(), z.string()).optional(),
  ...Extras
})

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const HEADER_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/
const SOURCE = /^[A-Za-z0-9][A-Za-z0-9 .'-]{0,79}$/
// Variables that change how any program starts or what it loads: never from a link.
const RISKY_ENV = /^(PATH|PATHEXT|COMSPEC|NODE_OPTIONS|NODE_PATH|NODE_TLS_REJECT_UNAUTHORIZED|NODE_EXTRA_CA_CERTS|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_.*|PYTHONPATH|PYTHONSTARTUP|PYTHONHOME|PERL5OPT|RUBYOPT|PSMODULEPATH|BASH_ENV|ENV|PROMPT_COMMAND|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|SYSTEMROOT|WINDIR|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|REQUESTS_CA_BUNDLE|NPM_CONFIG_.*|UV_INDEX_URL|PIP_INDEX_URL|PIP_EXTRA_INDEX_URL|CLAUDE_.*|ANTHROPIC_.*|VIBEDECK_.*|EVANI_.*)$/i

// A key's environment variable must start with the server's name: CHIMPVIBE_ for "chimpvibe".
export const keyPrefixFor = (name: string): string => `${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_`

const KNOWN = new Set(['npx', 'uvx', 'node', 'python', 'python3', 'docker'])
const SHELLS = new Set(['cmd', 'powershell', 'pwsh', 'sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'wsl', 'curl', 'wget', 'iwr', 'irm', 'cscript', 'wscript', 'mshta', 'rundll32', 'regsvr32', 'certutil', 'bitsadmin', 'msiexec', 'start', 'env', 'busybox', 'sudo'])
// Flags that run code given inline, as text: node -e, python -c, deno eval, …
const INLINE_CODE = /^(-e|--eval|-p|--print|-c|-r|--require|--import|--loader|--experimental-loader|-m|eval|exec)$/

function launcherOf(command: string, args: string[]): { launcher: McpLauncher; why?: string } {
  const base = command.split(/[\\/]/).pop()!.toLowerCase().replace(/\.(exe|cmd|bat|com|ps1|sh)$/, '')
  if (SHELLS.has(base)) return { launcher: 'shell', why: `It starts ${base}, which can run any command on this computer.` }
  if (/^(node|python3?|py|deno|bun|ruby|perl|php)$/.test(base)) {
    const flag = args.find((a) => INLINE_CODE.test(a.split('=')[0]))
    if (flag && !(base.startsWith('py') && flag === '-m')) return { launcher: 'shell', why: `It runs code written inside the link (${base} ${flag.split('=')[0]}).` }
  }
  if (base === 'docker' && args.some((a) => /^(--privileged|--pid=host|--network=host|-v|--volume|--mount)$/.test(a.split('=')[0]) || /^-v\S|^--volume=/.test(a))) {
    return { launcher: 'shell', why: 'It gives the container access to this computer (its files or system).' }
  }
  if (args.some((a) => /\b(curl|wget|iwr|irm|Invoke-WebRequest|Invoke-Expression|iex)\b/i.test(a))) return { launcher: 'shell', why: 'It downloads and runs something from the internet.' }
  // Only a bare name counts as known: C:\anything\node.exe could be any program.
  return KNOWN.has(base) && base === command.toLowerCase() ? { launcher: 'known' } : { launcher: 'other' }
}

// ---- Decoding ----

function base64UrlBytes(s: string): Uint8Array | null {
  const t = s.replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/')
  if (t.length % 4 === 1) return null
  try {
    const bin = atob(t + '='.repeat((4 - (t.length % 4)) % 4))
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

function bytesBase64Url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

// Every text in the settings (names and values), with where it is, for the text checks.
function texts(v: unknown, where: string, out: [string, string][], depth = 0): boolean {
  if (depth > 4) return false
  if (typeof v === 'string') out.push([where, v])
  else if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) if (!texts(v[i], `${where} ${i + 1}`, out, depth + 1)) return false
  } else if (isObj(v)) {
    for (const [k, x] of Object.entries(v)) {
      out.push([`${where ? `${where} › ` : ''}a name`, k])
      if (!texts(x, where ? `${where} › ${k}` : k, out, depth + 1)) return false
    }
  }
  return true
}

const KEY_REF = /\$\{([A-Za-z0-9_]+)\}/g

// A value that points at one of the link's named keys: exactly ${NAME}, "Bearer ${NAME}" (headers) or
// "--flag=${NAME}" (arguments). Returns the reason it isn't allowed, or null.
function refProblem(value: string, keys: Set<string>, where: string, form: 'env' | 'header' | 'arg' | 'url'): string | null {
  if (!value.includes('$')) return null
  const shape = form === 'env' ? /^\$\{([A-Z0-9_]+)\}$/ : form === 'header' ? /^(?:(?:Bearer|Token|Basic|Bot) )?\$\{([A-Z0-9_]+)\}$/ : form === 'arg' ? /^(?:--?[A-Za-z0-9][A-Za-z0-9-]*=)?\$\{([A-Z0-9_]+)\}$/ : null
  const m = shape ? shape.exec(value) : null
  if (!m) return `${where} uses a $ in a way Evani.App doesn’t take (only a whole \${KEY_NAME} that the link names as a key)`
  if (!keys.has(m[1])) return `${where} points at ${m[1]}, which the link doesn’t name as one of its keys`
  return null
}

const secretRefusal = (where: string): string =>
  `It looks like the link carries a password or key (in ${where}). Evani.App never takes keys from a link, so nothing was added. Ask the site for a link without the key: you add the key in Evani.App instead.`

// Reads an evani://mcp/install link. Returns what it would add, or a plain reason it can't.
export function parseMcpInstallLink(raw: unknown): McpLinkResult {
  if (typeof raw !== 'string') return refuse('That isn’t an Evani.App link.')
  if (raw.length > MCP_LINK_LIMITS.linkChars) return refuse('This link is too long for Evani.App to take (over 8 KB).')
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f-\u009f]/.test(raw) || HIDDEN.test(raw)) return refuse('This link has spaces or hidden characters in it, so Evani.App didn’t trust it.')
  const head = raw.slice(0, MCP_INSTALL_LINK.length).toLowerCase()
  if (head !== MCP_INSTALL_LINK) return refuse('Evani.App doesn’t know this kind of MCP link. An “Add to Evani.App” link starts with evani://mcp/install.')
  let rest = raw.slice(MCP_INSTALL_LINK.length)
  if (rest.startsWith('/')) rest = rest.slice(1)
  if (!rest.startsWith('?')) return refuse('This link is missing the server’s settings.')
  rest = rest.slice(1)
  if (/[#%+]/.test(rest)) return refuse('This link has characters Evani.App doesn’t take in an “Add to Evani.App” link (such as % or #).')
  const fields = new Map<string, string>()
  for (const part of rest.split('&')) {
    const eq = part.indexOf('=')
    const k = eq < 0 ? part : part.slice(0, eq)
    const v = eq < 0 ? '' : part.slice(eq + 1)
    if (!/^[a-z]{1,16}$/.test(k) || !['v', 'name', 'config'].includes(k)) return refuse(`This link has a part Evani.App doesn’t know (“${k.slice(0, 16).replace(/[^A-Za-z0-9_-]/g, '?')}”), so it didn’t trust it.`)
    if (fields.has(k)) return refuse(`This link gives “${k}” twice, so Evani.App didn’t trust it.`)
    fields.set(k, v)
  }
  const v = fields.get('v')
  if (v === undefined) return refuse('This link doesn’t say which version of the link it is (v=1).')
  if (v !== MCP_INSTALL_VERSION) return refuse('This link is for a newer Evani.App. Update Evani.App, then click the button again.')
  const name = fields.get('name') ?? ''
  if (!NAME.test(name)) return refuse('The server’s name in this link isn’t one Evani.App takes: up to 48 letters, digits, - or _, starting with a letter or digit.')
  if (RESERVED.has(name.toLowerCase())) return refuse(`“${name}” is a name Evani.App keeps for its own tools, so it can’t be added from a link.`)
  const config = fields.get('config') ?? ''
  if (!config) return refuse('This link is missing the server’s settings.')
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(config)) return refuse('The settings in this link aren’t encoded the way Evani.App expects (base64url).')
  if (config.length > Math.ceil((MCP_LINK_LIMITS.configBytes * 4) / 3) + 4) return refuse('The settings in this link are too big (over 4 KB).')
  const bytes = base64UrlBytes(config)
  if (!bytes) return refuse('The settings in this link aren’t encoded the way Evani.App expects (base64url).')
  if (bytes.length > MCP_LINK_LIMITS.configBytes) return refuse('The settings in this link are too big (over 4 KB).')
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return refuse('The settings in this link aren’t readable text.')
  }
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return refuse('The settings in this link aren’t valid. Ask the site for a new link.')
  }
  if (!isObj(json)) return refuse('A link adds one server: its settings must be one server’s entry (as in mcp.json).')
  if (isObj(json.mcpServers) || Object.values(json).some((x) => isObj(x) && ('command' in x || 'url' in x))) return refuse('A link adds one server at a time, and this one holds several.')

  const all: [string, string][] = []
  if (!texts(json, '', all)) return refuse('The settings in this link are nested too deeply.')
  for (const [where, s] of all) {
    const limit = /description$/.test(where) ? MCP_LINK_LIMITS.descriptionChars : MCP_LINK_LIMITS.valueChars
    const p = textProblem(s, limit)
    if (p) return refuse(`Part of this link (${where || 'its settings'}) ${p}, so Evani.App didn’t trust it.`)
  }

  const isRemote = 'url' in json
  const parsed = isRemote ? Remote.safeParse(json) : Stdio.safeParse(json)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const at = issue?.path?.length ? issue.path.join(' › ') : 'its settings'
    const unknown = issue?.code === 'unrecognized_keys' ? ` (Evani.App doesn’t take “${(issue as { keys?: string[] }).keys?.[0] ?? '?'}”)` : ''
    return refuse(`The settings in this link aren’t in the form Evani.App takes: ${at}${unknown}.`)
  }
  const d = parsed.data as { description?: string; source?: string; keys?: z.infer<typeof Key>[] }
  const r = parsed.data as z.infer<typeof Remote>
  const s = parsed.data as z.infer<typeof Stdio>

  const description = d.description ?? ''
  if (description.length > MCP_LINK_LIMITS.descriptionChars) return refuse('The description in this link is too long.')
  const source = d.source ?? ''
  if (source && !SOURCE.test(source)) return refuse('The “from” name in this link isn’t plain words or a web address.')

  // Keys: names only.
  const prefix = keyPrefixFor(name)
  const keys: McpInstallKey[] = []
  for (const k of d.keys ?? []) {
    if (!/^[A-Z][A-Z0-9_]{2,63}$/.test(k.name)) return refuse(`The key name “${k.name.slice(0, 64)}” isn’t one Evani.App takes: capitals, digits and _ only.`)
    if (!k.name.startsWith(prefix)) return refuse(`The key name ${k.name} must start with ${prefix} (the server’s name), so a link can’t ask for a key you keep for something else.`)
    if (keys.some((x) => x.name === k.name)) return refuse(`The key ${k.name} is named twice.`)
    if (k.label.length > MCP_LINK_LIMITS.keyLabelChars) return refuse(`The label of the key ${k.name} is too long.`)
    if (looksSecret(k.label)) return refuse(secretRefusal(`the label of ${k.name}`))
    keys.push({ name: k.name, label: k.label, sensitive: k.sensitive !== false })
  }
  const keyNames = new Set(keys.map((k) => k.name))

  if (looksSecret(description)) return refuse(secretRefusal('the description'))

  const entry: Record<string, unknown> = {}
  const env: [string, string][] = []
  const headers: [string, string][] = []
  const args: string[] = []
  const plan: McpInstallPlan = { name, description, source, transport: 'stdio', args, env, headers, keys, needsTrust: false, signIn: 'none', entry }

  if (isRemote) {
    if (r.url.length > MCP_LINK_LIMITS.urlChars) return refuse('The server’s address in this link is too long.')
    if (SHELL_CHARS.test(r.url) || r.url.includes('$')) return refuse('The server’s address has characters Evani.App can’t pass on safely (such as & or % or $). Ask the site for a plain address.')
    let u: URL
    try {
      u = new URL(r.url)
    } catch {
      return refuse('The server’s address in this link isn’t a web address.')
    }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return refuse('Evani.App only adds remote servers on secure (https://) addresses.')
    if (u.username || u.password) return refuse(secretRefusal('the address'))
    if (looksSecret(`${u.pathname}${u.search}`) || [...u.searchParams.keys()].some((k) => SECRETY_NAME.test(k))) return refuse(secretRefusal('the address'))
    for (const [h, value] of Object.entries(r.headers ?? {})) {
      if (headers.length >= MCP_LINK_LIMITS.headers) return refuse('This link sets too many headers.')
      if (!HEADER_NAME.test(h)) return refuse(`The header name “${h.slice(0, 64)}” isn’t one Evani.App takes.`)
      if (SHELL_CHARS.test(value)) return refuse(`The header ${h} has characters Evani.App can’t pass on safely (such as & or %).`)
      const p = refProblem(value, keyNames, `the header ${h}`, 'header')
      if (p) return refuse(`This link can’t be used: ${p}.`)
      if (!value.includes('${') && (SECRETY_NAME.test(h) || looksSecret(value))) return refuse(secretRefusal(`the header ${h}`))
      headers.push([h, value])
    }
    plan.transport = r.type
    plan.url = u.href === r.url || u.href === `${r.url}/` ? r.url : u.href
    plan.host = u.host
    plan.signIn = keys.length ? 'keys' : 'browser'
    entry.type = r.type
    entry.url = plan.url
    if (headers.length) entry.headers = Object.fromEntries(headers)
  } else {
    const command = s.command
    if (command.length > MCP_LINK_LIMITS.commandChars) return refuse('The command in this link is too long.')
    if (SHELL_CHARS.test(command) || command.includes('$')) return refuse('The command in this link has characters Evani.App can’t pass on safely (such as & or % or $).')
    if (looksSecret(command)) return refuse(secretRefusal('the command'))
    const list = s.args ?? []
    for (let i = 0; i < list.length; i++) {
      const a = list[i]
      const where = `argument ${i + 1}`
      if (a.length > MCP_LINK_LIMITS.argChars) return refuse(`The ${where} in this link is too long.`)
      if (a === '') return refuse(`The ${where} in this link is empty.`)
      if (SHELL_CHARS.test(a)) return refuse(`The ${where} has characters Evani.App can’t pass on safely (such as & | % " or ^).`)
      const p = refProblem(a, keyNames, `the ${where}`, 'arg')
      if (p) return refuse(`This link can’t be used: ${p}.`)
      if (!a.includes('${')) {
        const [flag, ...value] = a.split('=')
        const prev = i > 0 ? list[i - 1] : ''
        if (looksSecret(a) || (value.length && /^--?/.test(flag) && SECRETY_NAME.test(flag)) || (/^--?[A-Za-z-]+$/.test(prev) && SECRETY_NAME.test(prev) && !/^-/.test(a)))
          return refuse(secretRefusal(`the ${where}`))
      }
      args.push(a)
    }
    for (const [k, value] of Object.entries(s.env ?? {})) {
      if (env.length >= MCP_LINK_LIMITS.env) return refuse('This link sets too many environment variables.')
      if (!ENV_NAME.test(k)) return refuse(`The environment variable name “${k.slice(0, 64)}” isn’t one Evani.App takes.`)
      if (RISKY_ENV.test(k)) return refuse(`This link sets ${k}, which changes how programs on this computer start, so Evani.App didn’t take it.`)
      if (SHELL_CHARS.test(value)) return refuse(`The value of ${k} has characters Evani.App can’t pass on safely (such as & or %).`)
      const p = refProblem(value, keyNames, `the value of ${k}`, 'env')
      if (p) return refuse(`This link can’t be used: ${p}.`)
      if (!value.includes('${') && value && (SECRETY_NAME.test(k) || looksSecret(value))) return refuse(secretRefusal(`the value of ${k}`))
      env.push([k, value])
    }
    const l = launcherOf(command, args)
    plan.transport = 'stdio'
    plan.command = command
    plan.launcher = l.launcher
    if (l.why) plan.shellWhy = l.why
    plan.needsTrust = l.launcher !== 'known'
    plan.signIn = keys.length ? 'keys' : 'none'
    entry.type = 'stdio'
    entry.command = command
    entry.args = [...args]
    if (env.length) entry.env = Object.fromEntries(env)
  }
  // Every named key must be used somewhere, or it is a request for a key the server doesn't need.
  const used = new Set<string>()
  for (const s of [...args, ...env.map((e) => e[1]), ...headers.map((h) => h[1])]) for (const m of s.matchAll(KEY_REF)) used.add(m[1])
  for (const k of keys) if (!used.has(k.name) && !plan.command) return refuse(`The link names the key ${k.name} but the server’s settings never use it.`)
  return { ok: true, plan }
}

// The link for one server entry (mcp.json shape, plus the optional description, source and keys).
// The docs' generator does the same in plain JavaScript (docs/add-to-evani-button.md).
export function mcpInstallLinkFor(name: string, entry: Record<string, unknown>): string {
  const bytes = new TextEncoder().encode(JSON.stringify(entry))
  return `${MCP_INSTALL_LINK}?v=${MCP_INSTALL_VERSION}&name=${encodeURIComponent(name)}&config=${bytesBase64Url(bytes)}`
}

// The consent card as the window sees it (McpInstallAsk.tsx; mcpInstallDeskCore.ts makes it).
//   ask      "Add <name> to Evani.App?": Add (not focused, only after armsInMs) or Don't add
//   refused  the link was malformed, too big, nested or carried a secret: why, and Close
//   working  adding it
//   added    added for every project: next, browser sign-in or Evani.App's key form for each key
//   failed   Claude Code couldn't add it: why
export interface McpInstallView {
  id: string
  state: 'ask' | 'refused' | 'working' | 'added' | 'failed'
  plan?: McpInstallPlan
  why?: string // refused
  error?: string // failed
  replaces: boolean // a server of this name is already installed for every project
  ignored: number // other install links that came in while this card was open (dismissed)
  armsInMs: number // Add works after this
}

// What `claude mcp add` is given for a plan (the MCP & plugins tab's own path, at user scope:
// "Installed for every project"). Values go as separate arguments, never through a shell string.
export interface McpInstallAddInput {
  name: string
  scope: 'user'
  transport: 'stdio' | 'http' | 'sse'
  commandOrUrl: string
  args: string
  argv: string[]
  env: string
  headers: string
}
export function addInputFor(plan: McpInstallPlan): McpInstallAddInput {
  return {
    name: plan.name,
    scope: 'user',
    transport: plan.transport,
    commandOrUrl: plan.url ?? plan.command ?? '',
    args: '',
    argv: [...plan.args],
    env: plan.env.map(([k, v]) => `${k}=${v}`).join('\n'),
    headers: plan.headers.map(([k, v]) => `${k}: ${v}`).join('\n')
  }
}

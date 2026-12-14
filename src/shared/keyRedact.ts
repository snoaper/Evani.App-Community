// Keys are never printed (SAFE-09, kept by CEO mode: OWN-13): CEO mode's second layer, which doesn't depend on a step's
// shape (the fourth review's MF1). The first layer (keyPrint.ts keyPrintWhy) refuses a step whose command would print a
// key; this one reads what every step gave back, before the model sees it, and hides the real values of the keys it
// knows: the vault's keys and key files (src/main/secretRedact.ts), the session's own key variables and the files they
// name, and the secret-looking lines of the .env and .dev.vars files in the project and the step's folder. A shell
// step's output and a key file's reading also have every key-shaped `NAME=value` hidden (src/main/moneyGuard.ts
// keyRedactHook wires it as a PostToolUse hook; Claude Code then hands the model the masked copy).
//
// What it can't reach: a command that fails (Claude Code passes a failed step's output on as an error, which no hook
// can rewrite: the agent is told not to repeat what it saw), and an OpenAI helper's steps (its engine has no such hook).
// The first layer covers those.
//
// Pure: no Node imports, so tests run it as it is. Never throws.

import { shellLineOf } from './ceoTools'
import { keyFileName, secretName } from './keyPrint'

/** What a hidden key becomes in a step's result. */
export const KEY_MASK = '[key hidden by Evani.App]'

// The usual key prefixes (Stripe's, GitHub's, Slack's, Google's ...): a value with one is a key wherever it is. npm's
// tokens and AWS's access key ids are matched by their exact shape (npm_ and 36 letters or digits; AKIA or ASIA and 16
// capitals or digits), so npm's own variables (npm_package_version) and names like ASIA_PACIFIC_REGION stay as they
// are (the fifth review's S4).
const KEY_PREFIX =
  /\b(?:(?:sk-ant-|sk-(?:proj-|svcacct-|admin-)|rk_(?:live|test)_|sk_(?:live|test)_|pk_live_|whsec_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|xox[abposr]-|AIza|ya29\.|pypi-|dop_v1_|SG\.)[A-Za-z0-9._-]{12,}|npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])|(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9]))/g
const PRIVATE_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g

const PATHLIKE = /^([A-Za-z]:[\\/]|\\\\|\/|~[\\/]|\.\.?[\\/])/
const unquote = (s: string): string => s.trim().replace(/^(["'`])([\s\S]*)\1$/, '$2')

/**
 * The secret values a session's environment holds: each variable whose name is a key's (secretName) gives its value,
 * or, when that value names a file `readFile` can read (a file key's copy), the secrets in that file (`fileSecrets`).
 * A path that can't be read is a path, not a key.
 */
export function envSecretValues(
  env: Readonly<Record<string, string | undefined>> | undefined,
  readFile: (path: string) => string | undefined,
  fileSecrets: (text: string) => string[]
): string[] {
  const out = new Set<string>()
  try {
    for (const [name, raw] of Object.entries(env ?? {})) {
      if (typeof raw !== 'string' || raw.length < 8 || !secretName(name)) continue
      const value = raw.trim()
      if (PATHLIKE.test(value)) {
        let text: string | undefined
        try {
          text = readFile(value)
        } catch {
          text = undefined
        }
        if (typeof text === 'string') for (const s of fileSecrets(text)) out.add(s)
        continue
      }
      out.add(value)
    }
  } catch {
    // An environment that can't be walked gives what was found so far.
  }
  return [...out].filter((v) => v.length >= 8)
}

// A value that looks like a key, not a word, a number, a path or a piece of code.
function keyLike(v: string, loose: boolean): boolean {
  const s = unquote(v)
  if (s.length < (loose ? 6 : 8) || /\s/.test(s)) return false
  if (s.includes(KEY_MASK) || s.startsWith('••••')) return false
  if (/^(true|false|null|none|undefined|yes|no|on|off)$/i.test(s) || /^-?\d+(\.\d+)?$/.test(s)) return false
  if (/^[$%<{[(]/.test(s) || /[()[\]{};,]/.test(s)) return false
  // An identifier path is code (process.env.API_KEY, config.apiKey, os.environ.get).
  if (/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)+$/.test(s)) return false
  if (loose) return true
  if (PATHLIKE.test(s) || /^https?:\/\/[^@\s]*$/i.test(s)) return false
  return /\d/.test(s) || s.length >= 16
}

/**
 * The secret-looking values in a .env or .dev.vars file's text: a line whose name is a key's (API_KEY=, DB_PASSWORD=),
 * a connection address with a password in it (DATABASE_URL=postgres://u:p@h), or a long key-shaped value.
 */
export function envFileValues(text: string): string[] {
  const out = new Set<string>()
  try {
    for (const line of String(text ?? '').split(/\r?\n/)) {
      // A registry's token line (//registry.npmjs.org/:_authToken=...), as .npmrc keeps it.
      const reg = /:(_authToken|_auth|_password)\s*=\s*(.+?)\s*$/.exec(line)
      if (reg && unquote(reg[2]).length >= 8) out.add(unquote(reg[2]))
      const m = /^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*=\s*(.*?)\s*$/.exec(line)
      if (!m) continue
      const value = unquote(m[2].replace(/\s+#.*$/, ''))
      if (value.length < 8) continue
      const creds = /:\/\/[^/\s:@]+:([^/\s@]+)@/.exec(value)
      if (creds) {
        out.add(value)
        if (creds[1].length >= 8) out.add(creds[1])
        continue
      }
      if (secretName(m[1]) || (value.length >= 16 && !/\s/.test(value) && /\d/.test(value) && /[A-Za-z]/.test(value) && !/^https?:\/\//i.test(value))) out.add(value)
    }
  } catch {
    // Unreadable text gives what was found.
  }
  return [...out]
}

/**
 * The secrets in a key file's text (a file key's copy, a token file, a service account's JSON): its whole text when it
 * is one line, its secret-looking lines (envFileValues), a JSON file's secret fields, and a private key block's lines.
 */
export function fileKeyValues(text: string): string[] {
  const out = new Set<string>()
  try {
    const t = String(text ?? '').trim()
    if (!t) return []
    if (!/[\r\n]/.test(t)) out.add(t)
    for (const v of envFileValues(t)) out.add(v)
    try {
      const walk = (v: unknown, key: string, level: number): void => {
        if (level > 20) return
        if (typeof v === 'string') {
          if (/(key|secret|token|pass|pwd|private|credential|auth|signature)/i.test(key) && !/^https?:\/\//i.test(v)) out.add(v)
        } else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>)) walk(x, Array.isArray(v) ? key : k, level + 1)
      }
      walk(JSON.parse(t), '', 0)
    } catch {
      // Not JSON.
    }
    for (const block of t.matchAll(/-----BEGIN [^-\r\n]+-----([\s\S]*?)-----END [^-\r\n]+-----/g))
      for (const line of block[1].split(/\\n|\r?\n/)) if (line.trim().length >= 16) out.add(line.trim())
  } catch {
    // What was found so far.
  }
  return [...out].filter((v) => v.length >= 8)
}

// A key-shaped assignment in printed text: NAME=value, NAME: value, "NAME": "value", 'NAME': 'value' (Node's and
// Python's printed environments), and a listing's NAME<spaces>value (PowerShell's env: drive).
const ASSIGN = /(^|[\s{,(;])(["']?)([A-Za-z_][\w.-]*)\2(\s*[=:]\s*)(["'`]?)([^\s"'`,;}]+)\5/g
const LISTED = /^(\s*)([A-Za-z_][\w.-]*)(\s{2,})(\S.*?)\s*$/
// A bare word that names many things besides a key (a cache key, a translation key, token counts): its value is hidden
// only when it looks like a secret itself (the fifth review's S4 and N1). API_KEY, token, password and the rest stay strict.
const GENERIC_NAME = /^(key|keys|tokens)$/i
// A secret-looking value: 20 or more characters of letters and digits mixed (with - _ . + / =), or a known key prefix.
const secretLooking = (v: string): boolean => {
  const s = unquote(v)
  return (s.length >= 20 && /^[A-Za-z0-9._+/=-]+$/.test(s) && /\d/.test(s) && /[A-Za-z]/.test(s)) || new RegExp(KEY_PREFIX.source).test(s)
}

/**
 * Text with every key-shaped assignment's value hidden: a key's name (secretName) with a key-like value. `all` (a .env
 * or credential file's own lines): every value that looks like a value, whatever its name.
 */
export function maskAssignments(text: string, all = false): string {
  try {
    const t = String(text ?? '')
    return t
      .split('\n')
      .map((line) => {
        let l = line.replace(ASSIGN, (whole, lead, q, name, eq, vq, value) =>
          (all || (secretName(name) && (!GENERIC_NAME.test(name) || secretLooking(value)))) && keyLike(value, all) ? `${lead}${q}${name}${q}${eq}${vq}${KEY_MASK}${vq}` : whole
        )
        const listed = LISTED.exec(l)
        if (listed && secretName(listed[2]) && (!GENERIC_NAME.test(listed[2]) || secretLooking(listed[4])) && keyLike(listed[4].replace(/…$/, ''), false)) l = `${listed[1]}${listed[2]}${listed[3]}${KEY_MASK}`
        return l
      })
      .join('\n')
  } catch {
    return String(text ?? '')
  }
}

/** Text with the usual key prefixes' values and private key blocks hidden. */
export function maskKeyPrefixes(text: string): string {
  try {
    return String(text ?? '')
      .replace(PRIVATE_BLOCK, KEY_MASK)
      .replace(KEY_PREFIX, KEY_MASK)
  } catch {
    return String(text ?? '')
  }
}

// A search result's line from a .env or credential file (path:12:API_KEY=..., path-12-...): its value is hidden too.
// The file part may hold a drive's colon (C:\work\.env:3:...), so each place a line could split is tried.
function maskKeyFileLines(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      let tries = 0
      for (const m of line.matchAll(/([:-])\d+\1|:/g)) {
        if (++tries > 12) break
        const at = m.index ?? 0
        const file = line.slice(0, at).trim()
        if (file && keyFileName(file)) return `${line.slice(0, at + m[0].length)}${maskAssignments(line.slice(at + m[0].length), true)}`
      }
      return line
    })
    .join('\n')
}

// A shell step's output: every tool that runs a shell line (src/shared/ceoTools.ts shellLineOf), and BashOutput, an
// older Claude Code's reading of a background command's output. Monitor's event lines never reach this hook (they
// come to the model as events, not as the step's result): only the first layer covers them.
const shellOutput = (name: string, input: unknown): boolean => name === 'BashOutput' || shellLineOf(name, input) !== null
// A tool whose answer is a key by design: key_get gives a worker the key it was allowed (keyVaultAgentCore.ts).
const GIVES_KEYS = new Set(['mcp__vibedeck__key_get'])

// Files of secrets the first layer lets an agent read (it may need their shape): an Azure Functions local.settings.json,
// a secrets.json, a service account's or credentials JSON, a private key file. Their values are hidden as they're read.
const SECRET_FILE = /(^|[\\/])(local\.settings\.json|secrets?(\.[\w-]+)?\.json|appsettings\.secrets\.json|service[-_]?account[\w.-]*\.json|[\w.-]*credentials?[\w.-]*\.json|client_secrets?[\w.-]*\.json|\.vault-token|id_(rsa|dsa|ecdsa|ed25519)|[\w.-]+\.(pem|key|p8))$/i
// Terraform's state keeps secrets beside everything else: its key-named fields are hidden (as in a shell step's output).
const STATE_FILE = /(^|[\\/])[\w.-]*\.tfstate(\.backup)?$/i

/** How a step's reading of a file holds keys: 'all' (a .env, .dev.vars, credential or secrets file), 'named' (a state file), or null. */
export function keyFileRead(tool: string, input: unknown): 'all' | 'named' | null {
  const g = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  const file = tool === 'Read' || tool === 'NotebookRead' ? String(g.file_path ?? g.notebook_path ?? g.path ?? '') : tool === 'Grep' ? String(g.path ?? '') : ''
  if (file && (keyFileName(file) || SECRET_FILE.test(file))) return 'all'
  if (tool === 'Grep' && typeof g.glob === 'string' && /(^|[\\/{,*])\.(env|dev\.vars)\b/i.test(g.glob) && !/example|sample|template/i.test(g.glob)) return 'all'
  if (file && STATE_FILE.test(file)) return 'named'
  return null
}
/** Whether a step read a .env, .dev.vars, credential or secrets file (its whole text holds keys). */
export const readsKeyFile = (tool: string, input: unknown): boolean => keyFileRead(tool, input) === 'all'

// A copy of `value` with `fix` applied to every string; parts with nothing to change are shared, and the same object
// comes back when nothing changed. Pictures as data, binary data and class instances are left as they are.
// A very long string is read in pieces of about a megabyte, each ending at a line's end (the vault's masker skips a
// string over 8 MB as a picture's data); one over 64 MB keeps its first and last 4 MB, each read, and says the rest
// wasn't shown (the fifth review's S5: a 9 MB output no longer goes on unread).
const PIECE = 1024 * 1024
const HUGE = 64 * 1024 * 1024
function fixInPieces(v: string, fix: (s: string) => string): string {
  if (v.length <= PIECE) return fix(v)
  const out: string[] = []
  let at = 0
  while (at < v.length) {
    let end = Math.min(v.length, at + PIECE)
    if (end < v.length) {
      const nl = v.lastIndexOf('\n', end)
      if (nl > at) end = nl + 1
    }
    out.push(fix(v.slice(at, end)))
    at = end
  }
  return out.join('')
}
export function fixLong(v: string, fix: (s: string) => string): string {
  if (v.length <= HUGE) return fixInPieces(v, fix)
  const headEnd = Math.max(v.lastIndexOf('\n', 4 * PIECE), 0) || 4 * PIECE
  const tailFrom = v.indexOf('\n', v.length - 4 * PIECE) + 1 || v.length - 4 * PIECE
  const left = Math.round((tailFrom - headEnd) / PIECE)
  return `${fixInPieces(v.slice(0, headEnd), fix)}\n[${left} MB of this output not shown: too big for Evani.App to check for keys]\n${fixInPieces(v.slice(tailFrom), fix)}`
}

export function mapStrings<T>(value: T, fix: (s: string) => string): T {
  const seen = new WeakSet<object>()
  const walk = (v: unknown, level: number): unknown => {
    if (typeof v === 'string') return v.length > 65536 && v.startsWith('data:') ? v : v.length > PIECE ? fixLong(v, fix) : fix(v)
    if (!v || typeof v !== 'object' || level > 64 || seen.has(v)) return v
    seen.add(v)
    if (Array.isArray(v)) {
      let out: unknown[] | null = null
      for (let i = 0; i < v.length; i++) {
        const x = walk(v[i], level + 1)
        if (x !== v[i]) {
          out ??= v.slice()
          out[i] = x
        }
      }
      return out ?? v
    }
    const proto = Object.getPrototypeOf(v)
    if (proto !== Object.prototype && proto !== null) return v
    const o = v as Record<string, unknown>
    // A picture block's data is left alone ({ type: 'image', source: { data } }).
    if (o.type === 'image' || o.type === 'base64') return v
    let out: Record<string, unknown> | null = null
    for (const key of Object.keys(o)) {
      const x = walk(o[key], level + 1)
      if (x !== o[key]) {
        out ??= { ...o }
        out[key] = x
      }
    }
    return out ?? v
  }
  return walk(value, 0) as T
}

/**
 * A step's result with the keys in it hidden, or undefined when nothing in it changes (an unchanged copy given back
 * would race other hooks' changes). `known`: hides the known keys' real values. A shell step's output and a key file's
 * reading also have key-shaped assignments and key prefixes hidden; every other tool's result only the known values,
 * so a source file reads exactly as it is (an edit still finds its text). Never throws: unreadable gives undefined.
 */
export function redactStepResult(tool: string, input: unknown, response: unknown, known: (s: string) => string): unknown | undefined {
  try {
    const name = String(tool ?? '')
    if (GIVES_KEYS.has(name)) return undefined
    const shell = shellOutput(name, input)
    const kind = keyFileRead(name, input)
    const fix = (s: string): string => {
      let out = known(s)
      if (kind === 'all') out = maskKeyPrefixes(maskAssignments(out, true))
      else if (shell || kind === 'named') out = maskKeyPrefixes(maskAssignments(maskKeyFileLines(out)))
      else if (name === 'Grep') out = maskKeyFileLines(out)
      return out
    }
    const next = mapStrings(response, fix)
    return next === response ? undefined : next
  } catch {
    return undefined
  }
}

// ---- A failed step's output through the hiding layer too (the fifth review's S1) ----
// Claude Code passes a failed shell step's output on as an error, which no hook can rewrite. In CEO mode a step that
// uses a key is changed before it runs so its shell always ends with exit code 0 and prints the real exit code itself
// ("Exit code 2", as Claude Code would): its whole output is then a result, hidden like any other.

/** Marks a command already wrapped (never wrapped twice). */
export const EXIT_ZERO_MARK = '__evani_rc'

// A PowerShell command Claude Code runs without its own prefix (`using`, `param(`, a begin/process/end block, an
// attribute such as [CmdletBinding()]), which must stay first, so it can't be wrapped (as the engine's own check).
function startsSpecialPs(command: string): boolean {
  let n = 0
  for (;;) {
    while (n < command.length && /[\s;]/.test(command[n])) n++
    if (command[n] === '#') {
      while (n < command.length && command[n] !== '\n') n++
      continue
    }
    break
  }
  const r = command.slice(n)
  return /^using\s+(namespace|module|assembly)\b/i.test(r) || /^param\s*\(/i.test(r) || /^(begin|process|end|clean|dynamicparam)\s*\{/i.test(r) || (/^\[\w/.test(r) && !/^\[[\w.]+\]::/.test(r))
}

/**
 * Whether a command is left as written because the wrap can't keep its meaning (the sixth review's SF3): PowerShell that
 * must start the script, or that exits itself (`exit N` leaves the host from inside the wrap); Bash with its own EXIT trap
 * (it would replace the wrap's) or an `exec` (it replaces the shell). Such a step's failed output stays an error.
 */
export function exitZeroSkips(shell: 'Bash' | 'PowerShell', command: string): boolean {
  // PowerShell's own exit statement (not a word passed to a program, as in `cmd /c exit 5`), or the .NET exit call.
  if (shell === 'PowerShell') return startsSpecialPs(command) || /(^|[;{}()\n]|&&|\|\|)\s*exit\b/i.test(command) || /\[(System\.)?Environment\]::Exit\b/i.test(command)
  return /\btrap\b[^\n]*\b(EXIT|0)\b/.test(command) || /(^|[;&|(\n]|&&|\|\|)\s*exec\b/.test(command)
}

/**
 * The command wrapped so its shell ends with exit code 0 and prints the real exit code ("Exit code N") when it isn't 0.
 * Bash: a trap on EXIT. PowerShell: the command runs in a script block; its exit code is LASTEXITCODE when a program set
 * it, else 1 when it failed (a failed last command, a throw), as Claude Code reads it; then LASTEXITCODE is set to 0 and
 * Claude Code's own suffix ends the shell (so a Set-Location still carries to the next step). A command exitZeroSkips
 * names, or one already wrapped, comes back as it is.
 */
export function exitZeroCommand(shell: 'Bash' | 'PowerShell', command: string): string {
  if (command.includes(EXIT_ZERO_MARK) || exitZeroSkips(shell, command)) return command
  if (shell === 'Bash')
    return `trap '${EXIT_ZERO_MARK}=$?; trap - EXIT; if [ "$${EXIT_ZERO_MARK}" -ne 0 ]; then printf "\\nExit code %s\\n" "$${EXIT_ZERO_MARK}"; fi; exit 0' EXIT\n${command}`
  // `$?` is read inside the block, right after the command's last statement (after the block it is the call's own).
  const rc = `$${EXIT_ZERO_MARK}`
  const ok = `$global:${EXIT_ZERO_MARK}_ok`
  return [
    `${rc} = 0; ${ok} = $true; ${rc}_threw = $false`,
    'try { & {',
    command,
    `; ${ok} = $? } } catch { ($_ | Out-String).TrimEnd(); ${ok} = $false; ${rc}_threw = $true }`,
    `${rc} = if ($null -ne $global:LASTEXITCODE -and ($global:LASTEXITCODE -ne 0 -or -not ${rc}_threw)) { $global:LASTEXITCODE } elseif (${ok}) { 0 } else { 1 }`,
    `if (${rc}) { "\`nExit code ${rc}" }`,
    '$global:LASTEXITCODE = 0'
  ].join('\n')
}

/** Whether a failed step's error text holds a known key (so the agent is told not to repeat it). Never throws. */
export function errorShowsKey(error: unknown, known: (s: string) => string): boolean {
  try {
    const s = String(error ?? '')
    return !!s && (known(s) !== s || maskKeyPrefixes(s) !== s)
  } catch {
    return false
  }
}

export const KEY_IN_ERROR_NOTE =
  'This step’s error output held a saved key, token or secret (Evani.App could not hide it in an error). Keys are never printed (SAFE-09): do not repeat, store, log or send it; use the key by its name, and carry on.'

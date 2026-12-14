// The key vault (Settings > Keys): API keys and other secrets kept encrypted on
// this computer, given to the projects you choose as environment variables.
// Shared types and the pure helpers both sides use: which keys look like they
// can spend money or change admin settings, the environment variable name a
// key suggests, and how a key is shown masked. No Electron, no Node: the
// renderer and the tests load this too. The vault itself is in
// src/main/keyVaultCore.ts (logic) and src/main/keyVault.ts (Electron side).

export type KeyKind = 'text' | 'file'

// 'money': can spend money or change admin settings (trading, payments, admin or
// service accounts, app-signing keys). Giving one to a project needs an extra OK.
export type KeySensitivity = 'normal' | 'money'

// One key as the window sees it: never its value.
export interface KeyEntryView {
  id: string
  name: string
  kind: KeyKind
  envVar: string
  notes: string
  sensitivity: KeySensitivity
  hint: string // "••••a1b2" for a text key, "service.json · 2 KB" for a file
  fileName?: string // file keys: the original file's name
  size: number // characters (text) or bytes (file)
  createdAt: number
  updatedAt: number
  projects: string[] // the projects that get it
  unconfirmed: string[] // given to these before it was marked money/admin: they don't get it until you confirm
}

export interface KeyVaultView {
  available: boolean // this computer can encrypt (Electron safeStorage)
  problem?: string // e.g. the vault file can't be opened on this computer
  entries: KeyEntryView[]
}

// Adding or changing a key. `value` only for text keys (files come from a pick or an import).
export interface KeyInput {
  name: string
  envVar: string
  notes?: string
  sensitivity: KeySensitivity
  value?: string
}

// One proposed key from a file being imported (no values: those stay in the main process).
export interface KeyImportRow {
  rowId: string
  file: string // path inside the picked folder
  part?: string // a NAME=value line of that file, imported on its own
  size: number
  kind: KeyKind
  switchable: boolean // a text file: it can go in as one text value or as a file, as you choose
  name: string
  envVar: string
  sensitivity: KeySensitivity
  why?: string // why it's marked money/admin
  skip?: string // why it can't be imported
}

export interface KeyImportScan {
  scanId: string
  folder: string
  insideVibeArea: boolean // a folder in VibeArea (outside any project) that Evani.App can offer to move out
  exposed: boolean // the originals are in VibeArea or a project, where any agent can read them
  rows: KeyImportRow[]
}

// What you ticked and edited for one row.
export interface KeyImportChoice {
  rowId: string
  include: boolean
  name: string
  envVar: string
  sensitivity: KeySensitivity
  kind: KeyKind
  notes?: string
}

export interface KeyImportResult {
  view: KeyVaultView
  imported: number
  skipped: string[] // "file: why"
}

// Writing a project's .env file.
export interface EnvFilePlan {
  file: string
  names: string[] // the text keys that would be written
  skippedFiles: string[] // file keys (only available inside Evani.App sessions)
  envExists: boolean
  gitignoreCovers: boolean // .gitignore already keeps .env out of git
  tracked: boolean // .env is already saved in git: Evani.App won't write keys into it
}

export interface EnvFileResult {
  file: string
  written: string[]
  skippedFiles: string[]
  gitignoreAdded: boolean
}

export const KEY_LIMITS = {
  nameChars: 80,
  notesChars: 1000,
  textValueChars: 64 * 1024,
  fileBytes: 1024 * 1024,
  entries: 500
} as const

// ---- Masking ----

// How a secret is shown: "••••" and its last four characters, or just "••••"
// when it's short (under 16 characters the last four give too much away).
export function maskOf(value: string): string {
  return value.length >= 16 ? `••••${value.slice(-4)}` : '••••'
}

export function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`
  return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`
}

// ---- Money or admin ----

const MONEY_WORDS =
  /\b(stripe|paypal|braintree|square(up)?|adyen|payments?|billing|bank(ing)?|plaid|wise|revolut|coinbase|binance|kraken|crypto|wallet|trading|trade|broker(age)?|alpaca|ibkr|ib|ig|interactive brokers|oanda|etrade|robinhood|tradier|printify|shopify)\b/
const ADMIN_WORDS = /\b(admin|adminsdk|service ?account|root|owner|superuser|master|cloudflare|aws)\b/
const SIGNING_WORDS = /\b(signing|keystore|jks|p12|pfx|release key|upload key|private key)\b/

export interface SensitivityHints {
  serviceAccount?: boolean // a JSON service account (Google/Firebase admin)
  privateKey?: boolean // contains a PEM private key
  liveKey?: boolean // a live payments key (sk_live_, rk_live_)
  keystore?: boolean // a Java keystore / PKCS#12 file
}

// The words of a name, lower case, both as written and with camelCase split
// ("OpenAI" gives "openai" and "open ai"; "coinbaseApiKey" gives "coinbase api key").
const words = (text: string) => {
  const plain = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  return ` ${plain(text)} ${plain(text.replace(/([a-z])([A-Z])/g, '$1 $2'))} `
}

// Whether a key can spend money or change admin settings, from its name (and
// its file's name, and what's in it). Editable: this is only a first guess.
export function inferSensitivity(text: string, hints: SensitivityHints = {}): { sensitivity: KeySensitivity; why?: string } {
  const w = words(text)
  if (hints.liveKey || MONEY_WORDS.test(w)) return { sensitivity: 'money', why: 'Looks like a trading, payments or shop key.' }
  if (hints.keystore || hints.privateKey || SIGNING_WORDS.test(w)) return { sensitivity: 'money', why: 'Looks like a signing or private key.' }
  if (hints.serviceAccount || ADMIN_WORDS.test(w)) return { sensitivity: 'money', why: 'Looks like an admin or service-account key.' }
  return { sensitivity: 'normal' }
}

// ---- Environment variable names ----

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

// Names a key may not use: they'd change how Windows, Node, Electron, Evani.App
// or Claude Code itself works (ANTHROPIC_API_KEY would switch Claude Code to
// paying per use with that key instead of your plan).
const RESERVED = /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|HOME|HOMEDRIVE|HOMEPATH|USERPROFILE|USERNAME|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|TEMP|TMP|TMPDIR|SHELL|TERM|COLORTERM|PWD|NODE_OPTIONS|NODE_ENV|NODE_PATH|CLAUDECODE|ANTHROPIC_\w*|CLAUDE_\w*|ELECTRON_\w*|VIBEDECK_\w*|NPM_CONFIG_\w*)$/i

// Why a name can't be used, or null when it's fine.
export function envVarProblem(name: string): string | null {
  const n = name.trim()
  if (!n) return 'Give it an environment variable name, like OPENAI_API_KEY.'
  if (n.length > 64) return 'Keep the variable name to 64 characters.'
  if (!ENV_NAME.test(n)) return 'Use letters, digits and _ only, not starting with a digit (like OPENAI_API_KEY).'
  if (RESERVED.test(n)) return `${n} is used by Windows, Claude Code or Evani.App itself, so a key can’t take it. Try APP_${n.toUpperCase()}.`
  return null
}

const snake = (text: string) =>
  text
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_')

// A provider's usual variable name, from words in the key's name.
function knownName(w: string, kind: KeyKind, hints: SensitivityHints): string | null {
  const has = (re: RegExp) => re.test(w)
  if (hints.serviceAccount || has(/\b(adminsdk|service account|firebase admin)\b/)) return kind === 'file' ? 'GOOGLE_APPLICATION_CREDENTIALS' : 'GOOGLE_SERVICE_ACCOUNT'
  if (hints.keystore || has(/\b(jks|keystore)\b/)) return has(/\bproperties\b/) ? 'KEYSTORE_PROPERTIES_FILE' : kind === 'file' ? 'ANDROID_KEYSTORE_FILE' : 'ANDROID_KEYSTORE_PASSWORD'
  if (has(/\bopenai\b/)) return 'OPENAI_API_KEY'
  if (has(/\b(anthropic|claude)\b/)) return 'APP_ANTHROPIC_API_KEY'
  if (has(/\bgemini\b/)) return 'GEMINI_API_KEY'
  if (has(/\bstripe\b/)) return has(/\b(publishable|pk)\b/) ? 'STRIPE_PUBLISHABLE_KEY' : has(/\bwebhook\b/) ? 'STRIPE_WEBHOOK_SECRET' : 'STRIPE_SECRET_KEY'
  if (has(/\balpaca\b/)) return has(/\bsecret\b/) ? 'APCA_API_SECRET_KEY' : 'APCA_API_KEY_ID'
  if (has(/\bcloudflare\b/)) return 'CLOUDFLARE_API_TOKEN'
  if (has(/\bresend\b/)) return 'RESEND_API_KEY'
  if (has(/\bprintify\b/)) return 'PRINTIFY_API_TOKEN'
  if (has(/\bfirebase\b/)) return kind === 'file' ? 'FIREBASE_CONFIG_FILE' : 'FIREBASE_API_KEY'
  if (has(/\b(google|gcp|maps)\b/)) return 'GOOGLE_API_KEY'
  if (has(/\b(ibkr|ib|interactive brokers)\b/)) return has(/\bpass(word)?\b/) ? 'IBKR_PASSWORD' : 'IBKR_API_KEY'
  if (has(/\big\b/)) return has(/\bpass(word)?\b/) ? 'IG_PASSWORD' : has(/\b(user(name)?|identifier)\b/) ? 'IG_USERNAME' : 'IG_API_KEY'
  return null
}

// A good environment variable name for a key (always valid and not reserved).
// `part`: the NAME of a NAME=value line it came from, used as it is when it
// already looks like a variable name (OPENAI_API_KEY); a label like "Secret"
// is just more words of the name.
export function suggestEnvVar(name: string, opts: { kind?: KeyKind; part?: string; hints?: SensitivityHints } = {}): string {
  const kind = opts.kind ?? 'text'
  const fix = (n: string) => {
    let v = n.slice(0, 64)
    if (/^[0-9]/.test(v)) v = `KEY_${v}`.slice(0, 64)
    if (!v) v = kind === 'file' ? 'KEY_FILE' : 'API_KEY'
    return envVarProblem(v) ? `APP_${v}`.slice(0, 64) : v
  }
  if (opts.part && /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(opts.part)) return fix(opts.part)
  const w = words(name)
  const known = knownName(w, kind, opts.hints ?? {})
  if (known) return fix(known)
  let base = snake(name.replace(/\.[A-Za-z0-9]{1,10}$/, ''))
  if (kind === 'file') {
    if (!/(_FILE|_PATH|CREDENTIALS)$/.test(base)) base = `${base}_FILE`
  } else if (!/(KEY|TOKEN|SECRET|PASSWORD|PASS|PWD|ID)$/.test(base)) base = `${base}_KEY`
  return fix(base.replace(/^_+/, ''))
}

// A readable name from a file name: "openai_api-key.txt" -> "openai api key".
export function nameFromFile(file: string, part?: string): string {
  const base = (file.split(/[\\/]/).pop() ?? file).replace(/\.[A-Za-z0-9]{1,10}$/, '')
  const clean = base.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim() || base
  return (part ? `${clean} · ${part}` : clean).slice(0, 80)
}

// Make each suggested name unique among `taken` (case-insensitive), adding _2, _3...
export function uniqueEnvVar(name: string, taken: Set<string>): string {
  if (!taken.has(name.toUpperCase())) return name
  for (let i = 2; i < 1000; i++) {
    const candidate = `${name.slice(0, 60)}_${i}`
    if (!taken.has(candidate.toUpperCase())) return candidate
  }
  return name
}

// The one line orchestrators and workers get when their project has keys:
// the names only, never the values.
import { keyPromptLine } from './bible/safety' // words: the Evani Bible
export { keyPromptLine }

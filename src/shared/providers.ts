// Account providers: Claude and OpenAI. (Grok/xAI accounts were removed; an old
// saved one is ignored and set aside, see isRemovedGrokAccount below.)
//
// Claude accounts are the ones in src/main/accounts.ts (each a Claude Code
// config folder; projects run on them). OpenAI accounts live apart,
// in src/main/providerAccounts*.ts: an API key (kept only in the encrypted
// store) or a ChatGPT sign-in through the official Codex CLI in a
// CODEX_HOME folder of its own. Each connection is one account.
//
// Claude-only features (account assignment, pins, moving a project, usage
// meters, session start-up, failover) only ever see Claude accounts: OpenAI
// accounts are never in the Claude list (AppState.accounts).
//
// No Electron here: the window, the main process and tests use it.

import { readingFromLimits, type AccountReading } from './accountPolicy'
import { automaticModels } from './modelToggles'
import { codexCapacity, codexWindowDisplayLabel } from './codexUsage'

export type AccountProvider = 'claude' | 'openai'
export type OtherProvider = Exclude<AccountProvider, 'claude'>

// How an OpenAI account is connected.
//   api-key       a key from the provider's site
//   subscription  a sign-in with your plan (ChatGPT, through the Codex CLI)
export type ProviderMethod = 'api-key' | 'subscription'

export interface ProviderMeta {
  id: AccountProvider
  label: string // shown on each account: Claude / OpenAI
  company: string
  keysUrl?: string // where you make an API key
  apiBase?: string // the provider's own API
  keyEnv?: string // the variable its tools read the key from
  subscriptionName?: string // "ChatGPT"
}

export const PROVIDERS: Record<AccountProvider, ProviderMeta> = {
  // A Claude account signs in with a Claude plan, or uses an API key from the Claude Console (pay per use:
  // never picked by Evani.App by itself: src/shared/claudeKeys.ts).
  claude: {
    id: 'claude',
    label: 'Claude',
    company: 'Anthropic',
    keysUrl: 'https://console.anthropic.com/settings/keys',
    apiBase: 'https://api.anthropic.com/v1',
    keyEnv: 'ANTHROPIC_API_KEY'
  },
  openai: {
    id: 'openai',
    label: 'OpenAI',
    company: 'OpenAI',
    keysUrl: 'https://platform.openai.com/api-keys',
    apiBase: 'https://api.openai.com/v1',
    keyEnv: 'OPENAI_API_KEY',
    subscriptionName: 'ChatGPT'
  }
}

export const OTHER_PROVIDERS: OtherProvider[] = ['openai']

// Old saved accounts have no provider: they're Claude accounts.
export function providerOf(account: { provider?: unknown } | null | undefined): AccountProvider {
  const p = account?.provider
  return p === 'openai' || p === 'claude' ? p : 'claude'
}

export const isOtherProvider = (p: unknown): p is OtherProvider => p === 'openai'

export function providerLabel(p: AccountProvider | undefined): string {
  return PROVIDERS[p ?? 'claude']?.label ?? 'Claude'
}

// ---- OpenAI accounts as saved (no secrets) and as shown ----

export interface ProviderAccount {
  id: string // "oai-1a2b3c4d"
  provider: OtherProvider
  label: string
  method: ProviderMethod
  addedAt: number
  keyHint?: string // the key's last four characters, to tell keys apart
  checkedAt?: number // when it was last checked with the provider
  state?: ProviderAccountState
  error?: string // the plain reason, when it isn't connected
  plan?: string // e.g. "ChatGPT" for a subscription sign-in
}

export type ProviderAccountState = 'connected' | 'bad-key' | 'unreachable' | 'signed-out' | 'unknown'

export interface ProviderAccountInfo extends ProviderAccount {
  status: ProviderAccountState | 'checking' | 'signing-in'
  folder?: string // a ChatGPT sign-in's own Codex folder (CODEX_HOME)
  usage?: CodexUsage // a ChatGPT sign-in's Codex usage limits, last read (main/codexAppServerCore.ts)
  models?: CodexModel[] // the Codex models that sign-in offers (Codex's own list)
  modelsStatus?: 'ready' | 'error' | 'unknown'
  codexOutdated?: string // a plain line while this computer's Codex is older than the newest (main/codexModelsRefreshCore.ts)
}

// ---- Codex usage limits and models (ChatGPT sign-ins) ----

// One usage window of the ChatGPT plan's Codex limits, e.g. "5-hour" or "Weekly".
export interface CodexUsageWindow {
  label: string
  percent: number // 0-100 used
  windowMins?: number
  resetsAt?: string // ISO time
}

export interface CodexUsage {
  at: number // when it was read
  windows: CodexUsageWindow[] // shortest first
  checkedAt?: number // last full snapshot; rolling updates do not renew permission freshness
  partial?: boolean // app-server's sparse rolling notification
  stale?: boolean // a refresh failed; retained figures are historical only
  credits?: CodexCredits
  // Unused rate-limit resets ("reset credits"), counted by Codex in the same usage answer. Absent: Codex didn't
  // say (an older Codex, or a null in the answer), which is "not known", never zero. Shown only (shared/capacityView.ts).
  resetCredits?: CodexResetCredits
  ordinaryUsageAllowed?: boolean | null // null is explicitly unavailable; not a recovery signal
  spendControlReached?: boolean // provider's paid-usage control; unknown is not false
  blockKind?: 'plan' | 'hard'
  plan?: string // "ChatGPT Plus"
  blocked?: string // plain words, when Codex says the plan can't take more work now
  reason?: string // plain words, when there are no windows to show
  // Evani.App's own credit guard for this account (shared/codexCreditGuard.ts), attached by the main process to the
  // readings it hands out; never from Codex. Its `stop` means no credits are spent here now.
  creditGuard?: import('./codexCreditGuard').CodexCreditGuardView
}

export interface CodexCredits {
  at: number // when this balance was observed, never renewed by a sparse update
  hasCredits?: boolean
  unlimited?: boolean
  balance?: number // credits, never dollars; may be negative after concurrent work
}

export interface CodexResetCredits {
  at: number // when this count was read, never renewed by a sparse update
  available: number // how many are left to use, as Codex counts them (0 is a real "none")
}

export interface CodexModel {
  id: string // what `codex exec -m` takes, e.g. "gpt-6.1-sol"
  name: string // "GPT-6-Astra"
  isDefault?: boolean // Codex's own default (workers don't follow it: codexRunCore.ts)
  efforts?: string[] // the reasoning efforts it takes ("low", "medium", "high"...)
}

// ---- Which Codex models workers use ----
//
// Workers on an OpenAI account always run as Codex agents (`codex exec`), on any model that
// account's Codex offers, newest first. The Astra family (the Codex-tuned coding-agent models,
// e.g. "gpt-6-astra") is the default pick and is marked as best for coding. The model is
// always passed explicitly (main/codexRunCore.ts), so Codex's own default is never followed.

export const CODEX_WORKER_FAMILY = 'Astra'
const ASTRA = /(^|[-_.])astra($|[-_.])/i

export const isAstraModel = (id: string): boolean => ASTRA.test(String(id ?? ''))

// A model id that is safe to hand to `codex exec -m` (no spaces, no leading dash). Whether the
// account offers it is a separate check (codexWorkerModels).
export const isCodexModelId = (id: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(String(id ?? ''))

// "gpt-6.1-astra" -> [6, 1]
function modelVersion(id: string): number[] {
  const m = /(\d+(?:\.\d+)*)/.exec(id)
  return m ? m[1].split('.').map(Number) : [0]
}
function newerFirst(a: string, b: string): number {
  const x = modelVersion(a)
  const y = modelVersion(b)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (y[i] ?? 0) - (x[i] ?? 0)
    if (d) return d
  }
  return a.localeCompare(b)
}

// The models a worker may use on this account: every model its Codex offers, newest first.
export function codexWorkerModels(models: readonly CodexModel[] | null | undefined): CodexModel[] {
  return (models ?? []).filter((m) => m && isCodexModelId(m.id)).sort((a, b) => newerFirst(a.id, b.id))
}

// The model a worker uses when none is picked: the account's newest Astra model, else (an
// account that offers none) its newest model. Undefined while its models aren't known.
export function defaultCodexModel(models: readonly CodexModel[] | null | undefined): CodexModel | undefined {
  const all = automaticModels(codexWorkerModels(models))
  return all.find((m) => isAstraModel(m.id)) ?? all[0]
}

// How a model is named in a list: the Astra one is marked as the best pick for coding.
export function codexModelOptionName(m: CodexModel): string {
  return isAstraModel(m.id) ? `${m.name} (best for coding)` : m.name
}

// ---- An OpenAI account as the automatic account picker reads accounts ----
//
// The same shape as a Claude account's reading (shared/accountPolicy.ts
// AccountReading, built by readingFromLimits): 300 minutes is the session,
// 10080 minutes the week. Plus what only Codex accounts have: the
// provider, how it's connected and the models workers may use.

export interface CodexAccountReading extends AccountReading {
  provider: OtherProvider
  method: ProviderMethod
  plan?: string
  workerModels: CodexModel[] // every model its Codex offers, newest first (codexWorkerModels)
  usageReason?: string // why there's no reading, in plain words
}

const READING_STATUS: Record<string, string> = { connected: 'signed-in', 'signed-out': 'signed-out', 'bad-key': 'signed-out', 'signing-in': 'signing-in', checking: 'checking' }

export function codexAccountReading(a: ProviderAccountInfo, now: number): CodexAccountReading {
  const windows = a.usage?.windows ?? []
  const limits = windows.filter((w) => w.windowMins === 300 || w.windowMins === 10080).map((w) => ({ label: codexWindowDisplayLabel(w), percent: w.percent, resetsAt: w.resetsAt ?? null }))
  const capacity = codexCapacity(a.usage, now)
  const blocked = capacity.state === 'unavailable' || capacity.state === 'unknown'
  const resets = windows.map((w) => (w.resetsAt ? Date.parse(w.resetsAt) : NaN)).filter((t) => Number.isFinite(t) && t > now)
  const note = codexUsageNote(a)
  return {
    id: a.id,
    label: a.label,
    status: READING_STATUS[a.status] ?? 'unknown',
    ...readingFromLimits(limits, now),
    codex: { usage: a.usage, now },
    ...(blocked ? { limited: true, ...(resets.length ? { limitedUntil: Math.min(...resets) } : {}) } : {}),
    provider: a.provider,
    method: a.method,
    ...(a.usage?.plan ? { plan: a.usage.plan } : {}),
    workerModels: codexWorkerModels(a.models),
    ...(note ? { usageReason: note } : {})
  }
}

// How an OpenAI account is connected, in the card's words. A ChatGPT sign-in
// runs Codex (OpenAI's coding agent) on the ChatGPT plan, never ChatGPT's chat.
export function providerMethodLabel(a: Pick<ProviderAccount, 'method' | 'keyHint'>): string {
  return a.method === 'subscription' ? 'Codex · signed in with your ChatGPT plan' : `API key${a.keyHint ? ` ending ${a.keyHint}` : ''}`
}

// The card's usage line when there are no windows to show: always a reason, never blank.
export function codexUsageNote(a: Pick<ProviderAccountInfo, 'method' | 'status' | 'usage'>): string | null {
  if (a.method !== 'subscription') return 'API keys have no plan limits: OpenAI bills them per use.'
  if (a.status === 'signed-out') return 'Sign in again to see usage.'
  if (a.usage?.stale) return a.usage.reason ?? 'Usage could not be refreshed. Check again.'
  if (a.usage?.windows.length) return null
  if (a.usage?.reason) return a.usage.reason
  if (a.status === 'checking') return 'Reading usage from Codex…'
  return 'No usage reading yet. Press Check again.'
}

// Whether each way to connect is offered on this computer, and why not.
export interface ProviderSignInOption {
  available: boolean
  reason?: string // plain words, when it isn't
}

export interface ProviderOptions {
  encryption: boolean // can this computer encrypt the keys (no: nothing is saved)
  openai: { apiKey: ProviderSignInOption; subscription: ProviderSignInOption }
  claude: { apiKey: ProviderSignInOption } // a Claude Console key (the sign-in is always offered: main/accounts.ts)
}

// A ChatGPT sign-in in progress (codex login, which opens your browser).
export interface ProviderLogin {
  accountId: string
  phase: 'starting' | 'waiting' | 'done' | 'failed' | 'cancelled'
  url?: string
  message?: string
}

// An old saved Grok (xAI) account, however it was connected. Grok access is
// gone: such an entry is ignored on start, and its entry and key are moved to
// an encrypted backup before being cleared (providerAccountsCore.ts).
export function isRemovedGrokAccount(raw: unknown): boolean {
  const r = raw as { provider?: unknown } | null | undefined
  return !!r && typeof r === 'object' && r.provider === 'xai'
}

// ---- API keys ----

// Tidy a pasted key: no spaces, quotes or line breaks around it, no "Bearer ".
export function cleanKey(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/^bearer\s+/i, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .trim()
}

// Plain checks before anything is sent: catches a pasted sentence or the wrong provider's key.
export function keyProblem(provider: AccountProvider, key: string): string | null {
  if (!key) return 'Paste the API key.'
  if (/\s/.test(key)) return 'That doesn’t look like an API key: it has spaces in it.'
  if (key.length < 20) return 'That key looks too short. Copy the whole key.'
  if (key.length > 400) return 'That doesn’t look like an API key: it’s too long.'
  if (provider === 'claude') {
    // Claude Console keys start "sk-ant-api"; "sk-ant-oat" is a Claude plan's sign-in token (claude setup-token), not a key.
    if (key.startsWith('sk-ant-oat')) return 'That’s a Claude sign-in token, not an API key. Use “Sign in with Claude” for your Claude plan.'
    if (key.startsWith('xai-')) return 'That’s not a Claude key. Evani.App doesn’t take Grok keys.'
    if (!key.startsWith('sk-ant-')) return key.startsWith('sk-') ? 'That looks like an OpenAI key, not a Claude one.' : 'That doesn’t look like a Claude API key: they start with “sk-ant-”.'
    return null
  }
  if (key.startsWith('sk-ant-')) return 'That’s a Claude key, not an OpenAI one.'
  if (key.startsWith('xai-')) return 'That’s not an OpenAI key. Evani.App doesn’t take Grok keys.'
  return null
}

export const keyHintOf = (key: string): string => (key.length >= 8 ? key.slice(-4) : '')

// "Untested" next to OpenAI in the provider picker and the connect form. On
// an account's own row it shows only until that account has passed a check
// (accountUntested): from then on it has been tried for real.
export const UNTESTED_PROVIDERS: Partial<Record<AccountProvider, string>> = {
  openai: 'Not tried with a real OpenAI account yet.'
}

// Claude API-key accounts (a Claude Console key): src/shared/claudeKeys.ts.

// Whether an account's row still shows "Untested": until it has been checked and connected.
export function accountUntested(a: Pick<ProviderAccount, 'provider' | 'state' | 'checkedAt'>): boolean {
  return !!UNTESTED_PROVIDERS[a.provider] && !(a.state === 'connected' && a.checkedAt)
}

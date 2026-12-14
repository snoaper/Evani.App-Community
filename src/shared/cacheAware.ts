// Keeping Claude's prompt cache warm, so the same work uses less of your usage
// and replies start sooner (Anthropic's cost and prompt-caching guidance; ideas
// only, our own code). Pure helpers, no Electron:
//
//   - Model switches wait for the turn boundary: switching mid-turn would make
//     the rest of that turn re-read everything at full price.
//   - The 1-hour cache TTL for sessions billed per use (an API key, a key helper
//     or a cloud provider), where Claude Code's own default is 5 minutes. A
//     subscription already gets 1 hour on the main conversation, so it's left alone.
//   - Today's cache readout for the usage meter: how much of the prompt was
//     re-read from the cache, and roughly what the misses cost.

import { priceFor, type TokenCounts } from './usageCost'

// ---- Model switches at the turn boundary ----

// What to do when a running chat is asked to use another model:
//   same     it already uses that model: nothing to do
//   now      it's between turns: switch now (the next message starts the cache afresh)
//   later    it's mid-turn: hold the pick and switch when the turn ends
export type ModelSwitch = 'same' | 'now' | 'later'

export function planModelSwitch(o: { busy: boolean; current?: string; wanted: string }): ModelSwitch {
  if (o.current && o.current === o.wanted) return 'same'
  return o.busy ? 'later' : 'now'
}

export function modelSwitchNote(when: Exclude<ModelSwitch, 'same'>): string {
  return when === 'later'
    ? 'Switching model once this reply finishes, so the reply in progress keeps its saved context. The next reply starts that context afresh, so it costs a little more.'
    : 'Switching model starts the saved context afresh, so the next reply costs a little more.'
}

// ---- Fan-outs ----

// Claude Code's Workflow tool runs a script of many agents at once. Each agent
// reads its own context, so a big one uses several times a single worker's usage
// (Anthropic puts agent teams at about 7 times). Evani.App never starts agent
// teams itself; a workflow it can only announce, as it starts (in bypass mode it
// runs at once, so a card asking first would come too late).
export const FAN_OUT_TOOL = 'Workflow'
export const FAN_OUT_NOTE =
  'A workflow is starting. It runs many agents side by side, so it can use several times the usual usage (around 7 times for a large one).'

// ---- Cache TTL ----

// How a session's Claude Code is paid for:
//   metered       per use: an API key or token, a key helper, Bedrock, Vertex or Foundry
//   subscription  a Claude plan sign-in (its plan is known)
//   unknown       can't tell: leave Claude Code's own choice alone
export type Billing = 'metered' | 'subscription' | 'unknown'

export const PROMPT_CACHE_TTL_ENV = 'CLAUDE_CODE_PROMPT_CACHE_TTL'
export const SUBAGENT_CACHE_TTL_ENV = 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL'

const KEY_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']
const CLOUD_ENV = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']

const filled = (v: unknown) => typeof v === 'string' && v.trim() !== ''
const truthy = (v: unknown) => typeof v === 'string' && /^(1|true|yes|on)$/i.test(v.trim())
const objectOr = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

// env: the environment the session starts with. settings: the account's
// settings.json (Claude Code reads its `env` and `apiKeyHelper`). plan: the
// signed-in plan Evani.App last saw for the account (e.g. "max"), if any.
export function billingOf(o: { env: Record<string, string | undefined>; settings?: unknown; plan?: string }): Billing {
  const settings = objectOr(o.settings)
  const both = { ...objectOr(settings.env), ...o.env }
  if (KEY_ENV.some((k) => filled(both[k])) || CLOUD_ENV.some((k) => truthy(both[k]))) return 'metered'
  if (filled(settings.apiKeyHelper)) return 'metered'
  if (filled(o.plan)) return 'subscription'
  return 'unknown'
}

// What to add to a long-lived session's environment: the 1-hour TTL for the
// main conversation and for its workers when billed per use, else nothing.
// A TTL you set yourself (in the environment or settings.json) always wins.
export function cacheTtlEnv(billing: Billing, o: { env: Record<string, string | undefined>; settings?: unknown }): Record<string, string> {
  if (billing !== 'metered') return {}
  const settings = objectOr(o.settings)
  const settingsEnv = objectOr(settings.env)
  const yours = (name: string, setting: string) => filled(o.env[name]) || filled(settingsEnv[name]) || filled(settings[setting])
  const out: Record<string, string> = {}
  if (!yours(PROMPT_CACHE_TTL_ENV, 'promptCacheTtl')) out[PROMPT_CACHE_TTL_ENV] = '1h'
  if (!yours(SUBAGENT_CACHE_TTL_ENV, 'subagentPromptCacheTtl')) out[SUBAGENT_CACHE_TTL_ENV] = '1h'
  return out
}

// ---- Today's cache readout ----

export interface CacheReadout {
  promptTokens: number // every prompt token sent: fresh input, cache writes and cache reads
  readTokens: number // re-read from the cache
  hitRate: number | null // readTokens / promptTokens, null with nothing sent
  missCost: number // US dollars at API list prices: fresh input and cache writes above what reading them from the cache would have cost
  totalCost?: number // US dollars at API list prices: all input reading (fresh input, cache writes and cache reads); absent when unknown
  // The same figures for each connected Claude account on its own (cacheReadoutByAccount): the parts of the total
  // above, for the All accounts box's breakdown. Absent from older answers (the box then shows the total only).
  accounts?: AccountCacheReadout[]
}

export interface AccountCacheReadout extends Omit<CacheReadout, 'accounts'> {
  id: string // the Claude account's id ('default' for Account 1), as the AI Capacity view names it
}

export function cacheReadout(rows: { model: string; counts: TokenCounts }[]): CacheReadout {
  let promptTokens = 0
  let readTokens = 0
  let dollars = 0
  let total = 0
  for (const { model, counts: c } of rows) {
    const p = priceFor(model)
    promptTokens += c.input + c.cacheWrite5m + c.cacheWrite1h + c.cacheRead
    readTokens += c.cacheRead
    total += c.input * p.input + c.cacheWrite5m * p.input * 1.25 + c.cacheWrite1h * p.input * 2 + c.cacheRead * p.cacheRead
    dollars += c.input * (p.input - p.cacheRead) + c.cacheWrite5m * (p.input * 1.25 - p.cacheRead) + c.cacheWrite1h * (p.input * 2 - p.cacheRead)
  }
  return { promptTokens, readTokens, hitRate: promptTokens > 0 ? readTokens / promptTokens : null, missCost: Math.max(0, dollars / 1e6), totalCost: Math.max(0, total / 1e6) }
}

// Today's readout for every account together (exactly cacheReadout of all the rows, unchanged) with each account's
// own part beside it: the same calculation run on that account's rows alone, so the parts add up to the total.
export function cacheReadoutByAccount(byAccount: { id: string; rows: { model: string; counts: TokenCounts }[] }[]): CacheReadout {
  const all = cacheReadout(byAccount.flatMap((a) => a.rows))
  const accounts = byAccount.filter((a) => a.rows.length).map((a) => ({ id: a.id, ...cacheReadout(a.rows) }))
  return { ...all, accounts }
}

const money = (d: number) => (d < 0.01 ? '<$0.01' : d < 10 ? `$${d.toFixed(2)}` : `$${Math.round(d)}`)

// "AI reading today ≈ $190 · 97% from memory (cheap) · fresh reads ≈ $176", or null with nothing sent
// today. Without a known total it reads "97% from memory (cheap) · fresh reads ≈ $176".
export function cacheReadoutLine(r: CacheReadout): string | null {
  if (r.hitRate === null) return null
  const pct = Math.floor(r.hitRate * 100)
  const split = `${pct}% from memory (cheap) · fresh reads ≈ ${money(r.missCost)}`
  return typeof r.totalCost === 'number' ? `AI reading today ≈ ${money(r.totalCost)} · ${split}` : split
}

export function cacheReadoutTooltip(_r?: CacheReadout): string {
  return 'Each step the AI re-reads its work. Most comes from short-term memory, which is cheap; fresh reads cost full price. Estimates use standard API prices.'
}

// ---- The All accounts box (AI Usage & Capacity window) ----
// Today's estimate stands in its own box, never inside Evani Cloud's: it is what every connected account's AI use
// would have cost at pay-as-you-go prices, which the plans cover; nothing of it comes from Evani credits (the
// owner, 2026-11-14: "it makes it look like the AI costs that we use today was part of the Evani credits").

export const ALL_ACCOUNTS_TITLE = 'All accounts'
export const ALL_ACCOUNTS_EXPLAINER =
  'What today’s AI use across all your connected accounts would have cost at pay-as-you-go prices. Your plans cover it: nothing here is taken from your Evani credits. “From memory” means text the AI re-read cheaply.'

// "All accounts today ≈ $1104 (estimate, not taken from your Evani credits) · 98% from memory (cheap) · fresh reads
// ≈ $347": the same three figures as cacheReadoutLine, or null with nothing sent today.
export function allAccountsLine(r: CacheReadout): string | null {
  if (r.hitRate === null) return null
  const split = `${Math.floor(r.hitRate * 100)}% from memory (cheap) · fresh reads ≈ ${money(r.missCost)}`
  return typeof r.totalCost === 'number' ? `All accounts today ≈ ${money(r.totalCost)} (estimate, not taken from your Evani credits) · ${split}` : `All accounts today: ${split}`
}

export interface CostAccountRow {
  id: string
  label: string
  cost: number
  costText: string
}

export interface CostBundleRow {
  key: string
  name: string
  // Its share of today's estimate; absent when its use isn't counted in it (note says why).
  cost?: number
  costText?: string
  note?: string
  accounts: CostAccountRow[]
}

// The bundles the estimate splits into, as the AI Capacity window groups accounts: the Claude bundle (every
// connected Claude account; each account's own part under it) and, when connected, the OpenAI accounts, whose use
// the estimate doesn't read. Each bundle's figure is the sum of its accounts' parts, so the rows add up to the total.
export function allAccountsBundles(r: CacheReadout, known: readonly { id: string; label: string; provider: string }[]): CostBundleRow[] {
  const parts = r.accounts
  if (!parts || !parts.length || typeof r.totalCost !== 'number') return []
  const labelOf = (id: string) => known.find((a) => a.provider === 'claude' && a.id === id)?.label ?? (id === 'default' ? 'Account 1' : 'An account no longer connected')
  const order = (id: string) => {
    const i = known.findIndex((a) => a.provider === 'claude' && a.id === id)
    return i < 0 ? Number.MAX_SAFE_INTEGER : i
  }
  const accounts = parts
    .filter((p) => typeof p.totalCost === 'number')
    .sort((a, b) => order(a.id) - order(b.id))
    .map((p) => ({ id: p.id, label: labelOf(p.id), cost: p.totalCost as number, costText: money(p.totalCost as number) }))
  const cost = accounts.reduce((s, a) => s + a.cost, 0)
  const rows: CostBundleRow[] = [{ key: 'claude', name: 'Claude bundle', cost, costText: money(cost), accounts }]
  if (known.some((a) => a.provider !== 'claude')) rows.push({ key: 'openai', name: 'OpenAI accounts', note: 'not counted: their use isn’t read here', accounts: [] })
  return rows
}

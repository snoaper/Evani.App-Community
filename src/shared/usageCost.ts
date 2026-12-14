// Token accounting for "how much of my plan did this agent use".
//
// Claude Code writes every API response's `usage` into the transcript JSONL.
// This adds those up per message (the same message appears on several lines
// while it streams, so it's de-duplicated by message id, keeping the largest
// count of each kind) and weights the token kinds by their relative API price
// per model. The result is a cost-equivalent in US dollars at API list prices;
// plan usage (%) is then estimated from it by calibrating against the plan
// usage endpoint (see src/main/agentUsage.ts).
//
// No imports, so scripts/usage-report.mjs can load this file directly with
// Node's type stripping.

// $ per million tokens. Cache writes are 1.25x input (5-minute TTL) or 2x
// input (1-hour TTL); cache reads differ by model.
interface Price {
  input: number
  output: number
  cacheRead: number
}

// THE price table: the plan-usage estimate and the Project Cost Tracker (projectCosts.ts) both
// read it, and costs are worked out from token counts when shown, so editing a price here
// corrects the whole history. List prices checked against the Claude API docs on 2026-10-09.
// First match wins, so more specific ids come first.
const PRICES: [RegExp, Price][] = [
  [/(fable|mythos)-5-1/, { input: 10, output: 50, cacheRead: 0.25 }],
  [/(fable|mythos)-5/, { input: 10, output: 50, cacheRead: 1 }],
  [/opus-5-5/, { input: 4, output: 20, cacheRead: 0.2 }],
  [/opus-(5|4-[5-9])/, { input: 5, output: 25, cacheRead: 0.5 }],
  [/opus/, { input: 15, output: 75, cacheRead: 1.5 }], // Opus 4 / 4.1 and older
  [/sonnet-5-5/, { input: 2, output: 10, cacheRead: 0.1 }], // Sonnet 5.5
  [/sonnet-5/, { input: 2, output: 10, cacheRead: 0.2 }], // Sonnet 5
  [/sonnet/, { input: 3, output: 15, cacheRead: 0.3 }], // Sonnet 4.x / 3.7
  [/haiku-5/, { input: 0.1, output: 0.5, cacheRead: 0.01 }], // Haiku 5.5, prompts under 100k tokens
  [/haiku-4/,{ input: 1, output: 5, cacheRead: 0.1 }],
  [/haiku/, { input: 0.8, output: 4, cacheRead: 0.08 }]
]
// Anything unrecognised is priced like the current Opus.
const FALLBACK: Price = { input: 4, output: 20, cacheRead: 0.2 }

// Evani Cloud retail token rates, including its 10% markup. These exact model
// IDs are written by the Cloud adapter; do not price them as unknown Claude.
const CLOUD_PRICES: Record<string, Price> = {
  'deepseek-v4-1-flash': { input: 0.33, output: 1.32, cacheRead: 0.0066 },
  'glm-5-3': { input: 1.54, output: 4.84, cacheRead: 0.286 },
  'kimi-k3': { input: 3.3, output: 16.5, cacheRead: 0.33 },
  'qwen3-coder-480b': { input: 2.2, output: 2.2, cacheRead: 2.2 },
  'minimax-m3': { input: 0.33, output: 1.32, cacheRead: 0.066 },
  'muse-spark-open-816b': { input: 1.375, output: 4.675, cacheRead: 0.165 },
  'gpt-oss-120b': { input: 0.165, output: 0.66, cacheRead: 0.165 },
  'glm-5-3-flash': { input: 0.165, output: 0.55, cacheRead: 0.033 }
}
export const cloudTokenPriceFor = (model: string): Price | undefined => CLOUD_PRICES[model.toLowerCase()]

export function priceFor(model: string): Price {
  return cloudTokenPriceFor(model) ?? PRICES.find(([re]) => re.test(model))?.[1] ?? FALLBACK
}

// What a typical agent run costs on `model` compared with on `base` (by default
// Opus 5.5, which every measured run used before workers could run other
// models). Agent runs are mostly cache reads, with some input and cache writes
// and a little output; this mix (per token: 85% cache reads, 10% input written
// to the cache, 5% output) is weighted by each model's prices. Used to scale
// past Opus runs' usage for a Sonnet or Haiku worker until those have been measured.
export function relativePrice(model: string, base = 'claude-opus-5-5'): number {
  const typical = (p: Price) => 0.85 * p.cacheRead + 0.1 * p.input * 1.25 + 0.05 * p.output
  return typical(priceFor(model)) / typical(priceFor(base))
}

export interface TokenCounts {
  input: number // uncached input
  output: number // includes thinking
  cacheWrite5m: number
  cacheWrite1h: number
  cacheRead: number
}

export interface UsageTotals extends TokenCounts {
  cost: number // US dollars at API list prices
  messages: number // API responses counted
  models: Record<string, TokenCounts & { cost: number; messages: number }>
}

// One API response found in a transcript.
export interface MessageUsage extends TokenCounts {
  id: string
  model: string
  time: number // ms since epoch
  fast: boolean
  sidechain: boolean // an old-style worker line inside its parent's transcript
}

export const emptyCounts = (): TokenCounts => ({ input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 })
export const emptyTotals = (): UsageTotals => ({ ...emptyCounts(), cost: 0, messages: 0, models: {} })

const KINDS: (keyof TokenCounts)[] = ['input', 'output', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead']

export function costOf(model: string, c: TokenCounts, fast = false): number {
  const p = priceFor(model)
  const dollars =
    c.input * p.input + c.output * p.output + c.cacheWrite5m * p.input * 1.25 + c.cacheWrite1h * p.input * 2 + c.cacheRead * p.cacheRead
  return (dollars / 1e6) * (fast && !cloudTokenPriceFor(model) ? 2 : 1)
}

// A transcript line's API usage, or null if it isn't an assistant response.
// Cheap check first: most of a transcript's bytes are tool results.
export function lineUsage(line: string): MessageUsage | null {
  if (!line.includes('"usage"') || !line.includes('"assistant"')) return null
  let o: any
  try {
    o = JSON.parse(line)
  } catch {
    return null
  }
  return messageUsage(o)
}

export function messageUsage(o: any): MessageUsage | null {
  const m = o?.message
  const u = m?.usage
  if (o?.type !== 'assistant' || !u || typeof m.id !== 'string') return null
  const model = String(m.model || '')
  if (!model || model === '<synthetic>') return null // made up locally, not an API call
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
  const write = n(u.cache_creation_input_tokens)
  const write1h = Math.min(write, n(u.cache_creation?.ephemeral_1h_input_tokens))
  return {
    id: m.id,
    model,
    time: Date.parse(o.timestamp) || 0,
    fast: u.speed === 'fast',
    sidechain: o.isSidechain === true,
    input: n(u.input_tokens),
    output: n(u.output_tokens),
    cacheWrite1h: write1h,
    cacheWrite5m: write - write1h,
    cacheRead: n(u.cache_read_input_tokens)
  }
}

// Adds up messages, de-duplicated by id. Feed it lines in any order, as often
// as you like; `totals` is always current.
export class UsageCounter {
  readonly totals: UsageTotals = emptyTotals()
  private seen = new Map<string, MessageUsage>()
  private readonly recentLimit: number

  constructor(recentLimit = Infinity) {
    this.recentLimit = recentLimit
  }

  // Returns the change in cost (0 if the message was already counted in full).
  add(msg: MessageUsage): number {
    const before = this.seen.get(msg.id)
    let next = msg
    if (before) {
      // Keep the largest of each count: streaming lines carry partial output.
      next = { ...before }
      let grew = false
      for (const k of KINDS) {
        if (msg[k] > before[k]) {
          next[k] = msg[k]
          grew = true
        }
      }
      if (!grew) return 0
    }
    this.seen.set(msg.id, next)
    if (this.seen.size > this.recentLimit) this.seen.delete(this.seen.keys().next().value!)
    const t = this.totals
    const m = (t.models[next.model] ??= { ...emptyCounts(), cost: 0, messages: 0 })
    const oldCost = before ? costOf(before.model, before, before.fast) : 0
    const newCost = costOf(next.model, next, next.fast)
    for (const k of KINDS) {
      const d = next[k] - (before?.[k] ?? 0)
      t[k] += d
      m[k] += d
    }
    if (!before) {
      t.messages++
      m.messages++
    }
    t.cost += newCost - oldCost
    m.cost += newCost - oldCost
    return newCost - oldCost
  }

  has(id: string): boolean {
    return this.seen.has(id)
  }

  // Every message counted (largest counts seen).
  messages(): IterableIterator<MessageUsage> {
    return this.seen.values()
  }
}

// ---- What the Threads tab shows (main process -> UI) ----

// One agent's (or the orchestrator's) usage.
export interface AgentUsage {
  tokens: TokenCounts
  cost: number // US dollars at API list prices
  messages: number
  models: string[]
  // Estimated share of each plan limit, in percent; missing until calibrated.
  session?: number
  week?: number
}

// How "% of a limit per dollar of API-price usage" was worked out for one limit.
export interface CalibrationFit {
  perDollar: number // percent of the limit per $1 of cost-equivalent
  windows: number // limit windows (5-hour sessions or weeks) it's based on
  percent: number // plan usage those windows reached, added up
  cost: number // local cost-equivalent in those windows, added up
  error: number // rough relative error, e.g. 0.15 for ±15%
}

export interface UsageCalibration {
  session: CalibrationFit | null // null while calibrating
  week: CalibrationFit | null
  readings: number // plan usage readings kept
  note: string // why it's still calibrating, or empty
}

export interface ProjectUsage {
  unavailable?: string // the active engine has no supported conversation accounting
  orchestrator: AgentUsage | null // the orchestrator's own messages, current conversation
  conversation: AgentUsage | null // the orchestrator plus every agent it started in this conversation
  agents: Record<string, AgentUsage> // by AgentRun id
  calibration: UsageCalibration
}

export const tokenTotal = (c: TokenCounts) => c.input + c.output + c.cacheWrite5m + c.cacheWrite1h + c.cacheRead

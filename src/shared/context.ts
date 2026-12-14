// How full a conversation's context window is, and whether its prompt cache
// is still hot. Shared by the main process (src/main/contextInfo.ts reads the
// numbers from the transcript and the SDK) and the UI (the ring by the
// message box, and the mini rings in Threads).
//
// The context size is what the latest API request sent plus what it wrote
// back: input + cache writes + cache reads + output. That's exactly the
// prompt the next request will resend (plus your new message).
//
// The prompt cache: every request reads what's cached and writes the rest.
// A cache entry lives for its TTL after it was last used (read or written):
// Claude Code writes 1-hour entries (usage.cache_creation.ephemeral_1h_input_tokens),
// otherwise they're 5-minute ones. Once it has expired, the next request has
// to write the whole prompt again, at 2x (1h) or 1.25x (5m) the input price
// instead of the ~0.1x of a cache read.

import { costOf, emptyCounts, lineUsage } from './usageCost'

export const HOUR_MS = 3600 * 1000
export const FIVE_MIN_MS = 5 * 60 * 1000
// Claude Code keeps this much free at the end of the window and compacts by
// itself past it (167k of 200k as reported by the SDK; seen at ~968k on 1M).
export const AUTO_COMPACT_BUFFER = 33_000

// One API request's tokens.
export interface RequestTokens {
  input: number // uncached input
  cacheWrite: number // written to the cache (5-minute and 1-hour together)
  cacheWrite1h: number // the 1-hour part of cacheWrite
  cacheRead: number
  output: number
}

export const emptyRequest = (): RequestTokens => ({ input: 0, cacheWrite: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 })

export function addRequest(a: RequestTokens, b: RequestTokens): RequestTokens {
  return {
    input: a.input + b.input,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    cacheWrite1h: a.cacheWrite1h + b.cacheWrite1h,
    cacheRead: a.cacheRead + b.cacheRead,
    output: a.output + b.output
  }
}

// Claude Code's own estimate of what's in the window (Query.getContextUsage).
export interface ContextBreakdown {
  system: number // system prompt, tools, MCP tools, agents, memory files, skills
  conversation: number // the messages
  total: number
  at: number // when it was asked (ms)
}

export interface ContextInfo {
  model: string
  used: number // tokens in the context after the latest request
  window: number // the model's context window
  windowFrom: 'sdk' | 'table' // reported by Claude Code, or from the model table
  autoCompactAt?: number // Claude Code compacts by itself past this many tokens
  autoCompactFrom?: 'sdk' | 'estimate'
  autoCompact?: boolean // auto-compact is on (unknown: assumed on)
  breakdown?: ContextBreakdown
  last: RequestTokens // the latest request
  lastAt: number // when the latest request was sent (ms; approximate), 0 if none
  ttl: number // the cache lifetime its writes used (ms)
  turn: RequestTokens // every request since your last message, added up
  turnRequests: number
  session: RequestTokens // every request in this conversation, added up
  sessionRequests: number
  // The latest compaction, when it came after the latest request: the cache
  // for the conversation part is gone.
  compacted?: { trigger: 'manual' | 'auto'; pre: number; post?: number; at: number }
  compacting?: boolean // a compaction is running now
}

// ---- Context window ----

// Models whose standard window is 1M (from Claude Code's model table);
// "[1m]" variants are 1M too. Anything else: 200k.
const NATIVE_1M = /(fable|mythos)|opus-(4-[7-9]|5)|sonnet-5/

export function contextWindowFor(model: string): number {
  if (/\[1m\]/i.test(model) || NATIVE_1M.test(model)) return 1_000_000
  return 200_000
}

// A "[1m]" opt-in on a model whose own window is 200k (Sonnet 4.x, Opus 4.6 and older): those long-context
// variants bill a request over 200k input at about twice the input price, so going past 200k costs more per
// step. The native-1M models above bill one flat price at any length.
export const longContextPremium = (model: string): boolean => /\[1m\]/i.test(model) && !NATIVE_1M.test(model)

export const contextTokens = (r: RequestTokens) => r.input + r.cacheWrite + r.cacheRead + r.output

// ---- The cache ----

// cache reads / everything sent (input + cache writes + cache reads).
export function hitRatio(r: RequestTokens): number | null {
  const sent = r.input + r.cacheWrite + r.cacheRead
  return sent > 0 ? r.cacheRead / sent : null
}

export interface CacheState {
  state: 'hot' | 'cold' | 'none'
  left: number // ms until it goes cold (0 when cold)
  expiresAt: number
  reset?: boolean // cold because the conversation was compacted
}

export function cacheState(info: Pick<ContextInfo, 'lastAt' | 'ttl' | 'compacted'>, now = Date.now()): CacheState {
  if (!info.lastAt) return { state: 'none', left: 0, expiresAt: 0 }
  const expiresAt = info.lastAt + info.ttl
  if (info.compacted) return { state: 'cold', left: 0, expiresAt, reset: true }
  const left = expiresAt - now
  return left > 0 ? { state: 'hot', left, expiresAt } : { state: 'cold', left: 0, expiresAt }
}

// What resending the current context costs at API list prices: read from a
// hot cache, or written again into a cold one (at the TTL Claude Code uses).
// The new message and the reply come on top of both.
export function nextMessageCost(info: Pick<ContextInfo, 'model' | 'used' | 'ttl'>): { hot: number; cold: number } {
  const tokens = info.used
  const oneHour = info.ttl >= HOUR_MS
  const write = (n: number) => ({ ...emptyCounts(), cacheWrite1h: oneHour ? n : 0, cacheWrite5m: oneHour ? 0 : n })
  return {
    hot: costOf(info.model, { ...emptyCounts(), cacheRead: tokens }),
    cold: costOf(info.model, write(tokens))
  }
}

// ---- Showing it ----

export type ContextTone = 'ok' | 'warn' | 'full'

export function contextTone(fraction: number): ContextTone {
  return fraction > 0.85 ? 'full' : fraction >= 0.6 ? 'warn' : 'ok'
}

export function shortTokens(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 2).replace(/\.?0+$/, '')}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e5 ? 0 : 1).replace(/\.0$/, '')}k`
  return String(Math.round(n))
}

export function minutesLeft(ms: number): string {
  if (ms <= 0) return '0m'
  if (ms < 60_000) return `${Math.ceil(ms / 1000)}s`
  return `${Math.ceil(ms / 60_000)}m`
}

// ---- Reading a transcript ----

// Feed it a transcript's lines in order (as often as you like, e.g. as the
// file grows); `read()` gives the numbers so far. The same API message is
// written on several lines while it streams, so requests are de-duplicated
// by message id, keeping the largest count of each kind.
//   main: the conversation's own file (lines from old-style inline workers,
//         marked isSidechain, are skipped). Workers' own files are all
//         sidechain, so pass false for those.
export class ContextScanner {
  private requests = new Map<string, RequestTokens>()
  private turnIds = new Set<string>()
  private lastId = ''
  private lastAt = 0
  private prevTime = 0
  private model = ''
  private ttl = FIVE_MIN_MS
  private compacted: ContextInfo['compacted']

  private readonly main: boolean

  constructor(main = true) {
    this.main = main
  }

  feed(line: string): void {
    if (!line) return
    const time = lineTime(line)
    try {
      if (line.includes('"usage"') && line.includes('"assistant"')) this.assistant(line, time)
      else if (line.includes('"compact_boundary"')) this.boundary(line, time)
      else if (line.includes('"type":"user"') && !line.includes('"tool_use_id"')) this.user(line)
    } catch {
      // A line cut short or not JSON: skip it.
    } finally {
      if (time) this.prevTime = time
    }
  }

  private assistant(line: string, time: number): void {
    const u = lineUsage(line)
    if (!u || (this.main && u.sidechain)) return
    const r: RequestTokens = {
      input: u.input,
      cacheWrite: u.cacheWrite5m + u.cacheWrite1h,
      cacheWrite1h: u.cacheWrite1h,
      cacheRead: u.cacheRead,
      output: u.output
    }
    const before = this.requests.get(u.id)
    if (before) {
      for (const k of Object.keys(r) as (keyof RequestTokens)[]) before[k] = Math.max(before[k], r[k])
    } else {
      this.requests.set(u.id, r)
      this.turnIds.add(u.id)
      this.lastId = u.id
      // A request goes out just after the line before its reply (your
      // message, a tool result); the reply's own time is when it finished.
      const at = u.time || time
      this.lastAt = this.prevTime && this.prevTime <= at ? this.prevTime : at
      this.compacted = undefined
    }
    this.model = u.model
    if (u.cacheWrite1h > 0) this.ttl = HOUR_MS
    else if (u.cacheWrite5m > 0) this.ttl = FIVE_MIN_MS
  }

  private boundary(line: string, time: number): void {
    const o = JSON.parse(line)
    if (o?.type !== 'system' || o.subtype !== 'compact_boundary') return
    const m = o.compactMetadata ?? o.compact_metadata ?? {}
    const n = (v: unknown) => (typeof v === 'number' && v >= 0 ? v : undefined)
    this.compacted = {
      trigger: m.trigger === 'auto' ? 'auto' : 'manual',
      pre: n(m.preTokens ?? m.pre_tokens) ?? 0,
      post: n(m.postTokens ?? m.post_tokens),
      at: time || Date.now()
    }
  }

  // Your own message starts a new turn (tool results, reminders, command
  // output and compaction summaries don't).
  private user(line: string): void {
    const o = JSON.parse(line)
    if (o?.type !== 'user' || o.isMeta || o.isCompactSummary || (this.main && o.isSidechain)) return
    const content = o.message?.content
    const human = (t: unknown) => typeof t === 'string' && !!t.trim() && !t.trimStart().startsWith('<')
    const typed = typeof content === 'string' ? human(content) : Array.isArray(content) && content.some((b: any) => b?.type === 'image' || (b?.type === 'text' && human(b.text)))
    if (typed) this.turnIds.clear()
  }

  read(): Omit<ContextInfo, 'window' | 'windowFrom'> {
    const sum = (ids: Iterable<string>) => {
      let total = emptyRequest()
      for (const id of ids) {
        const r = this.requests.get(id)
        if (r) total = addRequest(total, r)
      }
      return total
    }
    const last = this.requests.get(this.lastId) ?? emptyRequest()
    const used = this.compacted?.post ?? contextTokens(last)
    return {
      model: this.model,
      used,
      last: { ...last },
      lastAt: this.lastAt,
      ttl: this.ttl,
      turn: sum(this.turnIds),
      turnRequests: this.turnIds.size,
      session: sum(this.requests.keys()),
      sessionRequests: this.requests.size,
      ...(this.compacted && { compacted: { ...this.compacted } })
    }
  }
}

// A line's own time. It's written after the message, so the last
// "timestamp" on the line is the line's.
function lineTime(line: string): number {
  const at = line.lastIndexOf('"timestamp":"')
  if (at < 0) return 0
  const start = at + 13
  return Date.parse(line.slice(start, line.indexOf('"', start))) || 0
}

// Paying for a chat's saved context (the prompt cache) only when it's worth it.
// Pure helpers, no Electron; the main process (src/main/keepWarm*.ts) and the
// UI (ContextMeter.tsx, ConversationMenu.tsx) share them.
//
//   - The cold-send note: when a chat's cache has expired and the next message
//     will re-read the whole conversation at the full write price, say so once,
//     in plain words, before you send. It never blocks the send.
//   - Keep-warm pings (off by default, per project): a tiny hidden copy of the
//     conversation sent a little before the cache would expire, so it reads the
//     cache (cheap) and refreshes it, instead of the next real message paying
//     to write it all again.
//
// The design follows cache-tax by Karan Bansal (https://github.com/karanb192/cache-tax,
// MIT, Copyright 2026 Karan Bansal): never ping a cold cache, a ping must read
// from the cache and write under 10% of what it read or pinging stops, at most
// three hours after real activity, and the cold-send guard from about 50k tokens.
// Ideas only; the code here is Evani.App's own.

import { HOUR_MS, cacheState, nextMessageCost, type ContextInfo } from './context'
import { costOf } from './usageCost'
import type { Billing } from './cacheAware'

// ---- The cold-send note ----

// Below this much context a cold re-read costs about what an ordinary turn does
// anyway (cache-tax uses the same floor).
export const COLD_NOTE_MIN_TOKENS = 50_000
// ...and below this extra cost (cold re-read minus warm read, at API list prices)
// it isn't worth a word: it keeps cheap models (Haiku) and small chats quiet. At
// 50k tokens a 1-hour re-write costs $0.40 on Opus 5.5 and $0.20 on Sonnet 5.5.
export const COLD_NOTE_MIN_EXTRA_USD = 0.1

type CacheInfo = Pick<ContextInfo, 'model' | 'used' | 'ttl' | 'lastAt' | 'compacted'>

// Which cold period this is: it starts when the cache expires after the last
// request and ends with the next request (which writes the cache again).
export function coldPeriodKey(info: Pick<ContextInfo, 'lastAt' | 'ttl'>): string {
  return `${info.lastAt}+${info.ttl}`
}

export interface ColdNote {
  key: string // the cold period (coldPeriodKey)
  tokens: number // what the next message re-reads
  cold: number // US dollars at API list prices, writing it all again
  hot: number // ...and what it would have cost read from a warm cache
}

// The note to show before sending, or null. `seen`: the cold period you were
// already told about (a note shows once per cold period, not on every message).
// Not after a compaction: you chose that, and its dialog already said what it costs.
export function coldSendNote(info: CacheInfo | null, now: number, seen?: string): ColdNote | null {
  if (!info) return null
  const cache = cacheState(info, now)
  if (cache.state !== 'cold' || cache.reset) return null
  if (info.used < COLD_NOTE_MIN_TOKENS) return null
  const cost = nextMessageCost(info)
  if (cost.cold - cost.hot < COLD_NOTE_MIN_EXTRA_USD) return null
  const key = coldPeriodKey(info)
  if (seen === key) return null
  return { key, tokens: info.used, cold: cost.cold, hot: cost.hot }
}

// ---- Money or plan usage, in plain words ----

const dollars = (d: number) => (d < 0.01 ? 'under $0.01' : d < 10 ? `$${d.toFixed(2)}` : `$${Math.round(d)}`)
const share = (p: number) => (p < 0.01 ? 'under 0.01%' : p < 10 ? `${p.toFixed(2)}%` : `${Math.round(p)}%`)

// Which unit the notice names its cost in (Settings > Replies > "Show costs as"; owner's request relayed from a user, 2026-11-25:
// "I would rather this show how much of usage percentage for the week would be used up rather than API cost"):
//   api  - dollars at API list prices.
//   week - on a plan, an estimated share of this week's allowance (dollars anywhere else).
export type CostUnit = 'api' | 'week'
// THE DEFAULT: the owner chose 'week' on his card, 2026-11-26 ("Share of this week's plan"). Someone with a saved choice keeps it; an account
// with no plan (an API key) still reads dollars, because noticeRate gets no plan rate there.
export const DEFAULT_COST_UNIT: CostUnit = 'week'
export function costUnitOf(settings: { costUnit?: string } | null | undefined): CostUnit {
  const v = settings?.costUnit
  return v === 'api' || v === 'week' ? v : DEFAULT_COST_UNIT
}
export const COST_UNIT_OPTIONS: { value: CostUnit; label: string; description: string }[] = [
  { value: 'api', label: 'API price', description: 'Costs show as dollars at API list prices.' },
  { value: 'week', label: 'Share of this week’s plan usage', description: 'On a plan, costs show as an estimated share of this week’s usage allowance (dollars at API prices if no plan is known).' }
]

// "about $1.44" when billed per use; on a plan whose usage has been measured (perDollar: % of the 5-hour limit, or with
// window 'week' of the week's limit, per $1 of API-price usage, agentUsage.ts) "about 2.10% of your 5-hour plan usage" /
// "about 0.40% of this week’s plan allowance (estimate)"; otherwise dollars at API prices. `rough`: the rate is a typical
// one, not yet measured on this account (shrink.ts FALLBACK_PER_DOLLAR), and the words say so.
export type PlanWindow = 'session' | 'week'
export function costWords(usd: number, billing: Billing, perDollar?: number | null, window: PlanWindow = 'session', rough = false): string {
  if (billing === 'subscription' && perDollar && perDollar > 0) {
    if (window === 'week') {
      const s = share(usd * perDollar)
      return `${s.startsWith('under') ? '' : `${rough ? 'roughly' : 'about'} `}${s} of this week’s plan allowance (${rough ? 'rough ' : ''}estimate)`
    }
    return `about ${share(usd * perDollar)} of your 5-hour plan usage`
  }
  if (billing === 'metered') return `about ${dollars(usd)}`
  return `about ${dollars(usd)} at API prices`
}

// Short form for readouts: "$0.04" or "0.05% of plan".
export function costShort(usd: number, billing: Billing, perDollar?: number | null): string {
  if (billing === 'subscription' && perDollar && perDollar > 0) return `${share(usd * perDollar)} of plan`
  return dollars(usd).replace('under ', '<')
}

const tokensWords = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} million` : `${Math.round(n / 1000)}k`)

export function coldNoteText(note: ColdNote, billing: Billing, perDollar?: number | null, window: PlanWindow = 'session', rough = false): string {
  return (
    `This chat’s saved context has expired, so your next message re-reads the whole conversation (${tokensWords(note.tokens)} tokens) ` +
    `and costs ${costWords(note.cold, billing, perDollar, window, rough)}, instead of ${costWords(note.hot, billing, perDollar, window, rough)} while it was saved.`
  )
}

// What the notice names its cost in, from the setting and what the chat's status knows (ContextMeter's ColdSendNote).
export function noticeRate(unit: CostUnit, warmth: Pick<KeepWarmStatus, 'perDollar' | 'perDollarWeek' | 'weekRough'> | null): { perDollar: number | null; window: PlanWindow; rough: boolean } {
  if (unit === 'week') return { perDollar: warmth?.perDollarWeek ?? null, window: 'week', rough: !!warmth?.weekRough }
  return { perDollar: null, window: 'session', rough: false }
}

export const COLD_COMPACT_NOTE = 'You’ve been away a while. Your next message will first compact the chat (sum up the earlier conversation), then be sent.'

// The note's words: where the chat can be shortened first (coldCompact.ts) the next message does that and names no
// price (shortening still reads the whole conversation once, so no saving is claimed); otherwise today's note.
export function coldNoteWords(note: ColdNote, shortensFirst: boolean, billing: Billing, perDollar?: number | null, window: PlanWindow = 'session', rough = false): string {
  return shortensFirst ? COLD_COMPACT_NOTE : coldNoteText(note, billing, perDollar, window, rough)
}

export const START_FRESH_HINT =
  'Start fresh with a summary: a short handoff note is written once (it re-reads the conversation one time), then every later message is much cheaper.'

// ---- Keep-warm pings ----

// The ping's question. One word back keeps the answer cheap.
export const PING_PROMPT = 'Reply with the single word: warm'
// Ping this long before the cache would expire (a 1-hour cache: at 55 minutes),
// leaving room for the ping to start and for a timer that fires a little late.
export const PING_LEAD_MS = 5 * 60_000
// Closer to expiry than this (e.g. the computer slept through the ping time):
// don't ping, the cache may already be gone and a ping would pay to write it.
export const PING_SAFETY_MS = 90_000
// Pings stop this long after your last real activity in the chat.
export const KEEP_WARM_WINDOW_MS = 3 * HOUR_MS
// A ping that wrote this share of what it read (or more) didn't reuse the cache.
export const MAX_WRITE_SHARE = 0.1

export interface PingUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite5m: number
  cacheWrite1h: number
}

export type PingVerdict = { ok: true } | { ok: false; why: 'no-read' | 'wrote' }

// A good ping read from the cache and wrote under 10% of what it read.
export function pingVerdict(u: PingUsage): PingVerdict {
  const write = u.cacheWrite5m + u.cacheWrite1h
  if (!(u.cacheRead > 0)) return { ok: false, why: 'no-read' }
  if (write >= MAX_WRITE_SHARE * u.cacheRead) return { ok: false, why: 'wrote' }
  return { ok: true }
}

// What a ping cost, in US dollars at API list prices.
export function pingCost(model: string, u: PingUsage): number {
  return costOf(model, u)
}

// How many pings cost the same as writing `tokens` again into a 1-hour cache
// (the break-even: below it, keeping warm through one break pays off).
export function pingsPerColdWrite(model: string, tokens: number): number {
  const ping = costOf(model, { input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: tokens })
  const cold = costOf(model, { input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: tokens, cacheRead: 0 })
  return ping > 0 ? Math.floor(cold / ping) : 0
}

// When to ping next: a little before the cache expires, or null once that's past
// the keep-warm window (three hours after your last real activity).
export function nextPingAt(o: { warmAt: number; ttl: number; lastRealAt: number }): number | null {
  const at = o.warmAt + o.ttl - PING_LEAD_MS
  return at > o.lastRealAt + KEEP_WARM_WINDOW_MS ? null : at
}

// Keep-warm is offered only on a 1-hour cache: a 5-minute one would need a ping
// every few minutes, which costs more than it saves.
export type KeepWarmOffer = 'ok' | 'short' | 'unknown'
export function keepWarmOffer(info: Pick<ContextInfo, 'ttl' | 'lastAt'> | null): KeepWarmOffer {
  if (!info || !info.lastAt) return 'unknown'
  return info.ttl >= HOUR_MS ? 'ok' : 'short'
}

export const SHORT_TTL_TEXT =
  'This chat’s saved context only lasts 5 minutes, so keeping it warm would mean a ping every few minutes, which costs more than it saves.'

// ---- Status, for the UI ----

export type KeepWarmState =
  | 'off' // the setting is off
  | 'waiting' // on, waiting for a real reply to write the cache
  | 'armed' // a ping is due at nextPingAt
  | 'pinging'
  | 'done' // three hours since your last activity: no more pings until you're back
  | 'stopped' // stopped by itself; `why` says why

export interface LastPing {
  at: number
  usd: number
  read: number
  write: number
  ok: boolean
}

export interface KeepWarmStatus {
  enabled: boolean
  billing: Billing
  perDollar: number | null // % of the 5-hour plan limit per $1 (subscriptions, once measured)
  perDollarWeek?: number | null // % of the week's plan limit per $1 (subscriptions): measured, else a typical rate (weekRough)
  weekRough?: boolean // perDollarWeek is a typical rate, not yet measured on this account
  offer: KeepWarmOffer
  state: KeepWarmState
  why?: string // plain words, when stopped or waiting for a reason
  nextPingAt?: number
  until?: number // no pings after this (the 3-hour window)
  pings: number // this chat's pings since it was armed
  lastPing?: LastPing
  today: { pings: number; usd: number } // every chat, since local midnight
}

// Today's running total (every chat), restarting at local midnight.
export interface PingDay {
  day: string // YYYY-MM-DD, local
  pings: number
  usd: number
}

export function localDay(now: number): string {
  const d = new Date(now)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export function addPing(total: PingDay | null, now: number, usd: number): PingDay {
  const day = localDay(now)
  const base = total && total.day === day ? total : { day, pings: 0, usd: 0 }
  return { day, pings: base.pings + 1, usd: base.usd + usd }
}

export function todayOf(total: PingDay | null, now: number): { pings: number; usd: number } {
  return total && total.day === localDay(now) ? { pings: total.pings, usd: total.usd } : { pings: 0, usd: 0 }
}

const inMinutes = (ms: number) => (ms <= 60_000 ? 'under a minute' : `${Math.ceil(ms / 60_000)} min`)

// One plain line for the context menu and the chat menu.
export function keepWarmLine(s: KeepWarmStatus, now: number): string {
  if (!s.enabled) return 'Keep warm: off'
  if (s.offer === 'short') return 'Keep warm: not available on a 5-minute cache'
  const cost = (usd: number) => costShort(usd, s.billing, s.perDollar)
  const last = s.lastPing ? ` · last ping ${cost(s.lastPing.usd)}` : ''
  const today = s.today.pings ? ` · today ${s.today.pings} ping${s.today.pings === 1 ? '' : 's'}, ${cost(s.today.usd)}` : ''
  switch (s.state) {
    case 'armed':
      return `Keep warm: next ping in ${inMinutes((s.nextPingAt ?? now) - now)}${last}${today}`
    case 'pinging':
      return `Keep warm: pinging now${last}${today}`
    case 'done':
      return `Keep warm: paused, 3 hours since you were last here${today}`
    case 'stopped':
      return `Keep warm: stopped${s.why ? ` (${s.why})` : ''}${today}`
    default:
      return `Keep warm: waits for the next reply${s.why ? ` (${s.why})` : ''}${today}`
  }
}

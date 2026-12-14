// Claude reports percent USED (endpoint: 0-100; response headers: 0-1).
// Eligibility uses measured windows, never the meter's estimates after a reset.
import type { UsageLimit } from './types'

export const CLAUDE_USAGE_FRESH_MS = 20 * 60_000
// Far from the move line (week under CLAUDE_FAR_FROM_LINE % used) a reading may be older before it counts as unknown;
// near the line the strict window above stays.
export const CLAUDE_USAGE_FRESH_FAR_MS = 60 * 60_000
export const CLAUDE_FAR_FROM_LINE = 60
export interface ClaudeUsageSnapshot { limits: UsageLimit[]; at?: number; stale?: boolean }
export interface ClaudeCapacity { state: 'available' | 'unknown' | 'unavailable'; reason?: string; left?: number }

const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
// A model's own limit: "Week · Fable" (its weekly share) or "Session · Fable" (its own 5-hour window, if Claude
// reports one). The account's own windows are exactly "Week" and "Session" (or "Week (all models)").
export function claudeLimitModel(l: Pick<UsageLimit, 'label'> & { model?: string }): string | undefined {
  return l.model || (/^(Week|Session)\s/.test(l.label) && !/^Week\s*\(all models\)$/i.test(l.label) ? l.label.replace(/^(Week|Session)\s*[·:]?\s*\(?/, '').replace(/\)$/, '') : undefined)
}
// A model name in plain words: "Opus" for "claude-opus-5-5"; a display name ("Fable") as it is.
const modelWords = (m: string) => {
  const family = /^claude-([a-z]+)/i.exec(m)?.[1]
  return family ? family[0].toUpperCase() + family.slice(1) : m
}
const labelModel = (label: string) => /^(?:Week|Session)\s*[·:]\s*(.+)$/.exec(label)?.[1]?.replace(/^\(|\)$/g, '')
// Plain words for which limit it is, before "limit" or "usage": "weekly", "session", "Fable weekly",
// "Fable 5-hour". The owner reads these on cards and in the chat, so they name the model and the window.
export function claudeLimitWords(l: Pick<UsageLimit, 'label'> & { model?: string }): string {
  if (l.label === 'Week' || /^Week\s*\(all models\)$/i.test(l.label)) return 'weekly'
  if (l.label === 'Session') return 'session'
  const model = labelModel(l.label) ?? (l.model ? modelWords(l.model) : undefined)
  if (l.label.startsWith('Session')) return `${model ?? 'model'} 5-hour`
  if (l.label.startsWith('Week')) return `${model ?? 'model'} weekly`
  return l.label
}
// Claude's refusal and header names for a model's own weekly share (Claude Code calls
// seven_day_overage_included the "Fable limit"). A refusal for one of these stops only that model on the
// account; every other model there still starts (main/usage.ts noteRateLimitEvent).
const MODEL_WINDOWS: Record<string, string> = { seven_day_overage_included: 'Fable', seven_day_opus: 'opus', seven_day_sonnet: 'sonnet' }
export const claudeModelWindow = (rateLimitType: unknown): string | undefined => typeof rateLimitType === 'string' && Object.hasOwn(MODEL_WINDOWS, rateLimitType) ? MODEL_WINDOWS[rateLimitType] : undefined
// Was this refusal (a rate-limit event's info) for one model's own limit, not the whole account's?
export const claudeModelRefusal = (info: unknown): boolean => claudeModelWindow((info as { rateLimitType?: unknown } | null | undefined)?.rateLimitType) !== undefined
export function claudeLimitApplies(l: UsageLimit, model?: string): boolean {
  const scope = claudeLimitModel(l)
  if (!scope) return true
  if (!model) return false // account totals never absorb a model-only allowance
  const family = (s: string) => /opus|sonnet|haiku/i.exec(s)?.[0].toLowerCase()
  // Reported ids/versions are exact scopes; bare family names cover the family.
  if (/^(opus|sonnet|haiku)$/i.test(scope)) return family(model) === scope.toLowerCase()
  return key(model).includes(key(scope)) || key(scope).includes(key(model))
}

// The one usage source for starting work: the same reading the Usage panel shows (main/usage.ts
// usageView), as it is. Only a login problem ('auth', 'expired', 'signed-out') makes it untrustworthy;
// "too many requests" or a dropped connection is about the usage endpoint, not the account, so fresh
// numbers from running work (response headers) still count. Age is judged by claudeCapacity.
// usage.ts passes 'auth' and 'expired' only once confirmed (refused twice, or Claude Code's own renewal
// refused): a login merely past its expiry on disk, or refused once, is not a lost sign-in.
export function claudeEligibilitySnapshot(reading: { limits: UsageLimit[]; at: number } | null | undefined, failure?: string): ClaudeUsageSnapshot {
  return { limits: reading?.limits ?? [], at: reading?.at, stale: failure === 'auth' || failure === 'expired' || failure === 'signed-out' }
}

// The start check asks Anthropic for new numbers only when its reading is getting too old to use
// (main/usage.ts placementUsage), never on every job start: a forced read per start, for every account,
// is what draws "too many requests" (with an hour's wait). The regular poll and running work's response
// headers keep a reading fresh; this re-read only covers the gap before CLAUDE_USAGE_FRESH_MS runs out.
export const CLAUDE_PLACEMENT_REREAD_MS = 15 * 60_000
export function claudeNeedsReread(u: ClaudeUsageSnapshot | undefined, now: number): boolean {
  if (!u || u.at === undefined || !Number.isFinite(u.at)) return true
  // The 5-hour session is optional (Claude can report none): it never forces a re-read, present or not.
  const account = u.limits.filter((l) => !claudeLimitModel(l) && !isSession(l))
  if (!account.some((l) => l.label.startsWith('Week'))) return true
  if (account.some((l) => {
    const at = l.checkedAt ?? u.at!
    return !(now - at < CLAUDE_PLACEMENT_REREAD_MS) || (!!l.resetsAt && Date.parse(l.resetsAt) <= now)
  })) return true
  // A model's own limit that is used up (Fable's weekly share, or the 100% a refusal left) is re-read sooner, and
  // once its window has ended, so a reset or a usage top-up lets that model start again (2026-11-10).
  return u.limits.some((l) => !!claudeLimitModel(l) && Number.isFinite(l.percent) && l.percent >= 100
    && (!(now - (l.checkedAt ?? u.at!) < CLAUDE_USED_UP_REREAD_MS) || (!!l.resetsAt && Date.parse(l.resetsAt) <= now)))
}
export const CLAUDE_USED_UP_REREAD_MS = 5 * 60_000

// Does a reading taken after an account-wide refusal show the account's own limits with room (its week, and
// any account-wide limit besides the old 5-hour session, all under 100%)? Then the refusal mark is lifted
// (main/tess.ts): a reset or added usage wins over the stale mark. A model's own limits don't decide this.
export function claudeRefusalLiftedBy(limits: readonly UsageLimit[] | null | undefined): boolean {
  const own = claudeDecisionLimits(limits).filter((l) => !claudeLimitModel(l))
  return own.some((l) => l.label.startsWith('Week')) && own.every((l) => Number.isFinite(l.percent) && l.percent < 100)
}

// Claude has no 5-hour session limit any more (the owner, 2026-11-06: "it no longer exists"; the usage
// endpoint stopped reporting one on 2026-10-31, main/usage.ts publish). A "Session" figure can still
// arrive (an old reading, a response header) but nothing decides on it: not placement, moves, the usage
// pause, worker routing or the reset offer. Only the week (and a model's week) counts, and a request
// Claude really refuses (`limited`, a refusal on record) whatever window it names.
const isSession = (l: Pick<UsageLimit, 'label'>) => l.label === 'Session'
export const isClaudeSessionWindow = (l: Pick<UsageLimit, 'label'> & { model?: string }): boolean => isSession(l) && !l.model
// The limits a decision about a Claude account may use: every one but the old 5-hour session.
export function claudeDecisionLimits<T extends Pick<UsageLimit, 'label'> & { model?: string }>(limits: readonly T[] | null | undefined): T[] {
  return (limits ?? []).filter((l) => !isClaudeSessionWindow(l))
}
// A model's own 5-hour window ("Session · Fable", if Claude reports one) counts for that model until it resets.
export function claudeLimitsAt(limits: UsageLimit[], now: number): UsageLimit[] {
  return limits.filter((l) => !isSession(l) && !(l.label.startsWith('Session') && !!l.resetsAt && Date.parse(l.resetsAt) <= now))
}

// Has this limit been read since `since`? A session that is no longer being re-measured never is, and
// must not keep a refusal open for ever.
export function claudeReadSince(l: UsageLimit, u: ClaudeUsageSnapshot | undefined, since: number, now: number): boolean {
  const at = l.checkedAt ?? u?.at ?? 0
  return at > since || (isSession(l) && !(now - at < CLAUDE_USAGE_FRESH_MS))
}

export function claudeCapacity(u: ClaudeUsageSnapshot | undefined, model: string | undefined, now: number): ClaudeCapacity {
  const applicable = (u?.limits ?? []).filter((l) => claudeLimitApplies(l, model))
  const limits = claudeLimitsAt(applicable, now)
  const exhausted = limits.find((l) => Number.isFinite(l.percent) && l.percent >= 100)
  if (exhausted) return { state: 'unavailable', left: 0, reason: `${claudeLimitWords(exhausted)} limit is used up` }
  const weeks = limits
  const weekMax = weeks.length && weeks.every((l) => Number.isFinite(l.percent) && l.percent >= 0) ? Math.max(...weeks.map((l) => l.percent)) : NaN
  const window = weekMax < CLAUDE_FAR_FROM_LINE ? CLAUDE_USAGE_FRESH_FAR_MS : CLAUDE_USAGE_FRESH_MS
  const fresh = (at?: number) => at !== undefined && Number.isFinite(at) && at > 0 && at <= now && now - at < window
  if (!u || u.stale || !fresh(u.at) || !weeks.some((l) => l.label.startsWith('Week')) || weeks.some((l) =>
    !Number.isFinite(l.percent) || l.percent < 0 || l.estimated || !fresh(l.checkedAt ?? u.at) || (!!l.resetsAt && (!Number.isFinite(Date.parse(l.resetsAt)) || Date.parse(l.resetsAt) <= now))))
    return { state: 'unknown', reason: 'usage needs a fresh reading of all applicable limits' }
  return { state: 'available', left: Math.max(0, 100 - Math.max(...limits.map((l) => l.percent))) }
}

// Usage that can't be re-checked right now ('unknown') still has a last reading. Low weekly use there
// means the account very likely has room, so placement may start new work on it rather than hold
// everything (claudePlacement.ts). Never after a login problem (stale), never from a reading older than
// CLAUDE_LAST_KNOWN_MS or without a week figure (the session never counts); a window that has reset since counts from 0.
export const CLAUDE_LAST_KNOWN_MS = 12 * 3600_000
// Below the 95% move line (BUNDLE_MOVE_AT) so a refused usage check never holds accounts that still have room.
export const CLAUDE_LAST_KNOWN_LOW_WEEK = 85
export interface ClaudeLastKnown { limits: { label: string; percent: number }[]; week: number; at: number }
export function claudeLastKnown(u: ClaudeUsageSnapshot | undefined, model: string | undefined, now: number): ClaudeLastKnown | undefined {
  if (!u || u.stale || u.at === undefined || !Number.isFinite(u.at) || u.at > now || now - u.at >= CLAUDE_LAST_KNOWN_MS) return undefined
  const applicable = claudeLimitsAt(u.limits.filter((l) => claudeLimitApplies(l, model)), now)
  if (!applicable.some((l) => l.label.startsWith('Week'))) return undefined
  if (applicable.some((l) => !Number.isFinite(l.percent) || l.percent < 0)) return undefined
  const limits = applicable.map((l) => {
    const reset = l.resetsAt ? Date.parse(l.resetsAt) : NaN
    return { label: l.label, percent: Number.isFinite(reset) && reset <= now ? 0 : l.percent }
  })
  return { limits, week: Math.max(...limits.filter((l) => l.label.startsWith('Week')).map((l) => l.percent)), at: u.at }
}

export function claudeCapacityText(u: ClaudeUsageSnapshot | undefined, model: string | undefined, now: number, compact = false): string {
  const c = claudeCapacity(u, model, now)
  if (compact && c.state === 'unknown') return 'usage needs a fresh reading'
  return c.state === 'available' ? `${Math.floor(c.left!)}% left` : c.reason!
}

// A partial header update must not renew an untouched model/week reading.
export function mergeClaudeLimits(previous: UsageLimit[], next: UsageLimit[], at: number): UsageLimit[] {
  const stamped = next.map((l) => ({ ...l, checkedAt: at }))
  const identity = (l: UsageLimit) => `${l.label.startsWith('Session') ? 'session' : 'week'}:${key(claudeLimitModel(l) ?? 'account').replace(/^claude/, '')}`
  return [...stamped, ...previous.filter((old) => !next.some((l) => identity(l) === identity(old)))]
}

export function parseClaudeUsage(data: any): UsageLimit[] {
  const percent = (v: unknown): number => (typeof v === 'number' || typeof v === 'string' && v.trim() !== '') && Number.isFinite(Number(v)) ? Math.max(0, Math.min(100, Number(v))) : NaN
  const limit = (label: string, w: any, model?: string): UsageLimit => ({ label, percent: percent(w.percent ?? w.utilization), resetsAt: w.resets_at, ...(model ? { model } : {}) })
  if (Array.isArray(data?.limits)) {
    // Each row says its window: group 'session' (5 hours) or 'weekly' (kinds 'session', 'weekly_all', 'weekly_scoped').
    // A model's row (scope.model) is that model's own limit: "Week · Fable", or "Session · Fable" for a 5-hour one.
    // 2026-11-10: every model row was called a week whatever its group.
    const rows: UsageLimit[] = data.limits.filter((l: any) => l && typeof l === 'object').map((l: any) => {
      const model = l.scope?.model?.id || l.scope?.model?.display_name
      const session = l.group === 'session' || (!l.group && /session|five_hour/i.test(String(l.kind ?? '')))
      return limit(model ? `${session ? 'Session' : 'Week'} · ${l.scope.model.display_name || model}` : session ? 'Session' : 'Week', l, model)
    })
    // The account's own 5-hour window may come only in the top-level field.
    if (data.five_hour && !rows.some((l) => l.label === 'Session')) rows.push(limit('Session', data.five_hour))
    return rows
  }
  const out: UsageLimit[] = []
  if (data?.five_hour) out.push(limit('Session', data.five_hour))
  if (data?.seven_day) out.push(limit('Week', data.seven_day))
  for (const family of ['opus', 'sonnet', 'haiku']) if (data?.[`seven_day_${family}`]) out.push(limit(`Week · ${family[0].toUpperCase() + family.slice(1)}`, data[`seven_day_${family}`], family))
  return out
}

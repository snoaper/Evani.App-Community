// The out-of-usage card for a free usage reset: when an account runs out (its
// week at 98% or more, or a request Claude refused for a used-up limit) and it has a free reset that would help, one plain needs-you card:
// "Account 2 has a free full reset (use by 22 Oct). Use it on claude.ai?" with
// "Use reset on <email> →" (recommended) and Not now.
//
// Evani.App never uses a reset itself. Nothing here can: the card only opens the
// usage page on claude.ai, in a window signed in as that account
// (usageResetOffer.ts), where you use it yourself. The
// usage pause and moving work to another account carry on exactly as before;
// this card is extra and changes neither.
//
// The card settles by itself when the limit that ran out has reset (a reading
// below 98%, which is also what you see after using the reset), or when the
// account no longer has a reset that helps. Raised once per account, reset
// offer, limit and limit window: "Not now" isn't asked again in that window,
// after a restart either, and a reset time that drifts a little (or a refused
// request that names none) keeps the card it already has (ORCH-32).
//
// Only where the owner is working (ORCH-32: the 10 Nov 2026 card in an idle
// project nobody had asked anything of): the project on screen, on that account,
// whose work can't move to another account with room. Never the first project
// on the account, never one nobody is in, and never an out-of-date reset.
//
// Pure: no Electron, everything passed in (tests/usageResetOffer.test.mjs).

import type { UsageLimit } from '../shared/types'
import type { RaiseInput } from './askUserCore'
import { overThreshold } from '../shared/usagePause'
import { claudeDecisionLimits } from '../shared/claudeUsage'
import { isVisibleText } from '../shared/cardContract'
import { offerFor, resetCardText, type ResetKind, type ResetOffer, type ResetStatus, type UsedUp } from '../shared/usageReset'

export const USED_UP_PERCENT = 98
export const RESET_AGENT = 'usage-reset'
export const RESET_THREAD = 'Usage reset'

// What ran out, and when that limit resets by itself (ms).
export interface UsedUpNow {
  usedUp: UsedUp
  resetsAt: number
  guessed?: true // a refused request that named no reset time: resetsAt is only a guess (now + 1 hour)
}

const HOUR = 3600_000
const LABEL: Record<UsedUp, string> = { session: 'Session', week: 'Week' }

// The limit used up in a reading (the week first: it lasts longer), or null.
export function usedUpIn(limits: readonly UsageLimit[], now: number): UsedUpNow | null {
  const over = overThreshold([...limits], USED_UP_PERCENT, now)[0]
  return over ? { usedUp: over.limit, resetsAt: over.resetsAt } : null
}

// The limits a reading shows below 98% (a reading may cover only some limits).
export function belowIn(limits: readonly UsageLimit[]): UsedUp[] {
  return (['session', 'week'] as const).filter((u) => {
    const l = limits.find((x) => x.label === LABEL[u])
    const p = Number(l?.percent)
    return !!l && Number.isFinite(p) && p < USED_UP_PERCENT
  })
}

// A request refused for a used-up limit (the SDK's rate limit info): the
// 5-hour session, else the week (or a weekly per-model limit).
export function usedUpFromEvent(info: unknown, now: number): UsedUpNow {
  const i = (info ?? {}) as Record<string, any>
  const type = typeof i.rateLimitType === 'string' ? i.rateLimitType : ''
  const windows = i.unifiedWindows ?? {}
  const usedUp: UsedUp =
    type === 'five_hour' ? 'session' : type.startsWith('seven_day') ? 'week' : Number(windows.seven_day?.utilization) >= USED_UP_PERCENT / 100 ? 'week' : 'session'
  const seconds = typeof i.resetsAt === 'number' ? i.resetsAt : windows[usedUp === 'session' ? 'five_hour' : 'seven_day']?.resetsAt
  const at = typeof seconds === 'number' ? seconds * 1000 : NaN
  return Number.isFinite(at) && at > now ? { usedUp, resetsAt: at } : { usedUp, resetsAt: now + HOUR, guessed: true }
}

// The project whose chat may show the card, or null: no card now (ORCH-32). Only the project on screen (the owner is
// there), only when it is on that account, and only when its work can't simply move to another account in the bundle
// with room (it is pinned, or no account has room). Never another project on the account: that was an idle one.
export function resetCardProject(o: { account: string; shown: string | null; projects: readonly { id: string; account: string; pinned?: boolean }[]; roomElsewhere: boolean }): string | null {
  const p = o.projects.find((x) => x.id === o.shown && x.account === o.account)
  return p && (p.pinned || !o.roomElsewhere) ? p.id : null
}

// How far apart two reset times may be and still be the same limit window (readings drift; a week's never moves by days).
const SAME_WINDOW_MS: Record<UsedUp, number> = { week: 12 * HOUR, session: 30 * 60_000 }

// Whether an existing card's key is the card for this account, offer, limit and window. A guessed window (a refused
// request with no reset time) matches any card for that offer and limit whose window hasn't passed.
export function sameResetCard(key: string, account: string, offer: Pick<ResetOffer, 'kind' | 'useBy'>, w: UsedUpNow, now: number): boolean {
  const prefix = resetKeyPrefix(account)
  if (!key.startsWith(prefix)) return false
  const [kind, useBy, usedUp, win] = key.slice(prefix.length).split(':')
  if (kind !== offer.kind || useBy !== (offer.useBy ? offer.useBy.slice(0, 10) : 'open') || usedUp !== w.usedUp) return false
  const at = Number(win) * 600_000
  if (!Number.isFinite(at)) return false
  return w.guessed ? at > now : Math.abs(at - w.resetsAt) < SAME_WINDOW_MS[w.usedUp]
}

export const resetKeyPrefix = (account: string) => `reset:${account}:`

// The account a card's key is about (reset:<account>:...), or null.
export function accountOfResetKey(key: string | undefined): string | null {
  const m = /^reset:([^:]+):/.exec(String(key ?? ''))
  return m ? m[1] : null
}

// reset:<account>:<kind>:<use by>:<limit>:<limit window>
export function resetKey(account: string, offer: Pick<ResetOffer, 'kind' | 'useBy'>, w: UsedUpNow): string {
  return `${resetKeyPrefix(account)}${offer.kind}:${offer.useBy ? offer.useBy.slice(0, 10) : 'open'}:${w.usedUp}:${Math.round(w.resetsAt / 600_000)}`
}

// The limit a card's key is about.
export function usedUpOfKey(key: string | undefined): UsedUp | null {
  const part = String(key ?? '').split(':')[4]
  return part === 'session' || part === 'week' ? part : null
}

export function resetItem(o: { key: string; projectId: string; accountLabel: string; email?: string; offer: ResetOffer; usedUp: UsedUp; now?: number }): RaiseInput {
  // The button names the account's email only when it reads as plain words (cardContract.ts);
  // otherwise its name, and the email goes under Details.
  const email = o.email && isVisibleText(o.email) ? o.email : undefined
  const t = resetCardText(o.accountLabel, o.offer, o.usedUp, email, o.now)
  return {
    source: 'reset',
    key: o.key,
    projectId: o.projectId,
    agentId: RESET_AGENT,
    thread: RESET_THREAD,
    original: { question: t.question, reason: t.reason, impact: t.impact, options: t.options, ...(o.email ? { context: `Account: ${o.email}` } : {}) },
    recommended: t.recommended,
    recommendedWhy: t.recommendedWhy
  }
}

export interface ResetOfferDeps {
  // The account's reset status (usage.ts readResetStatus: a GET, at most every 15 minutes). Null: unknown.
  readStatus(account: string): Promise<ResetStatus | null>
  label(account: string): string
  // The account's email, when known (the card names it on its button).
  email?(account: string): string | undefined
  // The project whose chat shows the card (resetCardProject), or null: no card now.
  projectFor(account: string): string | null
  // The keys of this account's reset cards already raised, in any state (pending, answered "Not now", settled): kept
  // with the needs-you list, so a restart still knows them. Left out: only this run's memory.
  known?(account: string): readonly string[]
  raise(item: RaiseInput): unknown
  // Settle the account's open reset cards whose key `match`es.
  settle(account: string, match: (key: string) => boolean, why: string): void
  now(): number
}

export function createResetOffers(d: ResetOfferDeps) {
  // The card last raised per account, so a slightly different reset time for the same window keeps it.
  const last = new Map<string, { key: string; usedUp: UsedUp }>()
  // Bumped whenever a reading shows a limit below 98% (per account and limit), so a status read
  // still under way when that limit reset doesn't raise a card after it.
  const turn = new Map<string, number>()
  const turnOf = (account: string, usedUp: UsedUp) => turn.get(`${account}|${usedUp}`) ?? 0

  async function check(account: string, w: UsedUpNow, projectId: string | null): Promise<void> {
    const mine = turnOf(account, w.usedUp)
    const status = await d.readStatus(account).catch(() => null)
    if (turnOf(account, w.usedUp) !== mine || !status) return // reset meanwhile, or unknown: leave it as it is
    const now = d.now()
    const offer = offerFor(status, w.usedUp, now)
    if (!offer) {
      last.delete(account)
      d.settle(account, () => true, status.state === 'none' ? 'It has no free reset any more.' : 'Its reset no longer helps with the limit that ran out.')
      return
    }
    // The card this account already has for this offer, limit and window (even one answered "Not now", or from before a
    // restart): the same key, which is never raised twice (askUserCore.ts raise).
    let seen: readonly string[] = []
    try {
      seen = d.known?.(account) ?? []
    } catch {
      seen = []
    }
    const had = [last.get(account)?.key, ...seen].find((k): k is string => !!k && sameResetCard(k, account, offer, w, now))
    // No reset time and no card yet: wait for a reading that names the window, not a card a later reading would replace.
    if (!had && w.guessed) return
    if (!projectId) return
    const key = had ?? resetKey(account, offer, w)
    last.set(account, { key, usedUp: w.usedUp })
    d.settle(account, (k) => k !== key, 'A newer reading replaced it.')
    d.raise(resetItem({ key, projectId, accountLabel: d.label(account), email: d.email?.(account), offer, usedUp: w.usedUp, now }))
  }

  return {
    // Every fresh usage reading, for any account.
    reading(account: string, limits: readonly UsageLimit[]): Promise<void> {
      const now = d.now()
      const below = belowIn(limits)
      if (below.length) {
        for (const u of below) turn.set(`${account}|${u}`, turnOf(account, u) + 1)
        const prev = last.get(account)
        if (prev && below.includes(prev.usedUp)) last.delete(account)
        // Also settles cards from before a restart.
        d.settle(account, (k) => below.includes(usedUpOfKey(k) as UsedUp), 'Its limit has reset.')
      }
      // A reading raises the card for the week only: Claude has no 5-hour session limit any more (shared/claudeUsage.ts).
      // A request Claude really refuses for a session still does (limited, below).
      const w = usedUpIn(claudeDecisionLimits(limits), now)
      return w ? check(account, w, d.projectFor(account)) : Promise.resolve()
    },
    // A request refused because one of the account's limits is used up.
    limited(account: string, info: unknown): Promise<void> {
      return check(account, usedUpFromEvent(info, d.now()), d.projectFor(account))
    }
  }
}

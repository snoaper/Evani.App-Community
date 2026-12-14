// Evani.App's own spending guard on OpenAI credits (the rules: shared/codexCreditGuard.ts; TOOL-24). It keeps each
// ChatGPT sign-in's credits spent today (from the balances Codex reports, saved in state.openAiCreditSpend), the
// owner's optional floor (Settings, openAiCreditGuard; off unless he switches it on) and his optional OpenAI daily limit (Settings, dailyCreditLimits; off
// unless he switches it on), the short holds after OpenAI refused work on credits, and how many reviews or pictures run
// on credits now. providerAccounts.ts attaches the result to every reading it
// hands out (CodexUsage.creditGuard), so every check of credits (shared/codexUsage.ts) sees the same stop.
// Read only towards OpenAI: nothing here buys credits, changes auto top-up or calls OpenAI.

import type { CodexUsage } from '../shared/providers'
import { CREDIT_HOLD_MS, creditGuardOf, creditGuardStop, type CodexCreditGuardView, type CreditGuardSettings } from '../shared/codexCreditGuard'
import { creditsOutsideToday, creditsSpentToday, dailyCreditLimitsOf, noteCreditBalance, type DailyCreditLimit } from '../shared/dailyCreditLimits'
import { getState, updateState } from './store'

// A fall in the balance counts as Evani.App's own while it has work on that account, or had some in the last
// OURS_GRACE_MS (a balance can show the spend a reading late); otherwise it is spend outside Evani.App.
const OURS_GRACE_MS = 10 * 60_000
const lastWork = new Map<string, number>()
let otherWorkOn: (account: string, now: number) => boolean = () => false
// index.ts: whether any Evani.App run (a Codex worker, a review) is on this OpenAI account now or ended within the grace.
export const setOpenAiWorkCheck = (fn: (account: string, now: number) => boolean): void => { otherWorkOn = fn }
const oursNow = (id: string, now: number): boolean => (active.get(id) ?? 0) > 0 || now - (lastWork.get(id) ?? -Infinity) < OURS_GRACE_MS || (() => { try { return otherWorkOn(id, now) } catch { return false } })()

const holds = new Map<string, { until: number }>()
const active = new Map<string, number>()
const listeners: (() => void)[] = []
const told = () => { for (const l of listeners) try { l() } catch { /* a listener's own problem */ } }

export const onCreditGuardChange = (fn: () => void): void => { listeners.push(fn) }
// The owner changed the floor or a daily limit (Settings): the cards and checks follow at once.
export const creditGuardChanged = (): void => told()
export const creditGuardSettings = (): CreditGuardSettings => creditGuardOf(getState().settings.openAiCreditGuard)
export const openAiDailyLimit = (): DailyCreditLimit => dailyCreditLimitsOf(getState().settings.dailyCreditLimits).openai

// A reading with a balance: credits spent today go up by the balance's fall since the last one.
export function noteCreditReading(id: string, usage: CodexUsage | undefined, now = Date.now()): void {
  const c = usage?.credits
  if (!c || typeof c.balance !== 'number' || !Number.isFinite(c.balance)) return
  const prev = getState().openAiCreditSpend?.[id]
  const next = noteCreditBalance(prev, c.balance, c.at, now, oursNow(id, now))
  if (next === prev) return
  updateState((s) => { (s.openAiCreditSpend ??= {})[id] = next })
}

// OpenAI refused a review or picture on credits for a limit although credits remain: no credits on this account
// for CREDIT_HOLD_MS (one refusal, then the usual fallback; never a retry loop).
export function holdCredits(id: string, now = Date.now()): void {
  holds.set(id, { until: now + CREDIT_HOLD_MS })
  told()
}

// A review or picture starts on credits; the returned function ends it. The card says "On credits" meanwhile.
export function startCreditWork(id: string): () => void {
  active.set(id, (active.get(id) ?? 0) + 1)
  lastWork.set(id, Date.now())
  told()
  let ended = false
  return () => {
    if (ended) return
    ended = true
    lastWork.set(id, Date.now())
    const n = (active.get(id) ?? 1) - 1
    if (n > 0) active.set(id, n)
    else active.delete(id)
    told()
  }
}

export function creditGuardView(id: string, usage: CodexUsage | undefined, now = Date.now()): CodexCreditGuardView {
  const settings = creditGuardSettings()
  const daily = openAiDailyLimit()
  const hold = holds.get(id)
  if (hold && hold.until <= now) holds.delete(id)
  const spentToday = creditsSpendTodayOf(id, now)
  const outsideToday = creditsOutsideToday(getState().openAiCreditSpend?.[id], now)
  const stop = creditGuardStop({ settings, daily, outsideToday, ...(usage?.credits?.balance !== undefined ? { balance: usage.credits.balance } : {}), ...(usage?.credits?.unlimited ? { unlimited: true } : {}), spentToday, ...(hold && hold.until > now ? { hold } : {}), now })
  const running = active.get(id) ?? 0
  return { ...(settings.on ? { floor: settings.floor } : {}), ...(daily.on ? { dailyCeiling: daily.limit } : {}), spentToday, ...(outsideToday ? { outsideToday } : {}), ...(stop ? { stop } : {}), ...(running ? { active: running } : {}) }
}

const creditsSpendTodayOf = (id: string, now: number): number => creditsSpentToday(getState().openAiCreditSpend?.[id], now)

// The reading as Evani.App hands it out: with the guard attached (a copy; the cached reading is never changed).
export function withCreditGuard(id: string, usage: CodexUsage | undefined, now = Date.now()): CodexUsage | undefined {
  return usage ? { ...usage, creditGuard: creditGuardView(id, usage, now) } : usage
}

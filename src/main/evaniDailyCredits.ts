// The owner's optional daily limit on Evani credits (shared/dailyCreditLimits.ts; the owner's rule: see TOOL-44). Credits spent today are the Evani Cloud wallet's real
// fall between readings (available plus reserved, so a reservation moving is not spend), saved in
// state.evaniCreditSpend. Off (the default), nothing here stops anything. On, evaniDailyStop() is the plain notice
// that refuses new paid Evani Cloud work: a paid-model grant (modelUseCore.ts takeGrant), a worker start on an Evani
// Cloud model (workerAccount.ts) and the "Use Evani Cloud credits" fallback offer (bundleFallback.ts). Work already
// running is never stopped. Read only towards the wallet: nothing here buys or spends credits.

import type { EvaniCloudStatus } from '../shared/evaniCloud'
import { creditsSpentToday, dailyCreditLimitsOf, dailyLimitStop, noteCreditBalance } from '../shared/dailyCreditLimits'
import { getState, updateState } from './store'

// The wallet's total: what is available plus what running work holds. Unknown: undefined.
export function walletTotal(status: Pick<EvaniCloudStatus, 'wallet'> | null | undefined): number | undefined {
  const w = status?.wallet
  if (w?.state !== 'available' || typeof w.availableCredits !== 'number' || !Number.isFinite(w.availableCredits)) return undefined
  return w.availableCredits + (typeof w.reservedCredits === 'number' && Number.isFinite(w.reservedCredits) ? w.reservedCredits : 0)
}

// A cloud status was read: today's Evani credit spend follows the wallet.
export function noteEvaniWallet(status: Pick<EvaniCloudStatus, 'wallet'> | null | undefined, now = Date.now()): void {
  const total = walletTotal(status)
  if (total === undefined) return
  const prev = getState().evaniCreditSpend
  const next = noteCreditBalance(prev, total, now, now)
  if (next !== prev) updateState((s) => { s.evaniCreditSpend = next })
}

export const evaniSpentToday = (now = Date.now()): number => creditsSpentToday(getState().evaniCreditSpend, now)

// Why new paid Evani Cloud work waits now, in plain words; undefined (always while the switch is off): it doesn't.
export const evaniDailyStop = (now = Date.now()): string | undefined =>
  dailyLimitStop('evani', dailyCreditLimitsOf(getState().settings.dailyCreditLimits).evani, evaniSpentToday(now))

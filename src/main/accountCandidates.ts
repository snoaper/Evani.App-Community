// Shared account readings for the scheduler, workers, prompt engineer and
// assistant. Keep the refusal timer and the usage subscription in one place.
import { listAccounts } from './accounts'
import { isClaudeKeyAccount } from '../shared/claudeKeys'
import type { TessAccountCandidate } from './tessAccount'
import { readingFromLimits } from '../shared/accountPolicy'
import { claudeDecisionLimits, claudeRefusalLiftedBy } from '../shared/claudeUsage'
import { lastUsage, onRateLimited, onUsage, usageForEligibility } from './usage'

// Accounts refused for a usage limit, until their limit resets (or 30 minutes if unknown).
const limitedUntil = new Map<string, number>()
const limitedAt = new Map<string, number>()
onRateLimited((account, info: any) => {
  limitedUntil.set(account, typeof info?.resetsAt === 'number' ? info.resetsAt * 1000 : Date.now() + 30 * 60_000)
  limitedAt.set(account, Date.now())
})
// A newer reading that shows the account's own limits with room beats the refusal mark: the window reset,
// or usage was added (2026-11-10: a reset on Claude's page wasn't picked up). Claude refusing again marks it again.
onUsage((limits, at, _share, _source, account) => {
  const since = limitedAt.get(account)
  if (since === undefined || !(at > since + 1000) || !limitedUntil.has(account)) return
  if (claudeRefusalLiftedBy(limits)) { limitedUntil.delete(account); limitedAt.delete(account) }
}, { allAccounts: true })

// Each account with its latest usage (readings whose limit has since reset are
// left out). Also used by scheduled runs to pick their account (scheduleControl.ts).
export function accountCandidates(): TessAccountCandidate[] {
  const now = Date.now()
  return listAccounts(false).map((a) => {
    const until = limitedUntil.get(a.id)
    // A Claude API-key account: pay per use, no plan reading. Marked so no automatic pick ever chooses it
    // (shared/accountPolicy.ts autoPickable); the owner's own pick still can (usable: signed in, not refused).
    if (isClaudeKeyAccount(a)) return { id: a.id, label: a.label, isDefault: false, status: a.status, now, paidKey: true, limited: (until ?? 0) > now, ...(until ? { limitedUntil: until } : {}) }
    return {
      id: a.id,
      label: a.label,
      isDefault: a.isDefault,
      status: a.status,
      claudeUsage: usageForEligibility(a.id),
      now,
      // Never the old 5-hour session: nothing decides on it any more (shared/claudeUsage.ts claudeDecisionLimits).
      ...readingFromLimits(claudeDecisionLimits(lastUsage(a.id)?.limits), now),
      limited: (until ?? 0) > now,
      ...(until ? { limitedUntil: until } : {})
    }
  })
}

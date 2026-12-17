import { createQQReviewerRouter } from './qqReviewerRouteCore'
import { getCatalog } from './modelCatalog'
import { accountCandidates } from './accountCandidates'
import { autoPickable } from '../shared/accountPolicy'
import { lastUsage, freshUsage, usageFailureKind } from './usage'
import { accountSignIn } from './accounts'
import { listProviderAccounts, readCodexUsage } from './providerAccounts'
import { usagePauses } from './usagePauseControl'
import { holdCredits } from './codexCreditGuard'
import { currentToggles, familyOf, modelAllowed } from '../shared/modelToggles'
import { codexModelForTier, tierOfClaudeModel } from './runModelCore'
import { qqClaudeRouteReady, qqQuotaProblem, type QQReviewAccount, type QQRoute } from '../shared/qqReviewerRoute'

function accounts(): QQReviewAccount[] {
  const paused = new Set(usagePauses().map((a) => a.account))
  const now = Date.now()
  // Never a paid Claude API-key account: the reviewer's account is an automatic pick (accountPolicy.ts autoPickable).
  const claude: QQReviewAccount[] = accountCandidates().filter(autoPickable).map((a) => {
    const usage = lastUsage(a.id)
    // Signed in, or a sign-in check that hasn't answered while a fresh usage reading proves the login (as the bundle sees it).
    const ready = qqClaudeRouteReady({ status: a.status, verdict: accountSignIn(a.id), usageKind: usageFailureKind(a.id), usageAt: a.claudeUsage?.at, usageStale: a.claudeUsage?.stale, now })
    return {
      id: a.id, label: a.label || a.id, engine: 'claude', ready, paused: paused.has(a.id), limited: a.limited, limitedUntil: a.limitedUntil,
      at: usage?.at,
      claudeUsage: a.claudeUsage,
      windows: (usage?.limits ?? []).map((l) => ({ percent: l.percent, resetsAt: Date.parse(l.resetsAt), ...(l.label.startsWith('Week ') ? { model: familyOf(l.label) || l.label.slice(5).trim() } : {}) })),
      models: getCatalog().models
    }
  })
  const codex: QQReviewAccount[] = listProviderAccounts().filter((a) => a.method === 'subscription').map((a) => ({
    id: a.id, label: a.label, engine: 'codex', ready: a.status === 'connected', paused: paused.has(a.id), limited: !!a.usage?.blocked && a.usage.blockKind !== 'plan',
    codex: { usage: a.usage, now: Date.now() },
    at: a.usage?.at,
    windows: (a.usage?.windows ?? []).map((v) => ({ percent: v.percent, ...(v.resetsAt ? { resetsAt: Date.parse(v.resetsAt) } : {}) })),
    models: a.models ?? []
  }))
  return [...claude, ...codex]
}

export const qqReviewerRouter = createQQReviewerRouter({
  accounts: (visual) => reviewerAccountsByQuality(accounts(), !!visual),
  // Asked only when the reading is older than its fresh age (qqUsageNeedsRefresh); the read keeps its own spacing
  // (no second try within 30 seconds), so a decision that depends on credits never polls (the owner: "non invasive").
  refresh: (a) => a.engine === 'codex' ? readCodexUsage(a.id) : freshUsage(a.id, Date.now() - 5 * 60_000),
  toggles: currentToggles,
  now: Date.now,
  creditsRefused: (account) => holdCredits(account)
})

// `picked`: the owner's own choice (Settings or the card) is their Yes for its model; credits its account holds count (QQ-07).
export function validateQQReviewer(route: QQRoute & { picked?: boolean }): void {
  const a = accounts().find((a) => a.id === route.account && a.engine === route.engine)
  const why = !a ? 'the selected account is no longer available' : !a.models.some((m) => m.id === route.model) ? 'the selected model is no longer available' : !modelAllowed(route.model, !!route.picked) ? 'the selected model is no longer Auto' : qqQuotaProblem(a, route.model, Date.now())
  if (why) throw new Error(`Reviewer availability changed: ${why}.`)
}

// Reuse helper quality policy and registry order; no fallback model name.
export function reviewerAccountsByQuality(all: QQReviewAccount[], visual: boolean): QQReviewAccount[] {
  const tier = visual ? 'strong' : 'standard'
  return all.map((a) => {
    const preferred = a.engine === 'codex' ? codexModelForTier(a.models.map((m) => ({ ...m, efforts: m.efforts ? [...m.efforts] : undefined })), tier)?.id : a.models.find((m) => tierOfClaudeModel(m.id) === tier)?.id
    return { ...a, models: [...a.models].sort((x, y) => Number(y.id === preferred) - Number(x.id === preferred)) }
  })
}

import { BUNDLE_MOVE_AT } from '../shared/claudeBundle'
import { chooseQQReviewer, qqAccountWhy, qqCreditsLabel, qqFreeAt, qqNearLimit, qqQuotaFailure, qqQuotaProblem, qqRouteKey, qqUsageNeedsRefresh, qqUsesCredits, QQNoReviewer, type QQOutside, type QQRecommendation, type QQReviewAccount, type QQRoute } from '../shared/qqReviewerRoute'
import type { ModelToggles } from '../shared/modelToggles'
import { codexCapacityFailure } from '../shared/codexUsage'
import { resetPhrase } from '../shared/usagePause'
import { allowedModelEffort, modelAllowed } from '../shared/modelToggles'
import type { QQBuilderIdentity, QQReviewerPick } from '../shared/qqReviewKinds'

// creditsRefused: a review running on credits was refused for a limit although credits remain (forum reports say OpenAI
// can do this): Evani.App holds credits on that account for a while (main/codexCreditGuard.ts), so the next round moves
// on like any limit refusal instead of trying credits again in a loop.
export function createQQReviewerRouter(w: { accounts(visual?: boolean): QQReviewAccount[]; refresh(account: QQReviewAccount): Promise<unknown>; toggles(): ModelToggles; now(): number; refreshMs?: number; maxRefresh?: number; creditsRefused?(account: string): void }) {
  // A live refusal is retained across builders/rounds until reset or a newer positive reading.
  const failed = new Map<string, { at: number; until: number; route: QQRoute }>()
  // Usage reads, each bounded by the deadline (unknown usage stays unknown).
  const refreshAll = async (list: QQReviewAccount[], deadline: number) => {
    for (const x of list) {
      const left = deadline - w.now()
      if (left <= 0) break
      let timer: ReturnType<typeof setTimeout> | undefined
      try { await Promise.race([w.refresh(x), new Promise((resolve) => { timer = setTimeout(resolve, left) })]) } catch { /* Unknown usage stays unknown. */ }
      finally { if (timer) clearTimeout(timer) }
    }
  }
  const failedOn = (x: QQReviewAccount, model: string) => failed.get(qqRouteKey({ engine: x.engine, account: x.id, model }))
    ?? [...failed.values()].find((f) => f.route.engine === x.engine && f.route.account === x.id && f.route.model === model)
  // Why this account can't take this model for a review right now (undefined: it can).
  const blocked = (x: QQReviewAccount, model: string): string | undefined => {
    const f = failedOn(x, model)
    if (f && w.now() < f.until && !(x.at && x.at > f.at && !qqQuotaProblem(x, model, w.now()))) return 'reached its usage limit during this review'
    // Credits the account holds count as room (the owner, 2026-11-14, QQ-07): only a real quota problem blocks.
    return qqQuotaProblem(x, model, w.now())
  }
  const freeAt = (x: QQReviewAccount, model: string): number | undefined => {
    const f = failedOn(x, model)
    const live = f && w.now() < f.until ? f.until : undefined
    const read = qqFreeAt(x, model, w.now())
    return live !== undefined && read !== undefined ? Math.max(live, read) : live ?? read
  }
  return {
    failed(route: QQRoute, why: string) {
      if (!qqQuotaFailure(why) && !(route.engine === 'codex' && codexCapacityFailure(why))) return why.includes('Reviewer availability changed:')
      const now = w.now()
      if (route.engine === 'codex' && route.credits) w.creditsRefused?.(route.account)
      const a = w.accounts().find((a) => a.id === route.account && a.engine === route.engine)
      const reset = a?.windows.filter((v) => !v.model || route.model.includes(v.model)).map((v) => v.resetsAt ?? 0).filter((t) => t > now)
      failed.set(qqRouteKey(route), { at: now, until: reset?.length ? Math.min(...reset) : now + 30 * 60_000, route })
      return true
    },
    // The reviewer the owner chose (Settings or the brief card): its model and effort, never another one in its place
    // (QQ-07). A Claude pick whose account is full (or refused for its limit) carries on with the same model and effort on
    // another Claude account of the bundle that has room, saying so in one line (`moved`); every Claude account full: it
    // waits (QQNoReviewer, with `full` for the owner's one card), never OpenAI by itself. An OpenAI pick never moves. A
    // pick that can't run for another reason (its account gone, the model switched off) is a plain reason: a card.
    // Checked every round, because a helper can move accounts. An OpenAI pick whose plan allowance is used up runs on the
    // credits its account holds, confirmed by a fresh reading, and its label says so (QQ-07).
    async picked(pick: QQReviewerPick, builder: QQBuilderIdentity, effort = 'high'): Promise<QQRoute & { moved?: string }> {
      const known = w.accounts().find((a) => a.id === pick.account && a.engine === pick.engine)
      if (known?.ready && !known.paused && qqUsageNeedsRefresh(known, w.now())) await refreshAll([known], w.now() + (w.refreshMs ?? 12_000))
      const a = w.accounts().find((x) => x.id === pick.account && x.engine === pick.engine)
      if (!a) throw new Error('its account is no longer connected')
      const m = a.models.find((x) => x.id === pick.model)
      if (!m) throw new Error(`${a.label} no longer offers that model`)
      if (!modelAllowed(m.id, true, w.toggles())) throw new Error('that model is switched off in Settings')
      // The same model and account as the helper is fine: the reviewer starts a fresh conversation of its own (QQ-10).
      void builder
      const routeOn = (x: QQReviewAccount, xm: QQReviewAccount['models'][number]): QQRoute => {
        const allowed = allowedModelEffort(xm, effort, w.toggles())
        const credits = qqUsesCredits(x, w.now())
        return { engine: x.engine, account: x.id, model: xm.id, ...(allowed ? { effort: allowed } : {}), label: qqCreditsLabel(`${xm.name} on ${x.label}`, credits), ...(credits ? { credits: true as const } : {}) }
      }
      const why = blocked(a, m.id)
      if (!why) return routeOn(a, m)
      if (pick.engine !== 'claude') throw new Error(qqAccountWhy(a.label, why))
      // The rest of the bundle, in the registry's order, each with the very same model.
      const offering = (list: QQReviewAccount[]) => list.filter((x) => x.engine === 'claude' && x.id !== a.id && x.models.some((xm) => xm.id === m.id))
      const stale = offering(w.accounts()).filter((x) => x.ready && !x.paused && qqUsageNeedsRefresh(x, w.now()))
      if (stale.length) await refreshAll(stale.slice(0, w.maxRefresh ?? 4), w.now() + (w.refreshMs ?? 12_000))
      const others = offering(w.accounts())
      for (const x of others) {
        const xm = x.models.find((y) => y.id === m.id)!
        if (blocked(x, xm.id)) continue
        const route = routeOn(x, xm)
        return { ...route, moved: `${qqAccountWhy(a.label, why)}, so ${m.name} reviews on ${x.label} instead.` }
      }
      // Every Claude account is full for it: the review waits for the first reset, and the owner hears it once.
      const now = w.now()
      const all = [a, ...others].map((x) => ({ label: x.label, why: x === a ? why : blocked(x, m.id)!, resetsAt: freeAt(x, m.id) }))
      const limits = all.every((x) => x.resetsAt !== undefined || qqQuotaFailure(x.why) || /used up|no usage remaining|usage limit/i.test(x.why))
      const first = all.filter((x) => x.resetsAt !== undefined).sort((p, q) => p.resetsAt! - q.resetsAt!)[0]
      const when = first ? ` It carries on by itself when ${first.label} resets ${resetPhrase(first.resetsAt!, now)}.` : ' It carries on by itself once one of them has room.'
      const text = all.length > 1
        ? `All ${all.length} of your Claude accounts are full for ${m.name}, so this review is waiting.${when}`
        : `${qqAccountWhy(a.label, why)}, and no other Claude account offers ${m.name}, so this review is waiting.${when}`
      throw new QQNoReviewer(text, undefined, limits ? { model: m.name, accounts: all, ...(first ? { resetsAt: first.resetsAt, first: first.label } : {}) } : undefined)
    },
    // A chosen reviewer's room right now, with what's already known (a card's alternative; no usage reads).
    hasRoom(pick: QQReviewerPick, _builder: QQBuilderIdentity): boolean {
      const a = w.accounts().find((x) => x.id === pick.account && x.engine === pick.engine)
      return !!a && !!a.models.some((x) => x.id === pick.model) && !qqQuotaProblem(a, pick.model, w.now())
    },
    // Room for a reviewer standing in for the chosen one (OWN-10): the same account check as the chosen reviewer (blocked), not refused
    // for its limit during a review, and none of its model's limits at or past the bundle's move line.
    standInRoom(pick: QQReviewerPick, _builder: QQBuilderIdentity): boolean {
      const a = w.accounts().find((x) => x.id === pick.account && x.engine === pick.engine)
      return !!a && a.models.some((x) => x.id === pick.model) && !blocked(a, pick.model) && !qqNearLimit(a, pick.model, w.now(), BUNDLE_MOVE_AT)
    },
    async choose(recommendation?: QQRecommendation, visual = false, effort = 'high', outside?: QQOutside, askForRecommended = false): Promise<QQRoute> {
      const deadline = w.now() + (w.refreshMs ?? 12_000)
      const accounts = w.accounts(visual)
      // Preference first, bounded number of usage reads, each through the existing read gate.
      accounts.sort((a, b) => Number(b.id === recommendation?.account) - Number(a.id === recommendation?.account))
      for (const a of accounts.filter((a) => a.ready && !a.paused && qqUsageNeedsRefresh(a, w.now())).slice(0, w.maxRefresh ?? 4)) {
        const left = deadline - w.now()
        if (left <= 0) break
        let timer: ReturnType<typeof setTimeout> | undefined
        try { await Promise.race([w.refresh(a), new Promise((resolve) => { timer = setTimeout(resolve, left) })]) } catch { /* Unknown usage stays unknown. */ }
        finally { if (timer) clearTimeout(timer) }
      }
      const current = w.accounts(visual)
      const excluded = new Set<string>()
      for (const [key, f] of failed) {
        const a = current.find((a) => a.id === f.route.account && a.engine === f.route.engine)
        if (w.now() >= f.until || (a?.at && a.at > f.at && !qqQuotaProblem(a, f.route.model, w.now()))) failed.delete(key)
        else {
          // Changing effort must not retry the same exhausted model/account.
          for (const m of a?.models ?? []) for (const effort of [undefined, ...(m.efforts ?? [])]) excluded.add(qqRouteKey({ ...f.route, model: m.id, effort }))
        }
      }
      const result = chooseQQReviewer({ accounts: current, recommendation, effort, toggles: w.toggles(), now: w.now(), excluded, ...(outside ? { outside } : {}), ...(askForRecommended ? { askForRecommended } : {}) })
      if ('why' in result) throw new QQNoReviewer(result.why, result.offer)
      return result
    }
  }
}

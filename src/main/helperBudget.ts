import { createHash } from 'node:crypto'
import type { AgentRun } from '../shared/types'
import { helperLimits, type HelperLimits, type HelperMeter } from '../shared/helperLimits'
import { messageUsage, tokenTotal, UsageCounter } from '../shared/usageCost'

interface BudgetDeps {
  limits(): HelperLimits | undefined
  runs(projectId: string): readonly AgentRun[]
  save(projectId: string, id: string, change: Partial<AgentRun>): void
  stop(projectId: string, id: string, reason: string): void
  now(): number
}

type Owner = Pick<AgentRun, 'id' | 'workerModelJob' | 'submittedRequest' | 'continues' | 'launchedBy' | 'helperMeter'>
type Engine = 'claude' | 'unpriced' | 'gemini'
type Admission = { reason: string } | { helperMeter?: HelperMeter }

function requestKey(run: Owner, runs: readonly AgentRun[]): string {
  const parent = run.continues || run.launchedBy
  const prior = parent && runs.find(r => r.id === parent)
  const owner = prior || run
  const saved = run.helperMeter ?? owner.helperMeter
  if (saved) return saved.request
  const request = owner.submittedRequest
  const key = request ? JSON.stringify([request.owner, request.submissionId]) :
    owner.workerModelJob ? 'job:' + owner.workerModelJob : 'run:' + owner.id
  return createHash('sha256').update(key).digest('hex')
}

function exhausted(limits: HelperLimits, meter: HelperMeter, now: number): string | undefined {
  if (limits.minutes && now - meter.startedAt >= limits.minutes * 60_000) return 'This request reached its helper time limit.'
  if (limits.tokens && meter.tokens >= limits.tokens) return 'This request reached its helper token limit.'
  if (limits.dollars && meter.dollars >= limits.dollars) return 'This request reached its estimated API cost limit.'
}

export function helperRequestTotals(runs: readonly AgentRun[], request: string, now: number) {
  const total: HelperMeter = { request, startedAt: now, tokens: 0, dollars: 0 }
  let active = 0
  for (const run of runs) {
    const m = run.helperMeter
    if (m?.request !== request) continue
    total.tokens += m.tokens
    total.dollars += m.dollars
    total.startedAt = Math.min(total.startedAt, m.startedAt)
    if (!run.endedAt && !run.paused) active++
  }
  return { total, active }
}

type Watch = {
  projectId: string
  meter: HelperMeter
  messages: UsageCounter
  timer?: NodeJS.Timeout
}

// Helpers in other providers and fresh replacements share the original request's ledger.
// The activity store persists each run's own contribution; restoration never starts a new clock.
export function createHelperBudget(d: BudgetDeps) {
  const watching = new Map<string, Watch>()
  const enabled = () => Object.values(helperLimits(d.limits())).some(Boolean)

  // Synchronous with recording the run, before control returns to another launch.
  function admit(projectId: string, owner: Owner, engine: Engine): Admission {
    if (!enabled()) return {}
    const limits = helperLimits(d.limits())
    if (limits.dollars && engine !== 'claude') return { reason: 'The estimated API cost limit needs a helper with known prices. Choose a priced helper or change the limit in Computer & browser.' }
    if (limits.tokens && engine === 'gemini') return { reason: 'Gemini does not report helper token use. Choose a metered helper or change the token limit in Computer & browser.' }
    const runs = d.runs(projectId)
    const request = requestKey(owner, runs)
    const now = d.now()
    const { total, active } = helperRequestTotals(runs, request, now)
    const reason = exhausted(limits, total, now)
    if (reason) return { reason }
    const same = runs.find(r => r.id === owner.id)
    const reopening = same?.helperMeter?.request === request && !same.endedAt && !same.paused
    if (limits.parallel && active - Number(reopening) >= limits.parallel) {
      return { reason: 'This request is at its parallel helper limit. Wait for a helper to finish before starting another.' }
    }
    return { helperMeter: same?.helperMeter ?? { request, startedAt: total.startedAt, tokens: 0, dollars: 0 } }
  }

  function check(watch: Watch) {
    const limits = helperLimits(d.limits())
    if (!limits.minutes && !limits.tokens && !limits.dollars) return
    const now = d.now()
    const { total } = helperRequestTotals(d.runs(watch.projectId), watch.meter.request, now)
    const reason = exhausted(limits, total, now)
    if (reason) {
      for (const [runId, sibling] of watching) {
        if (sibling.projectId !== watch.projectId || sibling.meter.request !== total.request) continue
        d.stop(watch.projectId, runId, reason)
      }
    }
  }

  function watch(projectId: string, id: string) {
    if (!enabled()) return
    const meter = d.runs(projectId).find(r => r.id === id)?.helperMeter
    if (!meter) return
    end(id)
    const w: Watch = { projectId, meter, messages: new UsageCounter(64) }
    watching.set(id, w)
    const tick = () => {
      if (watching.get(id) !== w) return
      check(w)
      const { minutes } = helperLimits(d.limits())
      if (minutes && watching.get(id) === w) {
        const remaining = meter.startedAt + minutes * 60_000 - d.now()
        w.timer = setTimeout(tick, Math.min(5000, Math.max(100, remaining)))
        w.timer.unref?.()
      }
    }
    queueMicrotask(tick)
  }

  function end(id: string) {
    clearTimeout(watching.get(id)?.timer)
    watching.delete(id)
  }

  function charge(w: Watch, id: string, tokens: number, dollars: number) {
    if (!tokens && !dollars) return
    w.meter = { ...w.meter, tokens: w.meter.tokens + tokens, dollars: w.meter.dollars + dollars }
    d.save(w.projectId, id, { helperMeter: w.meter })
    check(w)
  }

  function beforeLaunch(projectId: string, meter?: HelperMeter) {
    if (!meter) return
    const now = d.now()
    const { total } = helperRequestTotals(d.runs(projectId), meter.request, now)
    const reason = exhausted(helperLimits(d.limits()), total, now)
    if (reason) throw Error(reason)
  }

  function claudeMessage(id: string, m: unknown) {
    const w = watching.get(id)
    if (!w) return
    const message = messageUsage(m)
    if (!message) return
    const before = tokenTotal(w.messages.totals)
    const cost = w.messages.add(message)
    charge(w, id, tokenTotal(w.messages.totals) - before, cost)
  }

  function codexUsage(id: string, tokens: number, cumulative: boolean) {
    const w = watching.get(id)
    if (!w || !Number.isFinite(tokens) || tokens <= 0) return
    charge(w, id, cumulative ? Math.max(0, tokens - w.meter.tokens) : tokens, 0)
  }

  return { enabled, admit, beforeLaunch, watch, end, claudeMessage, codexUsage }
}

export let helperBudget: ReturnType<typeof createHelperBudget> | undefined
export function registerHelperBudget(d: BudgetDeps): void {
  helperBudget = createHelperBudget(d)
}

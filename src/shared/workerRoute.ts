// Automatic worker routing: which model and which usage account a worker runs on, when
// Settings › Accounts is on Automatic (shared/accountPolicy.ts accountModeOf). Manual
// changes nothing: chooseWorkerRoute returns null and the worker starts exactly as asked.
//
// The orchestrator still picks the worker (its tier, e.g. "opus-high"); here that pick is a
// request the chooser may adjust for usage. It never picks a model on an account that would
// run out before the job finishes: the next option that can finish is the better route.
//
//   1. The ladder: the requested tier, then its fallbacks (FALLBACK below), each only when the
//      project's roster has it with Settings › Models applied (rosterFor), and never a model
//      switched off. A worker the user named ("Worker: … (chosen by the user)") has no ladder.
//   2. For each tier, best first: the orchestrator's own account (it runs inside its session),
//      then the other Claude accounts with the most room (an order of preference only: where a job
//      really starts is claudePlacement.ts, which prefers the account whose week resets soonest among
//      those under the 95% move line, or, for a worker of any size, past it in the last 36 hours before its week resets
//      (claudeLastStretch.ts); accounts are never filled past the safe pause). On an OpenAI project,
//      Codex is tried at the requested tier (CODEX_FIT gives its effort).
//   3. A Claude account fits by the ONE decision placement uses (claudeAccountFit.ts): signed in,
//      not paused or refused, every applicable limit under the safe pause with room for the job's
//      estimate plus the work already reserved or running there (RouteInput.claude carries the
//      ledger), or, when usage can't be re-read just now, a last reading with low weekly use
//      (ranked after accounts with a fresh reading). A Codex account fits when it can take work
//      now and has room for the job (SAFETY times its estimate, at least MIN_ROOM points; a window
//      resetting within RESET_SOON_MS may relax that, exhaustion always blocks).
//   4. The first candidate that fits wins. None fits: the request runs as asked (short), and
//      placement holds it inside the bundle until there is room.
//
// Never across providers by itself (SAFE-14): only the orchestrator's own provider (or the pinned
// account's) is tried, so a Claude project's work never becomes a Codex agent because Claude is
// short; it steps down to a cheaper Claude tier or waits for room in the bundle. Moving it to
// OpenAI takes the owner's own Yes on the bundle card (main/bundleFallback.ts).
//
// A user-named account ("Usage account: … (chosen by the user)", or the thread's account
// control) is never touched: the chooser returns null. A pinned project's workers stay on
// the pinned account (the model may still step down there). OpenAI accounts run as Codex
// agents, Automatic picking only the account's Astra model (shared/providers.ts isAstraModel),
// and only on a ChatGPT sign-in (an API-key account can't run workers).
//
// Pure: no Electron, no files. tests/workerRoute.test.mjs loads it.

import type { ChatEffort, Effort, StepSize } from './types'
import type { AccountMode, AccountReading } from './accountPolicy'
import { codexCapacity } from './codexUsage'
import { claudeAccountFit, type FitContext } from './claudeAccountFit'
import { automaticModels, currentToggles, modelAllowed, modelEffortOn, type ModelToggles } from './modelToggles'
import { codexWorkerModels, isAstraModel, type CodexModel } from './providers'
import { workerLabel, workerRunOf, type Worker, type WorkerModel } from './workers'
import { estimateRun } from './workerEstimate'

// ---- The tables ----

// What each tier steps down to when it can't finish, best first. Only downwards (cheaper or
// lighter), never to a model the job is too hard for: Opus work never lands on Haiku.
export const FALLBACK: Record<string, string[]> = {
  'opus-xhigh': ['opus-high', 'sonnet-high'],
  'opus-high': ['opus-medium', 'sonnet-high'],
  'opus-medium': ['sonnet-high', 'opus-low', 'sonnet-medium'],
  'opus-low': ['sonnet-medium', 'sonnet-low'],
  'sonnet-high': ['sonnet-medium'],
  'sonnet-medium': ['sonnet-low', 'haiku-medium'],
  'sonnet-low': ['haiku-medium', 'haiku-low'],
  'haiku-medium': ['haiku-low'],
  'haiku-low': []
}

// Claude and Codex are different strengths. Codex's Astra models are coding agents: a good
// stand-in for substantial or routine coding ('before-downshift': tried at the same tier
// before stepping down on Claude), a last resort for the hardest work, quick Opus-judgement
// checks and light jobs ('last': only when every Claude option is short). `effort` is
// Codex's reasoning effort for that tier.
export type CodexWhen = 'before-downshift' | 'last'
export const CODEX_FIT: Record<string, { effort: string; when: CodexWhen }> = {
  'opus-xhigh': { effort: 'xhigh', when: 'last' },
  'opus-high': { effort: 'high', when: 'before-downshift' },
  'opus-medium': { effort: 'medium', when: 'before-downshift' },
  'opus-low': { effort: 'low', when: 'last' },
  'sonnet-high': { effort: 'high', when: 'before-downshift' },
  'sonnet-medium': { effort: 'medium', when: 'before-downshift' },
  'sonnet-low': { effort: 'low', when: 'last' },
  'haiku-medium': { effort: 'low', when: 'last' },
  'haiku-low': { effort: 'low', when: 'last' }
}

// How much room a job needs: its estimate times SAFETY (estimates are medians), at least MIN_ROOM points.
export const SAFETY = 2
export const MIN_ROOM = 3
// A week holds about this many 5-hour sessions' worth of usage (on the low side, so the week check is cautious).
export const SESSIONS_PER_WEEK = 8
// A window resetting this soon doesn't hold a job back: most of it runs after the reset.
export const RESET_SOON_MS = 20 * 60_000
// An Astra run is costed like an Opus run of the same effort until Codex runs have been measured.
export const CODEX_COST = 1
export const DEFAULT_SIZE: StepSize = 'M'

// ---- Inputs ----

export interface RouteWindow {
  percent: number // 0-100 used
  resetsAt?: number // ms
}

export interface RouteAccount {
  id: string
  label: string
  provider: 'claude' | 'openai'
  isDefault?: boolean
  status: string // 'signed-in' | 'signed-out' | 'signing-in' | 'checking' | 'unknown'
  signIn?: string // why it isn't signed in, in plain words (placement's sign-in verdict)
  limited?: boolean // refused for a usage limit and not reset yet
  limitedUntil?: number
  paused?: boolean // usage-paused
  session?: RouteWindow // the 5-hour window
  week?: RouteWindow // the whole plan's weekly window
  modelWeek?: Partial<Record<WorkerModel, RouteWindow>> // Claude: a model's own weekly limit
  codexModels?: CodexModel[] // OpenAI: the models it offers (empty: not read yet)
  runsWorkers?: boolean // OpenAI: a ChatGPT sign-in (API-key accounts can't run workers)
  paidKey?: boolean // Claude: an API-key account (pay per use): never a route's own pick (accountPolicy.ts autoPickable)
  codex?: AccountReading['codex']
  claudeUsage?: AccountReading['claudeUsage']
}

export type Estimate = (model: WorkerModel, effort: ChatEffort, size: StepSize) => number | undefined

export interface RouteInput {
  mode: AccountMode
  worker: string // the orchestrator's pick (its subagent_type)
  size?: StepSize
  current: string // the orchestrator's account: a worker there runs inside its session
  accounts: RouteAccount[]
  roster: Worker[] // the project's workers with Settings › Models applied (rosterFor)
  toggles?: ModelToggles
  userAccount?: string | null // an account the user named for this worker: never changed
  userWorker?: boolean // the user named this worker: its model is never changed
  pin?: string | null // the project is kept on this account
  estimate?: Estimate // % of a 5-hour session for one run (default: the rough figures)
  // Kept for callers: routing always keeps to the orchestrator's own provider now (SAFE-14).
  sameProvider?: boolean
  // Placement's ledger for the shared decision (main/claudePlacement.ts claudeFitContext): the owner's
  // safe pause, what other work holds on each limit, recent limit refusals and the model check.
  claude?: { pauseAt?: number } & Omit<FitContext, 'now'>
  now: number
}

export interface WorkerRoute {
  requested: string
  worker: string // the roster worker it runs as (on OpenAI: the requested one, on Codex's model)
  account: string
  accountLabel: string
  provider: 'claude' | 'openai'
  model: string // "Sonnet 5.5 · high", "GPT-6-Astra · high"
  codexModel?: string // OpenAI: the Codex model id (Astra by default)
  effort?: string
  changed: boolean // it differs from the request on the orchestrator's account
  reason: string // one plain sentence
  short?: boolean // nothing was sure to finish: it runs as asked
}

// ---- Readings ----

type LimitLike = { label: string; percent: number | string; resetsAt?: string | null }

// A Claude account's windows from its usage limits ("Session", "Week", "Week · Opus 5.5").
// Preserve passed resets: they require a refreshed observation, never inferred capacity.
export function routeWindows(limits: LimitLike[] | null | undefined, now: number): Pick<RouteAccount, 'session' | 'week' | 'modelWeek'> {
  const out: Pick<RouteAccount, 'session' | 'week' | 'modelWeek'> = {}
  for (const l of limits ?? []) {
    const at = l.resetsAt ? Date.parse(l.resetsAt) : NaN
    const w: RouteWindow = { percent: Number(l.percent), ...(Number.isFinite(at) ? { resetsAt: at } : {}) }
    if (l.label === 'Session') out.session = w
    else if (l.label === 'Week') out.week = w
    else if (l.label.startsWith('Week')) {
      const m = (['opus', 'sonnet', 'haiku'] as WorkerModel[]).find((x) => l.label.toLowerCase().includes(x))
      if (m) (out.modelWeek ??= {})[m] = w
      else if (!out.week || w.percent > out.week.percent) out.week = w
    }
  }
  return out
}

// ---- Plain words ----

export function inWords(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000))
  if (min < 60) return `${min} min`
  if (min < 180 && min % 60) return `${Math.floor(min / 60)} h ${min % 60} min`
  const h = Math.round(min / 60)
  if (h < 36) return `${h} h`
  return `${Math.round(h / 24)} days`
}

const resetText = (w: RouteWindow, now: number) => (w.resetsAt !== undefined ? w.resetsAt <= now ? ' (awaiting a fresh reading after reset)' : ` (resets in ${inWords(w.resetsAt - now)})` : '')

// ---- Can it finish there ----

// rank (ordering only): 2 on a fresh reading, 1 on a last reading only (claudeAccountFit 'last-known').
type Fit = { ok: true; room: number; rank?: number } | { ok: false; why: string }

// A Claude account: the one decision placement uses (claudeAccountFit.ts). `estimate` is the job's
// plain estimate (% of a 5-hour session); the safety factor is the shared one.
function claudeFits(a: RouteAccount, estimate: number, modelId: string, i: RouteInput): Fit {
  const f = claudeAccountFit(a, { model: modelId, estimate, pauseAt: i.claude?.pauseAt }, { ...i.claude, now: i.now })
  if (!f.ok) return f
  return { ok: true, room: f.room, rank: f.basis === 'reading' ? 2 : 1 }
}

// A Codex (OpenAI) account, on an OpenAI project.
function codexFits(a: RouteAccount, need: number, now: number): Fit {
  if (a.status === 'signed-out') return { ok: false, why: `${a.label} is signed out` }
  if (a.status === 'signing-in') return { ok: false, why: `${a.label} is still signing in` }
  if (a.paused) return { ok: false, why: `${a.label} is paused until its usage limit resets` }
  if (a.codex) {
    const capacity = codexCapacity(a.codex.usage, now)
    if (a.status !== 'signed-in' || capacity.state === 'unavailable' || capacity.state === 'unknown') return { ok: false, why: `${a.label}: ${capacity.reason ?? 'account is unavailable'}` }
    if (capacity.state === 'credits') return a.limited ? { ok: false, why: `${a.label} has hit its usage limit` } : { ok: true, room: 50 } // rank unknown task capacity, never convert credits to percentages
  }
  if (a.limited && !(a.limitedUntil !== undefined && a.limitedUntil <= now))
    return { ok: false, why: `${a.label} has hit its usage limit${a.limitedUntil ? ` (resets in ${inWords(a.limitedUntil - now)})` : ''}` }
  const needWeek = Math.max(1, need / SESSIONS_PER_WEEK)
  // [window, room it needs, its points in session points, what it is]
  const checks: [RouteWindow | undefined, number, number, string][] = [
    [a.session, need, 1, `${a.label}'s session`],
    [a.week, needWeek, SESSIONS_PER_WEEK, `${a.label}'s weekly limit`]
  ]
  let room = Infinity
  for (const [w, want, scale, what] of checks) {
    if (!w) continue
    const left = 100 - w.percent
    // Used up: it can't start, whenever the reset is.
    if (left <= 0) return { ok: false, why: `${what} is used up${resetText(w, now)}` }
    if (!Number.isFinite(left) || (w.resetsAt !== undefined && w.resetsAt <= now)) return { ok: false, why: `${what} needs a fresh reading` }
    const soon = w.resetsAt !== undefined && w.resetsAt - now <= RESET_SOON_MS
    if (!soon && left < want) return { ok: false, why: `${what} is ${Math.floor(w.percent)}% used${resetText(w, now)}` }
    room = Math.min(room, soon ? 100 : left * scale)
  }
  return { ok: true, room: room === Infinity ? 50 : room }
}

// ---- The choice ----

interface Candidate {
  tier: Worker
  account: RouteAccount
  codex?: { model: CodexModel; effort?: string }
}

const effortRank = ['minimal', 'low', 'medium', 'high', 'xhigh']

// Codex's effort for a tier on this model: the table's, else the nearest lower one the model
// takes, never one switched off in Settings › Models.
function codexEffortFor(want: string, model: CodexModel, toggles?: ModelToggles): string | undefined {
  const takes = (e: string) => (!model.efforts?.length || model.efforts.includes(e)) && modelEffortOn(toggles ?? currentToggles(), model.id, e)
  for (let i = effortRank.indexOf(want); i >= 0; i--) if (takes(effortRank[i])) return effortRank[i]
  return undefined
}

// The model Automatic mode would run on a Codex account: its newest Astra model (the one made
// for coding), or undefined (none read, none offered, or all switched off). Automatic never
// falls back to another model on its own; a model the user picks is used as picked.
function codexModelOf(a: RouteAccount, toggles?: ModelToggles): CodexModel | undefined {
  return automaticModels(codexWorkerModels(a.codexModels), toggles ?? currentToggles()).find((m) => isAstraModel(m.id))
}

export function chooseWorkerRoute(i: RouteInput): WorkerRoute | null {
  if (i.mode !== 'automatic') return null
  // The user named the account: it's theirs to decide.
  if (i.userAccount) return null
  const off = (w: Worker) => !modelAllowed(workerRunOf(w).model, false, i.toggles ?? currentToggles())
  const inRoster = (name: string) => i.roster.find((w) => w.name === name && !off(w))
  const requested = inRoster(i.worker)
  if (!requested) return null // not one of the roster's workers (Settings › Models maps it as before)
  const ladder = [requested, ...(i.userWorker ? [] : (FALLBACK[i.worker] ?? []).map(inRoster).filter((w): w is Worker => !!w))]
  const size = i.size ?? DEFAULT_SIZE
  const est = (model: WorkerModel, effort: ChatEffort) => i.estimate?.(model, effort, size) ?? estimateRun({ calibrating: true, byEffort: {}, bySize: {} }, effort, size, model).estimate ?? 1
  const needFor = (w: Worker, codex = false) => Math.max(MIN_ROOM, (codex ? est('opus', w.effort) * CODEX_COST : est(w.model, w.effort)) * SAFETY)

  const pinned = i.pin ? i.accounts.find((a) => a.id === i.pin) : undefined
  const homeProvider = i.accounts.find((a) => a.id === (pinned?.id ?? i.current))?.provider ?? 'claude'
  // Never across providers by itself (SAFE-14): a Claude project's work stays in the Claude bundle.
  const pool = pinned ? [pinned] : i.accounts.filter((a) => a.provider === homeProvider)
  // The account it runs on when nothing changes: the pinned one, else the orchestrator's.
  const home = pinned?.id ?? i.current
  const claude = pool.filter((a) => a.provider === 'claude')
  const codex = i.userWorker ? [] : pool.filter((a) => a.provider === 'openai' && a.runsWorkers)

  // Claude accounts for a tier: the orchestrator's first, then the most room. Only a preference order:
  // placement (claudePlacement.ts) makes the final choice, week resetting soonest first, under the 95% move line.
  const fitOf = (c: Candidate): Fit => c.codex ? codexFits(c.account, needFor(c.tier, true), i.now) : claudeFits(c.account, est(c.tier.model, c.tier.effort), workerRunOf(c.tier).model, i)
  const claudeFor = (w: Worker): RouteAccount[] => {
    const key = (a: RouteAccount): [number, number] => {
      const f = fitOf({ tier: w, account: a })
      return f.ok ? [f.rank ?? 2, f.room] : [0, -1]
    }
    const own = claude.filter((a) => a.id === home)
    const rest = claude.filter((a) => a.id !== home).map((a) => ({ a, k: key(a) }))
      .sort((x, y) => y.k[0] - x.k[0] || y.k[1] - x.k[1] || Number(!!y.a.isDefault) - Number(!!x.a.isDefault)).map((x) => x.a)
    // The orchestrator's own account leads, unless it fits only on a last reading and another fits on a fresh one.
    if (own[0] && key(own[0])[0] === 1 && rest[0] && key(rest[0])[0] === 2) return [rest[0], ...own, ...rest.slice(1)]
    return [...own, ...rest]
  }
  const codexFor = (w: Worker): Candidate[] => {
    const fit = CODEX_FIT[w.name]
    if (!fit) return []
    const need = needFor(w, true)
    const room = (a: RouteAccount) => {
      const f = codexFits(a, need, i.now)
      return f.ok ? f.room : -1
    }
    return [...codex]
      .sort((x, y) => room(y) - room(x))
      .flatMap((a) => {
        const model = codexModelOf(a, i.toggles)
        if (!model) return []
        return [{ tier: w, account: a, codex: { model, effort: codexEffortFor(fit.effort, model, i.toggles) } }]
      })
  }

  const candidates: Candidate[] = []
  for (const w of ladder) {
    for (const a of claudeFor(w)) candidates.push({ tier: w, account: a })
    if (w === requested && CODEX_FIT[w.name]?.when === 'before-downshift') candidates.push(...codexFor(w))
  }
  if (CODEX_FIT[requested.name]?.when === 'last') candidates.push(...codexFor(requested))

  let firstWhy: string | undefined
  for (const c of candidates) {
    const f = fitOf(c)
    if (!f.ok) {
      firstWhy ??= f.why
      continue
    }
    return routeOf(home, requested, c, firstWhy)
  }
  // Nothing is sure to finish: as asked, on the orchestrator's account (or the pinned one).
  const stay = claude.find((a) => a.id === home)
  const label = stay?.label ?? 'its account'
  return {
    requested: requested.name,
    worker: requested.name,
    account: home,
    accountLabel: label,
    provider: 'claude',
    model: workerLabel(requested),
    ...(workerRunOf(requested).effort ? { effort: workerRunOf(requested).effort } : {}),
    changed: false,
    short: true,
    reason: `No account has enough usage left to be sure ${requested.name} finishes${firstWhy ? ` (${firstWhy})` : ''}, so it runs as asked on ${label}.`
  }
}

function routeOf(home: string, requested: Worker, c: Candidate, why: string | undefined): WorkerRoute {
  const a = c.account
  const sameAccount = a.id === home
  const sameWorker = c.tier.name === requested.name && !c.codex
  const base = { requested: requested.name, account: a.id, accountLabel: a.label }
  if (c.codex) {
    const model = `${c.codex.model.name}${c.codex.effort ? ` · ${c.codex.effort}` : ''}`
    return {
      ...base,
      worker: requested.name,
      provider: 'openai',
      model,
      codexModel: c.codex.model.id,
      ...(c.codex.effort ? { effort: c.codex.effort } : {}),
      changed: true,
      reason: `Running as a Codex agent on ${a.label} (${model})${why ? ` because ${why}` : ''}.`
    }
  }
  const run = workerRunOf(c.tier)
  const model = workerLabel(c.tier)
  const route: WorkerRoute = { ...base, worker: c.tier.name, provider: 'claude', model, ...(run.effort ? { effort: run.effort } : {}), changed: !(sameAccount && sameWorker), reason: '' }
  if (!route.changed) route.reason = `${requested.name} fits on ${a.label}.`
  else if (sameAccount) route.reason = `Running on ${model} instead of ${workerLabel(requested)}${why ? ` because ${why}` : ''}.`
  else if (sameWorker) route.reason = `Running on ${a.label}${why ? ` because ${why}` : ''}.`
  else route.reason = `Running on ${model} on ${a.label} instead of ${workerLabel(requested)}${why ? ` because ${why}` : ''}.`
  return route
}

// The size a brief gives for its job ("Size: L"), if any.
export function briefSize(prompt: string | null | undefined): StepSize | undefined {
  const m = /\bSize:\s*(XL|S|M|L)\b/.exec(String(prompt ?? ''))
  return m ? (m[1] as StepSize) : undefined
}

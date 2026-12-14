// Reading a ChatGPT sign-in's Codex usage limits and models from the official
// Codex CLI, without running a task (no quota is used).
//
// `codex app-server` speaks newline-delimited JSON-RPC on stdin/stdout (the
// protocol the Codex IDE extension uses; `codex app-server generate-ts` prints
// it). One short session per read, in the account's own CODEX_HOME:
//   initialize -> initialized -> account/read -> account/rateLimits/read -> model/list
// then the process is ended. account/rateLimits/read returns the plan's usage
// windows (e.g. a 5-hour and a weekly one: % used, reset time); model/list the
// models Codex offers that sign-in (Codex's own catalog, not ChatGPT chat models).
//
// Only plain facts are kept (percentages, reset times, the plan name, model
// names): never a token, an account id or an email. No Electron: tests drive
// it with a fake Codex (a small node script) and recorded answers.

import type { ChildProcess } from 'node:child_process'
import type { CodexCredits, CodexModel, CodexResetCredits, CodexUsage, CodexUsageWindow } from '../shared/providers'

// On a busy Windows startup even a successful model lookup can take over a minute.
// Allow the same headroom as the app's busy-PC health check for loading Codex.
export const CODEX_STARTUP_TIMEOUT_MS = 120_000

// ---- Parsing the answers ----

// "5-hour", "Weekly", "Daily", "3-day"; from a window's length in minutes.
export function codexWindowLabel(mins: number | null | undefined): string {
  const m = Number(mins)
  if (!Number.isFinite(m) || m <= 0) return 'Limit'
  if (m === 10080) return 'Weekly'
  if (m === 1440) return 'Daily'
  if (m % 1440 === 0) return `${m / 1440}-day`
  if (m >= 60 && m % 60 === 0) return `${m / 60}-hour`
  return `${m}-minute`
}

// "plus" -> "ChatGPT Plus"; unknown or odd values give undefined.
export function codexPlanName(plan: unknown): string | undefined {
  if (typeof plan !== 'string' || !/^[a-z0-9_]{1,40}$/.test(plan) || plan === 'unknown') return undefined
  const named: Record<string, string> = { free: 'Free', go: 'Go', plus: 'Plus', pro: 'Pro', prolite: 'Pro Lite', promax: 'Pro Max', team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu' }
  const name = named[plan] ?? plan.split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')
  return `ChatGPT ${name}`
}

// Do not coerce null, blanks, booleans or hex into a fresh zero.
export function codexNumber(raw: unknown): number | undefined {
  if (typeof raw !== 'number' && (typeof raw !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw.trim()))) return undefined
  const n = Number(raw)
  return Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER ? n : undefined
}

function windowOf(raw: any): CodexUsageWindow | null {
  if (!raw || typeof raw !== 'object') return null
  const used = codexNumber(raw.usedPercent)
  if (used === undefined) return null
  const duration = codexNumber(raw.windowDurationMins)
  const mins = duration !== undefined && duration > 0 ? duration : undefined
  const resets = codexNumber(raw.resetsAt)
  // The protocol supplies Unix seconds. Tolerate a millisecond transport without
  // multiplying it a second time; preserve UTC and let the renderer localize it.
  const resetMs = resets !== undefined && resets > 0 ? (resets < 100_000_000_000 ? resets * 1000 : resets) : NaN
  return {
    label: codexWindowLabel(mins),
    percent: Math.max(0, Math.min(100, used)),
    ...(mins ? { windowMins: mins } : {}),
    ...(Number.isFinite(resetMs) && resetMs <= 8.64e15 ? { resetsAt: new Date(resetMs).toISOString() } : {})
  }
}

const BLOCKED: Record<string, string> = {
  rate_limit_reached: 'Codex says this plan’s usage limit is reached until the reset.',
  workspace_owner_credits_depleted: 'Codex says the workspace is out of credits.',
  workspace_member_credits_depleted: 'Codex says the workspace is out of credits.',
  workspace_owner_usage_limit_reached: 'Codex says the workspace’s usage limit is reached.',
  workspace_member_usage_limit_reached: 'Codex says the workspace’s usage limit is reached.'
}

// How many unused rate-limit resets ("reset credits") the account has, from the same answer:
// `rateLimitResetCredits.availableCount` (GetAccountRateLimitsResponse in `codex app-server generate-ts`,
// Codex 0.163). The count comes with every full usage read, also with excludeResetCreditDetails (that only
// skips the per-credit rows, which are never asked for or kept here: they carry ids). Undefined when the
// answer has no summary (null, an older Codex) or the count isn't a whole number from 0 up: unknown, never
// zero. Read only: nothing in Evani.App calls account/rateLimitResetCredit/consume.
export function parseCodexResetCredits(result: any, now: number): CodexResetCredits | undefined {
  const summary = result?.rateLimitResetCredits
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return undefined
  const count = codexNumber(summary.availableCount)
  return count !== undefined && Number.isInteger(count) && count >= 0 ? { at: now, available: count } : undefined
}

// The answer to account/rateLimits/read, as the card shows it. The Codex
// bucket (limitId "codex") first, else the single-bucket view.
export function parseCodexRateLimits(result: any, now: number, partial = false): CodexUsage {
  const byId = result?.rateLimitsByLimitId && typeof result.rateLimitsByLimitId === 'object' ? result.rateLimitsByLimitId : null
  // Never mistake a model-specific/review bucket for the account's Codex bucket.
  const single = result?.rateLimits
  const snap = byId?.codex ?? (single && (!single.limitId || single.limitId === 'codex') ? single : null)
  const windows = [windowOf(snap?.primary), windowOf(snap?.secondary)].filter(Boolean) as CodexUsageWindow[]
  // Shortest window first (5-hour before weekly), like Claude's Session before Week.
  windows.sort((a, b) => (a.windowMins ?? Infinity) - (b.windowMins ?? Infinity))
  const plan = codexPlanName(snap?.planType)
  const reachedType = typeof snap?.rateLimitReachedType === 'string' ? snap.rateLimitReachedType : undefined
  const reached = reachedType ? BLOCKED[reachedType] ?? 'Codex says this account can’t take more work right now.' : undefined
  const out: CodexUsage = { at: now, windows, checkedAt: partial ? 0 : now, ...(partial ? { partial: true } : {}) }
  if (typeof result?.ordinaryUsageAllowed === 'boolean' || result?.ordinaryUsageAllowed === null) out.ordinaryUsageAllowed = result.ordinaryUsageAllowed
  if (typeof snap?.spendControlReached === 'boolean') out.spendControlReached = snap.spendControlReached
  const rawCredits = snap?.credits
  if (rawCredits && typeof rawCredits === 'object' && !Array.isArray(rawCredits)) {
    const credits: CodexCredits = { at: now }
    if (typeof rawCredits.hasCredits === 'boolean') credits.hasCredits = rawCredits.hasCredits
    if (typeof rawCredits.unlimited === 'boolean') credits.unlimited = rawCredits.unlimited
    const balance = codexNumber(rawCredits.balance)
    if (balance !== undefined) credits.balance = balance
    out.credits = credits
  }
  const resetCredits = parseCodexResetCredits(result, now)
  if (resetCredits) out.resetCredits = resetCredits
  if (plan) out.plan = plan
  if (reached || result?.ordinaryUsageAllowed === false) {
    out.blocked = reached ?? 'Codex says this plan can’t take more work right now.'
    out.blockKind = !reachedType || reachedType === 'rate_limit_reached' ? 'plan' : 'hard'
  }
  if (snap?.spendControlReached === true || (codexNumber(snap?.individualLimit?.remainingPercent) ?? 1) <= 0) {
    out.blocked = 'Codex says this account has reached its spend control.'
    out.blockKind = 'hard'
  }
  if (!windows.length) out.reason = 'Codex didn’t report usage limits for this account yet.'
  else if ([snap?.primary, snap?.secondary].some((w) => w != null && !windowOf(w))) out.reason = 'Codex reported incomplete usage limits. Check again.'
  return out
}

// The answer to model/list: the models Codex offers this sign-in (hidden ones left out).
export function parseCodexModels(result: any): CodexModel[] {
  const data = Array.isArray(result?.data) ? result.data : []
  const out: CodexModel[] = []
  for (const m of data) {
    const id = typeof m?.model === 'string' ? m.model : typeof m?.id === 'string' ? m.id : ''
    if (!id || !/^[A-Za-z0-9._:-]{1,80}$/.test(id) || m?.hidden === true) continue
    if (out.some((x) => x.id === id)) continue
    const name = typeof m?.displayName === 'string' && m.displayName.trim() ? m.displayName.trim().slice(0, 60) : id
    const efforts = (Array.isArray(m?.supportedReasoningEfforts) ? m.supportedReasoningEfforts : [])
      .map((e: any) => (typeof e === 'string' ? e : e?.reasoningEffort))
      .filter((e: unknown): e is string => typeof e === 'string' && /^[a-z]{1,12}$/.test(e))
    out.push({ id, name, ...(m?.isDefault === true ? { isDefault: true } : {}), ...(efforts.length ? { efforts } : {}) })
  }
  return out
}

// model/list pages: at most this many are read (a guard against a cursor that never ends).
export const MODEL_LIST_MAX_PAGES = 20

// The cursor for the next model/list page, or null when that was the last (or the cursor repeats).
export function nextModelCursor(result: any, previous: string | null): string | null {
  const c = result?.nextCursor
  return typeof c === 'string' && c && c !== previous ? c : null
}

// Every page's models as one list (parseCodexModels on each, no repeats).
export function parseCodexModelPages(results: any[]): CodexModel[] {
  const out: CodexModel[] = []
  for (const r of results) for (const m of parseCodexModels(r)) if (!out.some((x) => x.id === m.id)) out.push(m)
  return out
}

// The plan from account/read ("chatgpt" sign-ins only).
export function parseCodexAccount(result: any): { kind: 'chatgpt' | 'api-key' | 'none' | 'other'; plan?: string } {
  const a = result?.account
  if (!a) return { kind: 'none' }
  if (a.type === 'chatgpt') {
    const plan = codexPlanName(a.planType)
    return { kind: 'chatgpt', ...(plan ? { plan } : {}) }
  }
  if (a.type === 'apiKey') return { kind: 'api-key' }
  return { kind: 'other' }
}

// A plain reason when the read didn't work. Never echoes Codex's own text
// (it can hold an account id or part of a token).
export function codexReadProblem(err: { code?: unknown; message?: unknown } | string | null | undefined): string {
  const text = typeof err === 'string' ? err : `${err?.code ?? ''} ${err?.message ?? ''}`
  if (/not\s*(logged|signed)\s*in|unauthori[sz]ed|\b401\b|auth.*(required|expired|invalid)|refresh token|login/i.test(text)) return 'Sign in again to see usage.'
  if (/timed? ?out|timeout/i.test(text)) return 'Codex didn’t answer in time. Try Check again.'
  if (/network|connect|dns|unreachable|offline|ENOTFOUND|ECONN/i.test(text)) return 'Couldn’t reach OpenAI to read usage. Check the internet connection.'
  if (/unknown (method|variant)|method not found|-32601/i.test(text)) return 'This Codex version can’t report usage. Update Codex, then Check again.'
  return 'Codex couldn’t read usage just now. Try Check again.'
}

// ---- One app-server session ----

export interface CodexReadDeps {
  // Starts `codex app-server` (stdio) in the account's CODEX_HOME; tests start a fake.
  start: () => ChildProcess
  stop: (child: ChildProcess) => void
  now: () => number
  timeoutMs?: number
  clientVersion?: string
}

export interface CodexRead {
  usage: CodexUsage
  models: CodexModel[]
  signedIn: boolean
  modelsStatus?: 'ready' | 'error'
}

// Reads usage and models in one short session. Never throws: a failure comes
// back as usage.reason in plain words.
export function readCodexAccount(d: CodexReadDeps): Promise<CodexRead> {
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = d.start()
    } catch {
      resolve({ usage: { at: d.now(), windows: [], stale: true, reason: 'Couldn’t start Codex to read usage.' }, models: [], signedIn: false })
      return
    }
    let done = false
    let buf = ''
    let next = 1
    const pending = new Map<number, (m: any) => void>()
    const finish = (r: CodexRead) => {
      if (done) return
      done = true
      clearTimeout(timer)
      for (const cb of pending.values()) cb({ error: { message: 'closed' } })
      pending.clear()
      try {
        child.stdin?.end()
      } catch {
        // Already closed.
      }
      d.stop(child)
      resolve(r)
    }
    const failedUsage = (reason: string): CodexUsage => ({ at: d.now(), windows: [], stale: true, reason,
      ...(reason === 'Sign in again to see usage.' ? { blocked: reason, blockKind: 'hard' as const } : {}) })
    let usage: CodexUsage | undefined
    let catalog: Pick<CodexRead, 'models' | 'modelsStatus'> = { models: [], modelsStatus: 'error' }
    let signedIn = false
    const fail = (reason: string) => finish({ usage: usage ?? failedUsage(reason), ...catalog, signedIn })
    const timer = setTimeout(() => fail('Codex didn’t answer in time. Try Check again.'), d.timeoutMs ?? CODEX_STARTUP_TIMEOUT_MS)
    const request = (method: string, params: unknown): Promise<any> =>
      new Promise((res) => {
        const id = next++
        pending.set(id, res)
        try {
          child.stdin?.write(`${JSON.stringify({ id, method, params })}\n`)
        } catch {
          pending.delete(id)
          res({ error: { message: 'closed' } })
        }
      })
    child.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      if (buf.length > 4_000_000) return fail('Codex couldn’t read usage just now. Try Check again.')
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (!line) continue
        let msg: any
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        // Answers only; notifications (and requests from Codex) are ignored.
        if (msg && msg.id != null && !msg.method && pending.has(Number(msg.id))) {
          const cb = pending.get(Number(msg.id))!
          pending.delete(Number(msg.id))
          cb(msg)
        }
      }
    })
    child.stderr?.on('data', () => {}) // drained, never kept (can name the account)
    child.on('error', () => fail('Couldn’t start Codex to read usage.'))
    child.stdin?.on?.('error', () => {}) // it closed first: a broken pipe is no crash (exit says what happened)
    child.on('exit', () => fail('Codex stopped before it reported usage. Try Check again.'))
    void (async () => {
      const init = await request('initialize', {
        clientInfo: { name: 'evani_app', title: 'Evani.App', version: d.clientVersion ?? '1' },
        capabilities: { experimentalApi: false, requestAttestation: false }
      })
      if (done) return
      if (init?.error) return fail(codexReadProblem(init.error))
      child.stdin?.write(`${JSON.stringify({ method: 'initialized' })}\n`)
      const acc = await request('account/read', { refreshToken: false })
      if (done) return
      const account = acc?.error ? null : parseCodexAccount(acc?.result)
      if (account && account.kind === 'none') return finish({ usage: failedUsage('Sign in again to see usage.'), models: [], signedIn: false })
      if (account && account.kind === 'api-key')
        return finish({ usage: { at: d.now(), windows: [], reason: 'This Codex folder uses an API key, which has no plan limits. Sign in again with ChatGPT.' }, models: [], signedIn: true })
      signedIn = account?.kind === 'chatgpt'
      // The usage meter and model catalogue answer independently. A stalled request
      // for limits must not erase a catalogue that already came back successfully.
      const readUsage = request('account/rateLimits/read', { excludeResetCreditDetails: true }).then((rl) => {
        if (done) return
        usage = rl?.error ? failedUsage(codexReadProblem(rl.error)) : parseCodexRateLimits(rl?.result, d.now())
        if (!usage.plan && account?.plan) usage.plan = account.plan
        signedIn = !rl?.error || usage.reason !== 'Sign in again to see usage.'
      })
      // Every page of model/list (it pages with nextCursor; one page could leave models out).
      const pages: any[] = []
      let cursor: string | null = null
      let modelsStatus: 'ready' | 'error' = 'error'
      const cursors = new Set<string>()
      for (let page = 0; page < MODEL_LIST_MAX_PAGES; page++) {
        const ml = await request('model/list', cursor ? { cursor } : {})
        if (done) return
        if (ml?.error || !Array.isArray(ml?.result?.data)) break
        pages.push(ml?.result)
        const nextCursor = ml.result.nextCursor
        if (nextCursor == null || nextCursor === '') { modelsStatus = 'ready'; break }
        if (typeof nextCursor !== 'string' || cursors.has(nextCursor)) break
        cursors.add(nextCursor)
        cursor = nextCursor
      }
      catalog = { models: modelsStatus === 'ready' ? parseCodexModelPages(pages) : [], modelsStatus }
      await readUsage
      if (!done && usage) finish({ usage, ...catalog, signedIn })
    })()
  })
}

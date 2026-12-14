// "Save to GitHub, then restart & update": the one staged pipeline (the owner, 2026-11-17; REPO-26, docs/two-pcs.md).
//
//   preflight  the folder is on Evani.app and not mid-merge or mid-rebase; the shared copy is fetched and the other
//              PC's newer work comes in (prepareShip: a fast-forward, or one merge commit and its checks; when the
//              other PC is ahead, what Evani.App's own tabs saved into the folder, such as Live Stream banners, is
//              committed first, alone, so it never blocks that, and anything else unsaved stops it, named); when there
//              is something to send, GitHub confirms the copy is private and the push audit finds nothing. These are
//              the existing checks, unchanged: this file only gives them a name and an order.
//   commit     the finished work is what helpers already merged onto Evani.app. Nothing is committed here: it names the
//              commits to send and lists the loose changes nobody has saved yet, which are left out (the owner's card
//              answer: "Leave them out and list them for me"). Never a stash, reset, clean or add (the app's own saved
//              files above are the one thing ever committed, by preflight, with one fixed message).
//   push       one plain fast-forward push of that head (pushArgs through safeGit: never forced).
//   verify     GitHub's own head (git ls-remote) equals the local head.
//   restart    handed over: the app's existing Restart & update (build, test-start, helpers to the minder, restart,
//              roll back on failure); the script stops here and says "ready to restart".
//
// A failed stage stops the run before anything closes; a privacy check GitHub couldn't answer is a wait (until its
// limit resets), not a failure. Pure apart from the deps: the app (pcSync.ts) and the script (scripts/update-ship.mjs)
// pass the same deps shapes, so both run this one routine. Tests: tests/shipPipeline.test.mjs.

import { fetchArgs, plainFetchError, prepareShip, pushArgs, readConfig, relation, remoteHeadNow, remoteUrlProblem, resolve, shipRetryDelay, type GitRun, type SyncConfig } from './pcSyncCore.ts'
import { failReason, SHIP_STAGES, type ShipFailCode, type ShipStage, type StageResult, type StepState } from '../shared/shipPipeline.ts'

// GitHub's answer to the sign-in-free privacy check, with its limit details (60 asks an hour per internet address).
export interface PrivacyAnswer {
  private: boolean | null // true private (404), false public, null couldn't tell
  status?: number
  limit?: number
  remaining?: number
  resetAt?: number // ms
  retryAfterMs?: number
  error?: string // a timeout or no connection
}

export interface HeaderLike {
  get(name: string): string | null
}

// GitHub's answer, read: a private repo is "not found" (404); 200 says whether it is private; anything else, unknown.
export function privacyAnswerFrom(status: number, headers: HeaderLike | null, body: unknown): PrivacyAnswer {
  const num = (k: string) => {
    const v = headers?.get(k)
    const x = v == null ? NaN : Number(v)
    return Number.isFinite(x) ? x : undefined
  }
  const reset = num('x-ratelimit-reset')
  const retry = num('retry-after')
  let priv: boolean | null = null
  if (status === 404) priv = true
  else if (status === 200 && body && typeof body === 'object' && 'private' in body) priv = (body as { private: unknown }).private === true
  return {
    private: priv,
    status,
    ...(num('x-ratelimit-limit') !== undefined ? { limit: num('x-ratelimit-limit') } : {}),
    ...(num('x-ratelimit-remaining') !== undefined ? { remaining: num('x-ratelimit-remaining') } : {}),
    ...(reset !== undefined ? { resetAt: reset * 1000 } : {}),
    ...(retry !== undefined ? { retryAfterMs: retry * 1000 } : {})
  }
}

// One line for the log: GitHub's answer and its limit, never a sign-in (none is sent).
export function privacyLogLine(a: PrivacyAnswer): string {
  const verdict = a.private === true ? 'private' : a.private === false ? 'PUBLIC' : 'couldn’t tell'
  const limit = a.limit !== undefined ? `; limit ${a.limit}, ${a.remaining ?? '?'} left${a.resetAt ? `, resets ${new Date(a.resetAt).toISOString()}` : ''}` : ''
  return `GitHub's answer to the private check: ${a.status ?? 'no answer'}${a.error ? ` (${a.error})` : ''} → ${verdict}${limit}`
}

export const rateLimited = (a: PrivacyAnswer): boolean => a.private === null && (a.status === 403 || a.status === 429) && (a.remaining === 0 || a.retryAfterMs !== undefined)

// How long to wait before asking GitHub again, and why in plain words: until its limit resets when it said so (never
// hammered every 30 s), otherwise the restart's usual waits (30 s, 1, 2, then every 5 minutes).
export function privacyWait(a: PrivacyAnswer, attempt: number, now: number): { ms: number; why: string } {
  if (rateLimited(a)) {
    const until = a.retryAfterMs !== undefined ? now + a.retryAfterMs : (a.resetAt ?? now + 60 * 60_000)
    return { ms: Math.min(65 * 60_000, Math.max(30_000, until - now + 2_000)), why: 'GitHub’s hourly limit on privacy checks is used up' }
  }
  return { ms: shipRetryDelay(attempt), why: a.error ? 'couldn’t reach GitHub to check your copy is private' : 'GitHub couldn’t say whether your copy is private just now' }
}

export interface PipelineDeps {
  run: GitRun // already wrapped in safeGit
  audit(range: string, shared?: string | null): Promise<string[]>
  privacy(url: string): Promise<PrivacyAnswer>
  checks(base: string): Promise<{ ok: boolean; why?: string }> // npm run test:quick after merging the other PC's work
  exists(gitPath: string): Promise<boolean> // a path as `git rev-parse --git-path` printed it
  // The last stage: the app hands over to Restart & update; the script says "ready to restart".
  handover(o: { local: string | null; sent: boolean }): Promise<{ status: 'done' | 'skipped'; reason: string }>
  now?(): number
  attempt?: number // how many times the privacy check has waited already
  onStep?(stage: ShipStage, state: StepState, line?: string): void
  onLoose?(names: string[]): void
}

export interface PipelineResult {
  ok: boolean
  outcome: 'off' | 'sent' | 'nothing-to-send' | 'waiting' | 'failed'
  stages: StageResult[]
  local: string | null
  remote: string | null
  sent: string[] // the commit ids that went to GitHub
  loose: string[]
  failed?: { stage: ShipStage; code: ShipFailCode; reason: string; detail?: string }
  wait?: { ms: number; why: string }
  privacy?: PrivacyAnswer
  off?: string
}

// Loose changes: what `git status` lists (changed, staged, new, deleted), untracked folders collapsed. Never touched.
export async function looseChanges(run: GitRun): Promise<string[]> {
  const r = await run(['status', '--porcelain=v1', '-z', '--untracked-files=normal'])
  if (r.code !== 0) return []
  const parts = r.out.split('\0')
  const out: string[] = []
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]
    if (e.length < 4) continue
    out.push(e.slice(3))
    if (e[0] === 'R' || e[0] === 'C') i++ // the old name of a rename or copy follows
  }
  return out
}

// Mid-merge, mid-rebase (or a cherry-pick or revert half done): a preflight failure, never something it finishes.
export async function midOperation(run: GitRun, exists: (p: string) => Promise<boolean>): Promise<'mid-merge' | 'mid-rebase' | null> {
  for (const [name, code] of [['MERGE_HEAD', 'mid-merge'], ['CHERRY_PICK_HEAD', 'mid-merge'], ['REVERT_HEAD', 'mid-merge'], ['rebase-merge', 'mid-rebase'], ['rebase-apply', 'mid-rebase']] as const) {
    const r = await run(['rev-parse', '--git-path', name])
    const p = r.out.trim()
    if (r.code === 0 && p && (await exists(p))) return code
  }
  return null
}

const firstErr = (r: { code: number; out: string; err: string }) => (r.err || r.out).trim().split(/\r?\n/).find((l) => l.trim()) ?? `git exited with ${r.code}`

// Plain fields (no parameter properties): the script loads this file with Node's own type stripping.
class StageFail extends Error {
  code: ShipFailCode
  detail?: string
  constructor(code: ShipFailCode, detail?: string) {
    super(code)
    this.code = code
    this.detail = detail
  }
}
class StageWait extends Error {
  ms: number
  why: string
  constructor(ms: number, why: string) {
    super('wait')
    this.ms = ms
    this.why = why
  }
}

// Run it. Two rounds at most: GitHub refusing the push because the other PC sent first starts again from preflight once.
export async function runShipPipeline(d: PipelineDeps): Promise<PipelineResult> {
  const first = await round(d)
  if (first.failed?.code === 'push-refused' && first.failed.detail === 'moved') {
    const again = await round(d)
    return { ...again, stages: [...first.stages, ...again.stages] }
  }
  return first
}

async function round(d: PipelineDeps): Promise<PipelineResult> {
  const now = d.now ?? Date.now
  const res: PipelineResult = { ok: false, outcome: 'failed', stages: [], local: null, remote: null, sent: [], loose: [] }
  let current: ShipStage = 'preflight'
  let started = now()
  const begin = (s: ShipStage) => {
    current = s
    started = now()
    d.onStep?.(s, 'running')
  }
  const end = (status: StageResult['status'], reason: string) => {
    res.stages.push({ stage: current, status, reason, durationMs: Math.max(0, now() - started) })
    d.onStep?.(current, status, reason)
  }
  const skipRest = (from: ShipStage, reason: string) => {
    for (const s of SHIP_STAGES.slice(SHIP_STAGES.indexOf(from), SHIP_STAGES.indexOf('restart'))) {
      current = s
      started = now()
      end('skipped', reason)
    }
  }
  const handover = async (sent: boolean) => {
    begin('restart')
    const h = await d.handover({ local: res.local, sent })
    end(h.status, h.reason)
  }

  try {
    // ---- preflight ----
    begin('preflight')
    const config: SyncConfig = await readConfig(d.run)
    if (!config.on || (remoteUrlProblem(config.url) && remoteUrlProblem(config.url) !== 'url-has-sign-in')) {
      // "No GitHub": nothing is ever sent; Restart & update goes as it always did.
      res.off = !config.on ? 'the two-PC sync is off on this PC' : 'Evani.App’s folder has no shared GitHub copy'
      end('skipped', `${res.off}: nothing goes to GitHub`)
      skipRest('commit', 'nothing goes to GitHub on this PC')
      res.loose = await looseChanges(d.run)
      await handover(false)
      res.ok = true
      res.outcome = 'off'
      return res
    }
    if (remoteUrlProblem(config.url) === 'url-has-sign-in') throw new StageFail('url-has-sign-in')
    const branchR = await d.run(['symbolic-ref', '--short', '-q', 'HEAD'])
    if (branchR.code !== 0 || branchR.out.trim() !== config.branch) throw new StageFail('wrong-branch')
    const mid = await midOperation(d.run, d.exists)
    if (mid) throw new StageFail(mid)
    // Fetch, and bring the other PC's newer work in (a fast-forward, or one merge commit and its checks).
    const prep = await prepareShip({ run: d.run, audit: d.audit, checks: d.checks, isPrivate: async (u) => (await d.privacy(u)).private })
    if (prep.kind === 'skip') throw new StageFail('error', prep.why)
    if (prep.kind === 'stop') throw new StageFail(prep.reason === 'no-version' ? 'no-version' : (prep.reason as ShipFailCode), prep.detail)
    if (prep.offline) throw new StageFail('offline', prep.offline)
    res.local = await resolve(d.run, `refs/heads/${config.branch}`)
    res.remote = await resolve(d.run, `refs/remotes/${config.remote}/${config.branch}`)
    if (!res.local) throw new StageFail('no-version')
    const rel = res.remote ? await relation(d.run, res.local, res.remote) : 'ahead'
    if (rel === 'behind' || rel === 'diverged' || rel === 'unknown') throw new StageFail('diverged')
    const appSaved = prep.saved?.length ? `; ${prep.saved.length} Live Stream banner file${prep.saved.length === 1 ? ' was' : 's were'} saved first` : ''
    const brought = (prep.merged ? '; your other PC’s work was merged in and checked' : prep.pulled ? '; your other PC’s newer work was brought in' : '') + appSaved
    if (rel === 'same') {
      end('done', `GitHub already has everything saved here${brought}`)
      // ---- nothing to send: straight to the restart ----
      res.loose = await looseChanges(d.run)
      d.onLoose?.(res.loose)
      skipRest('commit', 'nothing new to send: GitHub already has it')
      await handover(false)
      res.ok = true
      res.outcome = 'nothing-to-send'
      return res
    }
    // Something to send: the private check, then the push audit (both unchanged).
    const priv = await d.privacy(config.url!)
    res.privacy = priv
    if (priv.private === null) {
      const w = privacyWait(priv, d.attempt ?? 0, now())
      throw new StageWait(w.ms, w.why)
    }
    if (!priv.private) throw new StageFail('public-repo')
    const range = [res.remote && `^${res.remote}`, config.audited && `^${config.audited}`, res.local].filter(Boolean).join(' ')
    const blocked = await d.audit(range, res.remote)
    if (blocked.length) throw new StageFail('audit', blocked.slice(0, 3).join('; '))
    end('done', `safe to send: private copy, safety check clear${brought}`)

    // ---- commit: name what goes, list what's left out ----
    begin('commit')
    const ids = await d.run(['rev-list', '--max-count=500', ...(res.remote ? [`^${res.remote}`] : []), res.local])
    const toSend = ids.code === 0 ? ids.out.split(/\r?\n/).filter((l) => /^[0-9a-f]{40}$/.test(l.trim())).map((l) => l.trim()) : []
    res.loose = await looseChanges(d.run)
    d.onLoose?.(res.loose)
    end('done', `${toSend.length} saved change${toSend.length === 1 ? '' : 's'} to send${res.loose.length ? `; ${res.loose.length} unsaved left out` : ''}`)

    // ---- push ----
    begin('push')
    const p = await d.run(pushArgs(config.remote, res.local, config.branch))
    if (p.code !== 0) {
      // The other PC sent first: say so, and the pipeline starts again from preflight once (runShipPipeline).
      const again = await d.run(fetchArgs(config.remote, config.branch))
      const nowRemote = again.code === 0 ? await resolve(d.run, `refs/remotes/${config.remote}/${config.branch}`) : null
      if (nowRemote && nowRemote !== res.remote) throw new StageFail('push-refused', 'moved')
      throw new StageFail('push-refused', plainFetchError(firstErr(p)))
    }
    res.sent = toSend
    end('done', `sent ${res.local.slice(0, 8)}`)

    // ---- verify ----
    begin('verify')
    const head = await remoteHeadNow(d.run, config.remote, config.branch)
    if (head !== res.local) throw new StageFail('verify-mismatch', head ? `GitHub shows ${head.slice(0, 8)}` : 'GitHub didn’t answer')
    await d.run(fetchArgs(config.remote, config.branch)) // the tracking ref follows, so the next check reads "in step"
    res.remote = head
    end('done', `GitHub has ${head.slice(0, 8)}, the same as this PC`)

    // ---- restart ----
    await handover(true)
    res.ok = true
    res.outcome = 'sent'
    return res
  } catch (e) {
    if (e instanceof StageWait) {
      res.stages.push({ stage: current, status: 'failed', reason: `waiting: ${e.why}`, durationMs: Math.max(0, now() - started) })
      d.onStep?.(current, 'waiting', e.why)
      res.outcome = 'waiting'
      res.wait = { ms: e.ms, why: e.why }
      return res
    }
    const code: ShipFailCode = e instanceof StageFail ? e.code : 'error'
    const detail = e instanceof StageFail ? e.detail : (e as Error).message?.slice(0, 160)
    // The audit's file names are for the log and Evani AI only, never the window (pcSync.ts stopText's rule).
    const reason = failReason(code, code === 'audit' || detail === 'moved' ? '' : detail)
    res.stages.push({ stage: current, status: 'failed', reason, durationMs: Math.max(0, now() - started) })
    d.onStep?.(current, 'failed', reason)
    res.failed = { stage: current, code, reason, ...(detail ? { detail } : {}) }
    res.outcome = 'failed'
    return res
  }
}

// The structured result as the script prints it and the log keeps it: one line per stage.
export function stageLines(r: PipelineResult): string[] {
  return r.stages.map((s) => `${s.stage}: ${s.status} in ${(s.durationMs / 1000).toFixed(1)} s: ${s.reason}`)
}

// Each job keeps the permission mode it was requested in (see OWN-13: the owner's words on it, 2026-11-19).
//
// A helper's run record keeps the mode the owner's chat was in when it started (AgentRun.permission: the chat's mode,
// whether CEO mode was on, and when). A run that carries a job on (a carry-on, a hand-over, a fresh worker: its
// `continues` link, or the thread link in its brief) and a helper's own helper take the job's mode, never the one picked
// since: the first run of the job that has a mark decides. A run with no mark at all (one from before this was kept)
// follows the chat's live mode, as before. The orchestrator's own chat always follows the live switch.
//
// Ask-first mode (SAFE-29, askFirst.ts) still wins over the recorded mode, and the owner's Stop and pause still bind
// every job. CEO mode per job (2026-11-21): the message box's CEO pick marks only that message's request
// (requestMarkWith), and a running job is switched with its runs together (jobFamily, switchedJobMark).
// Pure (no Electron, no files): tests/jobPermission.test.mjs, tests/ceoModePerJob.test.mjs.

import { linkIds } from './threadChain'

/** The mode a job was requested in: the chat's permission mode then, and whether CEO mode was on. */
export interface PermissionMark {
  mode: string
  ceo: boolean
  at: number
  // Set for a helper's own helper (the third review's S6): its mark, the stricter of its parent's job's and a linked
  // job's, stands; the runs its link leads back to don't change it.
  fixed?: true
  // CEO mode picked for this one job (the message box's per-job pick, or its thread's switch; 2026-11-21), not by the
  // project's switch. A helper filed under such a request only by Evani.App's guess takes it only when its turn carries
  // nothing else (requestCeoStands, the per-job review's M1).
  job?: true
}

interface ModeRun {
  id: string
  continues?: string
  permission?: unknown
}

/** A kept mark as it is, or null when it is there but can't be read (a damaged record). Undefined: none kept. */
export function permissionMarkOf(x: unknown): PermissionMark | null | undefined {
  if (x === undefined) return undefined
  if (!x || typeof x !== 'object') return null
  const m = x as Record<string, unknown>
  if (typeof m.mode !== 'string' || !m.mode || typeof m.ceo !== 'boolean' || typeof m.at !== 'number') return null
  return { mode: m.mode, ceo: m.ceo, at: m.at, ...(m.fixed === true ? { fixed: true as const } : {}), ...(m.ceo && m.job === true ? { job: true as const } : {}) }
}

/**
 * The job's mark for this run: walked back through the runs it carries on (`continues`), the first run of the job that
 * has one decides. Null when a mark on the way can't be read (the caller fails closed: the money lock counts it as CEO
 * mode on, the card gate decides nothing). Undefined: no run of the job has one (it follows the live mode).
 */
export function jobPermissionOf(runs: readonly ModeRun[], runId: string | undefined | null): PermissionMark | null | undefined {
  if (!runId || runId === 'orchestrator') return undefined
  const byId = new Map(runs.map((r) => [r.id, r]))
  const seen = new Set<string>()
  let found: PermissionMark | null | undefined
  let cur = byId.get(runId)
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id)
    const mark = permissionMarkOf(cur.permission)
    if (mark === null) return null
    if (mark) found = mark
    // A helper's own helper's mark stands (stricterMark): the job its link leads to doesn't change it.
    if (mark?.fixed) break
    cur = cur.continues ? byId.get(cur.continues) : undefined
  }
  return found
}

/** A start whose brief carries a job on (its thread link names it), before its own run record is written. */
export function permissionCarried(runs: readonly ModeRun[], prompt: string | null | undefined): PermissionMark | null | undefined {
  for (const id of linkIds(prompt)) {
    const mark = jobPermissionOf(runs, id)
    if (mark !== undefined) return mark
  }
  return undefined
}

/** Whether this job was requested in CEO mode: 'on', 'off', 'none' (no mark: the live switch decides) or 'unread'. */
export type JobCeo = 'on' | 'off' | 'none' | 'unread'
export function jobCeoOf(runs: readonly ModeRun[], runId: string | undefined | null): JobCeo {
  const mark = jobPermissionOf(runs, runId)
  if (mark === null) return 'unread'
  if (mark === undefined) return 'none'
  return mark.ceo ? 'on' : 'off'
}

/**
 * Whether any of these runs belongs to a job that was started in, or is running in, CEO mode: the "CEO mode" badge on a
 * job's row in the Threads tab and at the top of its open thread. Read only from the runs' own saved marks
 * (AgentRun.permission, kept in Evani.App's records), so it stays after a restart, a restore or a resume; a run with no
 * mark (saved before marks were kept), a damaged mark or the orchestrator shows nothing. Never a second flag.
 */
export function jobShowsCeoBadge(runs: readonly ModeRun[], runIds: readonly (string | undefined | null)[]): boolean {
  return runIds.some((id) => jobCeoOf(runs, id) === 'on')
}

/**
 * A mark kept for a run whose job's mark couldn't be read (the third review's S5): it reads as unreadable again
 * (permissionMarkOf gives null), so every reader fails closed for it too: its steps ask, the money lock stays on, and
 * the card gate decides nothing for the owner.
 */
export const unreadMark = (at: number): PermissionMark => ({ mode: '', ceo: false, at })

/**
 * The mark a new run gets when it starts: the job's (it carries a job on, or a helper of that job started it), else the
 * chat's mode now. A job's mark that can't be read: an unreadable mark (fail closed), never the live mode. Unset when
 * neither is known (no chat mode to read): the run then follows the live mode.
 */
export function startMarkFor(o: { inherited?: PermissionMark | null; live?: { mode?: string; ceo: boolean } | null; now: number }): PermissionMark | undefined {
  if (o.inherited === null) return unreadMark(o.now)
  if (o.inherited) return { ...o.inherited }
  if (o.live?.mode) return { mode: o.live.mode, ceo: !!o.live.ceo, at: o.now }
  return undefined
}

// ---- CEO mode for one job (the owner, 2026-11-21; his words: OWN-13) ----

/** CEO mode runs on Bypass permissions underneath (ceoMode.ts CEO_SDK_MODE; kept here so this file stays a leaf). */
const CEO_RUNS_ON = 'bypassPermissions'

/**
 * The mark a new request keeps: CEO mode for this job alone when the owner picked "CEO" in the message box for it
 * (`jobCeo`), else the chat's mode now (`live`, null when it can't be read). The pick never changes the project's
 * switch or any other job's mark.
 */
export function requestMarkWith(live: PermissionMark | null, jobCeo: boolean, now: number): PermissionMark | null {
  if (jobCeo) return { mode: CEO_RUNS_ON, ceo: true, at: now, job: true }
  return live
}

/** What the orchestrator's current turn carries, by id (completionRequestBridge.ts turnPartsOf): the owner's requests
 * handed to it (the one it opened with, and any sent to steer it), the helpers whose messages opened or joined it, and
 * `unknown` when something else did (a turn of Evani.App's about nothing, a schedule's run, a card answer). */
export interface TurnParts {
  requests: readonly string[]
  helpers: readonly string[]
  unknown: boolean
}

/**
 * Whether a helper filed under a request with a per-job CEO mark (`job`) only by Evani.App's guess (the turn's request,
 * its words, the request read or sent last) takes that CEO mark (the per-job review's M1). Only when the turn it starts
 * in carries that request and nothing in any other mode: every request it carries, and the request of every helper whose
 * message joined it, is in CEO mode. A turn that also carries another job's work (a Bypass message it was working on
 * when the CEO one was sent to steer it, another job's helper's report), or one this can't tell (no record after a
 * restart, a turn of Evani.App's about nothing), files its new helper in the chat's own mode instead: never wider.
 */
export function requestCeoStands(o: { request: string; parts: TurnParts | undefined; requestOfHelper(id: string): string | null | undefined; ceoOf(submissionId: string): boolean }): boolean {
  const p = o.parts
  if (!p || p.unknown) return false
  const carried = new Set(p.requests)
  for (const h of p.helpers) {
    const r = o.requestOfHelper(h)
    if (!r) return false
    carried.add(r)
  }
  if (!carried.has(o.request)) return false
  for (const id of carried) if (!o.ceoOf(id)) return false
  return true
}

/** What a job's thread box shows: its CEO mode ('on', 'off', 'none': no mark, it follows the chat; 'unread'), the
 * mode it runs in (null: none kept, or unreadable), and why it can't be switched (null: it can). */
export interface JobModeView {
  ceo: JobCeo
  mode: string | null
  refusal: string | null
}

/** Why a running job's CEO switch can't change (its mark is unreadable, or it is an ask-first job), or null. */
export function jobCeoSwitchRefusal(o: { mark: PermissionMark | null | undefined; askFirst: boolean; ended: boolean; otherPc?: boolean }): string | null {
  if (o.ended) return 'This job has ended: CEO mode can be picked for a new job in the message box.'
  if (o.askFirst) return 'You switched this job to ask-first mode: its steps wait for your own Allow, so it can’t be put in CEO mode.'
  // A job typed on his other PC and run here (Sync with…): its mode comes with it from that PC (syncJobLookup.ts), so a
  // switch here would show one mode while that PC's keeps deciding (the per-job review's S2).
  if (o.otherPc) return 'This job was sent from your other PC, so its mode stays as it was sent from there.'
  if (o.mark === null) return 'This job’s mode can’t be read, so it stays as it is (every step asks first).'
  return null
}

/**
 * A running job's mark after the owner switched its CEO mode on or off on its thread. On: CEO mode (on Bypass
 * underneath). Off: the job's earlier mode without CEO; a job that had no mark, or was requested in CEO mode, goes back
 * to Bypass permissions (the app's default). A helper's own helper keeps its `fixed`.
 */
export function switchedJobMark(cur: PermissionMark | undefined, on: boolean, now: number, liveMode?: string): PermissionMark {
  const fixed = cur?.fixed ? { fixed: true as const } : {}
  if (on) return { mode: CEO_RUNS_ON, ceo: true, at: now, job: true, ...fixed }
  const mode = cur && !cur.ceo && cur.mode ? cur.mode : cur?.ceo ? CEO_RUNS_ON : liveMode || CEO_RUNS_ON
  return { mode, ceo: false, at: now, ...fixed }
}

interface FamilyRun extends ModeRun {
  launchedBy?: string
}

/**
 * The runs that make up one job, for a switch of its mode: the run, every run it carries on and that carries it on
 * (`continues`), and the helpers any of them started (`launchedBy`), and theirs. Each keeps the job's mode (above), so
 * each one's mark is switched together; nothing outside the job is touched.
 */
export function jobFamily(runs: readonly FamilyRun[], runId: string): string[] {
  const byId = new Map(runs.map((r) => [r.id, r]))
  if (!byId.has(runId)) return []
  // The job's first run: walked back to the helper that started it (`launchedBy`), else the run it carries on.
  let root = runId
  const back = new Set<string>([root])
  for (;;) {
    const cur = byId.get(root)
    const next = cur?.launchedBy ?? cur?.continues
    if (!next || !byId.has(next) || back.has(next)) break
    root = next
    back.add(root)
  }
  const family = new Set<string>([root])
  let grew = true
  while (grew) {
    grew = false
    for (const r of runs) {
      if (family.has(r.id)) continue
      // A helper's own helper works for the job of the helper that started it, even when its brief links another job.
      if (r.launchedBy ? family.has(r.launchedBy) : !!r.continues && family.has(r.continues)) {
        family.add(r.id)
        grew = true
      }
    }
  }
  return [...family]
}

// How freely a mode lets steps go: ask, plan, auto and unknown modes 0, accept-edits 1, Bypass (CEO mode's too) 2.
const freedom = (mode: string): number => (mode === 'bypassPermissions' ? 2 : mode === 'acceptEdits' ? 1 : 0)

/**
 * The mark a helper's own helper starts with (the third review's S6): the stricter of its parent's job's mark and the
 * mark of a job its brief links to, so a link to another job never loosens it. Either one unreadable: unreadable. The
 * same freedom: the parent's (the helper works for its parent's job). Undefined only when neither has one.
 */
export function stricterMark(parent: PermissionMark | null | undefined, linked: PermissionMark | null | undefined): PermissionMark | null | undefined {
  if (parent === null || linked === null) return null
  const pick = !parent ? linked : !linked ? parent : freedom(linked.mode) < freedom(parent.mode) ? linked : parent
  return pick ? { ...pick, fixed: true } : undefined
}

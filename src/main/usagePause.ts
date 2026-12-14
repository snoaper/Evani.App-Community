// Pausing an account's work when its plan usage nearly runs out, and carrying
// on once the limit resets ("Automatically pause and tidy up at 98% of
// session or week", Settings › Chat & agents).
//
//   Trigger  A reading (usage.ts: the SDK's rate-limit headers, its usage
//            call, or the endpoint) puts an account's 5-hour session or its
//            week at or above the threshold while one of its projects'
//            orchestrators runs. Once per limit window: a window already
//            handled (paused, or resumed by you) doesn't trigger again.
//   Pause    The same safe pause as Restart & update, for that account's
//            projects only (the others carry on): their queues hold what you
//            send, the gate refuses their new steps, long workers write a
//            handoff note as they stop, and once no step is running and the
//            workers have ended their turn (never stopped by Evani.App, so
//            they can be resumed: pausedWorkersCore.ts) the turns stop and
//            long orchestrators compact (shrinkRun.ts) — all
//            within the headroom that's left: the cost is estimated first,
//            and the biggest compactions are dropped if it wouldn't fit (notes
//            are cheaper, so they go last). Then their orchestrators stop and
//            everything stays paused, messages held. Evani.App stays open.
//   Resume   Shortly after the limit resets, a fresh reading must show it's
//            below the threshold; then each orchestrator starts again with
//            the usual resume message (fresh workers from the notes), and the
//            held messages follow. "Resume now anyway" does that straight
//            away (and that window won't trigger again); "Keep paused" just
//            folds the banner away.
//
// Saved (usage-pause.json), so a restart in the meantime keeps the messages
// held and still resumes at the reset.
//
// A pause only covers projects that are on its account right now. A project
// moved to another account (accounts.ts switchProjectAccount, by hand or by
// failover) leaves the pause and carries on there the same way it would at the
// reset (moved()); if that account is paused too, it joins that pause instead.
// The saved pauses are checked the same way when Evani.App starts (projects
// moved meanwhile carry on at the first check) and at every check after.
//
// Automatic accounts (Settings › Accounts): failover instead of a pause. When
// the threshold trips, the other accounts of the same provider get a fresh
// reading (no tokens), and the one with the most room below the threshold
// (failoverAccount) takes the work: the same safe point as a pause (workers end
// their turn, so they can be resumed), then each running project moves there
// with its conversation (moveProject: switchProjectAccount 'move' copies the
// transcript and its workers'), and carries on at once with "[Moved to …]" and
// one "Switched to …" line in its chat. No pause notice, no notification.
// Pinned projects keep the pause. Only when every account of the bundle is at
// or near its limit does the work pause, naming the first one to come free;
// at that time it moves there (or carries on where it was). With room elsewhere
// and nothing running or queued, nothing pauses at all; a pause that doesn't
// wait for the whole bundle looks for room again at every recheck (tick). The
// window's card shows only when the whole bundle is out of room, or there is no
// other account (shared/usagePause.ts showsCard; the owner, 2026-11-22).
//
// Waking up (the night of 2026-11-22 to 23: Account #2's pause waited for the whole bundle, #3's week came back
// an hour later, and the work sat paused for almost five hours until the old reset time #3 had shown at the
// pause). Every waiting pause, one waiting for the whole bundle too, looks for an account with room at growing
// gaps (recheckGap: 1, 2, 4, 8, then every 15 minutes), so room that comes back early, a move placement refused
// for a while, or a reading that came in while nobody was watching is found within a bounded time. At its own
// reset it looks about a minute after the reported time (RESUME_GRACE_MS), then again at the same growing gaps
// while it is still limited. Every look compares the wall clock with the saved times (nextCheckAt), so a PC that
// slept through the reset resumes at its first tick after waking. A resume by itself posts one line naming the
// account it carries on on (resumedNote); each pause resumes once (records/running).
//
// Plain logic with everything it touches passed in, so it runs in Node tests
// (tests/usagePause.test.mjs, tests/usageFailover.test.mjs). usagePauseControl.ts wires it up.

import type { ProjectActivity, ResumePlan, ResumePlanProject, UsageLimit, WorkSummary } from '../shared/types'
import type { AutoPauseSettings, ShrinkProgress } from '../shared/shrink'
import type { FailoverChoice } from '../shared/accountPolicy'
import { shrinkStep } from '../shared/shrink'
import { LIMIT_REACHED, nextTrip, overThreshold, poolWaitText, resumedNote, showsCard, switchedNote, windowKey, type UsageLimitKind, type UsagePauseView } from '../shared/usagePause'
import { claudeCapacity } from '../shared/claudeUsage'
import { buildPlan, messageFor, onlyLiveAgents, prepareWorkers, resumeNotice, summarizeWork, withoutStopped, type ChatInfo, type PauseShrinker, type ProjectInfo } from './pause'

export const STEP_TIMEOUT_MS = 60_000 // steps still running after this are stopped anyway
// After the reported reset, before checking it really has (the owner, 2026-11-23: "about one minute").
export const RESUME_GRACE_MS = 60_000
// Still limited, no reading, or room elsewhere not taken yet: look again after a growing gap, up to this.
export const RECHECK_MS = 15 * 60_000
export const FIRST_RECHECK_MS = 60_000
// The n-th gap (from 0): 1, 2, 4, 8 minutes, then `max` (15 minutes) for as long as it waits. Never a busy loop.
export const recheckGap = (n: number, first = FIRST_RECHECK_MS, max = RECHECK_MS): number => Math.min(max, first * 2 ** Math.max(0, Math.min(20, Math.floor(n))))
// Before its reset time a pause ends on a fresh reading only this many points below its threshold (roomSeen).
export const EARLY_RELEASE_MARGIN = 10
const POLL_MS = 500

export interface UsagePauseRecord extends UsagePauseView {
  summary?: WorkSummary // what was running when it began
  connected?: string[] // the orchestrators that were running (stopped while paused, started again after)
  plan?: ResumePlan // what to pick up again (saved once everything has stopped)
  nextCheckAt?: number // when to look for the reset
  cancel?: boolean // "Resume now anyway" while it was still pausing
  joined?: ResumePlanProject[] // projects moved here from another account while this was paused
}

// What a project's move to another account did to the usage pauses.
export interface MoveOutcome {
  paused: boolean // the new account is paused: the project waits for its reset (don't start it now)
  carryOn: (() => Promise<void>) | null // it left a pause: carry on with its paused work (after the move is done)
}

export interface UsagePauseFile {
  version: 1
  pauses: UsagePauseRecord[]
  handled: string[] // limit windows already handled (windowKey)
}

export interface UsagePauseDeps {
  settings(): AutoPauseSettings
  // Evani.App is pausing everything anyway (Restart & update, Pause all and quit): don't start one.
  blocked?(): boolean
  projectsOf(account: string): ProjectInfo[] // the account's projects
  accountOf(projectId: string): string | undefined // the project's account now (undefined: no such project)
  accountLabel?(account: string): string | undefined // set when there's more than one account
  bundleName?(account: string): string | undefined // the account's bundle, for the card ("Claude", "OpenAI")
  chats(): ChatInfo[]
  activities(): Record<string, ProjectActivity | undefined>
  held(): Record<string, number | undefined>
  hold(projectIds: string[], on: boolean): void // the queue holds what you send (your own messages only while it settles)
  // Automatic accounts: where this account's work can carry on instead of
  // pausing (a fresh reading of the others first; accountPolicy.ts
  // failoverAccount). null: Manual, or the only account of its kind: it pauses.
  failover?(account: string, threshold: number): Promise<FailoverChoice | null> | FailoverChoice | null
  pinned?(projectId: string): boolean // "Keep this project on …": never moved, it pauses
  // Move a project to `to` with its conversation (accounts.ts switchProjectAccount
  // 'move', which calls moved() and carries its work on there). `note`: its chat line.
  moveProject?(projectId: string, to: string, note: string): Promise<void>
  // 'switch': it is being moved to another account (the refusal says so, not "until the reset").
  // It is (or is no longer) still stopping these projects' work at a safe point: your own messages
  // wait meanwhile (they'd steer the turns being stopped), then go (queue.ts setSettling).
  settling?(projectIds: string[], on: boolean): void
  gate(projectIds: string[], on: boolean, why?: 'usage' | 'switch'): void // the tool gate refuses new steps
  inFlight(projectIds: string[]): number // steps still running there
  // Workers Claude Code still has running there: the safe point also waits
  // for each to end its turn (then it can be resumed with its context), and
  // threads that only look like they're working aren't counted as paused.
  liveAgents?(projectIds: string[]): { projectId: string; agentId: string }[]
  // Jobs you paused on their own (jobPause.ts): they stay paused when this pause ends.
  jobPaused?(agentId: string): boolean
  // Helpers stopped on purpose (a Stop holds, stopHold.ts): never carried on after the usage pause.
  stopped?(projectId: string, agentId: string): boolean
  releaseWaits?(projectIds: string[]): void // ask_user calls waiting for you
  releasePermissions?(projectIds: string[]): void
  // Stop what's left of their turns, never a worker (pausedWorkersCore.ts stopPlan).
  interrupt(projectIds: string[]): Promise<void>
  // On resume, before the message: can each paused worker be resumed with its
  // context? (pausedWorkers.ts; see pause.ts PauseDeps.prepareResume)
  prepareResume?(plan: ResumePlan, p: ResumePlanProject): Promise<ResumePlanProject> | ResumePlanProject
  // Long workers' notes and long orchestrators' compactions, within the
  // headroom left (null: nothing to tidy).
  shrinker?(account: string, projectIds: string[], limit: UsageLimitKind, percent: number): PauseShrinker | null
  stopChats(projectIds: string[]): void // their orchestrators stop (nothing runs while paused)
  openChat(projectId: string): Promise<void>
  sendMessage(projectId: string, text: string): Promise<void> | void
  // The resume message asks the orchestrator to start fresh workers for these paused tasks (their descriptions):
  // the start check lets exactly those through, though no request of the owner's opened this turn.
  carryOns?(projectId: string, tasks: string[]): void
  notice?(projectId: string, text: string, tone: 'info' | 'error'): void
  // A reading taken after `after` (ms), for the account; null if none can be had now.
  freshUsage(account: string, after: number): Promise<UsageLimit[] | null>
  notify?(view: UsagePauseView): void // paused: the notification
  load(): UsagePauseFile | null
  save(file: UsagePauseFile): void
  emit(views: UsagePauseView[]): void
  now(): number
  every(ms: number, fn: () => void): () => void
  log?(line: string): void
  // Runs the start-up check of the saved pauses (against the projects, chats
  // and queue as they are now) later, once every module has loaded
  // (usagePauseControl.ts: setImmediate). Without it: at once, in createUsagePause.
  later?(fn: () => void): void
  stepTimeoutMs?: number
  graceMs?: number
  recheckMs?: number
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

// The reset time a reading itself names for a limit (ms), or undefined when it names none.
function limitResetAt(limits: readonly UsageLimit[], kind: UsageLimitKind): number | undefined {
  const label = kind === 'week' ? 'Week' : 'Session'
  const at = Date.parse(String(limits.find((l) => l.label === label)?.resetsAt ?? ''))
  return Number.isFinite(at) ? at : undefined
}

export function createUsagePause(d: UsagePauseDeps) {
  const saved = d.load()
  const records = new Map<string, UsagePauseRecord>((saved?.pauses ?? []).map((r) => [r.account, r]))
  const handled = new Set<string>(saved?.handled ?? [])
  const running = new Set<string>() // accounts with a pause or resume under way in this session
  const deciding = new Set<string>() // accounts whose failover is being looked up (fresh readings of the others)
  const stayed = new Set<string>() // limit windows you carried on in ("Resume now anyway"): no failover in them either
  const latest = new Map<string, UsageLimit[]>() // each account's latest reading
  const lookedAt = new Map<string, number>() // a waiting pause's next look for room elsewhere (tick)
  const shrinkers = new Map<string, PauseShrinker>()
  const graceMs = d.graceMs ?? RESUME_GRACE_MS
  const recheckMs = d.recheckMs ?? RECHECK_MS
  const gap = (n: number) => recheckGap(n, Math.min(FIRST_RECHECK_MS, recheckMs), recheckMs)
  const looks = new Map<string, number>() // looks for room elsewhere so far, per waiting pause (the gap grows)
  const checks = new Map<string, number>() // checks after its reset that still found it limited (the gap grows)
  const forget = (account: string) => {
    looks.delete(account)
    checks.delete(account)
    lookedAt.delete(account)
  }
  // Projects that left a pause while Evani.App was starting: they carry on at the first check.
  let carryOnLater: (() => Promise<void>)[] = []

  const label = (account: string) => d.accountLabel?.(account)
  const onAccount = (projectId: string, account: string) => d.accountOf(projectId) === account
  const info = (projectId: string): ProjectInfo | undefined => {
    const account = d.accountOf(projectId)
    return account === undefined ? undefined : d.projectsOf(account).find((p) => p.id === projectId)
  }

  // Its orchestrator is running a turn, or workers, right now.
  const working = (projectId: string): boolean => {
    const c = d.chats().find((x) => x.projectId === projectId)
    if (!c?.connected) return false
    return c.busy || !!d.liveAgents?.([projectId]).length
  }
  // Whether pause `r` still holds `projectId`: it's listed, still on that
  // account (a moved one has left it), and nobody carried on with it since
  // (Send now, Tess, a resume): once paused, a project working again isn't held.
  // The one rule every caller uses (pauseOf, pausedWhy, the views).
  const holds = (r: UsagePauseRecord, projectId: string): boolean => {
    if (!r.projects.includes(projectId) || !onAccount(projectId, r.account)) return false
    return !(r.phase === 'paused' && !running.has(r.account) && working(projectId))
  }
  const holding = (projectId: string): UsagePauseRecord | undefined => [...records.values()].find((r) => holds(r, projectId))

  const view = (r: UsagePauseRecord): UsagePauseView => {
    const { summary: _s, plan: _p, nextCheckAt: _n, cancel: _c, connected: _o, joined: _j, ...v } = r
    // Only the projects it still holds.
    const projects = r.projects.filter((id) => holds(r, id))
    const names = projects.map((id) => info(id)?.name).filter((n): n is string => !!n)
    // Of those, the ones whose work was running when it paused (its orchestrator mid-turn, or workers
    // it stopped; a job you paused yourself isn't one). Idle projects on the account aren't listed.
    const ran = new Set([...(r.plan?.projects ?? []), ...(r.joined ?? [])].filter((p) => p.orchestratorWasBusy || p.interrupted.length).map((p) => p.projectId))
    const working = projects.filter((id) => ran.has(id))
    return { ...v, projects, ...(names.length ? { projectNames: names } : {}), ...(working.length ? { working } : {}) }
  }
  const views = () => [...records.values()].map(view)
  const persist = () => {
    try {
      d.save({ version: 1, pauses: [...records.values()], handled: [...handled].slice(-200) })
    } catch (e) {
      d.log?.(`couldn't save the usage pause: ${(e as Error).message}`)
    }
  }
  const changed = () => {
    persist()
    d.emit(views())
  }

  // ---- Started again (Evani.App restarted while paused) ----
  // Whatever was paused stays paused: hold its messages again. A pause cut off
  // half-way counts as paused (its plan from what was running then). Projects
  // moved to another account meanwhile aren't held: they carry on at the first check.
  // It reads the chats, projects and queue, so with `later` it waits until every
  // module has loaded: run at load, it reached chat.ts before chat.ts had run
  // (an import cycle) and Evani.App 0.2.10 never opened its window
  // (docs/support/invisible-window-recovery.md).
  const startedAgain = () => {
    if (!records.size) return
    for (const r of records.values()) {
      if (r.phase !== 'paused') {
        r.phase = 'paused'
        r.step = undefined
        r.plan ??= planFor(r, null)
      }
      r.nextCheckAt = Math.max(r.nextCheckAt ?? 0, r.resetsAt + graceMs)
    }
    carryOnLater = [...carryOnLater, ...reconcile(true)]
    for (const r of records.values()) d.hold(r.projects, true)
    if (records.size || carryOnLater.length) changed()
  }
  if (d.later) d.later(startedAgain)
  else startedAgain()

  function planFor(r: UsagePauseRecord, shrunk: Parameters<typeof buildPlan>[0]['shrunk']): ResumePlan {
    const mine = new Set(r.projects)
    const summary = r.summary ?? { projects: [], busyOrchestrators: 0, workingAgents: 0, heldMessages: 0 }
    // The orchestrators that were running (they're stopped while paused, and started again on resume).
    const busy = new Set(summary.projects.filter((p) => p.orchestratorBusy).map((p) => p.projectId))
    const chats = r.connected
      ? r.connected.map((projectId) => ({ projectId, connected: true, busy: busy.has(projectId) }))
      : d.chats().filter((c) => mine.has(c.projectId))
    return buildPlan({
      now: d.now(),
      mode: 'now',
      resumeWork: true,
      // Wherever they are now (a project moved away still carries on from this plan).
      projects: r.projects.map(info).filter((p): p is ProjectInfo => !!p),
      chats: chats.filter((c) => mine.has(c.projectId)),
      summary,
      held: {},
      source: 'usage',
      shrunk,
      jobPaused: d.jobPaused,
      stopped: d.stopped
    })
  }

  // The pause's plan, with the projects that joined it.
  function fullPlan(r: UsagePauseRecord): ResumePlan {
    const plan = r.plan ?? planFor(r, null)
    const joined = (r.joined ?? []).filter((j) => !plan.projects.some((p) => p.projectId === j.projectId))
    return joined.length ? { ...plan, projects: [...plan.projects, ...joined] } : plan
  }

  // ---- Projects changing account ----

  // `projectId` moved from `from` to `to` (accounts.ts). It leaves `from`'s
  // pause and carries on as at a reset (carryOn, for the caller to run once the
  // move is done), or joins `to`'s pause if that account is paused too.
  // `message`: something to send it when it starts there (a handoff summary).
  function moved(projectId: string, from: string, to: string | undefined, message?: string, quiet = false): MoveOutcome {
    let entry: ResumePlanProject | undefined
    let left = false
    const old = records.get(from)
    if (old && old.projects.includes(projectId)) {
      left = true
      entry = fullPlan(old).projects.find((p) => p.projectId === projectId)
      drop(old, projectId)
      if (running.has(from)) d.gate([projectId], false)
      // Nothing of this account's left to pause: the pause is over (its window stays handled).
      if (!old.projects.length && !running.has(from)) records.delete(from)
    }
    const target = to !== undefined ? records.get(to) : undefined
    if (target && to !== undefined && target.phase !== 'resuming' && !target.projects.includes(projectId)) {
      // The new account is paused too: wait for its reset.
      target.projects.push(projectId)
      const p = info(projectId)
      const base: ResumePlanProject = entry ?? { projectId, sessionId: p?.sessionId, orchestratorWasBusy: false, interrupted: [] }
      const plan = fullPlan(target)
      const text = message ? [messageFor(plan, base), message].filter(Boolean).join('\n\n') : undefined
      const live = d.chats().some((c) => c.projectId === projectId && c.connected)
      // Started again at the reset if it was running, had work paused, or has a message waiting.
      if (entry || text || live)
        target.joined = [...(target.joined ?? []).filter((j) => j.projectId !== projectId), { ...base, ...(text ? { message: text } : {}) }]
      d.hold([projectId], true)
      if (running.has(to)) d.gate([projectId], true)
      if (live) d.stopChats([projectId])
      changed()
      if (!quiet) d.notice?.(projectId, `Paused: ${label(to) ?? 'this account'} is nearly at its plan usage limit too. Work carries on by itself once it resets.`, 'info')
      return { paused: true, carryOn: null }
    }
    if (!left) return { paused: false, carryOn: null }
    d.hold([projectId], false)
    changed()
    if (to === undefined) return { paused: false, carryOn: null } // the project is gone
    const sub: ResumePlan | null = entry ? { ...(old?.plan ?? fullPlan(old!)), projects: [entry] } : null
    return { paused: false, carryOn: () => carryOn(sub, [projectId], to) }
  }

  // Take a project out of a pause's lists.
  function drop(r: UsagePauseRecord, projectId: string): void {
    r.projects = r.projects.filter((id) => id !== projectId)
    r.joined = r.joined?.filter((p) => p.projectId !== projectId)
    if (r.plan) r.plan = { ...r.plan, projects: r.plan.projects.filter((p) => p.projectId !== projectId) }
  }

  // Every pause against the projects' accounts now: the ones that moved leave
  // it (and carry on, or join their new account's pause), and so do the ones
  // someone carried on with while paused (they're running already: nothing to
  // start, and their messages aren't held any more). Returns what to carry on.
  function reconcile(quiet: boolean): (() => Promise<void>)[] {
    const out: (() => Promise<void>)[] = []
    for (const r of [...records.values()]) {
      if (running.has(r.account)) continue
      for (const id of r.projects.filter((x) => !onAccount(x, r.account))) {
        const to = d.accountOf(id)
        d.log?.(`${id} is on ${to ?? 'no account'} now, not ${r.account}: it leaves the pause`)
        const o = moved(id, r.account, to, undefined, quiet)
        if (o.carryOn) out.push(o.carryOn)
      }
      for (const id of r.projects.filter((x) => !holds(r, x))) {
        d.log?.(`${id} is working again: it leaves ${r.account}'s pause`)
        drop(r, id)
        d.hold([id], false)
        changed()
        if (!quiet) d.notice?.(id, `This project is running again, so it no longer waits for ${label(r.account) ?? 'its account'}'s plan usage limit to reset.`, 'info')
      }
      if (!r.projects.length && records.get(r.account) === r) records.delete(r.account)
    }
    return out
  }

  // ---- Trigger ----

  // A fresh reading for an account.
  function noteUsage(account: string, limits: UsageLimit[]): void {
    const before = latest.get(account)
    latest.set(account, [...limits, ...(before ?? []).filter((l) => !limits.some((x) => x.label === l.label))])
    roomSeen(account, before)
    const cfg = d.settings()
    forgetHandledBelow(account, limits, cfg.percent)
    if (!cfg.enabled || records.has(account) || running.has(account) || deciding.has(account) || d.blocked?.()) return
    const over = overThreshold(limits, cfg.percent, d.now())
    if (!over.length) return
    // Only while something of this account's is running.
    const projects = d.projectsOf(account)
    const live = new Set(d.chats().filter((c) => c.connected).map((c) => c.projectId))
    if (!projects.some((p) => live.has(p.id))) return
    if (d.failover) {
      void trip(account, over, cfg.percent).catch((e) => d.log?.(`the usage failover failed: ${(e as Error).message}`))
      return
    }
    // Once per limit window, and once more when the limit itself is reached (nextTrip).
    const next = nextTrip(account, over, handled)
    if (!next) return
    for (const key of next.keys) handled.add(key)
    const o = next.over
    void pause(account, o.limit, o.percent, o.resetsAt, cfg.percent, { alone: true }).catch((e) => d.log?.(`the usage pause failed: ${(e as Error).message}`))
  }

  // A fresh reading shows room before the limit's own reset time: a usage reset used on claude.ai, or a top-up
  // (2026-11-20: Account 3 reset its week, but its pause only looked again at the old weekly reset, 2½ days
  // away, so its work stayed paused and the bundle kept routing around it). The account's own pause ends now,
  // with the same test as the reset check (tick): below the threshold and Claude says it can run. Another
  // account's pause that waits for the bundle (Automatic) looks again at its next tick, when this account went
  // from over to below the threshold, so its work can move here.
  function roomSeen(account: string, before: UsageLimit[] | undefined): void {
    const now = d.now()
    const merged = latest.get(account) ?? []
    for (const r of [...records.values()]) {
      if (r.phase !== 'paused' || running.has(r.account)) continue
      // Clearly below, not a point of rounding between two kinds of reading (a reset brings the week near 0).
      const roomNow = !overThreshold(merged, r.threshold - EARLY_RELEASE_MARGIN, now).length
      if (!roomNow) continue
      if (r.account === account) {
        if (claudeCapacity({ limits: merged, at: now }, undefined, now).state !== 'available') continue
        d.log?.(`${account}: a fresh reading has room before its ${r.limit} reset: its usage pause ends now`)
        void resume(account, 'reset').catch((e) => d.log?.(`couldn't end the usage pause: ${(e as Error).message}`))
      } else if (d.failover && d.moveProject && before && overThreshold(before, r.threshold, now).length && (r.nextCheckAt ?? 0) > now) {
        r.nextCheckAt = now
        persist()
      }
    }
  }

  // A limit clearly below the threshold again was reset (use only rises inside a window): the window it was
  // handled in (paused once, or carried on in) may trip again. A reset keeps the window's reset time, so
  // without this a second climb to the threshold in the same week paused nothing until the limit itself.
  function forgetHandledBelow(account: string, limits: UsageLimit[], threshold: number): void {
    let dropped = false
    for (const l of limits) {
      const kind = l.label === 'Session' ? 'session' : l.label === 'Week' ? 'week' : null
      const percent = Number(l.percent)
      if (!kind || !Number.isFinite(percent) || percent >= threshold - EARLY_RELEASE_MARGIN) continue
      const prefix = `${account}|${kind}|`
      for (const key of [...handled]) if (key.startsWith(prefix)) { handled.delete(key); dropped = true }
      for (const key of [...stayed]) if (key.startsWith(prefix)) stayed.delete(key)
    }
    if (dropped) persist()
  }

  // The projects on an account with work to carry over: a running orchestrator, or messages waiting.
  function liveOn(account: string): string[] {
    const connected = new Set(d.chats().filter((c) => c.connected).map((c) => c.projectId))
    const held = d.held()
    return d.projectsOf(account).filter((p) => connected.has(p.id) || !!held[p.id]).map((p) => p.id)
  }

  // ---- Failover (Automatic accounts) ----

  // The threshold tripped on an Automatic account: move its running work to the
  // account with the most room, or pause if every account of its kind is near its limit.
  async function trip(account: string, over: ReturnType<typeof overThreshold>, threshold: number): Promise<void> {
    deciding.add(account)
    let decision: FailoverChoice | null = null
    try {
      decision = (await d.failover!(account, threshold)) ?? null
    } catch (e) {
      d.log?.(`couldn't look for another account: ${(e as Error).message}`)
    } finally {
      deciding.delete(account)
    }
    if (records.has(account) || running.has(account) || d.blocked?.()) return
    const o = over[0]
    // "Resume now anyway" keeps the work here below the limit; at the limit itself nothing can run here, so it moves.
    if (decision?.to !== undefined && !over.some((x) => stayed.has(windowKey(account, x.limit, x.resetsAt)) && x.percent < LIMIT_REACHED)) {
      const live = liveOn(account)
      const movable = live.filter((id) => !d.pinned?.(id))
      if (movable.length) {
        d.log?.(`${account} is at ${o.percent}% of its ${o.limit}: moving ${movable.join(', ')} to ${decision.to}`)
        // Pinned ones stay and pause: this window is then handled, as a pause.
        if (movable.length < live.length) handled.add(windowKey(account, o.limit, o.resetsAt))
        return pause(account, o.limit, o.percent, o.resetsAt, threshold, { only: live, switchTo: { id: decision.to, label: decision.toLabel } })
      }
      // Another account has room and nothing here is running or queued (2026-11-22: Account #1 reached its
      // week just as its turns had ended, so this fell through to a pause of all 16 of its projects until
      // its reset, with Account #2 and #3 still below the line). Nothing to hold: each project starts on an
      // account with room when it next runs (placement, accountContinuation.ts), and running work trips this again.
      if (!live.length) {
        d.log?.(`${account} is at ${o.percent}% of its ${o.limit}, nothing of it is running or queued, and ${decision.to} has room: no pause`)
        return
      }
    }
    // Nowhere to go (or only pinned work): the pause, once per limit window (and once more at the limit itself).
    const next = nextTrip(account, over, handled)
    if (!next) return
    for (const key of next.keys) handled.add(key)
    const first = next.over
    const pool = decision && decision.to === undefined ? decision : undefined
    return pause(account, first.limit, first.percent, first.resetsAt, threshold, pool ? { pool } : decision ? {} : { alone: true })
  }

  // Move a paused (or pausing) account's projects to `to`, each with its
  // conversation: moved() takes each out of the pause and carries its work on there.
  async function moveAway(r: UsagePauseRecord, to: string, toLabel: string, ids: string[]): Promise<void> {
    if (!d.moveProject || !ids.length) return
    const note = switchedNote(toLabel, label(r.account) ?? 'its previous account')
    // The resume message says it moved (moved() copies the plan for each project as it goes).
    r.plan = { ...(r.plan ?? planFor(r, null)), switchedTo: toLabel }
    try {
      for (const id of ids) {
        if (!r.projects.includes(id)) continue
        try {
          await d.moveProject(id, to, note)
        } catch (e) {
          d.log?.(`couldn't move ${id} to ${to}: ${(e as Error).message}`)
        }
      }
    } finally {
      // What's left (couldn't move, or pinned) waits for the reset as a pause.
      if (r.plan) {
        const { switchedTo: _s, ...plan } = r.plan
        r.plan = plan
      }
    }
  }

  // ---- The pause ----

  interface PauseOptions {
    only?: string[] // these projects of the account (default: all of them)
    switchTo?: { id: string; label: string } // failover: move them there at the safe point
    pool?: Extract<FailoverChoice, { exhausted: true }> // every account of the bundle is near its limit
    alone?: boolean // no other account to move to (only one of its kind, or Manual)
  }

  async function pause(account: string, limit: UsageLimitKind, percent: number, resetsAt: number, threshold: number, opts: PauseOptions = {}): Promise<void> {
    running.add(account)
    // The projects on this account now. `r.projects` follows moves while it
    // pauses (a project moved away isn't stopped); `projects` is what was held and gated.
    const projects = opts.only ?? d.projectsOf(account).map((p) => p.id)
    const switchTo = opts.switchTo
    // Failover: only pinned ones pause (and get notes); the rest move.
    const moving = switchTo ? projects.filter((id) => !d.pinned?.(id)) : []
    const staying = projects.filter((id) => !moving.includes(id))
    // The whole bundle is near its limit: it waits for the first account to come free (if before its own reset).
    const free = opts.pool?.firstFree
    const firstFree = free && free.at > d.now() && free.at <= resetsAt ? free : undefined
    const r: UsagePauseRecord = {
      account,
      ...(label(account) ? { accountLabel: label(account) } : {}),
      limit,
      percent,
      threshold,
      resetsAt: firstFree?.at ?? resetsAt,
      pausedAt: d.now(),
      phase: 'pausing',
      step: switchTo ? `switching to ${switchTo.label} at a safe point…` : 'pausing work at a safe point…',
      projects: [...projects],
      ...(switchTo ? { switchTo: switchTo.label } : {}),
      ...(opts.alone ? { alone: true } : {}),
      ...(d.bundleName?.(account) ? { bundle: d.bundleName(account) } : {}),
      ...(opts.pool ? { pool: { accounts: opts.pool.accounts, ...(firstFree ? { firstLabel: firstFree.label } : {}) } } : {})
    }
    const mine = () => new Set(r.projects)
    records.set(account, r)
    changed()
    try {
      // Nothing new starts on this account: messages are held (your own only until it has settled).
      d.settling?.(projects, true)
      d.hold(projects, true)
      d.releaseWaits?.(projects)
      r.connected = d.chats().filter((c) => c.connected && mine().has(c.projectId)).map((c) => c.projectId)
      const counted = summarizeWork(d.projectsOf(account), d.chats(), d.activities(), d.held())
      const all = d.liveAgents ? onlyLiveAgents(counted, d.liveAgents([...r.projects])) : counted
      r.summary = { ...all, projects: all.projects.filter((p) => mine().has(p.projectId)) }
      // Notes and compactions only for work that waits: moved work carries on with its context.
      const shrinker = staying.length ? (d.shrinker?.(account, staying, limit, percent) ?? null) : null
      if (shrinker) {
        shrinkers.set(account, shrinker)
        await shrinker.prepare(r.summary, 'usage').catch(() => {})
      }
      if (moving.length) d.gate(moving, true, 'switch')
      if (staying.length) d.gate(staying, true)
      d.releasePermissions?.([...r.projects])
      // The safe point: no step running, and the workers have ended their turn (notes written).
      await safePoint(r, shrinker)
      r.phase = 'tidying'
      r.step = 'stopping work…'
      changed()
      await d.interrupt([...r.projects])
      let shrunk = null
      if (shrinker && !r.cancel) {
        const run = shrinker.finish('usage', (p: ShrinkProgress) => {
          r.step = shrinkStep(p)
          d.emit(views())
        })
        shrunk = await run.done.catch(() => null)
      }
      r.shrink = shrunk?.summary
      r.plan = planFor(r, shrunk)
      // Failover: each moves with its conversation and carries on there at once (moved()).
      if (switchTo && !r.cancel) await moveAway(r, switchTo.id, switchTo.label, moving)
      // Nothing runs while paused (no "finished" notices starting turns).
      d.stopChats(r.projects.filter((id) => d.chats().some((c) => c.projectId === id && c.connected)))
    } finally {
      shrinkers.delete(account)
      d.gate(projects, false)
      r.phase = 'paused'
      r.step = undefined
      delete r.switchTo // what's left waits as a pause
      r.nextCheckAt = r.resetsAt + graceMs // its own reset, or the bundle's first account to come free
      // The trip has just looked at the other accounts: the next look for room is after the first gap.
      forget(account)
      looks.set(account, 1)
      lookedAt.set(account, d.now() + gap(0))
      running.delete(account)
      // Every project moved away while it paused: nothing left to hold.
      if (!r.projects.length) records.delete(account)
      changed()
      d.settling?.(projects, false) // settled: your own messages go now, and the project carries on (reconcile)
    }
    if (!records.has(account)) return
    if (r.cancel) return resume(account, 'manual')
    if (showsCard(r)) d.notify?.(view(r)) // no desktop notification while the work could still move
    const where = label(account) ? `${label(account)} is` : 'this account is'
    const text = r.pool ? poolWaitText(r, d.now()) : `Paused: ${where} nearly at its plan usage limit. Work carries on by itself once the limit resets.`
    for (const id of r.projects) {
      if (r.plan?.projects.some((p) => p.projectId === id)) d.notice?.(id, text, 'info')
    }
  }

  function safePoint(r: UsagePauseRecord, shrinker: PauseShrinker | null): Promise<void> {
    const started = d.now()
    const stepTimeout = d.stepTimeoutMs ?? STEP_TIMEOUT_MS
    return new Promise((resolve) => {
      let stopPolling: (() => void) | null = null
      const check = () => {
        // Steps running, and workers still ending their turn.
        const steps = d.inFlight(r.projects) + (d.liveAgents?.(r.projects).length ?? 0)
        const writing = shrinker?.writing() ?? 0
        // Steps that won't finish are stopped anyway after the timeout; notes have their own deadline.
        if (r.cancel || ((!steps || d.now() - started >= stepTimeout) && !writing)) {
          stopPolling?.()
          resolve()
          return
        }
        const p = shrinker?.progress()
        const step = p?.notes.total && writing ? shrinkStep(p) : `pausing ${plural(Math.max(steps, writing), 'agent')} at a safe point…`
        if (step !== r.step) {
          r.step = step
          d.emit(views())
        }
      }
      stopPolling = d.every(POLL_MS, check)
      check()
    })
  }

  // ---- Resume ----

  // Start the plan's orchestrators again (the labelled resume message, then a
  // note in the chat), for the projects in `ids` that are on `account` now;
  // held messages follow once their orchestrator is ready.
  // `auto`: Evani.App carried on by itself (the reset, room elsewhere): its line says so, and on which account.
  async function carryOn(plan: ResumePlan | null, ids: string[], account: string, auto = false): Promise<void> {
    const known = new Set(d.projectsOf(account).map((p) => p.id))
    const opened = new Set<string>()
    for (const listed of plan?.projects ?? []) {
      if (!ids.includes(listed.projectId) || !known.has(listed.projectId)) continue
      try {
        // Each paused worker: resumed with its context, or carried on by a fresh one.
        const prepared = await prepareWorkers(d, plan!, listed)
        await d.openChat(prepared.projectId)
        opened.add(prepared.projectId)
        // A helper stopped while its orchestrator was being opened is left out too (a Stop holds, stopHold.ts).
        const p = withoutStopped(d, prepared)
        const message = messageFor(plan!, p)
        // The fresh workers this message asks for (no context to resume, or a handoff note): the start check
        // lets exactly these through (2026-11-23: all four were refused, "no request is attached to this turn").
        const fresh = p.interrupted.filter((a) => a.note || a.continuation).map((a) => a.task).filter(Boolean)
        if (message && fresh.length) d.carryOns?.(p.projectId, fresh)
        if (message) await d.sendMessage(p.projectId, message)
        // Moved to another account: its one "Switched to …" line is posted by the move.
        if (!plan!.switchedTo) {
          const note = resumeNotice(plan!, p)
          // Opening it may have placed it on another account of the bundle with room (accountContinuation.ts).
          const text = auto ? note.text.replace(/^Resumed after the usage pause\./, resumedNote(label(d.accountOf(p.projectId) ?? account))) : note.text
          d.notice?.(p.projectId, text, note.tone)
        }
      } catch (e) {
        d.log?.(`couldn't resume ${listed.projectId}: ${(e as Error).message}`)
      }
    }
    // Messages you sent meanwhile go once their orchestrator is ready.
    const held = d.held()
    for (const id of ids) {
      if (held[id] && !opened.has(id) && known.has(id)) await d.openChat(id).catch(() => {})
    }
  }

  async function resume(account: string, why: 'reset' | 'manual'): Promise<void> {
    const r = records.get(account)
    if (!r) return
    if (running.has(account)) {
      // Still pausing: finish quickly (skip the notes), then resume.
      if (why === 'manual') {
        r.cancel = true
        shrinkers.get(account)?.skip()
      }
      return
    }
    if (r.phase === 'resuming') return
    running.add(account)
    r.phase = 'resuming'
    changed()
    try {
      if (why === 'manual') {
        // You chose to carry on: this window (and the other limit's, if it's
        // over too) won't pause again.
        for (const key of [windowKey(account, r.limit, r.resetsAt), ...overThreshold(latest.get(account) ?? [], r.threshold, d.now()).map((o) => windowKey(account, o.limit, o.resetsAt))]) {
          handled.add(key)
          stayed.add(key)
        }
      }
      if (why === 'reset') d.log?.(`${account}: its limit has room again: carrying on ${r.projects.join(', ')}`)
      await carryOn(fullPlan(r), [...r.projects], account, why === 'reset')
    } finally {
      records.delete(account)
      forget(account)
      running.delete(account)
      d.hold(r.projects, false)
      changed()
    }
  }

  // Look for the reset (every 30 seconds or so).
  async function tick(): Promise<void> {
    // Projects that left a pause at start-up, or moved some other way: they carry on now.
    const later = [...carryOnLater, ...reconcile(false)]
    carryOnLater = []
    for (const go of later) await go().catch((e) => d.log?.(`couldn't carry on a moved project: ${(e as Error).message}`))
    // Wall clock, read now: a PC that slept through a reset (no tick ran) acts on it at this first tick.
    const now = d.now()
    for (const account of [...looks.keys()]) if (!records.has(account)) forget(account)
    for (const r of [...records.values()]) {
      if (r.phase !== 'paused' || running.has(r.account)) continue
      const movable = r.projects.filter((id) => !d.pinned?.(id))
      if (now < (r.nextCheckAt ?? r.resetsAt + graceMs)) {
        // Every waiting pause, one waiting for the whole bundle too, looks for room elsewhere at growing gaps, not
        // only at a reset time read when it began (2026-11-23: #3 came back an hour after the pause, which waited
        // for #3's old reset almost five hours later). Only one with no other account to go to just waits.
        if (r.alone || !d.failover || !d.moveProject || !movable.length || now < (lookedAt.get(r.account) ?? 0)) continue
        const n = looks.get(r.account) ?? 0
        looks.set(r.account, n + 1)
        lookedAt.set(r.account, now + gap(n))
        const choice = await Promise.resolve(d.failover(r.account, r.threshold)).catch(() => null)
        if (records.get(r.account) !== r || r.phase !== 'paused' || running.has(r.account)) continue
        if (choice?.to !== undefined) {
          d.log?.(`${r.account}'s pause: ${choice.to} has room, moving ${movable.join(', ')} there`)
          // Room elsewhere: the bundle isn't out any more (no "all accounts" card while it moves or retries).
          if (r.pool) {
            delete r.pool
            changed()
          }
          await moveAway(r, choice.to, choice.toLabel, movable)
          if (records.get(r.account) === r) d.log?.(`${r.account}'s pause: ${r.projects.join(', ')} couldn't move yet; looking again in ${Math.round(gap(n) / 60_000)} min`)
        } else if (choice) {
          // Every account is out of room now: the card says so, and it waits for the first to come free.
          const free = choice.firstFree && choice.firstFree.at > d.now() && choice.firstFree.at <= r.resetsAt ? choice.firstFree : undefined
          r.pool = { accounts: choice.accounts, ...(free ? { firstLabel: free.label } : {}) }
          if (free) Object.assign(r, { resetsAt: free.at, nextCheckAt: free.at + graceMs })
          changed()
        }
        continue
      }
      // One check at a time; still limited (or no reading), the next after a growing gap.
      const c = checks.get(r.account) ?? 0
      checks.set(r.account, c + 1)
      r.nextCheckAt = now + gap(c)
      // Automatic accounts: another account may have come free first (the pool's first reset): move there.
      let pool: FailoverChoice | null = null
      if (d.failover && d.moveProject && movable.length) {
        pool = await Promise.resolve(d.failover(r.account, r.threshold)).catch(() => null)
        if (pool?.to !== undefined) {
          if (r.pool) delete r.pool // room elsewhere: the bundle isn't out
          await moveAway(r, pool.to, pool.toLabel, movable)
          if (records.get(r.account) !== r) continue // every project moved: the pause is over
        }
      }
      const limits = await d.freshUsage(r.account, Math.min(now, r.resetsAt)).catch(() => null)
      if (!limits) {
        d.log?.(`${r.account}: no usage reading at its check; looking again in ${Math.round(gap(c) / 60_000)} min`)
        persist()
        continue
      }
      const over = overThreshold(limits, r.threshold, d.now())
      if (!over.length) {
        if (claudeCapacity({ limits, at: d.now() }, undefined, d.now()).state !== 'available') {
          persist()
          continue
        }
        await resume(r.account, 'reset')
        continue
      }
      // Still over (e.g. the week is too): wait for that one, or for the first account of the bundle to come free.
      const o = over[0]
      handled.add(windowKey(r.account, o.limit, o.resetsAt))
      const free = pool && pool.to === undefined ? pool.firstFree : undefined
      const first = free && free.at > d.now() && free.at < o.resetsAt ? free : undefined
      const resetsAt = first?.at ?? o.resetsAt
      if (pool && pool.to === undefined) r.pool = { accounts: pool.accounts, ...(first ? { firstLabel: first.label } : {}) }
      // The reading names a reset still to come: wait for it (room elsewhere is still looked for, above). It
      // names none, or one already past (a reading that lags behind the reset): look again after the growing gap.
      const named = limitResetAt(limits, o.limit)
      const ahead = first !== undefined || (named !== undefined && named > d.now() + gap(c))
      const nextCheckAt = ahead ? Math.max(resetsAt + graceMs, d.now() + gap(c)) : d.now() + gap(c)
      d.log?.(`${r.account}: still at ${Math.round(o.percent)}% of its ${o.limit}; next check ${new Date(nextCheckAt).toISOString()}`)
      Object.assign(r, { limit: o.limit, percent: o.percent, resetsAt, nextCheckAt })
      changed()
    }
  }

  // "Keep paused": fold the banner away (it still resumes at the reset).
  function keepPaused(account: string): void {
    const r = records.get(account)
    if (!r) return
    r.folded = true
    changed()
  }

  // Why a project's work is paused right now, or null. Only while it's on the paused account.
  function pausedWhy(projectId: string): string | null {
    const r = holding(projectId)
    if (!r) return null
    if (r.switchTo) return `Moving to ${r.switchTo}: ${label(r.account) ?? 'its account'} is nearly at its plan usage limit; work carries on there in a moment.`
    if (r.pool) return poolWaitText(r, d.now())
    const where = label(r.account) ? ` on ${label(r.account)}` : ''
    return `Paused: plan usage${where} is at ${Math.round(r.percent)}% of the ${r.limit}; work carries on once it resets.`
  }

  return {
    noteUsage,
    tick,
    // A project moved to another account (accounts.ts switchProjectAccount).
    moved: (projectId: string, from: string, to: string, message?: string) => moved(projectId, from, to, message),
    resumeNow: (account: string) => resume(account, 'manual'),
    keepPaused,
    pausedWhy,
    // The usage pause holding this project now (pausing, paused or resuming), or null.
    pauseOf: (projectId: string): UsagePauseView | null => {
      const r = holding(projectId)
      return r ? view(r) : null
    },
    views,
    isPausing: (account: string) => running.has(account),
    // Deciding, pausing, moving or holding this account's work right now.
    handling: (account: string) => deciding.has(account) || running.has(account) || records.has(account)
  }
}

export type UsagePauseController = ReturnType<typeof createUsagePause>


// The one-run release grant's store (ASK-26; which steps it covers: src/shared/launchPadGrant.ts; docs/launch-pad.md
// "Start means live"). Electron-free: tests/launchPadGrant.test.mjs.
//
//   Made     only by the owner's Start press on Launch Pad's App update release card: launchPadCore.ts start, after
//            launchPadOwnerAllowed (the visible Launch Pad tab, on the owner PC, in the Evani.App source project), a real
//            click on that tab (the window's user activation, which no page, tab or agent can make up) and the tab's page
//            being exactly the Launch Pad this Evani.App ships (`pinned`: every file its frame was served matched
//            src/shared/launchPadTemplate.ts, customTabsCore.ts). issue() checks that press again. No tool, MCP server, IPC
//            channel or agent message reaches issue() (the test reads the source).
//   Bound    to that press's saved request (its submission id), the version he picked, the version before it, and a
//            one-time token that only the brief that press sent carries. Once its helper starts, to that helper's run: the
//            first run filed under the request whose start brief carries the token (AgentRun.launchPadToken, activity.ts).
//            A run that carries it on after a hand-over (its `continues` link, filed under the same request, the run before
//            it handed over) takes its steps under it too; nothing else does: not the orchestrator, not another helper, not
//            a helper's own helper.
//   Held     in memory only: never written to disk or sent anywhere. An app restart drops it (the steps then ask again).
//   Ends     for good as soon as any run of it ends without handing over (finished, stopped, failed, archived or reported
//            its "Launch Pad result:" line), when no helper started within NO_HELPER_MS, when a new press replaces it, or
//            MAX_GRANT_MS after the press. sweep() runs on every change of the project's threads (launchPadGrant.ts), so a
//            run's end ends it at once; a run picked back up after it finished never finds it again. Never revived.
//   Backstop (the second review's S6): the end above doesn't rest on every run end being announced. On every use and
//            sweep the grant also reads its runs' own record against what it saw when each joined: a final report written
//            since, or another session, means that run ended at some point (a run woken after an end nobody read), and
//            the grant ends; a run id it has ever seen ended is refused for good, even after it is woken; and when the
//            grant hasn't seen its run live for STALE_MS (no sweep, no step), it ends. MAX_GRANT_MS stays the hard cap.
//            A run that is only paused (the owner's Pause) or waiting for its own background work (a Codemagic build,
//            a Sandbox test: run.now WAITING_OWN_WORK) is the same run, still live (the third review's S3): its new
//            last words don't end the grant unless they read as a final report, and the 3-hour clock doesn't run
//            while it waits: while it is waiting now, or was waiting when last seen and has taken no more than
//            QUIET_STEPS steps since (woken by that work's end just now). A run that stopped waiting and went on working
//            unseen for 3 hours ends it (the fourth review's S6), and every look that sees it not waiting clears the
//            mark. MAX_GRANT_MS and NO_HELPER_MS still hold. By design a helper can hold the grant up to MAX_GRANT_MS by ending its turns waiting on a
//            background task of its own; the grant still covers only its own release steps (docs/launch-pad.md).
//   Pins     the main branch's commit at the press (pinMain: Evani.App's own record of the main branch, which the
//            project folder must be on, and which must contain the last release's tag; the fourth review's S5): a release
//            command is covered only when its folder's release scripts and npm scripts are that commit's (the third
//            review's S2). An older version of them, or anything merged into the main branch later, never counts.
//   Runs     a covered release command only as Evani.App's own line (tools: the trusted Node and Git, launchPadToolsCore.ts;
//            src/shared/launchPadGrant.ts releaseRunLine): without them it isn't covered and its card shows.
//   Answers  only an Allow card for a step that run takes itself, when the step is the release's own publish or deploy
//            command for that version, in this project's own folder or worktree (releaseStepOf). Everything else asks.

import { releaseFolderKey, releaseRunLine, releaseStepOf, type ReleaseTarget, type RunTools } from '../shared/launchPadGrant'
import { RELEASE_RESULT_PREFIX } from '../shared/launchPad'
import { looksLikeFinalReport, saysOwnRunStillGoing } from '../shared/finalReport'
import { WAITING_OWN_WORK } from './workerPauseCore'

export const MAX_GRANT_MS = 24 * 60 * 60 * 1000
export const NO_HELPER_MS = 6 * 60 * 60 * 1000 // as launchPadCore.ts WAIT_LIMIT_MS: no helper by then, "No helper started for it"
// Longer than any one quiet stretch of a live release run (a Codemagic build or a Sandbox test in the background, with
// the helper's own Monitor and steps in between, each of which sweeps); shorter than a run that ended and was woken later.
export const STALE_MS = 3 * 60 * 60 * 1000
// A run seen waiting and woken by its own work's end takes a step or two before the first look (its first tool call
// and the step being asked about); more than this while unseen means it stopped waiting long before.
export const QUIET_STEPS = 3

/** What the Start press hands over: who allowed it, whether it was a real click on Evani.App's own Start, and what it started. */
export interface OwnerPress {
  projectId: string
  submissionId: string
  version: string
  previous: string // the version that was current when he pressed (the release's "old")
  token: string // the one-time token in the brief this press sent
  area: string
  ownerAllowed: boolean // launchPadOwnerAllowed passed for this call
  gesture: boolean // the window saw a real click on the visible Launch Pad tab just now
  pinned: boolean // the tab's page is exactly the Launch Pad this Evani.App ships (customTabsCore.ts)
  projectPath?: string // the project folder: its main branch's commit is pinned at the press
}

/** The main branch and its commit at the press (launchPadGitCore.ts MainPin). */
export interface GrantPin { branch: string; commit: string }

/** The bits of a helper's run (AgentRun) the grant reads. */
export interface GrantRun {
  id: string
  startedAt: number
  endedAt?: number
  archived?: unknown
  handedOver?: boolean
  continues?: string
  summary?: string
  launchPadToken?: string
  end?: { kind?: string } | null
  submittedRequest?: { submissionId?: string } | null
  sessionId?: string
  workerSessionId?: string
  codexThreadId?: string
  now?: string // what it is doing (WAITING_OWN_WORK: paused for its own background work)
  steps?: number // its tool calls so far
  paused?: boolean // the owner paused it
}

export type GrantAnswer =
  // push: Evani.App pushes itself and the step only shows the result. macCheck: Evani.App runs the Mac check itself
  // first and the step goes ahead only on its pass (chat.ts; src/shared/launchPadGrant.ts).
  // runLine: the line the step runs in place of the helper's own (Evani.App's own, with the trusted node).
  | { allowed: true; version: string; runId: string; commands: string[]; folder: string; operation: string; push?: ReleaseTarget; macCheck?: ReleaseTarget; runLine?: string }
  | { allowed: false; why: string }

export interface GrantState {
  version: string
  live: boolean
  runId?: string
  ended?: string
}

interface Grant {
  projectPath?: string
  lifetime: AbortController
  bashStartedAt?: number
  operations: Set<string>
  projectId: string
  submissionId: string
  version: string
  previous: string
  token: string
  issuedAt: number
  pin: GrantPin | null // the main branch's commit at the press (null: it couldn't be read; no release command is covered)
  runId?: string
  ended?: { at: number; why: string }
  // The backstop: each run's record when it joined (its report and session), the run ids seen ended, when last seen live.
  joined: Map<string, { summary: string; session?: string }>
  dead: Set<string>
  liveAt: number
  quiet?: boolean // when last seen, its run was only paused or waiting for its own background work
  steps?: number // its runs' tool calls when last seen
}

const sessionOf = (r: GrantRun): string | undefined => {
  const s = r.workerSessionId || r.sessionId
  return typeof s === 'string' && s ? s : undefined
}

const SEMVER = /^\d+\.\d+\.\d+$/
const SUBMISSION = /^[\w-]{4,100}$/ // a saved request's id (a UUID in the app)
export const LAUNCH_PAD_TOKEN = /^lp-[0-9a-f]{24}$/
const endedWhy = (g: Grant): string | undefined => g.ended?.why
const reported = (r: GrantRun): boolean => String(r.summary ?? '').toLowerCase().includes(RELEASE_RESULT_PREFIX.toLowerCase())
// Live but quiet: the owner paused it, or it waits for its own background work (activity.ts SubagentStop). Not an end.
const waitingLive = (r: GrantRun): boolean => !r.endedAt && (r.paused === true || r.now === WAITING_OWN_WORK)

export interface GrantDeps {
  now(): number
  runs(projectId: string): GrantRun[]
  log?(line: string): void
  // The folders a covered step may run in (the app: this project, or a worktree git says is this repository's).
  isReleaseFolder?(projectPath: string, folder: string): boolean
  // That folder's origin pushes to the private GitHub copy (the app asks git).
  isPrivateOrigin?(folder: string): boolean
  // Why that folder's git settings could still bend the push (null: none; the app asks git). Unset: never covered.
  pushConfigRisk?(folder: string): string | null
  // Why that folder's release scripts aren't the main branch's as pinned at the press (null: they are; the app asks
  // git). Unset, or no pin: never covered.
  releaseScriptsRisk?(projectPath: string, folder: string, pin: GrantPin | null): string | null
  // The main branch and its commit now (the app asks git in the project folder), read once at the press, or why not.
  // `previous`: the version current at the press, whose release tag the main branch must contain.
  pinMain?(projectPath: string, previous: string): GrantPin | { why: string } | null
  // The trusted node, Git's env, tail and head, and Windows' own variables (the app: launchPadToolsCore.ts). Unset or
  // null: no release command is covered (the push and the Mac check have their own).
  tools?(): RunTools | null
}

export function createLaunchPadGrants(d: GrantDeps) {
  // One grant per project: a release job runs alone (a second Start is refused while one waits or runs).
  const grants = new Map<string, Grant>()

  const end = (g: Grant, why: string): void => {
    if (g.ended) return
    g.ended = { at: d.now(), why }
    g.lifetime.abort()
    d.log?.(`Launch Pad release grant for ${g.version} ended: ${why}.`)
  }

  /** The owner's press makes it (see the top of this file). False: nothing was made. */
  function issue(press: OwnerPress): boolean {
    if (!press || press.area !== 'app-release' || press.ownerAllowed !== true || press.gesture !== true || press.pinned !== true) return false
    if (typeof press.projectId !== 'string' || !press.projectId) return false
    if (typeof press.submissionId !== 'string' || !SUBMISSION.test(press.submissionId)) return false
    if (typeof press.version !== 'string' || !SEMVER.test(press.version)) return false
    if (typeof press.previous !== 'string' || !SEMVER.test(press.previous) || press.previous === press.version) return false
    if (typeof press.token !== 'string' || !LAUNCH_PAD_TOKEN.test(press.token)) return false
    const old = grants.get(press.projectId)
    if (old) end(old, 'a new Start press replaced it')
    const at = d.now()
    // The main branch's release scripts as they are now, at the press (S2): read once, never again for this grant.
    let pin: GrantPin | null = null
    let why = 'the main branch couldn’t be read at the press'
    try {
      const p = typeof press.projectPath === 'string' && press.projectPath ? d.pinMain?.(press.projectPath, press.previous) : null
      if (p && 'why' in p) why = String(p.why)
      else pin = p && typeof p.branch === 'string' && typeof p.commit === 'string' ? { branch: p.branch, commit: p.commit } : null
    } catch {
      pin = null
    }
    if (!pin) d.log?.(`Launch Pad release grant for ${press.version}: ${why}, so its release commands will ask.`)
    grants.set(press.projectId, { projectId: press.projectId, projectPath: press.projectPath, lifetime: new AbortController(), operations: new Set(), submissionId: press.submissionId, version: press.version, previous: press.previous, token: press.token, issuedAt: at, pin, joined: new Map(), dead: new Set(), liveAt: at })
    return true
  }

  // The runs under the grant: its bound run and the runs that carry it on after a hand-over, under the same request.
  // Binds its helper when there is none yet. Ends the grant when any of its runs ended without handing over. Null: none now.
  function chainOf(g: Grant): GrantRun[] | null {
    if (g.ended) return null
    const now = d.now()
    if (now - g.issuedAt > MAX_GRANT_MS) {
      end(g, 'its time limit passed')
      return null
    }
    // The backstop's clock: a bound grant that hasn't seen its run live (no sweep, no step) for STALE_MS ends, unless its
    // run is only paused or waiting for its own background work now, or was when last seen and has barely moved since
    // (S3: a long build's quiet stretch, woken by that work's end; the fourth review's S6: a run that stopped waiting and
    // worked on unseen doesn't keep the mark).
    const unseen = !!g.runId && now - g.liveAt > STALE_MS
    const mine = d.runs(g.projectId).filter((r) => r && typeof r.id === 'string' && r.id !== 'orchestrator' && r.submittedRequest?.submissionId === g.submissionId)
    if (!g.runId) {
      // Its helper: the first run filed under the request, started after the press, whose start brief carries the token.
      const inTime = mine.filter((r) => r.launchPadToken === g.token && Number.isFinite(r.startedAt) && r.startedAt >= g.issuedAt && r.startedAt - g.issuedAt <= NO_HELPER_MS)
      if (!inTime.length) {
        if (now - g.issuedAt > NO_HELPER_MS) end(g, 'no helper started for the release')
        return null
      }
      g.runId = [...inTime].sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : 1))[0].id
    }
    const first = mine.find((r) => r.id === g.runId)
    if (!first) {
      end(g, 'its run is no longer filed under the release')
      return null
    }
    // The host capability belongs to one process. A handover or an in-place restart
    // must not turn it back into a general card answer for the successor.
    if (g.bashStartedAt !== undefined && (first.startedAt !== g.bashStartedAt || first.launchPadToken !== g.token || first.handedOver)) {
      end(g, 'the designated Bash worker changed')
      return null
    }
    const chain = [first]
    const ids = new Set([first.id])
    for (let grew = true; grew; ) {
      grew = false
      for (const r of mine) {
        // Only a carry-on of a run that handed over (a fresh helper after a usage limit, a long memory or a worker switch).
        const from = chain.find((c) => c.id === r.continues)
        if (!ids.has(r.id) && from && from.handedOver === true) {
          chain.push(r)
          ids.add(r.id)
          grew = true
        }
      }
    }
    for (const r of chain) {
      if (r.end?.kind === 'stopped' || r.end?.kind === 'failed') {
        end(g, r.end.kind === 'stopped' ? 'its run was stopped' : 'its run failed')
        return null
      }
      if (r.archived) {
        end(g, 'its run was archived')
        return null
      }
      // Its report is in (Published, Built or Stopped at a check): the release run is over, even if it is woken again.
      if (reported(r)) {
        end(g, 'its run reported how the release ended')
        return null
      }
      if (r.endedAt && r.handedOver !== true) {
        end(g, 'its run ended')
        return null
      }
      // The backstop (S6): read the run's own record against what it was when it joined, so an end nobody announced
      // (the run then woken again) still ends the grant. A run that handed over is over for good either way.
      if (r.endedAt || r.handedOver === true) g.dead.add(r.id)
      const seen = g.joined.get(r.id)
      const session = r.codexThreadId || sessionOf(r)
      if (!seen) {
        g.joined.set(r.id, { summary: String(r.summary ?? ''), ...(session ? { session } : {}) })
        continue
      }
      if (r.handedOver === true) continue
      const summary = String(r.summary ?? '')
      if (summary !== seen.summary) {
        // Paused (the owner's Pause) or waiting for its own background work, its turn's last words become its summary:
        // the same run, still live (S3), unless those words read as a final report (and not as a note that its own
        // background run is still going, src/shared/finalReport.ts saysOwnRunStillGoing).
        if (!waitingLive(r) || (looksLikeFinalReport(summary) && !saysOwnRunStillGoing(summary))) {
          end(g, 'its run wrote a final report since it started (it ended at some point)')
          return null
        }
        seen.summary = summary
      }
      if (seen.session && (session || g.bashStartedAt !== undefined) && session !== seen.session) {
        end(g, 'its run moved to another session (it ended at some point)')
        return null
      }
      if (session && !seen.session) seen.session = session
    }
    const quiet = chain.some(waitingLive)
    const steps = chain.reduce((n, r) => n + (typeof r.steps === 'number' && Number.isFinite(r.steps) ? r.steps : 0), 0)
    const wokenJustNow = g.quiet === true && (g.steps === undefined || steps - g.steps <= QUIET_STEPS)
    if (unseen && !quiet && !wokenJustNow) {
      end(g, 'it hadn’t seen its run live for 3 hours')
      return null
    }
    if (!chain.some((r) => !r.endedAt)) {
      g.quiet = quiet // a look that sees it not waiting clears the mark (S6)
      return null // handed over, the fresh helper not started yet
    }
    g.liveAt = now
    g.quiet = quiet
    g.steps = steps
    return chain
  }

  /** The grant's answer for one step's card: allowed only for its own run's release publish and deploy commands. */
  function checkStep(projectId: string, agentId: string | undefined, tool: string, input: unknown, projectPath: string, binding?: Grant): GrantAnswer {
    try {
      const g = grants.get(projectId)
      if (!g || g.ended) return { allowed: false, why: 'no Launch Pad release is running here' }
      if (g.bashStartedAt !== undefined && binding !== g) return { allowed: false, why: 'this release uses its own protected Bash tool' }
      if (!agentId || agentId === 'orchestrator') return { allowed: false, why: 'only the release helper’s own steps are covered' }
      const chain = chainOf(g)
      // chainOf may have ended it just now (read again, not narrowed from the check above).
      const ended = endedWhy(g)
      if (!chain) return { allowed: false, why: ended ? `the release grant ended (${ended})` : 'the release helper hasn’t started' }
      const run = chain.find((r) => r.id === agentId)
      if (!run) return { allowed: false, why: 'this step isn’t the release helper’s own' }
      if (run.endedAt || run.archived || g.dead.has(run.id)) return { allowed: false, why: 'this run has ended' }
      const step = releaseStepOf(
        tool,
        input,
        {
          version: g.version,
          previous: g.previous,
          isReleaseFolder: (folder) => d.isReleaseFolder?.(projectPath, folder) === true,
          isPrivateOrigin: (folder) => d.isPrivateOrigin?.(folder) === true,
          // Fail closed: no reader, or one that throws, refuses (releaseStepOf reads a throw as a refusal too).
          pushConfigRisk: (folder) => (d.pushConfigRisk ? d.pushConfigRisk(folder) : 'its git settings weren’t checked'),
          releaseScriptsRisk: (folder) => (d.releaseScriptsRisk ? d.releaseScriptsRisk(projectPath, folder, g.pin) : 'its release scripts weren’t checked')
        },
        projectPath
      )
      if (!step.covered) return { allowed: false, why: step.why }
      // A release command runs only as Evani.App's own line, with the trusted node (the fourth review's S2).
      let runLine: string | undefined
      if (step.run) {
        let tools: RunTools | null = null
        try {
          tools = d.tools?.() ?? null
        } catch {
          tools = null
        }
        if (!tools) return { allowed: false, why: 'Evani.App hasn’t found Node.js and Git for Windows in their install folders with valid signatures, so it can’t run the release command itself' }
        runLine = releaseRunLine(step.run, tools)
      }
      // Use the resolved script, so npm, node, alternate flags and output filters can't repeat a send.
      const operation = step.push ? 'push' : step.run?.argv[step.run.argv[1] === 'scripts/run-low.mjs' ? 3 : 1]
      if (!operation || g.operations.has(operation)) return { allowed: false, why: 'this release step was already taken or could not be identified' }
      return { allowed: true, version: g.version, runId: run.id, commands: step.commands, folder: step.folder, operation, ...(step.push ? { push: step.push } : {}), ...(step.macCheck ? { macCheck: step.macCheck } : {}), ...(runLine ? { runLine } : {}) }
    } catch {
      return { allowed: false, why: 'the release grant couldn’t be read' } // fail closed: the card shows
    }
  }

  function check(projectId: string, agentId: string | undefined, tool: string, input: unknown, projectPath = ''): GrantAnswer {
    return checkStep(projectId, agentId, tool, input, projectPath)
  }

  /** Ends the project's grant now (a failed send). */
  function endFor(projectId: string, why: string): void {
    const g = grants.get(projectId)
    if (g) end(g, why)
  }

  /** Reads the project's grant against its runs now, ending it when its run ended (every change of the project's threads). */
  function sweep(projectId: string): void {
    const g = grants.get(projectId)
    if (!g || g.ended) return
    try {
      chainOf(g)
    } catch {
      end(g, 'its run couldn’t be read')
    }
  }

  /** What the grant is doing now (Launch Pad's status and the tests), after the same end checks a step gets. */
  function state(projectId: string): GrantState | null {
    const g = grants.get(projectId)
    if (!g) return null
    sweep(projectId)
    return { version: g.version, live: !g.ended, ...(g.runId ? { runId: g.runId } : {}), ...(g.ended ? { ended: g.ended.why } : {}) }
  }

  // Capture this particular Start, never a later grant for the same project. Only a fresh
  // worker registration can acquire the binding. A resumed process cannot acquire it again.
  function bindBash(projectId: string, agentId: string, projectPath: string) {
    const g = grants.get(projectId)
    if (!g?.pin || g.bashStartedAt !== undefined || !releaseFolderKey(projectPath) || releaseFolderKey(g.projectPath ?? '') !== releaseFolderKey(projectPath)) return null
    const worker = () => {
      if (grants.get(projectId) !== g || g.ended) return
      try {
        const run = chainOf(g)?.find(r => r.id === agentId)
        if (run && g.runId === agentId && run.launchPadToken === g.token && !run.paused && !run.endedAt && !run.handedOver && !g.dead.has(agentId)) return run
      } catch {
        end(g, 'its run could not be read')
      }
    }
    const first = worker()
    if (!first) return null
    g.bashStartedAt = first.startedAt
    const live = () => !!worker()
    return {
      projectId, runId: agentId, live,
      fail: () => end(g, 'a protected release step failed'),
      signal: AbortSignal.any([g.lifetime.signal, AbortSignal.timeout(Math.max(0, MAX_GRANT_MS - (d.now() - g.issuedAt)))]),
      check: (command: string): GrantAnswer => live() ? checkStep(projectId, agentId, 'Bash', { command }, projectPath, g) : { allowed: false, why: 'the designated release worker is no longer active' },
      claim(operation: string) {
        if (!live() || g.operations.has(operation)) return false
        g.operations.add(operation)
        return true
      }
    }
  }

  return { issue, check, end: endFor, sweep, state, bindBash }
}
export type LaunchPadGrants = ReturnType<typeof createLaunchPadGrants>
export type ReleaseBashGrant = NonNullable<ReturnType<LaunchPadGrants['bindBash']>>

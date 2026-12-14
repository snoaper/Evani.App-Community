// Wires the pause/resume logic (pause.ts) to the real chats, Threads, the
// message queue (queueControl.ts), the tool gate (toolGate.ts), the resume
// plan on disk and the updater.

import { app, BrowserWindow, type WebContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { InFlightStep, PauseMode, PauseState, ResumePlan, ResumeStart, WorkSummary } from '../shared/types'
import * as chat from './chat'
import { describeTool, flushActivity, getActivity } from './activity'
import { afterHealthVerdict, headless, healthCheckPending, launchedForHealthCheck, whenHealthy } from './health'
import { createPauseController, GRACE_MS, heldAgents } from './pause'
import { classifyStep } from '../shared/pauseSteps'
import { pauseGate } from './pauseGateCore'
import { releaseAskWaits } from './askUserTool'
import { queue, setHoldAll, setHoldExcept } from './queueControl'
import { findProject, getState } from './store'
import { PAUSE_DENY_REASON, buildHoldWords, toolGate } from './toolGate'
import { markQuitting } from './tray'
import { restartConfirm } from './restartConfirmCore'
import {
  appendUpdateLog,
  isVibeDeckFolder,
  lastUpdateResult,
  restartAndUpdate,
  resumePlanFile,
  setStagingLookup,
  writeHandover,
  writeKeepsRunning,
  runningBuildRef,
  updateUnavailable,
  verifyResumePlan,
  writeHoldReport
} from './update'
import { addPauseLookup } from './pauseFlags'
import { liveUpdateRunning } from './liveUpdate'
import { preparePausedWorkers } from './pausedWorkers'
import { pauseTessHome } from './tessHome'
import { passUpdateGate, setHoldRetry, UpdateWaitingError } from './updateGate'
import { selfBuilt, updateSourceDir } from './shellSelfBuild'
import { checkFolderBeforeClosing } from './updateFinalCheck'
import { finalCheckReport } from './updateFinalCheckCore'
import { takeEngineRestartAtLaunch, watchEngineBusy } from './engineRestart'
import { startedFromPhone } from './remoteOrigin'
import { keepBeforeDownloadInstall, launchRecover, prepareRecover, type PreparedRecover } from './recover'
import { cancelStage, checkPrepared, preparedNow, releasePrepared, stagingNow, startStage } from './updateStage'
import { pipelineView } from './pcSyncShipState'
import { preparedArgs, stageFailedLine, stageFailedMessage, type PreparedStage } from './updateStageCore'
import { hostedRunIds, hostedSid, isHostedRun } from './helperHostLive'
import { hostDir, leaveForRestart, noteKeptHelpers, reattachHostedHelpers, startUnattachedWatch, takeBackLeftHelpers } from './helperHost'
import { UNHEALTHY_TAKE_BACK_MS } from './hungHelperCore'
import { linkAgentLeaveRunning } from './linkAgent'
import { emeshServiceLeaveRunning } from './emeshLeave'
import { finishCommonsSaves, holdCommonsSaves } from './commonsSavePoint'
import { keepsRunningFile, keptHelpers, restartRunFor, withKeptHelpers } from '../shared/restartKeepsGoing'
import { mergeCheckNow, mergeLineLeaveRunning } from './mergeLineLeaveCore'
import { updateStarterLine, type UpdateStarter } from './updateStarterCore'
import { updatePendingNow } from './updatePending'
import { heldByStop } from '../shared/stopHold'
import { heldRetryNeedsOwner } from '../shared/ceoGuardFiles'
import { ceoBuildFingerprint } from './ceoBuildPrint'
import { ceoOf } from '../shared/ceoMode'

// The whole build as it was when the owner's own click started this update (the fifth review's S5, after the fourth's
// S6): a retry of it while it is on hold, whose build differs in any way since (a commit, any tracked or untracked
// change, an install), waits for his click again in CEO mode. Unreadable: undefined, which waits for him too.
let guardsAtClick: string | undefined
async function guardsNow(): Promise<string | undefined> {
  return ceoBuildFingerprint(updateSourceDir())
}
const ceoOnAnywhere = (): boolean => {
  try {
    return getState().projects.some((p) => !!ceoOf(p))
  } catch {
    return true
  }
}

// Restart & update (not Pause all and quit, not the usage pause, not a disruptive update): helpers on the helper host keep
// running through the restart (docs/helpers-survive-restarts.md, REPO-16), so this pause doesn't refuse their steps,
// wait for them or put them in its plan, and Evani.App lets go of them as it closes; the restarted app takes them back
// (reattachHostedHelpers). A disruptive update (src/shared/disruptiveUpdate.ts) holds them like every other job.
let keepHosted = false
const keepsRunning = (agentId: string): boolean => keepHosted && isHostedRun(agentId)
function holdHostedThrough(update: boolean): void {
  keepHosted = update
}

toolGate.setBuildHold((projectId, agentId, input) =>
  buildHoldWords(projectId, agentId, input, {
    hosted: isHostedRun,
    building: () => !!stagingNow() || (keepHosted && toolGate.isClosed()),
    folderOf: (id) => getState().projects.find((p) => p.id === id)?.path,
    isOwnFolder: isVibeDeckFolder
  })
)

const RESUME_FALLBACK_MS = 20_000
// The hold set at launch is lifted by then even if the resume never ran (see planAtLaunch below).
const LAUNCH_HOLD_MAX_MS = 5 * 60_000
// The fast pause waits this long for each closed session to end; its hard
// deadline (pause.ts HARD_MS) comes first, so this only ends the wait.
const CLOSE_WAIT_MS = 20_000

let ui: WebContents | null = null

// Settings › Recover under way (beginRecover): the same pause, then the updater's --recover
// instead of a build. No folder check (nothing is built) and no hold (nothing to fix).
let recovering: PreparedRecover | null = null
// Started after a Recover (its result says so): its outcome, good or bad, is no update to hold for.
let recoveredAtLaunch = false

// Restart & update builds from a folder here (the Rust app built from this repo, or
// Electron run from it): its last check runs, and a failed update goes on hold.
const buildsFromFolder = () => !process.env.ELECTRON_RENDERER_URL && (selfBuilt() || !app.isPackaged)
// "Update anyway" (the pre-flight card): the last check lets type errors through. An
// import that doesn't resolve still blocks, as the build would fail for sure.
let laxTypes = false

const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`
const pad = (n: number) => String(n).padStart(2, '0')
const stamp = (t: Date) => `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}_${pad(t.getHours())}-${pad(t.getMinutes())}-${pad(t.getSeconds())}`

// Restart & update's last check (updateFinalCheck.ts), once every session is closed
// and right before Evani.App would close: does the folder still build? On failure
// its report goes in update-reports/ (<time>_check.md) and the update goes on hold.
async function finalCheck(): Promise<{ ok: true } | { ok: false; error: string; report?: string }> {
  if (!buildsFromFolder()) return { ok: true }
  const repo = updateSourceDir()
  const r = await checkFolderBeforeClosing(repo, { strictTypes: !laxTypes })
  appendUpdateLog(
    `[pause] Last check before closing ${r.ok ? 'passed' : `FAILED (${r.why})`} in ${secs(r.ms)} (${secs(r.waitedMs)} waiting for files to settle; ` +
      `type check ${r.typecheck?.status ?? 'not run'}, import check ${r.imports?.status ?? 'not run'}).${r.notes.length ? ` ${r.notes.join(' ')}` : ''}`
  )
  if (r.ok) return { ok: true }
  const time = new Date()
  const id = `${stamp(time)}_check`
  let report: string | undefined
  try {
    report = writeHoldReport(id, finalCheckReport(r, { id, time, repo }))
  } catch (e) {
    appendUpdateLog(`[pause] Couldn't write the check's report: ${(e as Error).message}`)
  }
  return { ok: false, error: r.error ?? "The folder doesn't build.", ...(report ? { report } : {}) }
}

export function setPauseUi(webContents: WebContents): void {
  ui = webContents
}

function readPlan(): ResumePlan | null {
  try {
    const plan = JSON.parse(fs.readFileSync(resumePlanFile(), 'utf8')) as ResumePlan
    return plan?.version === 2 && Array.isArray(plan.projects) ? plan : null
  } catch {
    return null
  }
}

// What was asked for while the pause was pending (pauseGateCore.ts), carried in the plan to run
// once after the restart: the plan's own, an update on hold's, and the gate's queue (by id, once each).
function withStarts(plan: ResumePlan): ResumePlan {
  const all = new Map<string, ResumeStart>()
  for (const s of [...(plan.starts ?? []), ...(controller.held()?.starts ?? []), ...pauseGate.queued()]) if (!all.has(s.id)) all.set(s.id, s)
  return all.size ? { ...plan, starts: [...all.values()] } : plan
}

function writePlan(plan: ResumePlan | null): void {
  if (!plan) {
    fs.rmSync(resumePlanFile(), { force: true })
    return
  }
  plan = withStarts(plan)
  // The build running now: after the restart, "Resumed after the update" is
  // only said if a different (the new) build is running (verifyResumePlan).
  if (!plan.from) plan = { ...plan, from: runningBuildRef() }
  // Write then rename, so a half-written plan is never read.
  fs.mkdirSync(path.dirname(resumePlanFile()), { recursive: true })
  const temp = `${resumePlanFile()}.tmp`
  fs.writeFileSync(temp, JSON.stringify(plan, null, 2))
  fs.renameSync(temp, resumePlanFile())
}

// Steps still running, in plain words, in orchestrators that are still running.
function inFlight(): InFlightStep[] {
  const names = new Map(getState().projects.map((p) => [p.id, p.name]))
  const steps: InFlightStep[] = []
  for (const s of toolGate.inFlight()) {
    // A helper that keeps running through the restart: its step isn't one the pause waits for.
    if (keepsRunning(s.agentId)) continue
    if (!names.has(s.projectId) || !chat.chatStatus(s.projectId).connected) {
      toolGate.clearProject(s.projectId)
      continue
    }
    const run = s.agentId === 'orchestrator' ? null : getActivity(s.projectId).runs.find((r) => r.id === s.agentId)
    let what = s.toolName.replace(/^mcp__/, '')
    try {
      what = describeTool({ tool_name: s.toolName, tool_input: s.toolInput }) || what
    } catch {
      // Keep the tool's name.
    }
    // What it is decides how the fast pause treats it (src/shared/pauseSteps.ts): waited for, stopped at once, or given CUT_MS.
    const kind = classifyStep(s.toolName, s.toolInput)
    steps.push({
      projectId: s.projectId,
      projectName: names.get(s.projectId)!,
      who: run ? run.task : 'Orchestrator',
      what: what.slice(0, 160),
      since: s.since,
      agentId: s.agentId,
      toolUseId: s.toolUseId,
      doing: kind.doing,
      ...(kind.hold ? { hold: kind.hold } : {}),
      ...(kind.heavy ? { heavy: kind.heavy } : {})
    })
  }
  return steps
}

// A worker Claude Code no longer runs has no step running, whatever the gate last heard: the
// orchestrator's TaskStop sends no SubagentStop, and a tool call that never returned (a frozen
// page) sends no PostToolUse. So its steps are dropped (toolGate.ts ENDED_AGENT_GRACE_MS) and
// never show under "Still finishing" or hold up a pause, and its task's end clears them at once.
toolGate.setLiveCheck((projectId, agentId) => chat.liveAgentTasks(projectId).includes(agentId))
chat.onTaskEvent((projectId, e) => {
  if (e.kind === 'ended') toolGate.clearAgent(e.taskId, projectId)
})

// A running step's shell command, by its tool call (the fast pause stops a heavy one by its processes).
function commandOfStep(toolUseId: string | undefined): string | null {
  if (!toolUseId) return null
  const s = toolGate.inFlight().find((x) => x.toolUseId === toolUseId)
  const c = (s?.toolInput as { command?: unknown } | undefined)?.command
  return typeof c === 'string' ? c : Array.isArray(c) ? c.map(String).join(' ') : null
}

// Before quitting: how the fast pause saved each project, in the update log.
function logSaved(): void {
  const plan = readPlan()
  if (plan?.savedInMs === undefined) return
  const count = (s: string) => plan.projects.filter((p) => p.stopped === s).length
  appendUpdateLog(
    `[pause] Saved ${plan.projects.length} project(s) in ${(plan.savedInMs / 1000).toFixed(1)} s: ${count('clean')} clean, ${count('cut')} with a step cut off, ${count('forced')} forced` +
      `${plan.tess ? `; EVANI AI ${plan.tess.busy ? 'cut off mid-request' : 'idle'}` : ''}.`
  )
}

// The pause gate (pauseGateCore.ts) follows the pause: every kind of session asks it before
// starting, and side sessions (reviewers, web chats) stop at their next tool call while it's closed.
//   waiting ("Wait until finished")      nothing new starts (workers on any account, Codex, QQloop
//                                        rounds; the tool gate refuses new agents and turns); what's
//                                        running finishes, up to the backstop (pause.ts WAIT_LIMIT_MS)
//   pausing, stuck, updating             nothing new starts; every next tool call is refused
//   held (an update on hold)             the same, except the project fixing the update
//   none                                 open: what it queued goes now (a cancelled pause), once
// Workers the pause stopped stay "paused, not finished" for a while after (QQloop keeps their loop).
const PAUSED_AGENTS_KEEP_MS = 120_000
let pausedAgentsTimer: ReturnType<typeof setTimeout> | null = null
function forgetPausedAgentsLater(): void {
  if (pausedAgentsTimer) clearTimeout(pausedAgentsTimer)
  pausedAgentsTimer = setTimeout(() => {
    pausedAgentsTimer = null
    if (!pauseGate.pending()) pauseGate.setPausedAgents([])
  }, PAUSED_AGENTS_KEEP_MS)
  pausedAgentsTimer.unref?.()
}
function syncGate(state: PauseState): void {
  if (state.phase === 'none') {
    if (pauseGate.pending()) {
      pauseGate.addPausedAgents(toolGate.deniedAgents())
      pauseGate.set(null)
      forgetPausedAgentsLater()
    }
    return
  }
  const why =
    state.phase === 'held'
      ? "Evani.App's update is on hold while a problem is fixed, so this waits until then."
      : state.purpose === 'shutdown'
        ? 'Evani.App is pausing to close.'
        : 'Evani.App is pausing to restart and update.'
  if (state.phase === 'waiting') {
    pauseGate.set({ level: 'starts', why })
    return
  }
  pauseGate.set({ level: 'all', why, exempt: state.phase === 'held' ? (state.hold?.ownerProjectId ?? null) : null, ...(state.phase === 'held' ? { hold: true } : {}) })
  pauseGate.addPausedAgents(toolGate.deniedAgents())
}

// The phases in which your own messages go straight away (queue.ts setYoursThroughUpdate).
const YOURS_GO = new Set<PauseState['phase']>(['waiting', 'pausing', 'stuck', 'held'])

// ---- Build first (updateStage.ts) ----
// In the Rust app built from this repo, Restart & update builds and test-starts the new
// version while everything keeps running; the pause begins only once that has passed.
const buildsFirst = () => !process.env.ELECTRON_RENDERER_URL && selfBuilt() && !recovering
// When the pause under way began (startTracked).
let pauseBeganAt = 0
// What was asked for while it builds: the latest choice wins, as with a second click mid-pause.
let staged: { mode: PauseMode; resumeWork: boolean; via?: 'phone' } | null = null
// The pause state with the build under way (phase none or held: nothing paused for it yet).
function withStaging(s: PauseState): PauseState {
  const steps = pipelineView()
  // The "Save to GitHub" step list: while it runs and builds, and after it stopped (which step, and why).
  const p = steps && (s.phase === 'none' || s.phase === 'held' || s.phase === 'updating') ? { ...s, pipeline: steps } : s
  const b = stagingNow() ?? shipStep
  if (!b || (s.phase !== 'none' && s.phase !== 'held')) return p
  return { ...p, staging: { startedAt: b.startedAt, step: b.step } }
}
setStagingLookup(() => buildingFirst())

// ---- Ships first (the two-PC sync, pcSync.ts; the owner, 2026-11-15) ----
// See REPO-26 (3): a Restart & update is ready only once its version is on the shared GitHub copy.
// With the sync on, the other PC's newer work comes into the folder before the build (prepare), and
// the built version's commit goes to the shared GitHub copy before the pause begins (ship). While it can't be sent,
// the restart waits (the building window says why and when it tries again) and Cancel stops it; a stop holds it with
// a plain error and a message to Evani.App's own orchestrator. pcSync.ts registers the hooks; none: as before.
export interface ShipHooks {
  // A stop's `text` is for the window; `detail` (which files, which check) only for the log and Evani AI; `stage`:
  // the pipeline stage that stopped (shipPipelineCore.ts), named in the message to Evani AI.
  // Since 2026-11-17 `prepare` is "Save to GitHub" (the owner: commit to GitHub, then restart & update): preflight,
  // commit, push and verify run before the build; 'retry' is a wait (GitHub couldn't say the copy is private yet).
  prepare(onStep: (line: string) => void, attempt: number): Promise<{ kind: 'go' } | { kind: 'retry'; retryInMs: number; line: string } | { kind: 'stop'; text: string; detail?: string; stage?: string }>
  ship(p: PreparedStage, attempt: number): Promise<{ kind: 'sent' | 'rebuild' } | { kind: 'retry'; retryInMs: number; line: string } | { kind: 'stop'; text: string; detail?: string }>
  clear(): void
}
let shipHooks: ShipHooks | null = null
export function setShipHooks(h: ShipHooks | null): void {
  shipHooks = h
}
// What the building window shows while it prepares or sends (no build running then).
let shipStep: { startedAt: number; step: string } | null = null
let shipTimer: ReturnType<typeof setTimeout> | null = null
// Bumped by Cancel: a prepare or send that finishes after it does nothing more.
let shipRun = 0
const MAX_REBUILDS = 2
const buildingFirst = (): boolean => !!stagingNow() || !!shipStep
type StagedChoice = { mode: PauseMode; resumeWork: boolean; via?: 'phone' }

// Build first, after bringing the other PC's newer work in (the two-PC sync on), then send, then restart.
function buildFirst(keep: boolean, fallback: StagedChoice, rebuilds = 0, attempt = 0): void {
  const run = ++shipRun
  const build = () =>
    startStage({
      onChange: () => pushState(),
      onReady: (p) => shipThenRestart(p, { keep, fallback, rebuilds, attempt: 0, run }),
      onFailed: (e) => {
        staged = null
        shipHooks?.clear()
        stageFailed(e)
      },
      onBusy: () => {
        staged = null
        shipHooks?.clear()
        pushState({ error: 'Another update is already running, so this one did not start. Nothing was changed.' })
      }
    })
  const hooks = shipHooks
  if (!hooks) return build()
  shipStep = { startedAt: shipStep?.startedAt ?? Date.now(), step: 'Safety checks…' }
  pushState()
  void hooks
    .prepare((step) => {
      if (run !== shipRun || !shipStep) return
      shipStep = { ...shipStep, step }
      pushState()
    }, attempt)
    .catch((e): { kind: 'stop'; text: string; detail?: string; stage?: string } => ({ kind: 'stop', text: `Restart & update is on hold: saving to GitHub stopped (${(e as Error).message}). Nothing was sent.` }))
    .then((r) => {
      if (run !== shipRun) return
      if (r.kind === 'retry') {
        // A wait, not a failure: nothing closed; Cancel stops it; it tries again by itself.
        shipStep = { startedAt: shipStep?.startedAt ?? Date.now(), step: r.line }
        pushState()
        shipTimer = setTimeout(() => {
          shipTimer = null
          if (run === shipRun) buildFirst(keep, fallback, rebuilds, attempt + 1)
        }, r.retryInMs)
        shipTimer.unref?.()
        return
      }
      shipStep = null
      if (r.kind === 'stop') {
        staged = null
        return shipHeld(r.text, r.detail, r.stage)
      }
      build()
    })
}

function restartBuilt(keep: boolean, fallback: StagedChoice): void {
  const s = staged ?? fallback
  staged = null
  holdHostedThrough(keep)
  void startTracked(s.via, () => controller.begin(s.mode, s.resumeWork)).catch((e) => {
    const message = (e as Error).message
    appendUpdateLog(`[pause] The new version was built and checked, but the pause didn't start: ${message}`)
    pushState({ error: `The update didn't start: ${message}` })
  })
}

function shipThenRestart(p: PreparedStage, o: { keep: boolean; fallback: StagedChoice; rebuilds: number; attempt: number; run: number }): void {
  if (o.run !== shipRun) return
  const hooks = shipHooks
  if (!hooks) return restartBuilt(o.keep, o.fallback)
  shipStep = { startedAt: shipStep?.startedAt ?? Date.now(), step: 'Sending this version to GitHub so your other PC can update too…' }
  pushState()
  void hooks
    .ship(p, o.attempt)
    .catch((e) => ({ kind: 'retry' as const, retryInMs: 60_000, line: `The restart waits until this version is on GitHub for your other PC (${(e as Error).message.slice(0, 100)}). Trying again in 1 minute.` }))
    .then((r) => {
      if (o.run !== shipRun) return
      switch (r.kind) {
        case 'sent':
          shipStep = null
          appendUpdateLog('[update] The new version is on the shared GitHub copy: the restart goes now.')
          return restartBuilt(o.keep, o.fallback)
        case 'retry':
          shipStep = { startedAt: shipStep?.startedAt ?? Date.now(), step: r.line }
          pushState()
          shipTimer = setTimeout(() => {
            shipTimer = null
            shipThenRestart(p, { ...o, attempt: o.attempt + 1 })
          }, r.retryInMs)
          shipTimer.unref?.()
          return
        case 'rebuild':
          shipStep = null
          releasePrepared()
          if (o.rebuilds >= MAX_REBUILDS) {
            staged = null
            return shipHeld('Restart & update is on hold: your other PC kept sending newer versions while this one was being built. Nothing was sent. Use Restart & update again in a moment.')
          }
          return buildFirst(o.keep, o.fallback, o.rebuilds + 1)
        case 'stop':
          shipStep = null
          staged = null
          releasePrepared()
          return shipHeld(r.text, r.detail)
      }
    })
}

// Cancel while it prepares, sends or waits to send: nothing was paused or closed.
function cancelShip(): boolean {
  if (!shipStep && !shipTimer) return false
  shipRun++
  if (shipTimer) clearTimeout(shipTimer)
  shipTimer = null
  shipStep = null
  releasePrepared()
  shipHooks?.clear()
  appendUpdateLog('[update] Restart & update was cancelled before the restart (while getting the new version onto GitHub); nothing was closed or installed.')
  return true
}

// Held: the window says why, and Evani.App's own orchestrator is asked to fix it.
// `stage`: the "Save to GitHub" stage that stopped (shipPipelineCore.ts), so the notice says where it stands.
function shipHeld(text: string, detail?: string, stage?: string): void {
  appendUpdateLog(`[update] ${text}${detail ? ` Details: ${detail}` : ''}`)
  pushState({ error: text })
  const p = getState().projects.find((x) => isVibeDeckFolder(x.path))
  if (!p) return
  try {
    chat.postNotice(p.id, text, 'error')
  } catch {
    // The message below still goes.
  }
  void (async () => {
    await chat.openChat(p)
    queue.send(
      p.id,
      `[High priority: Restart & update held before the restart${stage ? `, at the Save to GitHub stage “${stage}”` : ', for the two-PC sync'}] ${text}${detail ? ` Details: ${detail}.` : ''} Fix it in Evani.App's folder (for a clash: bring the shared GitHub copy's Evani.app in with a normal merge, resolve it and run npm run test:quick; \`npm run update:ship\` runs the same stages and prints each one), then call restart_and_update again: the owner's Try again in the window does the same. Never force-push, and never set the "audited by hand" marker to get past the safety check.`,
      [],
      'queue',
      { as: { auto: true } }
    )
  })().catch((err) => appendUpdateLog(`[update] Couldn't tell ${p.name}'s orchestrator the restart is held: ${(err as Error).message}`))
}
function pushState(extra: Partial<PauseState> = {}): void {
  if (double) return
  if (ui && !ui.isDestroyed()) ui.send('update:pauseState', { ...withStaging(withStartedOn(controller.state())), ...extra })
}

// Who started the pause under way (only the phone is named, see startTracked): set before it begins, so its first state says so.
let startedOn: 'phone' | undefined
function withStartedOn(s: PauseState): PauseState {
  if (s.phase === 'none' || (!startedOn && !recovering)) return s
  // A Recover's pause says where it goes back to (the Restart & update window words it so).
  const recoverTo = recovering?.name
  return { ...s, ...(startedOn ? { startedOn } : {}), ...(recoverTo ? { recoverTo } : {}) }
}

const controller = createPauseController({
  projects: () => getState().projects.map((p) => ({ id: p.id, name: p.name, sessionId: p.sessionId })),
  chats: () => chat.chatSummaries(),
  activities: () => Object.fromEntries(getState().projects.map((p) => [p.id, getActivity(p.id)])),
  held: () => queue.resumeMessageCounts(),
  setHold: (on) => setHoldAll(on),
  setGate: (on) => {
    toolGate.setSurvivors(on && keepHosted ? (_projectId, agentId) => keepsRunning(agentId) : null)
    toolGate.setClosed(on)
    if (!on) return
    // A step waiting on a permission card would keep its session from reaching its safe point:
    // it's refused now with the pausing reason, like any next step (asked again after the restart).
    const keep = toolGate.holdExempt()
    const ids = keep ? getState().projects.map((p) => p.id).filter((id) => id !== keep) : undefined
    for (const step of chat.releasePermissions(PAUSE_DENY_REASON, ids)) toolGate.refuse(step)
  },
  inFlight,
  denied: () => toolGate.denied(),
  // Workers Claude Code still has running, in orchestrators that are running.
  liveAgents: () =>
    chat
      .chatSummaries()
      .filter((c) => c.connected)
      .flatMap((c) => chat.liveAgentTasks(c.projectId).filter((agentId) => !keepsRunning(agentId)).map((agentId) => ({ projectId: c.projectId, agentId }))),
  refusedAgents: () => toolGate.deniedAgents(),
  // "Wait until finished": nothing new starts in any project (no agent, no revived agent, no new turn).
  setWaiting: (on) =>
    toolGate.setWaiting(on, {
      live: (projectId, agentId) => chat.liveAgentTasks(projectId).includes(agentId),
      idle: getState()
        .projects.map((p) => p.id)
        .filter((id) => !chat.chatStatus(id).busy)
    }),
  waitRefused: () => toolGate.waitRefused(),
  // Helpers the wait held (each starts once after the restart, unless you chose Send now on it).
  heldStarts: () => toolGate.heldForPlan(),
  // Jobs you paused on their own stay paused after the restart (jobPause.ts).
  jobPaused: (agentId) => toolGate.jobPaused(agentId),
  // A Stop holds (stopHold.ts): a helper stopped on purpose is never part of a resume plan.
  // A helper being closed (closingArchiveCore.ts) is left out too: it archives once it stops, never picked back up.
  stopped: (projectId, agentId) => { const run = getActivity(projectId).runs.find((r) => r.id === agentId); return heldByStop(run) || !!run?.closing },
  // The fast pause (Restart & update, Pause all and quit): close each
  // project's session, all at once; its transcript already holds every
  // finished step. Closing never marks a worker as stopped by you.
  closeSession: async (projectId) => {
    const ended = await chat.closeChatAndWait(projectId, CLOSE_WAIT_MS)
    toolGate.clearProject(projectId)
    if (!ended) throw new Error('still closing')
  },
  // Not closed by the hard deadline: the SDK ends it (it kills the process a
  // few seconds after closing), and Evani.App's process job ends whatever is
  // left when Evani.App quits moments later (processJob.ts). Just log it.
  killSession: (projectId) =>
    appendUpdateLog(`[pause] ${getState().projects.find((p) => p.id === projectId)?.name ?? projectId}: its session hadn't ended by the deadline; it ends with Evani.App.`),
  // A heavy step (a test run, a build) of a project being cut off: its process tree, by PID (procManager.ts).
  stopStep: (step) => {
    const command = commandOfStep(step.toolUseId)
    if (!command) return
    const name = getState().projects.find((p) => p.id === step.projectId)?.name ?? step.projectId
    void import('./procManager')
      .then((m) => m.stopStepProcesses(step.projectId, command, step.since))
      .then((r) => appendUpdateLog(`[pause] ${name}: stopped ${step.doing?.replace(/^stopping /, '') ?? 'a heavy step'} (${step.what.slice(0, 80)})${r.ok ? '' : `: ${r.error}`}; it runs again after the restart.`))
      .catch((e) => appendUpdateLog(`[pause] ${name}: couldn't stop a heavy step: ${(e as Error).message}`))
  },
  // EVANI AI finishes the request she's on (her next step is refused), then closes; cut off only at the backstop.
  closeTess: (purpose) => pauseTessHome(purpose === 'shutdown' ? 'shutdown' : 'update', GRACE_MS),
  prepareResume: (plan, p) => preparePausedWorkers(plan, p, appendUpdateLog),
  releaseWaits: () => releaseAskWaits(),
  openChat: async (projectId, o) => {
    // Idle after the restart: reopened without a session, unless messages wait for it (the queue sends only to a running chat).
    const waiting = queue.resumeMessageCount(projectId) > 0
    if (!o?.idle || waiting) await (await import('./accountContinuation')).prepareOrchestratorResume(projectId)
    await chat.openChat(findProject(projectId), undefined, o?.idle && !waiting ? { idle: true } : {})
  },
  // `resume`: the pause's own message (the resume, or the hold's), never held back by the pause gate.
  sendMessage: (projectId, text) => chat.sendMessage(findProject(projectId), text, [], { auto: true, resume: true }),
  notice: (projectId, text, tone) => chat.postNotice(projectId, text, tone),
  // After a restart: the plan, with "success" only if the new build really runs.
  readPlan: () => {
    const plan = readPlan()
    return plan && verifyResumePlan(plan)
  },
  writePlan,
  // A project's session is at its safe point to close: its orchestrator's turn has ended and
  // none of its workers (its own, or on another account) is still replying.
  // Helpers that keep running through Restart & update (on the helper host) are never waited for: counting them kept a
  // project's main chat "stopping at a safe point" for the whole 20-second cut-off while nothing stopped (2026-11-02).
  atRest: (projectId) => !chat.chatStatus(projectId).busy && !chat.liveAgentTasks(projectId).filter((id) => !keepsRunning(id)).length,
  // The row's name when it has no step running: a helper inside the chat still replying (its task), else the main chat.
  waitingOn: (projectId) => {
    if (chat.chatStatus(projectId).busy) return undefined
    const id = chat.liveAgentTasks(projectId).find((a) => !keepsRunning(a))
    return id ? getActivity(projectId).runs.find((r) => r.id === id)?.task?.trim() || 'a helper' : undefined
  },
  // Side sessions working right now: reviewers' turns, helper runs, web chats' turns (pauseGateCore.ts).
  sideBusy: () => pauseGate.sideBusy().length + chat.webChatsBusy(),
  // A start the pause queued (ResumePlan.starts), once.
  runStart: async (s) => {
    await pauseGate.run(s)
  },
  // Once every session is closed, before the updater starts: the folder must still build.
  // Built first (updateStage.ts): what gets installed is already built and checked, so
  // only that it is still there, unchanged.
  preCheck: () => (recovering ? Promise.resolve({ ok: true as const }) : preparedNow() ? Promise.resolve(checkPrepared()) : finalCheck()),
  // A failed update goes on hold, with the orchestrator of Evani.App's own project fixing it.
  holdOwner: () => {
    if (!buildsFromFolder() || recovering || recoveredAtLaunch) return null
    const p = getState().projects.find((x) => isVibeDeckFolder(x.path))
    return p ? { id: p.id, name: p.name } : null
  },
  holdFor: (projectId, agents) => {
    toolGate.setHoldExempt(projectId, agents)
    setHoldExcept(projectId)
  },
  lastFailure: () => {
    const r = lastUpdateResult()
    if (r?.result !== 'failed') return undefined
    return [r.step ? `The step "${r.step}" failed.` : '', r.reason ?? ''].filter(Boolean).join(' ') || undefined
  },
  // REPO-16's one brief wait: an Evani.commons save into a project's repository in flight finishes first (bounded), and no
  // new one starts while Evani.App closes (commonsSavePoint.ts). Helpers and rounds are never waited for.
  saves: {
    hold: holdCommonsSaves,
    finish: (say) => finishCommonsSaves(say, appendUpdateLog)
  },
  startUpdate: () => {
    flushActivity()
    logSaved()
    // The "Installing updates" card lists the helpers left running (it can't ask the app, which is closed by then).
    writeKeepsRunning(keepHosted && !recovering ? keepsRunningFile(keptNow(), (k) => sessionFileOf(k.id), Date.now()) : null)
    const quit = () => {
      // Helpers on the helper host keep working while Evani.App restarts: let go of them (never Stop or close them),
      // only now that it really closes (an update that didn't start leaves them attached).
      if (keepHosted) leaveForRestart()
      // The built-in Evani.Link keeps running through the restart too (linkAgent.ts).
      linkAgentLeaveRunning()
      // So does the merge line's check under way: the restarted line takes it back (mergeLine.ts).
      mergeLineLeaveRunning()
      // So does an E.Mesh server the owner started from its tab (emeshService.ts, TOOL-47).
      emeshServiceLeaveRunning()
      // The window goes before the app does: the "Installing updates" card has taken over, and a window left on
      // screen while Evani.App ends was seen frozen on its pausing state with parts drawn outside it (2026-11-02).
      hideWindowsForUpdate()
      app.quit()
      // If something holds the quit up, don't leave the updater waiting.
      setTimeout(() => app.exit(0), 10_000).unref()
    }
    if (recovering) return launchRecover(recovering, quit)
    // A download install: the release running now is kept for Recover first.
    keepBeforeDownloadInstall()
    // Built and checked while everything ran: the updater only closes, swaps and starts it.
    const p = preparedNow()
    writeHandover({ pauseMs: pauseBeganAt ? Date.now() - pauseBeganAt : null, stageId: p?.id ?? null })
    return restartAndUpdate(quit, p ? preparedArgs(p) : undefined)
  },
  // "Pause all and quit": really quit (the window closes instead of hiding to
  // the tray), shortly after, so the window shows "Closing Evani.App…" first.
  quit: () => {
    flushActivity()
    logSaved()
    setTimeout(() => {
      markQuitting()
      app.quit()
      setTimeout(() => app.exit(0), 10_000).unref()
    }, 300)
  },
  // The fast pause never asks for handoff notes or compacts (that cost model
  // turns and time); the usage pause still does (usagePauseControl.ts).
  emit: (state: PauseState) => {
    syncGate(state)
    // Your own messages go while it waits, pauses or is on hold (your choice); during the restart
    // itself (updating) they're queued, saved with their pictures, and go once it's back.
    queue.setYoursThroughUpdate(YOURS_GO.has(state.phase))
    if (state.phase === 'none') {
      holdHostedThrough(false)
      startedOn = undefined // over (or cancelled): the next one says who started it afresh
      recovering = null // a Recover cancelled, or one that couldn't start: the next pause is an update again
    }
    if (ui && !ui.isDestroyed()) ui.send('update:pauseState', withStaging(withStartedOn(state)))
  },
  now: () => Date.now(),
  every: (ms, fn) => {
    const timer = setInterval(fn, ms)
    return () => clearInterval(timer)
  },
  log: (line) => appendUpdateLog(line)
})

// The pause ended without a restart (cancelled, or work resumed from a hold): what it queued goes now.
pauseGate.onClear(() => {
  void pauseGate.drain().catch(() => 0)
})
// Queued after the plan was written (the final one is written just before the update starts, and
// a web chat message can still come while it closes): saved into it now, so it isn't lost.
pauseGate.onQueued(() => {
  if (controller.state().phase === 'none') return
  try {
    const plan = readPlan()
    if (plan) writePlan(plan)
  } catch {
    // Kept in the gate: it still goes if the pause ends without a restart.
  }
})
// Queued messages to an orchestrator go into its saved message queue (visible, and sent once
// the pause has passed: queue.ts).
pauseGate.setRunner('orchestrator', async (s) => {
  const project = getState().projects.find((p) => p.id === s.projectId)
  if (!project) return
  await chat.openChat(project)
  queue.send(s.projectId, s.text, [], 'queue', { as: { ...(s.shown !== undefined ? { shown: s.shown } : {}), ...(s.auto ? { auto: true } : {}) } })
})
// A message sent straight to an orchestrator while the pause is pending (a worker's report, a
// tray action...): into its message queue while that's holding (with its pictures), so nothing
// steers a pausing turn on.
chat.setPauseQueue((projectId, text, images, as) => {
  if (!queue.isHeld(projectId)) return false
  queue.send(projectId, text, images, 'queue', { as })
  return true
})

// Your own message went to an orchestrator during the pause: the pause waits for its turn, and the plan carries it.
// While it waits for running work, that turn runs (the tool gate lets it through).
chat.onByYouSent((projectId) => {
  toolGate.letTurn(projectId)
  if (!double) controller.yourMessage(projectId)
})

// While Evani.App pauses for Restart & update or to close, the scheduler and Next steps start nothing.
addPauseLookup(() => {
  const s = controller.state()
  if (s.phase === 'none') return null
  if (s.phase === 'held') return "Evani.App's update is on hold while a problem is fixed; work stays paused until then."
  return s.purpose === 'shutdown' ? 'Evani.App is pausing to close.' : 'Evani.App is pausing to restart and update.'
})

// After a restart, nothing queued goes out before the resume message, and a
// version the updater is still checking (and may roll back) sends nothing:
// hold the queue until the plan has been carried out.
// Another program closed the engine and the shell restarted the app: its resume plan is written
// first, so it is carried out like any other (engineRestart.ts).
takeEngineRestartAtLaunch()
watchEngineBusy()
const planAtLaunch = readPlan()
if (launchedForHealthCheck || planAtLaunch) {
  setHoldAll(true)
  // Lifted by the resume (pause.ts resume, which also lifts it if carrying the plan out fails or
  // stalls). If the resume never runs (this start never counts as healthy), nothing else would,
  // and every chat would say "Evani.App is restarting" and hold your messages until the next
  // restart: lifted by LAUNCH_HOLD_MAX_MS whatever happens (the updater's own watch is long over).
  setTimeout(() => {
    if (!resumed) controller.releaseLaunchHold()
  }, LAUNCH_HOLD_MAX_MS).unref()
}
// The plan was a Recover's (the last result says so): it resumes either way, never holds.
recoveredAtLaunch = !!planAtLaunch && lastUpdateResult()?.recovered === true
// Workers this plan paused are paused, not finished, until it has been carried out (QQloop).
if (planAtLaunch) pauseGate.setPausedAgents(heldAgents(planAtLaunch))

// ---- Test instances only (scripts/remote-restart-check.mjs) ----
// A stand-in for the pause and the update, so Evani Remote's phone is checked end to end through these very calls
// (and the restart card's own path, which ends here) without anything really pausing, building, installing or
// closing. Only a headless instance takes one (remote.ts sets it with EVANI_REMOTE_RESTART_FAKE=1).
export interface PauseDouble {
  state(): PauseState
  summary(): WorkSummary
  begin(mode: PauseMode, resumeWork: boolean, purpose: 'update' | 'shutdown'): Promise<void>
  cancel(): void
  force(): void
  keepWaiting(): void
  resumeHeld(): void
  stopNow?(projectId: string): boolean
}
let double: PauseDouble | null = null
export function useTestPause(make: (emit: (s: PauseState) => void) => PauseDouble): boolean {
  if (!headless) return false
  double = make((s) => {
    if (s.phase === 'none') startedOn = undefined
    if (ui && !ui.isDestroyed()) ui.send('update:pauseState', withStartedOn(s))
  })
  return true
}
const stateNow = (): PauseState => (double ? double.state() : controller.state())

// What's running, with the helpers that keep running through Restart & update listed on their own (the window's and
// the phone's "Your work keeps going" panel): none on a disruptive update, where they pause like the rest.
const isDisruptive = (): boolean => !!updatePendingNow().disruptive
// The helper host's own record of a helper (its session.json), which the update card reads while Evani.App is closed.
const sessionFileOf = (runId: string): string | undefined => {
  const sid = hostedSid(runId)
  return sid ? path.join(hostDir(), 'sessions', sid, 'session.json') : undefined
}
function hideWindowsForUpdate(): void {
  for (const w of BrowserWindow.getAllWindows()) {
    try {
      if (!w.isDestroyed()) w.hide()
    } catch {
      // It closes with the app anyway.
    }
  }
}
function keptNow(): ReturnType<typeof keptHelpers> {
  if (isDisruptive()) return []
  const projects = getState().projects.map((p) => ({ id: p.id, name: p.name }))
  const hosted = projects.flatMap((p) => hostedRunIds(p.id).map((id) => ({ id, projectId: p.id })))
  return keptHelpers(hosted, projects, (projectId) => getActivity(projectId).runs)
}
export const workSummary = (): WorkSummary => {
  const s = double ? double.summary() : controller.summary()
  // The test stand-in brings its own list (scripts/remote-restart-check.mjs).
  if (double) return s
  const check = mergeCheckNow()
  return { ...withKeptHelpers(s, keptNow()), ...(check ? { mergeCheck: check } : {}) }
}
export const pauseState = (): PauseState => (double ? withStartedOn(stateNow()) : withStaging(withStartedOn(stateNow())))
// Told when the owner presses Cancel on an update (the window, Settings or his phone), before anything is stopped.
const cancelListeners = new Set<() => void>()
export function onUpdateCancelled(fn: () => void): () => void {
  cancelListeners.add(fn)
  return () => cancelListeners.delete(fn)
}
// Told when anything asks for a Restart & update (beginUpdate), before its checks: pcSync.ts tells its own follow apart
// from one the owner started.
const beginListeners = new Set<() => void>()
export function onUpdateBegun(fn: () => void): () => void {
  beginListeners.add(fn)
  return () => beginListeners.delete(fn)
}
// Cancel: stops a pause under way; in the confirm window before anything started, it is "Later" for the request waiting.
// `via: 'phone'`: Evani Remote's phone (remote.ts) pressed it; the card it closes says so.
// While the new version is being built first, Cancel stops that build (nothing was paused or closed).
export const cancelUpdate = (via?: 'phone') => {
  // An update following the other PC by itself takes Cancel as the owner's Later (pcSync.ts).
  for (const fn of cancelListeners) {
    try {
      fn()
    } catch {
      // A listener never stops the cancel.
    }
  }
  restartConfirm.declined(via ?? 'dialog')
  if (!double && (cancelStage() || cancelShip())) {
    staged = null
    pushState()
    return
  }
  // A checked build the cancelled pause would have installed: no longer waited for.
  if (!double && controller.state().phase !== 'updating') releasePrepared()
  return double ? double.cancel() : controller.cancel()
}
export const forceUpdate = () => (double ? double.force() : controller.force())
export const keepWaiting = () => (double ? double.keepWaiting() : controller.keepWaiting())
// Stop now on one project in the pause window: cut it off cleanly without waiting for its safe point
// (its step runs again after the restart). Never a publish or upload half-way (pause.ts stopNow).
export const stopProjectNow = (projectId: string): boolean => (double ? (double.stopNow?.(String(projectId)) ?? false) : controller.stopNow(String(projectId)))
// "Resume work anyway" while the update is on hold: the paused work carries on without the update.
export const resumeHeldWork = () => (double ? double.resumeHeld() : controller.resumeHeld())

// `gate: false`: skip the pre-flight check (the user chose Update anyway on its card).
// `retry`: the orchestrator trying an update on hold again (keeps how strict the last check is).
// `via: 'phone'`: Evani Remote's phone pressed the button (remote.ts): the same steps, and the confirm window
// and the card it closes say so.
// `onStart`: called once the pause has begun (the checks before it passed); the promise itself settles only when it is over.
// `starter`: who started it (updateStarterCore.ts), named on the run's first line in update.log.
export async function beginUpdate(asked: PauseMode, resumeWork: boolean, o: { gate?: boolean; projectId?: string; retry?: boolean; via?: 'phone'; starter?: UpdateStarter; onStart?: () => void } = {}): Promise<void> {
  try {
    appendUpdateLog(updateStarterLine(o.starter ?? (o.via === 'phone' ? 'phone' : undefined), { phone: o.via === 'phone' || startedFromPhone(), orchestratorAsked: !!restartConfirm.pending() }))
  } catch {
    // The log line never stops the update.
  }
  // A normal Restart & update restarts straight away and keeps the hosted helpers running; only a disruptive update
  // pauses them (and may wait for running work first). REPO-16.
  for (const fn of beginListeners) {
    try {
      fn()
    } catch {
      // A listener never stops the update.
    }
  }
  const disruptive = isDisruptive()
  const { mode, keepHosted: keep } = restartRunFor(asked, disruptive)
  if (asked !== mode) appendUpdateLog(`[pause] Restart & update doesn't wait for running work (only a disruptive update does): restarting now; helpers keep running.`)
  if (disruptive) appendUpdateLog(`[pause] A disruptive update (${updatePendingNow().disruptive?.id}): every job pauses this time, helpers included.`)
  if (double) {
    const d = double
    holdHostedThrough(keep)
    const run = startTracked(o.via, () => d.begin(mode, resumeWork, 'update'))
    o.onStart?.()
    restartConfirm.started(false, o.via ?? 'dialog')
    return run
  }
  const why = updateUnavailable()
  if (why) throw new Error(why)
  // A window update (liveUpdate.ts) is building or reloading: one update at a time.
  if (liveUpdateRunning()) throw new Error("Evani.App's window is being updated (no pause needed). Try again once it has finished.")
  if (!o.retry && controller.state().phase !== 'updating') laxTypes = o.gate === false
  // The owner's own start of this update (the dialog, Settings, his phone): note the whole build as it is now (S5). Only
  // CEO mode reads it; switched on later, no print was taken, and a held retry waits for him.
  if (!o.retry) {
    try {
      guardsAtClick = ceoOnAnywhere() ? await guardsNow() : undefined
    } catch {
      guardsAtClick = undefined
    }
  }
  // Before anything closes: does the folder build? Unfinished work would break it, so
  // the update waits for it instead (updateWait.ts); the card there can update anyway.
  if (o.gate !== false && controller.state().phase === 'none') {
    const gate = await passUpdateGate({ projectId: o.projectId ?? restartConfirm.pending()?.projectId })
    if (gate && !gate.go) throw new UpdateWaitingError(gate)
  }
  // Build first: nothing pauses while the new version is built and test-started; a
  // second request while it builds joins it (its choices win). The pause begins once it passed.
  if (buildsFirst() && buildingFirst()) {
    staged = { mode, resumeWork, via: o.via ?? staged?.via }
    o.onStart?.()
    restartConfirm.started(false, o.via ?? 'dialog')
    return
  }
  const phase = controller.state().phase
  if (buildsFirst() && (phase === 'none' || phase === 'held')) {
    staged = { mode, resumeWork, ...(o.via ? { via: o.via } : {}) }
    buildFirst(keep, { mode, resumeWork })
    o.onStart?.()
    restartConfirm.started(false, o.via ?? 'dialog')
    return
  }
  holdHostedThrough(keep)
  const run = startTracked(o.via, () => controller.begin(mode, resumeWork))
  o.onStart?.()
  // The confirm window did it: the card for the same request closes, once (restartConfirmCore.ts).
  restartConfirm.started(false, o.via ?? 'dialog')
  return run
}

// The new version didn't build or failed its test start, while everything kept running:
// nothing was paused, closed or installed. The window says so, and Evani.App's own
// orchestrator is told what failed and where the report is, to fix it and try again.
function stageFailed(e: Parameters<typeof stageFailedLine>[0]): void {
  const line = stageFailedLine(e)
  pushState({ error: line })
  const p = getState().projects.find((x) => isVibeDeckFolder(x.path))
  if (!p) return
  try {
    chat.postNotice(p.id, line, 'error')
  } catch {
    // The message below still goes.
  }
  void (async () => {
    await chat.openChat(p)
    queue.send(p.id, stageFailedMessage(e), [], 'queue', { as: { auto: true } })
  })().catch((err) => appendUpdateLog(`[update] Couldn't tell ${p.name}'s orchestrator the build failed: ${(err as Error).message}`))
}

// Settings › Recover (recover.ts): checked and, for a release, downloaded and its signature
// checked first (nothing pauses if that fails); then Restart & update's own pause, after which
// the updater puts the kept version back (startUpdate). Resolves once the pause has begun.
export async function beginRecover(): Promise<void> {
  if (double) throw new Error('Recover isn’t available in this test copy.')
  if (controller.state().phase !== 'none') throw new Error('Evani.App is already pausing or updating. Try again once that has finished.')
  if (liveUpdateRunning()) throw new Error("Evani.App's window is being updated. Try again once it has finished.")
  if (stagingNow()) throw new Error('A new version is being built for Restart & update. Try again once that has finished, or cancel it.')
  const prepared = await prepareRecover()
  if (controller.state().phase !== 'none') throw new Error('Evani.App is already pausing or updating. Try again once that has finished.')
  recovering = prepared
  const run = startTracked(undefined, () => controller.begin('now', true))
  restartConfirm.started(false, 'dialog')
  void run.catch((e) => appendUpdateLog(`[recover] The pause for Recover stopped: ${(e as Error).message}`))
}

// Who started it: the phone's own button (via), or a restart card answered on the phone, whose card path got here (remoteOrigin.ts).
function startTracked(via: 'phone' | undefined, begin: () => Promise<void>): Promise<void> {
  const phase = stateNow().phase
  if (phase === 'none' || phase === 'held') {
    startedOn = via ?? (startedFromPhone() ? 'phone' : undefined)
    pauseBeganAt = Date.now() // the pause's length goes in the update's timings (writeHandover)
  }
  const run = begin()
  void run.catch(() => {
    if (stateNow().phase === 'none') startedOn = undefined
  })
  return run
}

// restart_and_update while the update is on hold: check the folder now (no pause, nothing
// closes); if it builds, restart without asking again (the user already confirmed this
// update), and the last check runs once more after the pause.
setHoldRetry(async () => {
  const held = controller.held()
  if (controller.state().phase !== 'held' || !held?.hold) return null
  const hold = held.hold
  const why = updateUnavailable()
  if (why) return { started: false, text: `The update is still on hold: Restart & update isn't available (${why}). All work stays paused.` }
  if (liveUpdateRunning()) return { started: false, text: "The update is still on hold: Evani.App's window is being updated. Call restart_and_update again once it has finished." }
  let r: Awaited<ReturnType<typeof finalCheck>>
  try {
    r = await finalCheck()
  } catch (e) {
    r = { ok: true }
    appendUpdateLog(`[pause] The check before retrying the update couldn't run: ${(e as Error).message}`)
  }
  if (!r.ok) {
    return {
      started: false,
      text:
        `The update is still on hold: this folder still doesn't build, so nothing restarted and all work stays paused.\n\nWhat failed:\n${r.error}` +
        `${r.report ? `\n\nError report: ${r.report}` : ''}\n\nFix it, check with \`npm run test:quick\` (the type-check, the nearest tests and the core smoke set), then call restart_and_update again.`
    }
  }
  // CEO mode (S5): the build isn't the one he clicked for (any change since, or it couldn't be read), so it waits for him.
  let guards: string | undefined
  try {
    guards = await guardsNow()
  } catch {
    guards = undefined
  }
  if (heldRetryNeedsOwner(ceoOnAnywhere(), guardsAtClick, guards)) {
    appendUpdateLog('[pause] Retrying the update on hold waits for the owner: CEO mode is on and the build changed since his click (or couldn’t be read).')
    return {
      started: false,
      ask: true,
      text:
        'The folder builds now, but CEO mode is on and the folder changed since the user confirmed this update, so it waits for their own click again: ' +
        'a Restart & update card is in front of them. All work stays paused until they answer. End your turn with one short line saying the update waits for them.'
    }
  }
  appendUpdateLog(`[pause] Retrying the update on hold (${hold.stage}): the folder builds now.`)
  void beginUpdate('now', held.resumeWork, { gate: false, retry: true, starter: 'held-retry' }).catch((e) => {
    const message = (e as Error).message
    appendUpdateLog(`[pause] Retrying the update on hold didn't start: ${message}`)
    try {
      chat.postNotice(hold.ownerProjectId, `The update didn't start: ${message}`, 'error')
    } catch {
      // Logged.
    }
  })
  return {
    started: true,
    text:
      'The folder builds now, so Evani.App is restarting to update without asking the user again (they already confirmed this update). ' +
      'It builds and test-starts the new version first (work stays paused while it is on hold), then pauses this conversation too, closes, swaps it in and ' +
      'reopens; the paused work resumes after the update. If the build or its test start fails you are told what failed; if it fails after the swap it goes ' +
      'back on hold. End your turn now with one short line saying the update is restarting.'
  }
})

// "Pause all and quit" (tray, sidebar, EVANI AI): the same safe pause, then the
// resume plan (source 'shutdown') and a real quit. The next start resumes.
export function beginQuit(resumeWork: boolean, via?: 'phone'): Promise<void> {
  // An update being built first stops: Evani.App closes instead (nothing was installed).
  if (!double && cancelStage()) staged = null
  holdHostedThrough(false)
  const run = startTracked(via, () => (double ? double.begin('now', resumeWork, 'shutdown') : controller.begin('now', resumeWork, 'shutdown')))
  restartConfirm.started(true, via ?? 'dialog')
  return run
}

// Evani.App is quitting (Windows shutdown, Quit in the tray) in the middle of
// a pause: save the plan from what's known so the next start picks it up.
export function saveResumePlanOnExit(): void {
  try {
    if (controller.saveOnExit()) console.log('[pause] Evani.App is closing mid-pause: saved the resume plan')
  } catch (e) {
    console.error(`[pause] couldn't save the resume plan: ${(e as Error).message}`)
  }
}

// Called by the window once it has opened the chats in the plan (and, as a
// fallback, by itself a little later). Waits until this start counts as
// healthy (see health.ts), then carries out the plan once.
let resumed = false
export function resumeAfterRestart(): void {
  whenHealthy(() => {
    if (resumed) return
    resumed = true
    // Helpers that kept running on the helper host are taken back first (no catch-up helper for them), and a dead
    // host's helpers carry on from their saved conversations; then the plan carries on the rest as before.
    const reattached = Promise.race([reattachHostedHelpers().catch((e) => console.warn(`[helper host] ${(e as Error).message}`)), new Promise((r) => setTimeout(r, 15_000))])
    void reattached
      .then(() => controller.resume())
      .catch((e) => console.error(`Resuming after the update failed: ${(e as Error).message}`))
      .finally(() => {
        recoveredAtLaunch = false // later updates hold on failure as usual
        if (!pauseGate.pending()) forgetPausedAgentsLater()
      })
  })
}
// First thing at start: helpers still running on the helper host count as working until they are taken back above, so
// no check reads them as gone in the minutes that can take (helperHost.ts noteKeptHelpers).
app.whenReady().then(() => noteKeptHelpers())
// The take-back above runs only in a healthy start. One whose check failed but that the updater kept (the rolled-back
// previous version reported the same window error, 2026-11-19, Holy Hell) never took its helpers back: they ran on the
// host with nobody answering their steps. Once the updater is surely done with this start, it takes them back; and a
// watch takes back any helper left with no window attached, whatever the cause (helperHost.ts, hungHelperCore.ts).
app.whenReady().then(() => {
  startUnattachedWatch({ checking: healthCheckPending })
  afterHealthVerdict((ok) => {
    if (ok) return
    setTimeout(() => {
      void takeBackLeftHelpers("this start's health check failed, so the restart's own take-back never ran").catch((e) => console.warn(`[helper host] ${(e as Error).message}`))
    }, UNHEALTHY_TAKE_BACK_MS).unref()
  })
})
app.whenReady().then(() => setTimeout(resumeAfterRestart, RESUME_FALLBACK_MS).unref())

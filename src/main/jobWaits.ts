// Stage 5 S1, wired to the running app (the rules: src/shared/jobWaits.ts; the desk: src/main/jobWaitsCore.ts).
//
// Behind Stage 2's switch jobs.waits (src/main/jobWaitsMode.ts; "shadow" by default):
//   off     nothing runs; any wait recorded before is cleared, so every screen reads as today.
//   shadow  each helper's wait is recorded on its run (AgentRun.wait, mode "shadow") and in the job record
//           (wait.began / wait.ended), and the job shadow compares what S1 would show with today's screens
//           (src/main/jobShadow.ts, `waits` in jobs/<project>/shadow.json): nothing the owner sees changes.
//   on      the same records with mode "on": every screen reads "Waiting for …"; the repair desk, the stall watch, the
//           heartbeat and the end-of-run tries leave a waiting task alone; its wait's end carries it on.
//
// When it looks: whenever a project's runs change (a card's answer, a plan update, an end, a pause), whenever the card
// list changes, once a minute for projects with a wait or a blocked step (usage resets, the connection coming back),
// and once after start-up (an update's waits end: Evani.App started again). Each look is one plain pass over the
// project's runs (no model call); nothing is written unless a wait begins, ends or changes.

import { promises as dns } from 'node:dns'
import { getActivity, onActivityChange, onHookEvent, setPlan, updateExternalRun } from './activity'
import { deviceWaitOf, noteDeviceQueued, onDeviceQueue, saysQueued } from './deviceQueueHook'
import { askRequests, onAskList } from './askUserControl'
import { usagePauseOf } from './usagePauseControl'
import { toolGate } from './toolGate'
import { tripSwitch } from './featureFlags'
import { healthLog } from './freezeWatch'
import { afterHealthReport } from './health'
import { getState } from './store'
import { queue } from './queueControl'
import { createWaitDesk, stepWait, type EndHow } from './jobWaitsCore'
import { bindStepWait, bindWaitsNow, waitRecord, waitResume } from './jobWaitsHook'
import { waitsMode, waitsOn } from './jobWaitsMode'
import { fileWaitOf } from './fileDeskEntry'
import { qqFinal } from '../shared/qqLoop'
import type { AgentRun } from '../shared/types'
import type { RunWait } from '../shared/jobWaits'

const STARTED_AT = Date.now()
const SETTLE_MS = 200 // a burst of changes: one pass
const SWEEP_MS = 60_000
const FIRST_MS = 25_000 // after start-up (an update's waits end then)


let tripped = false
function trip(why: string): void {
  if (tripped) return
  tripped = true
  healthLog('jobs-waits-off', { why })
  try { tripSwitch('jobs.waits', why) } catch { /* the switch file can't be written: the log has it */ }
}

// Whether the PC reaches the internet: one name lookup at most every 30 s, only while a wait for the internet is
// recorded (unknown until the first answer: treated as online, so nothing is held on a guess).
let onlineNow: boolean | undefined
let onlineAt = 0
function online(): boolean | undefined {
  if (Date.now() - onlineAt > 30_000) {
    onlineAt = Date.now()
    dns.lookup('evani.app').then(() => { onlineNow = true }, () => { onlineNow = false })
  }
  return onlineNow
}

const desk = createWaitDesk({
  now: () => Date.now(),
  mode: () => (tripped ? 'off' : waitsMode()),
  facts(projectId) {
    const a = getActivity(projectId)
    if (!a?.runs?.length) return null
    const usage = usagePauseOf(projectId)
    const asks = askRequests().filter((r) => r.projectId === projectId)
    const q = (() => { try { return queue.getQueue(projectId) } catch { return null } })()
    return {
      runs: a.runs,
      asks,
      waiting: a.waiting ?? [],
      usage: usage ? { account: usage.account, ...(usage.accountLabel ? { label: usage.accountLabel } : {}), resetsAt: usage.resetsAt, phase: usage.phase } : null,
      updateHeld: (runId) => toolGate.isClosedFor(projectId) || (toolGate.isWaiting() && toolGate.deniedAgents().includes(runId)),
      startedAt: STARTED_AT,
      ...(a.runs.some((r) => r.wait?.for.kind === 'internet' || r.plan?.milestones?.some((m) => m.state === 'blocked' && /internet|offline|network|connection/i.test(m.why ?? ''))) ? { online: online() } : {}),
      ownerSaid: (runId, since) => !!q?.threads.some((m) => m.agentId === runId && (m.byYou || m.owner) && m.createdAt >= since),
      reviewPending: (run: AgentRun) => !!run.qq && !qqFinal(run.qq) && run.qq.stage !== 'passed',
      deviceWaitOf: (runId) => deviceWaitOf(projectId, runId),
      // Stage 5b C2: a shared file it waits for (files_reserve with wait), from the file record's own queue.
      fileWait: (run: AgentRun) => {
        const p = getState().projects.find((x) => x.id === projectId)
        return p ? fileWaitOf(p, run.id) : null
      }
    }
  },
  setWait(projectId, runId, change) {
    updateExternalRun(projectId, runId, { wait: change.wait, ...(change.waitEnded ? { waitEnded: change.waitEnded } : {}) })
  },
  record(projectId, run, kind, w, text) {
    try { waitRecord(projectId, run.id, kind === 'began' ? 'wait.began' : 'wait.ended', w, text, Date.now()) } catch (e) { healthLog('jobs-waits-record', { error: String(e).slice(0, 200) }) }
  },
  liftStep(projectId, runId) {
    const run = getActivity(projectId).runs.find((r) => r.id === runId)
    if (!run?.plan?.milestones?.some((m) => m.state === 'blocked')) return
    setPlan(projectId, runId, {
      ...run.plan,
      milestones: run.plan.milestones.map((m) => {
        if (m.state !== 'blocked') return m
        const { why: _why, ...rest } = m
        return { ...rest, state: 'active' as const }
      }),
      updatedAt: Date.now()
    })
  },
  ended(projectId, run, _w, how, words) {
    try { waitResume(projectId, run.id, how, words) } catch (e) { healthLog('jobs-waits-resume', { error: String(e).slice(0, 200) }) }
  },
  trip,
  log: (line) => console.log(`[waits] ${line}`)
})

const timers = new Map<string, NodeJS.Timeout>()
const busy = new Set<string>()
function pass(projectId: string): void {
  timers.delete(projectId)
  if (busy.has(projectId)) return
  busy.add(projectId)
  try {
    desk.reconcile(projectId)
  } catch (e) {
    healthLog('jobs-waits-pass', { projectId, error: String(e).slice(0, 300) })
  } finally {
    busy.delete(projectId)
  }
}
// One pass soon (a plan update, an answer): a burst of changes gives one pass.
export function waitsChangedSoon(projectId: string, ms = SETTLE_MS): void {
  if (timers.has(projectId)) return
  // Off with nothing recorded: no pass at all.
  if (waitsMode() === 'off' && !getActivity(projectId).runs.some((r) => r.wait)) return
  const t = setTimeout(() => pass(projectId), ms)
  t.unref?.()
  timers.set(projectId, t)
}
// Tests: one pass now.
export const waitsPassForTests = (projectId: string) => desk.reconcile(projectId)

const worthALook = (projectId: string): boolean => getActivity(projectId).runs.some((r) => r.wait || r.plan?.milestones?.some((m) => m.state === 'blocked') || r.end?.phase === 'waitingUsage' || r.waitingFor)

export function setupJobWaits(): void {
  bindWaitsNow((projectId) => { if (!tripped && waitsMode() !== 'off') pass(projectId) })
  // The plan tool: a blocked step that names a wait stays away from the repair desk with the switch on.
  bindStepWait((projectId, run, why) => !tripped && waitsOn() && !!stepWait(run, why, askRequests().filter((a) => a.projectId === projectId)), (projectId) => waitsChangedSoon(projectId))
  onActivityChange((projectId) => waitsChangedSoon(projectId), 'job waits')
  // Stage 5 S4 (S2's carry-over): a helper's request_device that joined the device's queue is a wait for the device.
  onHookEvent((project, event, _a, input) => {
    if (event !== 'PostToolUse' || !input?.agent_id || !/(^|__)request_device$/.test(String(input.tool_name ?? ''))) return
    const text = typeof input.tool_response === 'string' ? input.tool_response : JSON.stringify(input.tool_response ?? '')
    if (saysQueued(text)) noteDeviceQueued(project.id, String(input.agent_id), String(input.tool_input?.device ?? 'the test device'))
  })
  onDeviceQueue((projectId) => waitsChangedSoon(projectId))
  onAskList((list) => { for (const id of new Set(list.map((r) => r.projectId))) waitsChangedSoon(id) })
  // Counted from the healthy report (health.ts afterHealthReport).
  afterHealthReport(FIRST_MS, () => { for (const p of getState().projects) waitsChangedSoon(p.id, 0) })
  const sweep = setInterval(() => { for (const p of getState().projects) if (worthALook(p.id)) waitsChangedSoon(p.id) }, SWEEP_MS)
  sweep.unref?.()
}

// Next steps that start by themselves (src/shared/stepTriggers.ts): the
// scheduler (stepTriggerCore.ts) wired to the Next steps store, Threads, the
// message queue and pauses.
//
// Waiting costs nothing: one timer for the earliest due time, and checks only
// when something it waits for may have changed (the Next steps list, a project's
// Threads, the computer waking). A step starts the way the ↑ button sends it:
// out of the list, then to the project's orchestrator (the same chat path, so
// the project's account choice applies).

import { app, powerMonitor } from 'electron'
import type { NextStep, NextStepsState } from '../shared/types'
import { cleanTriggerChange } from '../shared/stepTriggers'
import { nextStepMessage } from '../shared/nextStepNote'
import { stepPicturesFor } from './stepPictures'
import { createStepTriggers } from './stepTriggerCore'
import { getNextStepsView, markSent, onNextStepsChanged, unmarkSent, updateAndTell } from './nextsteps'
import { getActivity, onActivityChange, updateExternalRun } from './activity'
import { findProject, getNextSteps, getState } from './store'
import { isPaused } from './scheduleControl'
import { queue } from './queueControl'
import { queueTest } from './queueCheck'
import { sendNextStep } from './promptEngineer'
import { reopenSavedPlan } from './savedPlan'
import * as chat from './chat'
import { headless, whenHealthy } from './health'
import { isSideBySide } from './sideBySide'

// Send a step like the ↑ button: to the orchestrator (opening its chat first),
// then out of the list (queued if it waits in the message queue). Put back and
// rethrown if it couldn't be sent.
async function sendStep(projectId: string, step: NextStep): Promise<void> {
  // A saved plan (the prompt engineer card's "Add to next steps") reopens its brief card for review; it is never sent by itself.
  if (step.plan) {
    reopenSavedPlan(projectId, step.id)
    return
  }
  const project = findProject(projectId)
  try {
    if (!queueTest) {
      const status = chat.chatStatus(projectId)
      if (!status.open || !status.connected) await chat.openChat(project)
    }
    const before = new Set(queue.getQueue(projectId).chat.map((m) => m.id))
    // Saved as the user's request (they set the step up), so helper starts in its turn link to it.
    const after = await sendNextStep(projectId, nextStepMessage(step), stepPicturesFor(projectId, step), 'steer')
    const queued = after.chat.some((m) => !before.has(m.id))
    markSent(projectId, step.id, queued)
  } catch (e) {
    unmarkSent(projectId, step.id)
    throw e
  }
}

const triggers = createStepTriggers({
  now: Date.now,
  later: (ms, fn) => {
    const timer = setTimeout(fn, ms)
    return () => clearTimeout(timer)
  },
  projectIds: () => getState().projects.map((p) => p.id),
  get: getNextSteps,
  update: (projectId, change) => void updateAndTell(projectId, change),
  runs: (projectId) => getActivity(projectId).runs,
  paused: (projectId) => isPaused(projectId),
  start: sendStep
})

// ---- When to look again ----
// Batched: a burst of changes is one look, a moment later (never inside the change itself).

const soon = new Map<string, NodeJS.Timeout>()
function checkSoon(projectId: string, ms = 0): void {
  if (!triggers.running || soon.has(projectId)) return
  soon.set(
    projectId,
    setTimeout(() => {
      soon.delete(projectId)
      triggers.check(projectId)
    }, ms)
  )
}

const waitsOnThreads = (projectId: string) => getNextSteps(projectId).steps.some((s) => s.status === 'open' && s.trigger?.kind === 'threads' && s.trigger.state === 'waiting')

function listen(): void {
  // The list changed: a step a chain waits for may be done, back, dismissed or deleted.
  onNextStepsChanged((projectId) => checkSoon(projectId))
  // Threads changed (a worker finished, failed or was stopped): only projects with steps waiting on threads.
  onActivityChange((projectId) => {
    if (waitsOnThreads(projectId)) checkSoon(projectId, 500)
  }, 'step triggers')
  // Asleep past a due time, or the clock moved: look at everything.
  powerMonitor.on('resume', () => triggers.checkAll())
  powerMonitor.on('unlock-screen', () => triggers.checkAll())
  chat.onChatReady(() => triggers.checkAll())
}

// ---- Start, and the window's and phones' requests ----

// The one change both the window and a paired phone (remote.ts) make: set, clear,
// try again or run now. Checked here whatever sent it.
export async function changeTrigger(projectId: string, stepId: string, change: unknown): Promise<NextStepsState> {
  const id = findProject(projectId).id
  const c = cleanTriggerChange(change)
  if (!c || typeof stepId !== 'string') throw new Error('That trigger change isn’t one Evani.App understands.')
  if (c.op === 'set') triggers.set(id, stepId, c.trigger)
  else if (c.op === 'clear') triggers.clear(id, stepId)
  else if (c.op === 'retry') triggers.retry(id, stepId)
  else await triggers.runNow(id, stepId)
  return getNextStepsView(id)
}

// `handle` is index.ts's: it registers the channel for the updater's smoke test too.
export function setupStepTriggers(handle: (channel: string, fn: (...args: any[]) => unknown) => void): void {
  handle('nextsteps:trigger', (projectId: string, stepId: string, change: unknown) => changeTrigger(projectId, stepId, change))
  // Test instances never start steps (no Claude), except the fake orchestrator's
  // checks (VIBEDECK_QUEUECHECK_TEST=1, scripts/nextsteps-trigger-ui-check.mjs). A
  // side-by-side copy doesn't either: the main app does.
  if ((headless && !queueTest) || isSideBySide()) return
  // Only once this start counts as healthy, so a version about to be rolled back never sends anything.
  app.whenReady().then(() =>
    whenHealthy(() => {
      listen()
      triggers.start() // missed times are noted, steps whose wait is already over start
    })
  )
}

// Test copies with the fake orchestrator only: end or change a fake thread
// (queueTest.addRun makes one), so a step waiting on it can start.
if (queueTest) (globalThis as any).__vibedeckStepTriggersTest = { updateRun: updateExternalRun, checkAll: () => triggers.checkAll() }

export function stopStepTriggers(): void {
  triggers.stop()
  for (const t of soon.values()) clearTimeout(t)
  soon.clear()
}

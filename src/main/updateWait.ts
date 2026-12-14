// Wires Restart & update's pre-flight wait (updatePreflightCore.ts) to the real
// jobs, cards, chats and the update. The gate applies only where the update builds
// from a folder (the Rust app built from this repo, or Electron run from it); a
// downloaded install has nothing to check.

import { app } from 'electron'
import fs from 'node:fs'
import * as chat from './chat'
import { getActivity } from './activity'
import { queue } from './queueControl'
import { raiseAttention, settleAttention } from './askUserControl'
import { getState } from './store'
import { appendUpdateLog, askToRestart, isVibeDeckFolder } from './update'
import { beginUpdate } from './pauseControl'
import { selfBuilt, updateSourceDir } from './shellSelfBuild'
import { runPreflight } from './updatePreflight'
import { createUpdateWait, preflightFromRun, type JobFacts, type PreflightResult } from './updatePreflightCore'
import { setUpdateGate } from './updateGate'

const buildsFromFolder = () => !process.env.ELECTRON_RENDERER_URL && (selfBuilt() || !app.isPackaged)

// Test instances only (headless, VIBEDECK_PREFLIGHT_FAKE=<json file>): the check's result is read
// from that file ({ code, output }) instead of running it, and the gate applies.
const fakeFile = process.env.VIBEDECK_HEADLESS === '1' ? process.env.VIBEDECK_PREFLIGHT_FAKE : undefined

function check(): Promise<PreflightResult> {
  if (fakeFile) {
    try {
      const f = JSON.parse(fs.readFileSync(fakeFile, 'utf8')) as { code: number | null; output?: string; ms?: number }
      return Promise.resolve(preflightFromRun({ code: f.code, output: f.output ?? '', ms: f.ms ?? 6800 }))
    } catch (e) {
      return Promise.resolve(preflightFromRun({ code: null, output: '', ms: 0, error: (e as Error).message }))
    }
  }
  return runPreflight(updateSourceDir())
}

// Test instances only: jobs added to the real ones (saved runs load as interrupted, so a
// headless check can't have a running worker otherwise).
let testJobs: JobFacts[] = []

function jobs(): JobFacts[] {
  const out: JobFacts[] = fakeFile ? [...testJobs] : []
  for (const p of getState().projects) {
    for (const r of getActivity(p.id).runs) {
      out.push({ projectId: p.id, agentId: r.id, label: r.task, startedAt: r.startedAt, endedAt: r.endedAt, paused: r.paused, continues: r.continues, files: r.files })
    }
  }
  return out
}

async function toOrchestrator(projectId: string, text: string): Promise<void> {
  const project = getState().projects.find((p) => p.id === projectId)
  if (!project) return
  if (!chat.chatStatus(projectId).open) await chat.openChat(project)
  queue.send(projectId, text, [], 'steer', { as: { auto: true } })
}

export const updateWait = createUpdateWait({
  check,
  repo: () => updateSourceDir(),
  jobs,
  busy: () => getState().projects.filter((p) => getActivity(p.id).orchestrator?.busy).map((p) => p.id),
  home: () => getState().projects.find((p) => isVibeDeckFolder(p.path))?.id ?? null,
  raise: (card) =>
    !!raiseAttention({
      source: 'restart',
      key: card.key,
      projectId: card.projectId,
      agentId: 'orchestrator',
      thread: 'Restart & update',
      original: card.original,
      choicesOnly: true,
      // Its first option is the patient one (Update when they're done / Ask the orchestrator to fix it / Keep waiting):
      // Recommended, so "I'm away" picks it under the "can be undone" rule (src/shared/away.ts restartPlan).
      recommended: 0,
      restart: {}
    }),
  settle: (key, why) => void settleAttention((r) => r.key === key, why),
  askRestart: (request) => askToRestart(request),
  startAnyway: async (request) => {
    try {
      await beginUpdate('now', true, { gate: false, starter: 'update-anyway' })
    } catch (e) {
      const message = (e as Error).message
      if (request.projectId) chat.postNotice(request.projectId, `The update didn't start: ${message}`, 'error')
      appendUpdateLog(`[update] Update anyway didn't start: ${message}`)
    }
  },
  tell: (projectId, text) => void toOrchestrator(projectId, text).catch(() => {}),
  notice: (projectId, text) => {
    try {
      chat.postNotice(projectId, text, 'info')
    } catch {
      // The chat isn't open; the card said it.
    }
  },
  log: (line) => appendUpdateLog(line),
  now: Date.now,
  every: (ms, fn) => {
    const timer = setInterval(fn, ms)
    timer.unref?.()
    return () => clearInterval(timer)
  }
})

setUpdateGate(async (request) => {
  if (request.quit || request.live) return null
  if (!buildsFromFolder() && !fakeFile) return null
  return updateWait.gate(request)
})

// Test instances only: puts the waiting card on screen for scripts/update-wait-ui-check.mjs.
if (fakeFile) {
  ;(globalThis as any).__vibedeckUpdateWaitTest = {
    gate: (projectId: string) => updateWait.gate({ projectId, projectName: 'Evani.App', reason: 'test' }),
    setJobs: (list: JobFacts[]) => void (testJobs = list),
    repo: () => updateSourceDir(),
    tick: () => updateWait.tick(),
    state: () => updateWait.state()
  }
}

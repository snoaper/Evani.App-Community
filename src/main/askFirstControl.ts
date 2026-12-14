// Ask-first mode, wired to the app (the flow: askFirstControlCore.ts; the words and rules: src/shared/askFirst.ts; the
// Evani Bible's SAFE-29). Claude Code's PermissionDenied hook (orchestrator.ts: the orchestrator's session, every
// worker's own session and every helper session share those hooks) comes here; a refusal of a helper's step becomes
// one card in the project's chat, and the owner's own Yes starts the job again in ask-first mode.
//
// chat.ts, queueControl.ts and threadDirect.ts are loaded only when a refusal really happens, so orchestrator.ts can
// import this file without an import cycle.

import type { Project } from '../shared/types'
import { getActivity, updateExternalRun } from './activity'
import { getState } from './store'
import { chromePermission } from './chrome'
import { isChromeTool } from '../shared/chrome'
import { plainPermission } from '../shared/plainPermission'
import { carryOnBriefOf } from './taskBriefs'
import { readLastWords, readOriginalBrief } from './pausedWorkersCore'
import { runTranscriptFile } from './transcript'
import { redactSecrets } from './secretRedact'
import { hasOwnSession, ownSessionWorkers, stopBoundOwnSessionWorker } from './ownSessionWorkers'
import { noteStopBy } from '../shared/stopBy'
import { createAskFirstControl, type AskFirstOutcome } from './askFirstControlCore'

const liveProject = (id: string): Project | undefined => getState().projects.find((p) => p.id === id)
const runOf = (projectId: string, runId: string) => getActivity(projectId).runs.find((r) => r.id === runId)
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

// How long a stopped helper gets to record its end before the fresh one is refused (never two on one job).
const END_WAIT_MS = 20_000

const control = createAskFirstControl({
  runs: (projectId) => getActivity(projectId).runs,
  update: (projectId, runId, patch) => updateExternalRun(projectId, runId, patch),
  describe: (project, d) => {
    const p = liveProject(project.id)
    if (p && isChromeTool(d.tool)) return chromePermission(p, d.tool, d.input, d.agentId).label
    return plainPermission({ tool: d.tool, input: d.input, projectName: project.name, projectPath: project.path }).label
  },
  ask: async (project, run, words) => {
    const p = liveProject(project.id)
    if (!p) return null
    const chat = await import('./chat')
    // Its chat opened quietly when it is not open (its history; no session starts), so the card has somewhere to show.
    if (!chat.chatStatus(p.id).open) await chat.openChat(p, undefined, { idle: true })
    if (!chat.chatStatus(p.id).open) return null
    const r = await chat.askChoiceInChat(p.id, {
      agentId: run.id,
      label: words.label,
      detail: words.detail,
      raw: redactSecrets(words.raw),
      step: { tool: 'ask-first-mode', category: 'irreversible', why: 'It changes how this job asks you before its steps' },
      allowLabel: words.allowLabel,
      declineLabel: words.declineLabel,
      // Only the owner's own click switches the mode, and nothing answers it for him while he is away.
      userOnly: true,
      ownerWaits: true,
      suggest: { pick: 'allow', why: words.why }
    })
    return { yes: r.choice !== 'no', by: r.by }
  },
  tell: async (projectId, runId, text) => {
    const { queue } = await import('./queueControl')
    await queue.sendToThread(projectId, runId, text, 'steer')
  },
  stop: async (projectId, runId) => {
    const chat = await import('./chat')
    noteStopBy(runId, 'app')
    if (hasOwnSession(runId)) await stopBoundOwnSessionWorker(projectId, runId)
    else if (chat.liveAgentTasks(projectId).includes(runId)) await chat.stopBoundAgentTask(projectId, runId)
    // Its end is recorded by its own session's last steps: wait for it, never start a second helper beside a live one.
    const until = Date.now() + END_WAIT_MS
    while (Date.now() < until) {
      const run = runOf(projectId, runId)
      if (!run || (run.endedAt && !ownSessionWorkers(projectId).includes(runId))) return
      await sleep(250)
    }
    throw new Error('its helper has not finished stopping yet.')
  },
  briefParts: (project, run) => {
    const p = liveProject(project.id)
    const record = runOf(project.id, run.id)
    let transcript: string | null = null
    try {
      transcript = p && record ? (runTranscriptFile(p, record)?.file ?? null) : null
    } catch {
      transcript = null
    }
    const brief = carryOnBriefOf(project.id, record) ?? (transcript ? readOriginalBrief(transcript) : null)
    const last = transcript ? readLastWords(transcript) : null
    return { brief, last: last ? redactSecrets(last) : null, transcript }
  },
  startFresh: async (projectId, oldId, prompt, why, mark) => {
    const { startFreshRepair } = await import('./threadDirect')
    // The owner's Yes hands this very worker over: its fresh helper, by this record's id, keeps the job's admin yes (SAFE-33).
    const { expectAppCarryOn } = await import('./activity')
    const handover = expectAppCarryOn(projectId, oldId, { how: 'handed-over', brief: prompt, workers: [], by: 'app' })
    return startFreshRepair(projectId, oldId, prompt, why, { askFirst: mark, ...(handover ? { handover } : {}) })
  },
  notice: (projectId, text, tone) => void import('./chat').then((chat) => chat.postNotice(projectId, text, tone ?? 'info')).catch(() => undefined),
  now: () => Date.now(),
  log: (text) => console.log(`[ask-first] ${text}`)
})

/**
 * Claude Code's PermissionDenied hook (it fires only after the automatic check's No). Always {}: it never decides the
 * step and never asks for a retry; the card and what follows run on their own.
 */
export function classifierDeniedHook(project: Project, input: unknown): object {
  try {
    const flow = control.denied({ id: project.id, name: project.name, path: project.path }, input)
    if (flow) void flow.then((outcome: AskFirstOutcome) => console.log(`[ask-first] ${project.name}: ${outcome}`)).catch((e) => console.warn(`[ask-first] ${(e as Error)?.message ?? e}`))
  } catch (e) {
    console.warn(`[ask-first] ${(e as Error)?.message ?? e}`)
  }
  return {}
}

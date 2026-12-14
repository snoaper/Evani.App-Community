// Whether publishing something live goes ahead without asking in a project right now (ASK-25, src/shared/bypass.ts
// publishGoesAhead): its chat (or the job's) is on Bypass permissions and the owner switched off "Even on Bypass, ask
// before: Publishing something live". Read at each call, never kept from start-up.
//
// In CEO mode publishing goes ahead whatever the switch says (the owner's design of 2026-11-19; see OWN-13), for every step that runs on Bypass underneath (not a job he
// switched to ask-first mode). His holds win over both (the fourth review's M1): while he holds anything in the
// project, or his holds there can't be read, nothing publishes without his own click (ceoHoldsPublishIn), so every gate
// that asks this file (the library's Publish, the claude.ai page gate, the prompts, CEO mode's cards) keeps its card.
//
// chat.ts knows each chat's and job's live mode but imports orchestrator.ts, so it hands its reader in here
// (setPublishModeSource) and the prompts (orchestrator.ts) and the library's Publish (evaniPlatform.ts) ask this file.

import { getState } from './store'
import { bypassAsksOf, publishGoesAhead } from '../shared/bypass'
import { ceoHoldsPublish, ceoOf } from '../shared/ceoMode'
import { ownerHoldsKnown } from './ownerHolds'
import { jobCeo } from './jobPermissionRuns'
import { syncCeoFor } from './syncJobLookup'
import { getActivity } from './activity'

type ModeSource = (projectId: string, agentId?: string) => string | undefined

let modeOf: ModeSource = () => undefined

export function setPublishModeSource(source: ModeSource): void {
  modeOf = source
}

/** The owner's switch alone (ASK-25): Bypass with "ask before publishing" off. Not his holds: see publishFreeFor. */
export function publishSwitchFree(projectId: string, agentId?: string, fallback?: string): boolean {
  try {
    return publishGoesAhead(modeOf(projectId, agentId) ?? fallback, bypassAsksOf(getState().settings))
  } catch {
    return false // unknown: ask, as before
  }
}

/** CEO mode is on in the project (the store, read now). Can't be read: no (the switch then decides, as outside it). */
export function ceoOnIn(projectId: string): boolean {
  try {
    return !!ceoOf(getState().projects.find((p) => p.id === projectId))
  } catch {
    return false
  }
}

// CEO mode decides for this agent's job: the mode its job was requested in (OWN-13; jobPermissionRuns.ts), else (the
// orchestrator, a helper with no mark) the project's switch now. A mark that can't be read: no (the switch then decides
// as outside CEO mode, which only means a card).
function ceoDecidesFor(projectId: string, agentId?: string): boolean {
  const job = agentId && agentId !== 'orchestrator' ? jobCeo(projectId, agentId) : 'none'
  if (job === 'none') return ceoOnIn(projectId)
  return job === 'on'
}
// CEO mode's holds check applies: the project's switch is on, or the job was requested in CEO mode (or its mark can't be
// read). It only ever makes publishing wait.
// A job typed in CEO mode on his other PC (syncJobLookup.ts) counts too (the third review's N3): its holds check applies.
export function ceoHoldsApply(projectId: string, ceoNow: boolean, agentId?: string): boolean {
  if (ceoNow) return true
  const job = agentId && agentId !== 'orchestrator' ? jobCeo(projectId, agentId) : 'none'
  if (job === 'on' || job === 'unread') return true
  try {
    return !!agentId && agentId !== 'orchestrator' && syncCeoFor(projectId, agentId, (id) => getActivity(projectId).runs.find((r) => r.id === id)?.submittedRequest?.submissionId)
  } catch {
    return true
  }
}

/**
 * CEO mode is on in the project and he holds something there, or his holds can't be read: publishing waits for his
 * own click whatever the switch says. Can't be read: yes (fail closed; outside CEO mode that only means a card).
 */
export function ceoHoldsPublishIn(projectId: string, agentId?: string): boolean {
  try {
    const project = getState().projects.find((p) => p.id === projectId)
    if (!project) return false
    const on = ceoHoldsApply(projectId, !!ceoOf(project), agentId)
    return ceoHoldsPublish(on, on ? ownerHoldsKnown(projectId) : [])
  } catch {
    return true
  }
}

// The step's mode is Bypass (CEO mode runs on it; an ask-first job's isn't). Can't be read: no.
function onBypass(projectId: string, agentId?: string, fallback?: string): boolean {
  try {
    return (modeOf(projectId, agentId) ?? fallback) === 'bypassPermissions'
  } catch {
    return false
  }
}

/**
 * Publishing goes ahead with no card in this project (for this agent's job, when given): the switch says so, or CEO
 * mode is on and the step runs on Bypass underneath; and, in CEO mode, nothing of his is held there. `fallback`: the
 * mode the project starts in (orchestrator.ts startingMode), for when no chat says its mode yet.
 */
export function publishFreeFor(projectId: string, agentId?: string, fallback?: string): boolean {
  return (publishSwitchFree(projectId, agentId, fallback) || (ceoDecidesFor(projectId, agentId) && onBypass(projectId, agentId, fallback))) && !ceoHoldsPublishIn(projectId, agentId)
}

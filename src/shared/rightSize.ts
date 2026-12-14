// "Start with the cheapest worker that fits" (docs/addins-proposal.md, add-in 3).
//
//   Prompts   the orchestrator's worker guidance and the prompt engineer's
//             suggestion gain last week's numbers: Sonnet at high for clear,
//             well-specified work, Opus for design, unclear specs, security or
//             cross-module bugs, and xhigh only for the named hard kinds of work
//             or after high fell short.
//   Escalate  after a worker's checks failed twice (counted by "Done means
//             checked") or the user sent its work back (Needs changes), the next
//             try at that task must be at least one step up (ORCH-13): Evani.App refuses a same-level or weaker retry once,
//             naming the step up (stepUp), and lets a repeat through (the user
//             may have chosen that worker). Within the project's Worker models,
//             and never below Burn mode's floor (Sonnet at high) while it burns.
//
// Each worker keeps one model for its whole life (switching mid-run throws the
// cache away), so moving up only ever happens at a new launch.
// Pure, no runtime imports beyond workers.ts and handoffNote.ts: tests/rightSize.test.mjs.

import type { AgentRun, Effort, Project } from './types'
import { WORKER_MODEL_INFO, isMaxWorker, workerByName, workerRunOf, type Worker, type WorkerEffort, type WorkerModel } from './workers'
import { currentToggles, modelAllowed, modelEffortOn } from './modelToggles'
import { isCarryOn } from './handoffNote'

// ---- The prompt lines (only while it's on) ----

import { HARD_WORK, RIGHT_SIZE_RULE, RIGHT_SIZE_ESCALATION, RIGHT_SIZE_DOWNSHIFT } from './bible/orchestration' // words: the Evani Bible
export { HARD_WORK, RIGHT_SIZE_RULE, RIGHT_SIZE_ESCALATION, RIGHT_SIZE_DOWNSHIFT }



// Downshift: once the hard part is truly done, the routine rest goes to a cheaper worker.

// What a worker adds when it hands over by a note (the "Keep workers lean" note request).
import { HANDOFF_REMAINING_REQUEST } from './bible/work' // words: the Evani Bible
export { HANDOFF_REMAINING_REQUEST }

// The cheaper worker a handoff note asks for ("Remaining work: routine", "Suggested next worker: sonnet-medium"),
// or null: the note is not routine or names no worker, the worker isn't listed in this project, isn't cheaper than
// the one handing over, is below Burn mode's floor while it burns, or the handing-over worker's checks still fail.
export function downshiftTarget(o: {
  prompt: string; current: string; roster: Worker[]; burn?: boolean; checksFailing?: boolean
  handover?: { run?: AgentRun; project: Project; automatic: boolean }
}): Worker | null {
  if (o.checksFailing) return null
  const note = /<handoff_note>([\s\S]*?)<\/handoff_note>/.exec(o.prompt)?.[1] ?? ''
  if (!/Remaining work[:*_\s]+routine\b/i.test(note)) return null
  const name = /Suggested next worker[:*_\s`]+([a-z0-9][a-z0-9-]*)/i.exec(note)?.[1]?.toLowerCase()
  const target = name ? o.roster.find((w) => w.name === name) : undefined
  const from = workerByName(o.current)
  if (!target || !from || !strongerThan(from, target)) return null
  if (o.burn && !aboveBurnFloor(target)) return null
  if (o.handover) {
    // A role label alone says nothing about the actual provider, model or account.
    // Only suggest a fresh native worker for an automatic, already checked handover.
    const { automatic, project: p, run } = o.handover
    if (!automatic || !run || run.check?.state !== 'passed' || run.sentBack || run.end?.blocked ||
        run.plan?.milestones.some(m => m.state === 'blocked') || run.qq || run.qqTaskId ||
        run.accountChoice || run.ownerAccount || run.ownerModel || run.modelUserSelected ||
        run.codexModel || run.modelProvider || run.model !== workerRunOf(from).model ||
        p.accountPin || p.workerAccount || p.workerClaudeAccount || p.workerModel || p.workerModelUserSelected ||
        p.geminiWorkers || p.chatProvider || p.chatAccount || p.workerModels?.mode === 'opus') return null
    const job = run.workerModelJob ?? p.activeWorkerModelJob
    if (job && (p.workerModelJobs?.[job]?.length || p.workerAccountJobs?.[job]?.length)) return null
    // Exclude the fixed handover preamble (it always mentions permissions).
    const work = [run.task, o.prompt.slice(o.prompt.indexOf('<handoff_note>'))].join('\n')
    if (chosenByUser(o.prompt, o.current) || /\b(?:5 whys|five whys|root cause|review(?:er|ing)?|audit|security|auth(?:entication|orization)?|permissions?|architect(?:ure)?|migration|deployment|payments?|complex|cross-module|investigate|debug|unresolved|blocked)\b/i.test(work)) return null
    const left = /^Still to do:[ \t]*(.+?)\s*(?=^Key files and decisions:|^Next step:)/ims.exec(note)?.[1]
    if (!left || !/\b(?:screenshots?|docs?|documentation|report|formatting)\b/i.test(left) ||
        !/^(?:only |take |update |write |collect |and |the |final |screenshots?|docs?|documentation|report|formatting|[ ,.&])+$/i.test(left)) return null
    const actual = workerRunOf(target)
    if (!modelAllowed(actual.model) || !modelEffortOn(currentToggles(), actual.model, actual.effort ?? target.effort) ||
        actual.model !== WORKER_MODEL_INFO[target.model].id || (actual.effort && actual.effort !== target.effort)) return null
  }
  return target
}

// The prompt engineer's suggestion (promptEngineerCore.ts buildPrompt), when Sonnet is allowed.
import { rightSizeSuggestion } from './bible/orchestration' // words: the Evani Bible
export { rightSizeSuggestion }

// ---- Stronger and weaker ----

const MODEL_RANK: Record<WorkerModel, number> = { haiku: 0, sonnet: 1, opus: 2, fable: 3 }
const EFFORT_RANK: Record<WorkerEffort, number> = { low: 0, medium: 1, high: 2, xhigh: 3, max: 4 }

type Level = Pick<Worker, 'model' | 'effort'>

// At least as strong in model and effort, and stronger in one (a step up, not sideways).
export const strongerThan = (a: Level, b: Level): boolean =>
  MODEL_RANK[a.model] >= MODEL_RANK[b.model] && EFFORT_RANK[a.effort] >= EFFORT_RANK[b.effort] && (a.model !== b.model || a.effort !== b.effort)

// Burn mode's floor: Sonnet at high (Opus at any effort is above it).
export const aboveBurnFloor = (w: Level): boolean => w.model === 'opus' || w.model === 'fable' || (w.model === 'sonnet' && EFFORT_RANK[w.effort] >= EFFORT_RANK.high)

// One step up from `w` on the escalation ladder (escalationGuide in workers.ts):
// the next stronger model the project allows, at the same effort or the nearest
// above; on the strongest allowed model, the next effort. null at the top.
// A Max worker is never a step up: Max is only for the user's own ask.
export function stepUp(w: Level, roster: Worker[], burn = false): Worker | null {
  const ok = roster.filter((x) => !isMaxWorker(x) && strongerThan(x, w) && (!burn || aboveBurnFloor(x)))
  if (!ok.length) return null
  // Below Burn mode's floor while it burns: the floor itself (or the least above it).
  if (burn && !aboveBurnFloor(w)) {
    const quality = (x: Level) => MODEL_RANK[x.model] * 10 + EFFORT_RANK[x.effort]
    return [...ok].sort((a, b) => quality(a) - quality(b))[0]
  }
  const cost = (x: Level) => {
    // Fable comes last: only once nothing on the other models is left above `w` (Opus at xhigh fell short).
    if (x.model === 'fable' && w.model !== 'fable') return 200 + EFFORT_RANK[x.effort]
    const dm = MODEL_RANK[x.model] - MODEL_RANK[w.model]
    const de = EFFORT_RANK[x.effort] - EFFORT_RANK[w.effort]
    // A model step first (the next model up), then the smallest effort change.
    return dm > 0 ? dm * 10 + de : 100 + de
  }
  return [...ok].sort((a, b) => cost(a) - cost(b))[0]
}

// ---- Is a launch a retry that should move up? ----

export interface Attempt {
  task: string // its description
  worker: string // e.g. "sonnet-high"
  endedAt: number
  failedChecks: number // check runs that failed ("Done means checked")
  lastFailed: boolean // it finished with its last check failing
  sentBack: boolean // the user pressed Needs changes on its card
}

const STOP = new Set('a an the and or of to for in on with into from by at as is be it its this that new add fix make off up per via vs again redo retry round'.split(' '))
const words = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w)))

// How alike two task descriptions are (0 to 1).
export function taskSimilarity(a: string, b: string): number {
  const x = words(a)
  const y = words(b)
  if (!x.size || !y.size) return 0
  let both = 0
  for (const w of x) if (y.has(w)) both++
  return both / (x.size + y.size - both)
}

export const SIMILAR = 0.5
export const RETRY_WINDOW_MS = 12 * 3600_000

// The latest earlier attempt at the same task that fell short (checks failed twice and still failing, or sent back).
export function fellShort(description: string, attempts: Attempt[], now: number): Attempt | null {
  const recent = attempts
    .filter((a) => now - a.endedAt <= RETRY_WINDOW_MS && taskSimilarity(a.task, description) >= SIMILAR)
    .sort((a, b) => b.endedAt - a.endedAt)
  const last = recent[0]
  if (!last) return null
  return last.sentBack || (last.failedChecks >= 2 && last.lastFailed) ? last : null
}

export interface LaunchInput {
  enabled: boolean
  requested: string // the Agent call's subagent_type
  description: string
  prompt: string
  attempts: Attempt[]
  roster: Worker[]
  burn: boolean
  now: number
  refusedBefore: boolean // this task's same-level retry was already refused once
}

// The prompt names this worker as the user's own choice.
export const chosenByUser = (prompt: string, worker: string): boolean =>
  !!worker && new RegExp(`Worker: ${worker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(chosen by the user\\b`).test(prompt)

export type LaunchDecision = { deny: false } | { deny: true; reason: string; next: Worker; previous: Attempt }

export function launchDecision(i: LaunchInput): LaunchDecision {
  if (!i.enabled || i.refusedBefore) return { deny: false }
  const wanted = i.roster.find((w) => w.name === i.requested)
  if (!wanted) return { deny: false } // the researcher, or a worker this project doesn't list
  // Evani.App's own carry-ons (after a pause or a memory handover): the same try, not a new one.
  if (isCarryOn(i.prompt)) return { deny: false }
  // The user chose this very worker ("Worker: sonnet-medium (chosen by the user)", e.g. a
  // worker switch on a thread's row, or the prompt engineer's card): binding, never refused.
  if (chosenByUser(i.prompt, i.requested)) return { deny: false }
  const previous = fellShort(i.description, i.attempts, i.now)
  const before = previous && workerByName(previous.worker)
  if (!previous || !before || strongerThan(wanted, before)) return { deny: false }
  const next = stepUp(before, i.roster, i.burn)
  if (!next) return { deny: false } // already the strongest this project allows
  const why = previous.sentBack ? 'the user sent its work back' : `its checks failed ${previous.failedChecks} times`
  const label = (w: Level) => `${WORKER_MODEL_INFO[w.model].short} at ${w.effort}`
  return {
    deny: true,
    next,
    previous,
    reason:
      `Evani.App (Start with the cheapest worker that fits): the last try at this task, on ${previous.worker}, fell short (${why}), ` +
      `so the next try moves up one step instead of retrying at the same level: use subagent_type "${next.name}" (${label(next)}), ` +
      'with the same brief plus what went wrong last time. If the user chose this worker themselves, send the same Agent call again and it will go through.'
  }
}

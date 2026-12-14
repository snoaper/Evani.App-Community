// A worker the owner chose for one task binds every Claude start of that task (OWN-10, ORCH-12). Electron-free.
//
// Why: see OWN-10 (25 Nov 2026, the OctoFight arena rework). The checks: lostWorkerPick (Confirm & start),
// chosenWorkerRefusal (each worker start), chosenModelNoRoom (no room for his model), startedOnLine (the start reply).
import { catalogModelName } from './modelCatalog'
import { workerByName, workerRunOf } from './workers'

const WORKER_AUTO_NAME = 'auto' // promptEngineer.ts WORKER_AUTO: "Let the orchestrator decide"

// One entry of a task's model record (Project.workerModelJobs[job]): the card's pick, an edit's assignment.
export interface JobModelChoice {
  worker?: string
  model: string
  account?: string
}

export const isClaudeModel = (model?: string | null): boolean => !!model && /^claude-/i.test(model)

// The worker the owner chose for this task: the last record naming a worker on a Claude model (an edit replaces the card's
// pick). A Codex model choice (OpenAI account) names no Claude worker and is left to its own path.
export function ownerChosenWorker(choices: readonly JobModelChoice[] | undefined): (JobModelChoice & { worker: string }) | undefined {
  const pick = [...(choices ?? [])].reverse().find((c) => !!c.worker && isClaudeModel(c.model))
  return pick?.worker ? { ...pick, worker: pick.worker } : undefined
}

// The model id a worker type starts on (its own model, or what Settings moved it to), '' for a name no roster knows.
export function workerModelId(worker: string): string {
  const w = workerByName(worker)
  return w ? workerRunOf(w).model : ''
}

export const modelLabel = (model: string): string => catalogModelName(model) || model

// The model a Claude start would run on: the call's own model, else its worker type's.
const startModel = (asked: { worker: string; model?: string }): string => asked.model || workerModelId(asked.worker)

// A start of the owner's chosen task on another model: the plain refusal the orchestrator gets (undefined: it may start).
// Another effort of the same model is his model still (fable-xhigh for a fable-high pick).
export function chosenWorkerRefusal(chosen: JobModelChoice & { worker: string }, asked: { worker: string; model?: string }): string | undefined {
  const model = startModel(asked)
  if (!model || !isClaudeModel(model) || model === chosen.model) return undefined
  return (
    `The owner chose ${modelLabel(chosen.model)} (worker "${chosen.worker}") for this task, so it was not started on ${modelLabel(model)}. ` +
    `Start it again with subagent_type "${chosen.worker}" and leave the model out. If ${modelLabel(chosen.model)} can't run now, tell the owner plainly; never start this work on another model.`
  )
}

// The owner's chosen model has no room on any Claude account now: the start stops, he is told, nothing moves to another model.
export function chosenModelNoRoom(model: string, task: string, resetAt?: number): string {
  const when = resetAt ? ` until its weekly allowance resets (${new Date(resetAt).toUTCString().replace(/:\d\d GMT$/, ' UTC')})` : ' right now'
  const title = task.replace(/\s+/g, ' ').trim().slice(0, 80)
  return (
    `"${title}" was not started: you chose ${modelLabel(model)} for it, and ${modelLabel(model)} has no room on any of your Claude accounts${when}. ` +
    `It was not moved to another model. Pick another worker for it, or start it again once ${modelLabel(model)} has room.`
  )
}

// Confirm & start: the owner picked a worker on the card (not "Let the orchestrator decide"), but the choice the brief
// would carry isn't his. The plain words Confirm stops with (undefined: his pick is carried, or he made none).
export function lostWorkerPick(answerWorker: string | undefined, choice: { name: string; by: 'user' | 'suggested' } | undefined): string | undefined {
  if (!answerWorker || answerWorker === WORKER_AUTO_NAME) return undefined
  if (choice?.by === 'user' && choice.name === answerWorker) return undefined
  const model = workerModelId(answerWorker)
  const what = model ? modelLabel(model) : `the worker "${answerWorker}"`
  return (
    `You chose ${what} on the card, but it isn't available for this project right now (it is switched off in Settings > Models, ` +
    `or not one of this project's worker models). Nothing was sent and no other model was put in its place: pick another worker, or switch ${what} back on.`
  )
}

// What the start's reply tells the orchestrator to say: the model the worker really runs on.
export function startedOnLine(model: string | undefined, effort?: string): string {
  if (!model) return ''
  return `It runs on ${modelLabel(model)}${effort ? ` at ${effort} effort` : ''}: name exactly this model when you tell the owner who is doing the work.`
}

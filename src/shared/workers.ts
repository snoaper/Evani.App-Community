// The worker agents every project's orchestrator can hand tasks to: Opus 5.5, Fable (while it's on in
// Settings > Models: FABLE_WORKERS), Sonnet 5.5 and Haiku (4.5, or 5.5 once Claude Code supports it: setHaiku55) at different efforts. The orchestrator picks the
// cheapest one that will still do the job well (the guidance is MODEL_GUIDE and
// friends below); the prompt engineer suggests one per task and you
// can override it on its card; each project can limit which models are offered
// (Settings > Chat & agents > Worker models, `Project.workerModels`).
// Edit this list to change them. The opus-* names are kept as they were, so
// old threads and resume plans that name them still work.
// No runtime imports: tests and the renderer load it directly.

import type { ChatEffort, Effort } from './types'

// A worker type's effort: the four the orchestrator picks from, and Max (MAX_WORKERS: only while Settings has it on, and only
// when the user asks for it).
export type WorkerEffort = ChatEffort
import { catalogModelName, findModel } from './modelCatalog'
import { closestInFamily, currentList, currentToggles, fallbackEffort, modelEffortOn, modelOn, modelAllowed, modelMode } from './modelToggles'
import { WORKER_PUBLIC_PROGRESS_RULE } from './workerProgress'

// The orchestrator's own model (and web chats').
export const MODEL = 'claude-opus-5-5'
export const MODEL_LABEL = 'Opus 5.5'

// Fable (Anthropic's strongest model) is a worker model only while the model list (src/shared/modelCatalog.ts)
// has a Fable that isn't Off in Settings > Models: its model and strengths come from that list (fableModel).
export type WorkerModel = 'opus' | 'fable' | 'sonnet' | 'haiku'
// In the chat model list's order (Opus, Fable, Sonnet, Haiku): pickers and Settings list them so.
export const WORKER_MODELS: WorkerModel[] = ['opus', 'fable', 'sonnet', 'haiku']
// The models the prompt engineer and the Next steps review suggest from, and the safety-check card's chat switch
// offers (as before: Fable is picked by hand,
// or by the orchestrator when it's Auto).
export const SUGGEST_MODELS: WorkerModel[] = ['opus', 'sonnet', 'haiku']
// Weakest first: the order a worker moves up in.
const STRENGTH: WorkerModel[] = ['haiku', 'sonnet', 'opus', 'fable']

export interface WorkerModelInfo {
  id: string
  label: string
  short: string
  effort: boolean
}

// Haiku 4.5 takes no effort level: its worker is "low" for labels and estimates only.
const HAIKU_4_5: WorkerModelInfo = { id: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5', short: 'Haiku', effort: false }
const HAIKU_5_5: WorkerModelInfo = { id: 'claude-haiku-5-5', label: 'Haiku 5.5', short: 'Haiku', effort: true }

// The Fable worker model: the newest Fable in the model list that isn't Off (Fable 5.2 today), named as the
// list names it. undefined: the list has none on (or no list is installed), so there are no Fable workers.
const FABLE_DEFAULT = 'claude-fable-5-2'
const fableVersion = (id: string): number => {
  const x = /^claude-fable-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/i.exec(id)
  return x ? Number(x[1]) * 100 + Number(x[2] ?? 0) : -1
}
export function fableModel(): { id: string; name: string; efforts: readonly ChatEffort[] } | undefined {
  const list = currentList()
  if (!list) return undefined
  const t = currentToggles()
  return list.models
    .filter((m) => fableVersion(m.id) >= 0 && modelMode(m.id, t) !== 'off')
    .sort((a, b) => fableVersion(b.id) - fableVersion(a.id))[0]
}

export const WORKER_MODEL_INFO: Record<WorkerModel, WorkerModelInfo> = {
  opus: { id: 'claude-opus-5-5', label: 'Opus 5.5', short: 'Opus', effort: true },
  get fable(): WorkerModelInfo {
    const m = fableModel()
    return { id: m?.id ?? FABLE_DEFAULT, label: m?.name ?? catalogModelName(FABLE_DEFAULT), short: 'Fable', effort: true }
  },
  sonnet: { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', short: 'Sonnet', effort: true },
  haiku: HAIKU_4_5 // Haiku 5.5 once Claude Code supports it (setHaiku55 below)
}

export interface Worker {
  name: string
  model: WorkerModel
  effort: WorkerEffort
  use: string // when the orchestrator should pick it
  // Settings > Models switched its usual model or effort off (availableRoster below): what it runs on instead.
  run?: WorkerRun
}

export interface WorkerRun {
  model: string // model id
  label: string // "Sonnet 5"
  effort?: ChatEffort // undefined: the model takes none
}

export const WORKERS: Worker[] = [
  {
    name: 'opus-xhigh',
    model: 'opus',
    effort: 'xhigh',
    use: 'Architecture, security, intermittent or cross-module bugs, major refactors and problems opus-high couldn’t solve.'
  },
  {
    name: 'opus-high',
    model: 'opus',
    effort: 'high',
    use: 'Unfamiliar multi-file work, unexplained bugs and careful code review.'
  },
  {
    name: 'opus-medium',
    model: 'opus',
    effort: 'medium',
    use: 'Design decisions, ambiguous specs, screenshots and routine Opus-only work.'
  },
  {
    name: 'opus-low',
    model: 'opus',
    effort: 'low',
    use: 'Short Opus checks and mechanical Opus-only work.'
  },
  {
    name: 'sonnet-high',
    model: 'sonnet',
    effort: 'high',
    use: 'Well-specified multi-file work, thorough testing and investigation.'
  },
  {
    name: 'sonnet-medium',
    model: 'sonnet',
    effort: 'medium',
    use: 'Routine features, fixes, tests, documentation, UI tweaks and scripts.'
  },
  {
    name: 'sonnet-low',
    model: 'sonnet',
    effort: 'low',
    use: 'Single-file fixes, copy, configuration and renames.'
  },
  ...haikuWorkers(false)
]

// The Fable workers: in the roster only while the model list has a Fable that isn't Off (fableModel), at the
// strengths that model takes (availableRoster drops or moves the rest). Not in WORKERS: allWorkers() adds them.
export const FABLE_WORKERS: Worker[] = [
  {
    name: 'fable-xhigh',
    model: 'fable',
    effort: 'xhigh',
    use: 'Only after opus-xhigh fell short.'
  },
  {
    name: 'fable-high',
    model: 'fable',
    effort: 'high',
    use: 'Work the user asked Fable for.'
  },
  {
    name: 'fable-medium',
    model: 'fable',
    effort: 'medium',
    use: 'Clear work the user asked Fable for.'
  },
  {
    name: 'fable-low',
    model: 'fable',
    effort: 'low',
    use: 'Short checks the user asked Fable for.'
  }
]

// The Max workers: one per model whose Max effort Settings > Chat & agents > Models offers (Opus, Fable, Sonnet; Haiku
// workers stay at their low levels). Listed only while Max is on for that model (availableRoster drops one whose Max is off:
// it never runs at another effort), never picked by the orchestrator unless the user asks for Max. Not in WORKERS:
// allWorkers() adds them, each right above its model's xhigh worker.
export const MAX_WORKERS: Worker[] = [
  { name: 'opus-max', model: 'opus', effort: 'max', use: 'Only when the user asks for Opus at Max effort.' },
  { name: 'fable-max', model: 'fable', effort: 'max', use: 'Only when the user asks for Fable at Max effort.' },
  { name: 'sonnet-max', model: 'sonnet', effort: 'max', use: 'Only when the user asks for Sonnet at Max effort.' }
]
export const isMaxWorker = (w: Pick<Worker, 'effort'> | undefined): boolean => w?.effort === 'max'

// Older Sonnet catalogues stop at High. Restore Extra High only when the
// current model actually offers it and its level is enabled in Settings.
const SONNET_XHIGH: Worker = { name: 'sonnet-xhigh', model: 'sonnet', effort: 'xhigh', use: 'When the user chooses Sonnet at Extra high effort.' }

// Every worker type there is now: WORKERS, plus the Fable ones while a Fable is on, plus the Max ones, each Max worker first
// among its model's (as the chat's effort list shows Max above Extra high).
export const allWorkers = (): Worker[] => {
  const base = fableModel() ? [...WORKERS, ...FABLE_WORKERS] : [...WORKERS]
  const out: Worker[] = []
  const list = currentList()
  const sonnet = list && findModel(list, WORKER_MODEL_INFO.sonnet.id)
  for (const w of base) {
    const max = MAX_WORKERS.find((m) => m.model === w.model)
    if (max && !out.includes(max)) out.push(max)
    if (w.name === 'sonnet-high' && sonnet?.efforts.includes('xhigh') && modelEffortOn(currentToggles(), sonnet.id, 'xhigh')) out.push(SONNET_XHIGH)
    out.push(w)
  }
  return out
}

// The Haiku workers: Haiku 4.5 (one, read-only) until the bundled Claude Code
// knows Haiku 5.5, then two Haiku 5.5 tiers. "haiku-low" exists in both, so
// saved threads, resume plans and choices naming it keep working.
function haikuWorkers(v55: boolean): Worker[] {
  if (!v55)
    return [
      {
        name: 'haiku-low',
        model: 'haiku',
        effort: 'low',
        use: 'Read-only, mechanical jobs: reading code, lookups, running commands, summaries. No code changes.'
      }
    ]
  return [
    {
      name: 'haiku-medium',
      model: 'haiku',
      effort: 'medium',
      use: 'Small, clear code changes with an exact spec: a one-file fix with a known cause, copy and config edits, renames, a simple test.'
    },
    {
      name: 'haiku-low',
      model: 'haiku',
      effort: 'low',
      use: 'Read-only and mechanical jobs: finding and reading code, lookups, running commands and reporting results, summaries.'
    }
  ]
}

// ---- When to use which model and effort: the one source of truth ----
// From Anthropic's docs and announcements (Sep to Oct 2026); the sources and
// numbers behind each line are in docs/model-selection.md. Used by the
// orchestrator's prompt (src/main/workerRoster.ts), the prompt engineer
// (src/main/promptEngineerCore.ts) and the Next steps review (src/main/nextsteps.ts).
// Kept short: the orchestrator's copy is sent on every turn.

export const MODEL_GUIDE: Record<WorkerModel, string> = {
  opus:
    'Opus: work that needs judgement or is open-ended: architecture and design, unclear specs, bugs with an unknown or cross-module cause, ' +
    'security-sensitive changes, large refactors, careful code review, checking screenshots or visual detail.',
  fable:
    "Fable: strongest, twice Opus's price: only after Opus at xhigh fell short, or when the user asks.",
  sonnet:
    'Sonnet: well-scoped work you can describe precisely: fixes with a known cause, features in a few files, tests, docs, UI tweaks, scripts. ' +
    'Close to Opus on such work at half the price, and faster.',
  haiku: haikuGuide(false)
}

function haikuGuide(v55: boolean): string {
  return v55
    ? 'Haiku: the cheapest by far (about a twentieth of Sonnet): read-only and mechanical jobs, summaries, and small, clear code changes with an exact spec. ' +
        'Weaker at agentic coding: give anything that needs digging or judgement to a stronger model.'
    : 'Haiku: read-only and mechanical jobs: finding and reading code, lookups, running commands, summaries. Weak at coding: give code changes to a stronger model.'
}

// ---- Haiku 5.5, once the bundled Claude Code supports it ----
// The main process checks the installed Agent SDK at start (src/main/modelSupportCore.ts)
// and the window asks it (app:haiku55); both call setHaiku55, which swaps the
// Haiku model, workers and guide line in place. Off: everything is as before.

let haiku55On = false
export const haiku55 = (): boolean => haiku55On

export function setHaiku55(on: boolean): void {
  haiku55On = on
  WORKER_MODEL_INFO.haiku = on ? HAIKU_5_5 : HAIKU_4_5
  MODEL_GUIDE.haiku = haikuGuide(on)
  const first = WORKERS.findIndex((w) => w.model === 'haiku')
  WORKERS.splice(first < 0 ? WORKERS.length : first, WORKERS.filter((w) => w.model === 'haiku').length, ...haikuWorkers(on))
}

// The efforts Haiku workers run at, for the prompt engineer and Next steps:
// "Haiku runs at effort low only." / "... low or medium."
export function haikuEffortNote(): string {
  const efforts = WORKERS.filter((w) => w.model === 'haiku').map((w) => w.effort)
  return efforts.length > 1 ? `Haiku runs at effort ${[...efforts].reverse().join(' or ')}.` : `Haiku runs at effort ${efforts[0] ?? 'low'} only.`
}

// The models a project allows, in the order they're tried when moving up.
const cheapestFirst = (models: WorkerModel[]): WorkerModel[] => STRENGTH.filter((m) => models.includes(m))

// The models the prompt engineer and the Next steps review may suggest from those allowed; never empty.
export function suggestModels(models: readonly WorkerModel[]): WorkerModel[] {
  const out = SUGGEST_MODELS.filter((m) => models.includes(m))
  return out.length ? out : ['opus']
}

// "Which model" lines for the models a project allows.
export function modelGuide(models: WorkerModel[]): string {
  return WORKER_MODELS.filter((m) => models.includes(m))
    .map((m) => MODEL_GUIDE[m])
    .join(' ')
}

import { WORKER_HABITS, COST_RULE } from './bible/work' // words: the Evani Bible
import { escalationText } from './bible/orchestration' // words: the Evani Bible
export { WORKER_HABITS, COST_RULE }

import { EFFORT_GUIDE } from './bible/orchestration' // words: the Evani Bible
export { EFFORT_GUIDE }

// What to do when a worker falls short, within the models a project allows.
export function escalationGuide(models: WorkerModel[]): string {
  const ladder = cheapestFirst(models).map((m) => WORKER_MODEL_INFO[m].short)
  const up = ladder.length > 1 ? `move up a model (${ladder.join(' -> ')})` : 'move up to xhigh'
  return (
    escalationText(up)
  )
}

// For every worker's own prompt: cheaper workers at lower effort can stop early,
// skip their checks or add extras (Anthropic's Sonnet 5.5 and Haiku 5.5 guides).

// Fable ones included even while Fable is off, so an older thread that ran one still has its label.
// Max ones too, so a tab, a resume plan or a saved choice naming one is known (and refused plainly while Max is off: maxWorkerOff).
export const workerByName = (name: string | undefined): Worker | undefined => (name ? [...WORKERS, ...FABLE_WORKERS, ...MAX_WORKERS, SONNET_XHIGH].find((w) => w.name === name) : undefined)

// "Sonnet 5.5 · medium" (long) or "Sonnet · medium" (short, the Threads pill).
// A worker Settings > Models moved (its `run`) is labelled with what it really runs on.
export function workerLabel(w: Pick<Worker, 'model' | 'effort' | 'run'>, short = false): string {
  const info = WORKER_MODEL_INFO[w.model]
  if (w.run) return `${short ? info.short : w.run.label} · ${w.run.effort ?? w.effort}`
  return `${short ? info.short : info.label} · ${w.effort}`
}

// A model family from a model id or label ("claude-sonnet-5-5", "Sonnet 5.5").
export function workerModelOf(model: string | undefined): WorkerModel | undefined {
  const m = (model ?? '').toLowerCase()
  return WORKER_MODELS.find((x) => m.includes(x))
}

// ---- Which models a project's orchestrator may use (Settings > Chat & agents) ----
//   auto     every model (the default): the orchestrator chooses
//   opus     Opus workers only (how Evani.App always worked before)
//   allowed  only the ticked models (none ticked: Opus only)

export interface WorkerPolicy {
  mode: 'auto' | 'opus' | 'allowed'
  allowed?: WorkerModel[]
}

export const DEFAULT_WORKER_POLICY: WorkerPolicy = { mode: 'auto' }

// A saved policy, cleaned up (missing or invalid: the default).
export function workerPolicyOf(project: { workerModels?: unknown } | null | undefined): WorkerPolicy {
  const p = project?.workerModels as Partial<WorkerPolicy> | undefined
  if (!p || typeof p !== 'object') return DEFAULT_WORKER_POLICY
  if (p.mode === 'opus') return { mode: 'opus' }
  if (p.mode === 'allowed') {
    const allowed = WORKER_MODELS.filter((m) => Array.isArray(p.allowed) && p.allowed.includes(m))
    return { mode: 'allowed', allowed }
  }
  return DEFAULT_WORKER_POLICY
}

export function allowedModels(policy: WorkerPolicy): WorkerModel[] {
  if (policy.mode === 'opus') return ['opus']
  if (policy.mode === 'allowed') {
    const list = WORKER_MODELS.filter((m) => policy.allowed?.includes(m))
    return list.length ? list : ['opus']
  }
  return [...WORKER_MODELS]
}

// The workers a policy allows, before Settings > Models' switches.
export function policyRoster(policy: WorkerPolicy): Worker[] {
  const models = allowedModels(policy)
  return inChatOrder(allWorkers().filter((w) => models.includes(w.model)))
}

// The Fable workers where the chat's model list puts Fable: before the first other worker model the list
// shows after it (Opus 5.5, Fable 5.2, Sonnet 5.5 ...). The other workers keep their order.
function inChatOrder(roster: Worker[]): Worker[] {
  const list = currentList()
  const fable = roster.filter((w) => w.model === 'fable')
  if (!list || !fable.length) return roster
  const at = (id: string) => list.models.findIndex((m) => m.id === id)
  const fableAt = at(WORKER_MODEL_INFO.fable.id)
  const rest = roster.filter((w) => w.model !== 'fable')
  const i = fableAt < 0 ? -1 : rest.findIndex((w) => at(WORKER_MODEL_INFO[w.model].id) > fableAt)
  return i < 0 ? [...rest, ...fable] : [...rest.slice(0, i), ...fable, ...rest.slice(i)]
}

// The workers offered to the orchestrator under a policy, with Settings > Models' switches applied
// (availableRoster): a worker type whose model or effort is off runs on the nearest that's on, or
// leaves the list when another worker already covers that.
export function rosterFor(policy: WorkerPolicy, userModels: readonly string[] = []): Worker[] {
  return availableRoster(policyRoster(policy), userModels)
}
// The helper types a custom tab is handed (its accounts ability's `workers`) and may start: the registry's roster under
// Settings > Models, each with the model and effort it really runs on. The one list for tabs: Evani.commons fills its author
// and reviewer drop-downs from it, so Fable is offered whenever a Fable is on (the newest one that isn't Off, fableModel)
// and gone when every Fable is off. A tab never keeps a second fixed list of models.
// `model` is the label people see ("Opus 5.5", the model list's name for a Fable); `model_identity` (when `identity` is
// given: the main side passes platform/protocol/commons.ts modelIdentity, which this renderer-safe file can't import) is
// the model it really starts on as family@major.minor ("fable@5.2"), read from its exact model id, or null when no version
// can be told. tabAccountList gives it for every type, built-in or moved by a Settings switch (2026-11-14).
export interface TabHelperType {
  name: string
  model: string
  effort?: string
  model_identity?: string | null
}
export function tabHelperTypes(policy: WorkerPolicy, identity?: (modelId: string, label: string) => string | null): TabHelperType[] {
  return rosterFor(policy).map((w) => {
    const run = workerRunOf(w)
    const effort = run.effort ?? w.effort
    const model = run.label || String(w.model)
    return { name: w.name, model, ...(effort ? { effort: String(effort) } : {}), ...(identity ? { model_identity: identity(String(run.model), model) ?? null } : {}) }
  })
}

// Picker choices include Manual; automatic suggestions use rosterFor instead.
export function userRoster(policy: WorkerPolicy): Worker[] {
  return rosterFor(policy, Object.keys(currentToggles().modes ?? {}))
}

// A model picker's choices (Next steps): Opus, Sonnet and Haiku as always, and Fable while the owner's
// pickers have Fable workers (userRoster); `keep` (the saved choice) always stays listed.
export function pickerModels(policy: WorkerPolicy, keep?: WorkerModel): WorkerModel[] {
  const fable = userRoster(policy).some((w) => w.model === 'fable')
  return WORKER_MODELS.filter((m) => m !== 'fable' || fable || m === keep)
}

// ---- Settings > Models switches (src/shared/modelToggles.ts) on the worker types ----

// What a worker runs on: its usual model and effort, unless one was switched off.
export function workerRunOf(w: Worker): WorkerRun {
  if (w.run) return w.run
  const info = WORKER_MODEL_INFO[w.model]
  return { model: info.id, label: info.label, ...(info.effort ? { effort: w.effort } : {}) }
}

// The model and effort a worker type would run on under the switches; null when its whole model
// family is off. Unchanged (no `run`) when nothing it uses is off or nothing is installed.
function switchedRun(w: Worker, userModels: readonly string[] = []): WorkerRun | null | undefined {
  // Fable workers exist only while the model list has a Fable that isn't Off (fableModel).
  if (w.model === 'fable' && !fableModel()) return null
  const list = currentList()
  // No model list yet: nobody knows whether the model takes Max, so no Max worker (the rest as they were).
  if (!list) return isMaxWorker(w) ? null : undefined
  const saved = currentToggles()
  const t = { ...saved, modes: undefined, offModels: [...new Set([...saved.offModels, ...Object.keys(saved.modes ?? {}).filter((id) => !modelAllowed(id, userModels.includes(id), saved))])] }
  const info = WORKER_MODEL_INFO[w.model]
  // A Fable that's Manual, with no hand pick allowed here: no Fable worker (it never stands in for another).
  const model = modelOn(list, t, info.id) ? info.id : w.model === 'fable' ? undefined : closestInFamily(list, t, w.model, info.id)?.id
  if (!model) return null
  const listed = findModel(list, model)
  const takesEffort = listed ? listed.efforts.length > 0 : info.effort
  const effort = takesEffort ? fallbackEffort(list, t, model, w.effort) : undefined
  // A Max worker runs at Max on its own model or not at all: never quietly at another effort or on another model.
  if (isMaxWorker(w) && (model !== info.id || effort !== 'max')) return null
  if (model === info.id && (!takesEffort || effort === w.effort)) return undefined
  return { model, label: listed?.name ?? catalogModelName(model), ...(effort ? { effort } : {}) }
}

// A roster with the switches applied. A worker type moved to an effort another worker of its model
// already has is dropped (opus-xhigh with Extra high off: opus-high covers it); two moved to the same
// level keep the first (the stronger one).
export function availableRoster(roster: Worker[], userModels: readonly string[] = []): Worker[] {
  const out: Worker[] = []
  const seen = new Set<string>()
  const runs = roster.map((w) => ({ w, run: switchedRun(w, userModels) }))
  const runOf = (x: { w: Worker; run: WorkerRun | null | undefined }): WorkerRun => x.run ?? workerRunOf(x.w)
  for (const x of runs) {
    const { w, run } = x
    if (run === null) continue
    const r = runOf(x)
    const key = `${r.model}|${r.effort ?? ''}`
    if (seen.has(key)) continue
    // Moved to a level another worker of the same model has as its own: that one covers it.
    const moved = !!r.effort && r.effort !== w.effort
    if (moved && runs.some((o) => o.w !== w && o.run !== null && o.w.model === w.model && o.w.effort === r.effort && runOf(o).effort === r.effort && runOf(o).model === r.model)) continue
    seen.add(key)
    out.push(run ? { ...w, run } : w)
  }
  return out
}

// The policy's workers the switches took out, each with the worker it runs as instead
// (so an old resume plan or handoff naming one still starts, on what's on).
export function rosterAliases(policy: WorkerPolicy): { name: string; as: Worker }[] {
  const available = rosterFor(policy)
  if (!available.length) return []
  // Fable workers never stand in as another model: with Fable off they're simply not there. Max workers never stand in
  // at another effort: with Max off a start naming one is refused (maxWorkerOff).
  return policyRoster(policy)
    .filter((w) => w.model !== 'fable' && !isMaxWorker(w) && !available.some((a) => a.name === w.name))
    .map((w) => ({ name: w.name, as: workerFor(w.model, w.effort, available) }))
}

// The line a worker's thread shows when it was started on something switched off ("" when not).
export function workerSwitchedNote(name: string, policy: WorkerPolicy): string {
  const alias = rosterAliases(policy).find((a) => a.name === name)
  if (alias) {
    const r = workerRunOf(alias.as)
    return `${name} is switched off in Settings, so it runs as ${alias.as.name} (${r.label}${r.effort ? ` · ${r.effort}` : ''}).`
  }
  const w = rosterFor(policy).find((x) => x.name === name)
  if (!w?.run) return ''
  const info = WORKER_MODEL_INFO[w.model]
  const what = w.run.model !== info.id ? info.label : `${w.effort} effort`
  return `${what} is switched off in Settings, so ${name} runs on ${w.run.label}${w.run.effort ? ` · ${w.run.effort}` : ''}.`
}

// Why a start naming a Max worker can't run (plain words), or undefined when it can: Max is on for its model in Settings
// (and the model is on), so the policy's roster has it. One place decides, availableRoster: what it lists is what may start.
export function maxWorkerOff(name: string, policy: WorkerPolicy, userModels: readonly string[] = Object.keys(currentToggles().modes ?? {})): string | undefined {
  const w = workerByName(name)
  if (!isMaxWorker(w) || rosterFor(policy, userModels).some((x) => x.name === name)) return undefined
  const label = WORKER_MODEL_INFO[w!.model].label
  if (!allowedModels(policy).includes(w!.model)) return `${name} wasn't started: this project's worker models don't include ${label}.`
  if (w!.model === 'fable' && !fableModel()) return `${name} wasn't started: Fable is switched off in Settings > Chat & agents > Models.`
  return `${name} wasn't started: Max effort for ${label} is switched off in Settings > Chat & agents > Models (or ${label} doesn't offer it). Switch it on there to use it; it never runs at another effort instead.`
}

const EFFORT_RANK: Record<WorkerEffort, number> = { low: 0, medium: 1, high: 2, xhigh: 3, max: 4 }

// The worker for a model and effort within a roster: that model at the nearest
// effort it has (rounding up), else the roster's nearest Opus, else anything.
// Max workers are never chosen here (they are only for the user's own ask): an automatic pick stops at xhigh.
export function workerFor(model: WorkerModel | undefined, effort: WorkerEffort, roster: Worker[] = WORKERS): Worker {
  roster = roster.filter((w) => !isMaxWorker(w))
  const nearest = (list: Worker[]) =>
    [...list].sort((a, b) => {
      const da = EFFORT_RANK[a.effort] - EFFORT_RANK[effort]
      const db = EFFORT_RANK[b.effort] - EFFORT_RANK[effort]
      return Math.abs(da) - Math.abs(db) || db - da // a tie goes to the higher effort
    })[0]
  const same = roster.filter((w) => w.model === (model ?? 'opus'))
  if (same.length) return nearest(same)
  // That model is turned off: the next stronger model that's allowed.
  const order: WorkerModel[] = model === 'haiku' ? ['sonnet', 'opus'] : ['opus', 'sonnet', 'haiku'] // Fable off: Opus next
  for (const m of order) {
    const list = roster.filter((w) => w.model === m)
    if (list.length) return nearest(list)
  }
  return nearest(WORKERS.filter((w) => w.model === 'opus'))
}

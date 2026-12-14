// The OpenAI (Codex) models and efforts a worker on an OpenAI account can run on, as two places
// show them:
//   - a Codex job's "Switch this job to" menu in Threads (WorkerSwitch.tsx, shared/workerSwitch.ts)
//   - the orchestrator's worker list when the project's workers run on OpenAI (main/orchestrator.ts)
//
// The list is always the account's own Codex model list (read live from Codex's model/list,
// providers.ts CodexModel), never a catalog written into Evani.App, so a model the account starts
// offering (GPT-6.1 Terra, and whatever comes next) shows up by itself. Models and efforts switched
// off in Settings > Chat & agents > Models are left out; a Manual model only for the user's own pick.
//
// A Codex switch target is one string, so it travels where a worker name does (the IPC call, the
// saved switch on the run): "codex:<model id>@<effort>", e.g. "codex:gpt-6.1-terra@high".
// Pure: tests/codexWorkerChoices.test.mjs.

import { codexWorkerModels, isCodexModelId, type CodexModel } from './providers'
import { automaticModels, availableModels, currentToggles, modelMode, type ModelToggles } from './modelToggles'

export interface CodexTarget {
  model: string
  effort?: string
}

const PREFIX = 'codex:'
// Strongest first in the menu, as the Claude list (Opus xhigh, high, medium, low).
const EFFORT_LADDER = ['ultra', 'max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'none']

export const codexTarget = (model: string, effort?: string): string => `${PREFIX}${model}${effort ? `@${effort}` : ''}`

export function parseCodexTarget(to: string | null | undefined): CodexTarget | null {
  const s = String(to ?? '')
  if (!s.startsWith(PREFIX)) return null
  const [model, effort, extra] = s.slice(PREFIX.length).split('@')
  if (extra !== undefined || !isCodexModelId(model) || (effort !== undefined && !/^[a-z]+$/.test(effort))) return null
  return { model, ...(effort ? { effort } : {}) }
}

export const isCodexTarget = (to: string | null | undefined): boolean => !!parseCodexTarget(to)

// A model's name when the account's list isn't at hand: "gpt-6.1-terra" -> "GPT-6.1-Terra" (Codex's own style).
export function codexModelDisplayName(id: string, models?: readonly CodexModel[] | null): string {
  const listed = models?.find((m) => m.id.toLowerCase() === id.toLowerCase())
  if (listed?.name) return listed.name
  return id
    .split('-')
    .map((part) => (/^gpt$/i.test(part) ? 'GPT' : part ? part[0].toUpperCase() + part.slice(1) : part))
    .join('-')
}

// "GPT-6.1-Terra · high" (the row's words for a Codex switch target).
export function codexTargetLabel(t: CodexTarget, models?: readonly CodexModel[] | null): string {
  const name = codexModelDisplayName(t.model, models)
  return t.effort ? `${name} · ${t.effort}` : name
}

const effortRank = (e: string): number => {
  const i = EFFORT_LADDER.indexOf(e)
  return i < 0 ? EFFORT_LADDER.length : i
}

export interface CodexChoiceModel {
  model: string
  name: string
  efforts: { to: string; effort?: string; label: string }[]
}

// The menu for a Codex job: every model the account offers that isn't switched off (newest first),
// each with its efforts that are on (strongest first). The job's own model and effort is always
// there, so the tick shows what it really runs on, even if it was switched off since it started.
export function codexSwitchChoices(models: readonly CodexModel[] | null | undefined, current?: CodexTarget | null, t: ModelToggles = currentToggles()): CodexChoiceModel[] {
  const out: CodexChoiceModel[] = availableModels(codexWorkerModels(models), t).map((m) => {
    const efforts = m.efforts?.length ? [...m.efforts].sort((a, b) => effortRank(a) - effortRank(b)) : [undefined]
    return { model: m.id, name: m.name || codexModelDisplayName(m.id), efforts: efforts.map((e) => ({ to: codexTarget(m.id, e), ...(e ? { effort: e } : {}), label: codexTargetLabel({ model: m.id, effort: e }, models) })) }
  })
  if (current?.model) {
    const to = codexTarget(current.model, current.effort)
    const entry = { to, ...(current.effort ? { effort: current.effort } : {}), label: codexTargetLabel(current, models) }
    const same = out.find((m) => m.model.toLowerCase() === current.model.toLowerCase())
    if (!same) out.unshift({ model: current.model, name: codexModelDisplayName(current.model, models), efforts: [entry] })
    else if (!same.efforts.some((e) => e.to === to)) same.efforts.push(entry)
  }
  return out
}

// Every target string the menu offers (what the main process accepts for a switch).
export const codexChoiceTargets = (choices: readonly CodexChoiceModel[]): string[] => choices.flatMap((m) => m.efforts.map((e) => e.to))

// The orchestrator's line about the OpenAI models its workers can run on (null: none known yet).
// `chatOnly`: the account is only where an OpenAI orchestrator's own chat runs (not the project's workers account): there a
// worker name with no model starts a Claude worker in the owner's Claude bundle (shared/workerAccount.ts
// claudeWorkerFromOpenAiChat), so the line says how to ask for each.
export function codexWorkerModelsLine(models: readonly CodexModel[] | null | undefined, accountLabel: string, t: ModelToggles = currentToggles(), o: { chatOnly?: boolean } = {}): string | null {
  const offered = codexWorkerModels(models)
  const auto = automaticModels(offered, t)
  const manual = availableModels(offered, t).filter((m) => modelMode(m.id, t) === 'manual')
  if (!auto.length && !manual.length) return null
  const fmt = (m: CodexModel) => `${m.id} (${m.name || codexModelDisplayName(m.id)}${m.efforts?.length ? `; effort ${m.efforts.join(', ')}` : ''})`
  return (
    `- Workers on ${accountLabel} run as Codex agents on the OpenAI models it offers: ${auto.map(fmt).join('; ') || 'none set to Auto'}. ` +
    (manual.length ? `Only when the user chose it themselves: ${manual.map(fmt).join('; ')}. ` : '') +
    'These are all available worker models in this project: to start one, call run_worker (or run_worker_on_account) with any worker name above as subagent_type, model set to the model id and effort to one of its efforts. ' +
    'When the user names one of these models (e.g. "use 6.1 Terra"), start the worker on it. Models switched off in Settings are not listed and are never used.' +
    (o.chatOnly
      ? ' A worker name with model left out (e.g. sonnet-high, opus-medium) starts a Claude worker in the owner\'s Claude bundle, never on this account. ' +
        `Once ${accountLabel}'s ChatGPT plan allowance is used up, a worker there would be paid from its OpenAI credits: Evani.App asks the owner first and starts nothing until he says Yes.`
      : '')
  )
}

import type { AgentRun } from './types'
import { workerByName, workerLabel, WORKER_MODEL_INFO } from './workers'
import { modelName } from './promptEngineer'
import { cloudTokenPriceFor } from './usageCost'

// A worker name describes a preset. It is not evidence of which model or
// provider ran. Prefer the immutable execution record; presets are legacy fallback.
export function workerModelPill(run: AgentRun): { text: string; title: string } {
  if (run.model?.startsWith('Codex ')) {
    const model = run.model.slice(6)
    return { text: `Codex · ${model}`, title: `${run.worker} ran as a Codex agent on ${model}${run.effort ? ` at ${run.effort} effort` : ''}` }
  }
  if (run.model) {
    const preset = workerByName(run.worker)
    const claude = !run.modelProvider && /^(?:claude-|opus\b|sonnet\b|haiku\b|fable\b|mythos\b)/i.test(run.model)
    const effort = run.effort || (claude ? preset?.effort : undefined)
    return { text: [modelName(run.model), effort].filter(Boolean).join(' · '), title: `${run.worker} worker preset, running ${run.model}${effort ? ` at ${effort} effort` : ''}` }
  }
  const preset = workerByName(run.worker)
  return preset ? { text: workerLabel(preset, true), title: `${run.worker}: ${WORKER_MODEL_INFO[preset.model].label} at ${preset.effort} effort` }
    : { text: run.worker, title: run.worker }
}

export function workerProviderName(run: AgentRun): string | undefined {
  if (run.modelProvider) return run.modelProvider.managedCloud ? 'Evani Cloud' : run.modelProvider.name
  // Before execution provenance was recorded, these exact curated IDs were
  // written for Cloud runs. Never infer a new run's provider from its preset.
  return run.model && cloudTokenPriceFor(run.model) ? 'Evani Cloud' : undefined
}

export function workerUsesClaudePlan(run: AgentRun): boolean {
  if (run.modelProvider || workerProviderName(run) || run.codexModel || run.model?.startsWith('Codex ')) return false
  return !run.model || /^(?:claude-|opus\b|sonnet\b|haiku\b|fable\b|mythos\b)/i.test(run.model)
}

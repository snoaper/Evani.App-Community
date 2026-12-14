// The orchestrator's worker roster as the Agent SDK takes it, and the short
// guidance in its system prompt on which worker to pick (orchestrator.ts).
// The roster itself is src/shared/workers.ts, filtered by the project's Worker
// models setting (rosterFor). Plain logic with type-only SDK imports, so it
// runs in Node tests (tests/workers.test.mjs).

import type { AgentDefinition } from '@anthropic-ai/claude-agent-sdk'
import { COST_RULE, EFFORT_GUIDE, escalationGuide, modelGuide, workerRunOf, type Worker } from '../shared/workers'
import { RESEARCH_GUIDE } from './researchCore'
import { catalogModelName, findModel } from '../shared/modelCatalog'
import { currentList, currentToggles } from '../shared/modelToggles'
import { RIGHT_SIZE_DOWNSHIFT, RIGHT_SIZE_ESCALATION, RIGHT_SIZE_RULE } from '../shared/rightSize'

// One agent definition per worker: its model id, and its effort when the model takes one
// (Haiku 4.5 doesn't; Haiku 5.5 does). `prompt` is the workers' shared system prompt.
// What it runs on comes from workerRunOf: Settings > Models may have moved it (src/shared/modelToggles.ts).
// `aliases`: worker types the switches took out, defined as the worker they run as, so a resume plan
// or handoff naming one still starts (on what's on; its thread says so: activity.ts).
export function workerAgentDefinitions(roster: Worker[], prompt: string, aliases: { name: string; as: Worker }[] = []): Record<string, AgentDefinition> {
  const agents: Record<string, AgentDefinition> = {}
  const define = (w: Worker, description: string): AgentDefinition => {
    const run = workerRunOf(w)
    return { description, prompt, model: run.model, ...(run.effort ? { effort: run.effort } : {}) }
  }
  for (const w of roster) {
    const run = workerRunOf(w)
    agents[w.name] = define(w, `${run.label} worker${run.effort ? ` at ${run.effort} effort` : ''}. Use for: ${w.use}`)
  }
  for (const a of aliases) if (!agents[a.name]) agents[a.name] = define(a.as, `Switched off in Settings: runs as ${a.as.name}. Use ${a.as.name} instead.`)
  return agents
}

// Claude Code's availableModels for the session: Opus (the orchestrator) plus
// every model family in the roster, so the workers' models aren't refused (and the
// model id of a worker Settings > Models moved to another model).
export function availableModelFamilies(roster: Worker[]): string[] {
  // Fable has no family alias: its full model id (from the model list) instead.
  return [...new Set<string>([...roster.map((w) => (w.model === 'fable' ? workerRunOf(w).model : w.model)), ...roster.flatMap((w) => (w.run ? [w.run.model] : []))])]
}

// The user switched these off in Settings > Models (src/shared/modelToggles.ts): never ask for them.
export function switchedOffLines(): string[] {
  const t = currentToggles()
  const list = currentList()
  const models = t.offModels.map((id) => (list ? (findModel(list, id)?.name ?? catalogModelName(id)) : catalogModelName(id)))
  const parts = [
    ...(t.offEfforts.length ? [`effort ${t.offEfforts.join(', ')}`] : []),
    ...(models.length ? [`the model${models.length > 1 ? 's' : ''} ${models.join(', ')}`] : [])
  ]
  if (!parts.length) return []
  return [`- The user switched off ${parts.join(' and ')} in Settings: no worker or session uses them. The workers above already avoid them; don't ask for them.`]
}

// The system prompt's lines about workers (each starts with "- "). When to use
// each model and effort comes from src/shared/workers.ts (MODEL_GUIDE and friends),
// shared with the prompt engineer and the Next steps review.
// `rightSize`: "Start with the cheapest worker that fits" is on (src/shared/rightSize.ts): its
// rule and escalation lines are added; off, the guidance is exactly as before.
// Automatic account mode (Settings › Accounts): Evani.App may adjust the pick for usage (src/shared/workerRoute.ts).
import { ONLY_LISTED_WORKERS, OPUS_ONLY_LINE, pickWorkerLine, workerChoiceLines } from '../shared/bible/orchestration' // words: the Evani Bible
import { AUTO_ROUTE_LINE, AUTO_ROUTE_LINE_ONE_START } from '../shared/bible/orchestration' // words: the Evani Bible
export { AUTO_ROUTE_LINE, AUTO_ROUTE_LINE_ONE_START }

// Stage 6 T8 (`oneStart`, tools.oneStart on): with one start tool nothing is refused for its account or for automatic
// accounts' choice, so the two lines that said how to start again say what Evani.App does instead.
// The roster's lines: each worker the project has, what it runs on and what it is for (data, not rules).
export function rosterLines(roster: Worker[]): string[] {
  return roster.map((w) => {
    const run = workerRunOf(w)
    return `  - ${w.name} (${run.label}${run.effort ? `, ${run.effort} effort` : ''}): ${w.use}`
  })
}

export function workerGuidance(roster: Worker[], opts: { rightSize?: boolean; autoAccounts?: boolean; oneStart?: boolean } = {}): string {
  const models = [...new Set(roster.map((w) => w.model))]
  // A worker the project has, for the examples.
  const example = (roster.find((w) => w.name === 'sonnet-medium') ?? roster.find((w) => w.effort === 'medium') ?? roster[0])?.name ?? 'opus-medium'
  const list = rosterLines(roster)
  const lines = [
    pickWorkerLine(COST_RULE),
    ...list,
    models.length > 1 ? `- Which model: ${modelGuide(models)}` : OPUS_ONLY_LINE,
    `- ${EFFORT_GUIDE}`,
    ...switchedOffLines(),
    ...(opts.rightSize ? [`- ${RIGHT_SIZE_RULE}`] : []),
    `- ${escalationGuide(models)}`,
    ...(opts.rightSize ? [`- ${RIGHT_SIZE_ESCALATION}`, `- ${RIGHT_SIZE_DOWNSHIFT}`] : []),
    ...workerChoiceLines(example, !!opts.oneStart),
    ...(opts.autoAccounts ? [opts.oneStart ? AUTO_ROUTE_LINE_ONE_START : AUTO_ROUTE_LINE] : []),
    // "Research first" (researchCore.ts): the research worker is always there too.
    RESEARCH_GUIDE,
    ONLY_LISTED_WORKERS
  ]
  return lines.join('\n')
}

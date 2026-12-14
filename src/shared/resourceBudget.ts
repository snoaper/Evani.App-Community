// The computer-use budget: work started by Evani.App's workers should keep the whole
// PC under this share of its RAM, CPU and GPU (default 80%, owner 2026-11-08), so a busy project never
// makes the machine choke. Three parts use it:
//   - the short rule every worker and orchestrator is given (resourceRule below),
//   - the resource_check tool that shows the free headroom (src/main/resourceCheckCore.ts),
//   - the guard that asks the owner when the budget is crossed (src/main/resourceGuardCore.ts).
// The percentage is Settings > Computer & browser (settings.resourceBudgetPercent).
// Plain data and small helpers, no imports, shared by the main process and the window.

export const DEFAULT_BUDGET_PERCENT = 80
export const MIN_BUDGET_PERCENT = 30
export const MAX_BUDGET_PERCENT = 95

import { RESOURCE_TOOL_NAME, RESOURCE_TOOL_FULL_NAME, BELOW_NORMAL_WINDOWS } from './bible/names' // words: the Evani Bible
import { resourceRuleText } from './bible/safety' // words: the Evani Bible
export { RESOURCE_TOOL_NAME, RESOURCE_TOOL_FULL_NAME, BELOW_NORMAL_WINDOWS }

// The budget as a whole number from 30 to 95; anything missing or invalid is the default (80).
export function normalizeBudgetPercent(value: unknown): number {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof n !== 'number' || !Number.isFinite(n)) return DEFAULT_BUDGET_PERCENT
  return Math.min(MAX_BUDGET_PERCENT, Math.max(MIN_BUDGET_PERCENT, Math.round(n)))
}

export const budgetPercentOf = (settings: { resourceBudgetPercent?: unknown } | null | undefined): number =>
  normalizeBudgetPercent(settings?.resourceBudgetPercent)

// The PowerShell-only way to start a heavy program at below-normal priority on Windows. Typed in
// PowerShell this reaches cmd intact. Typed in Git Bash it doesn't: Bash hands cmd the "" as \"\"
// (and rewrites /belownormal, /b into paths), so start takes \"\" as the program, opens '\\' and
// Windows pops up "Windows cannot find '\\'". Evani.App refuses it in Bash (src/shared/cmdStartBlock.ts).
// /b keeps it in the same console (no new window); /wait lets the caller read its result.

// The first choice instead: scripts/run-low.mjs, which behaves the same from Bash and PowerShell.
// Evani.App keeps a copy at <data folder>/tools/run-low.mjs (src/main/runLowCore.ts) and passes its
// path to resourceRule, so projects other than Evani.App's own can reach it; without a path this
// is the repo-relative form.
export const RUN_LOW_FALLBACK_PATH = 'scripts/run-low.mjs'
export const runLowCommand = (helperPath?: string): string => `node "${helperPath || RUN_LOW_FALLBACK_PATH}" <command> [args]`

// The always-on rule, one block for workers and the orchestrator (about 165 words).
// The orchestrator's copy also says to pass the rule on in briefs for heavy work.
export function resourceRule(percent: number, role: 'worker' | 'orchestrator', helperPath?: string): string {
  return resourceRuleText(normalizeBudgetPercent(percent), role, runLowCommand(helperPath))
}

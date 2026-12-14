// Settings › Models › an OpenAI account's Refresh models: is the Codex program out of date, and
// what the card says afterwards. Electron-free (tests/codexModelsRefresh.test.mjs).
//
// Why it matters: Codex sends its own version when it asks OpenAI for the account's models, and
// OpenAI leaves out models that need a newer Codex (GPT-6.2 was missing on Codex 0.163.0 while
// 0.169.0 listed it, 2026-11-25). So an out-of-date Codex silently hides new models. Refresh
// models now checks the newest published Codex, updates an older one with OpenAI's own installer
// (the owner, 2026-11-25: "updates can be automated"; cliToolsCore.ts installTool), then reads
// the list again, and the card says what happened in plain words.

import { compareCodexVersions, parseCodexVersion } from './providerAccountsCore'

// The newest published Codex CLI (OpenAI publishes the same versions on npm and GitHub).
export const CODEX_LATEST_URL = 'https://registry.npmjs.org/@openai/codex/latest'

// "0.172.0" from the registry's answer; null for anything else (pre-releases are never offered).
export function parseLatestCodex(body: unknown): string | null {
  const v = (body as { version?: unknown } | null)?.version
  return typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v) ? v : null
}

// True only when both versions are known and the installed one is older.
export function codexBehind(installed: string | null | undefined, latest: string | null | undefined): boolean {
  if (!installed || !latest) return false
  const a = parseCodexVersion(installed)
  const b = parseCodexVersion(latest)
  return !!a && !!b && compareCodexVersions(b, a) > 0
}

// Did the update work? Judged by the Codex Evani.App finds afterwards, not by the installer's exit
// code: OpenAI's installer downloads the new version into its own package folder and then may stop
// with an error switching an older install's folder over ("Refusing to replace non-empty directory
// ... with a junction", the owner's PC, 26 Nov 2026), while the new Codex is there and used.
export function codexUpdateOutcome(before: string | null | undefined, after: string | null | undefined, installer: { phase: string; error?: string }): { updatedTo?: string; updateError?: string } {
  if (after && codexBehind(before, after)) return { updatedTo: after }
  if (installer.phase === 'failed' && installer.error) return { updateError: installer.error }
  return { updateError: 'the installer finished, but Codex is still the old version.' }
}

export interface CodexRefreshOutcome {
  installed?: string | null // before any update
  latest?: string | null
  updatedTo?: string | null // set when the update ran and worked
  updateError?: string // plain words, when the update ran and failed
  newModels: string[] // names of models this account lists for the first time
  newOff?: boolean // every one of them is switched off
}

const list = (names: string[]): string => {
  const shown = names.slice(0, 4).join(', ')
  return names.length > 4 ? `${shown} and ${names.length - 4} more` : shown
}

// The line the card shows after Refresh models (never just "refreshed" when Codex is out of date).
export function codexRefreshNote(o: CodexRefreshOutcome): string {
  const found = o.newModels.length
    ? `Found ${o.newModels.length === 1 ? 'a new model' : `${o.newModels.length} new models`}: ${list(o.newModels)}.${o.newOff ? ` ${o.newModels.length === 1 ? 'It starts' : 'They start'} Off.` : ''}`
    : 'No new models for this account.'
  if (o.updatedTo) return `Codex on this computer was out of date (${o.installed}), so it was updated to ${o.updatedTo}. ${found}`
  if (codexBehind(o.installed, o.latest)) {
    const why = o.updateError ? ` Updating it didn’t work: ${o.updateError}` : ''
    return `Codex on this computer is out of date (${o.installed}; the newest is ${o.latest}), and OpenAI only lists its newest models to an up-to-date Codex, so some may be missing.${why} ${found}`
  }
  return `Model list refreshed. ${found}`
}

// The standing line under the account while Codex is known to be out of date (null otherwise).
export function codexOutdatedLine(installed: string | null | undefined, latest: string | null | undefined): string | null {
  return codexBehind(installed, latest)
    ? `Codex on this computer (${installed}) is older than the newest (${latest}), so OpenAI may be hiding its newest models. Refresh models updates it.`
    : null
}

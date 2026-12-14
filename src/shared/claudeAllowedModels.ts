// Which models a Claude Code that Evani.App starts may run: the ones on (Auto or Manual) in
// Settings › AI & replies (src/shared/modelToggles.ts), never an account file's own list (REPO-20).
//
// Why: Claude Code reads `availableModels` from the account's settings.json (Evani.App copies Account 1's
// into every bundle account, accountDirs.ts syncSharedConfig). A list like ["opus","sonnet","haiku"] makes
// it quietly run a `--model claude-fable-5-2` request on Opus instead, with no error. So every launch adds
// the models that are on, and the one it asks for, to the launch's own settings (flag settings, which
// Claude Code reads over the account's). Off models stay out: Evani.App refuses them before any launch
// (requireModelAllowed, enforceChoice), and they are never added here.
//
// Plain logic, no runtime imports beyond other shared files: tests/claudeAllowedModels.test.mjs loads it.

import { currentList, currentToggles, modelMode, type ModelToggles } from './modelToggles'
import type { CatalogList } from './modelCatalog'

// The catalog's models that are Auto or Manual (full ids, so Fable 5.2 is in while Fable 5 and 5.1 stay out).
export function allowedClaudeModelIds(list: CatalogList | null = currentList(), t: ModelToggles = currentToggles()): string[] {
  return (list?.models ?? []).filter((m) => modelMode(m.id, t) !== 'off').map((m) => m.id)
}

// A launch's availableModels: what it already lists (e.g. the orchestrator's worker families), the model it
// asks for, and every model that's on. No repeats; order kept.
export function withAllowedModels(existing: unknown, requested?: string | null, allowed: readonly string[] = allowedClaudeModelIds()): string[] {
  const base = Array.isArray(existing) ? existing.filter((m): m is string => typeof m === 'string' && !!m.trim()) : []
  return [...new Set([...base, ...(requested ? [requested] : []), ...allowed])]
}

// The settings object for an Agent SDK launch, with availableModels filled in. A settings file path (a
// string) or a session on a model provider of the user's own (ANTHROPIC_BASE_URL: it lists its one model,
// modelProviders.ts) is left as it is.
export function sessionSettingsWithModels(settings: unknown, model: string | undefined, env: Record<string, string | undefined> | undefined, allowed?: readonly string[]): Record<string, unknown> | undefined {
  if (typeof settings === 'string' || env?.ANTHROPIC_BASE_URL) return undefined
  const s = settings && typeof settings === 'object' && !Array.isArray(settings) ? (settings as Record<string, unknown>) : {}
  if (!model && !Array.isArray(s.availableModels)) return undefined
  return { ...s, availableModels: withAllowedModels(s.availableModels, model, allowed) }
}

// `claude -p` arguments: the `--settings` value (a JSON object, or the text of the file it names, as
// `readFile` gives it) with availableModels filled in, as JSON text. The caller writes it to a file and
// points `--settings` there (cmd.exe mangles inline JSON). null: no `-p`/`--model` to protect.
export function printSettingsWithModels(args: readonly string[], readFile: (file: string) => string | null, allowed?: readonly string[]): string | null {
  if (!args.includes('-p') && !args.includes('--print')) return null
  const at = args.indexOf('--model')
  const model = at >= 0 ? args[at + 1] : undefined
  if (!model) return null
  const s = args.indexOf('--settings')
  let base: Record<string, unknown> = {}
  const value = s >= 0 ? args[s + 1] : undefined
  if (value) {
    const text = value.trim().startsWith('{') ? value : readFile(value)
    try {
      const parsed = text ? JSON.parse(text) : {}
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) base = parsed
    } catch {
      // Unreadable: start from nothing but still add the models.
    }
  }
  return JSON.stringify({ ...base, availableModels: withAllowedModels(base.availableModels, model, allowed) })
}

// The arguments with `--settings` pointing at `file` (replaced, or added at the end).
export function withSettingsFile(args: readonly string[], file: string): string[] {
  const out = [...args]
  const s = out.indexOf('--settings')
  if (s >= 0 && s + 1 < out.length) out[s + 1] = file
  else out.push('--settings', file)
  return out
}

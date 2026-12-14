// The chat's model list: kept on disk, refreshed on request, never lost to a failed refresh.
// Electron-free (disk, the Claude Code query and the "list changed" call come in as `deps`), so
// tests/modelCatalog.test.mjs can drive it. modelCatalog.ts wires the real ones.
//
//   get()      the list now: what's in memory, else the saved file, else the built-in list
//   refresh()  asks Claude Code again. A good answer replaces the list and is saved; an error or an
//              empty answer keeps the list (plus any known model it lacks: fallbackCatalog) and says why
//   ensure()   asks once per run, in the background, so a model released since shows after a restart

import { builtinCatalog, fallbackCatalog, mergeCatalog, normalizeCatalog, parseSavedCatalog, type CatalogList } from '../shared/modelCatalog'

// The model list is asked with no settings files loaded (the query's settingSources: []), because an
// account's own settings.json may hold an `availableModels` list (e.g. ["opus","sonnet","haiku"]) that
// hides every other model from Claude Code's answer: that is how Fable 5.1 went missing. Sessions are
// unaffected by the change (they add the model they run on to that list). Only what decides which
// provider and sign-in Claude Code uses is carried over from the account's settings; an organisation's
// managed settings still apply (Claude Code always reads those).
const CARRIED_SETTINGS = ['env', 'apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'forceLoginMethod', 'forceLoginOrgUUID'] as const

export function modelListSettings(userSettings: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!userSettings || typeof userSettings !== 'object' || Array.isArray(userSettings)) return out
  const s = userSettings as Record<string, unknown>
  for (const key of CARRIED_SETTINGS) if (s[key] !== undefined) out[key] = s[key]
  return out
}

export interface CatalogDeps {
  read(): unknown // the saved file's parsed contents (may throw)
  write(data: { models: CatalogList['models']; at: number }): void // may throw (the list still works)
  ask(): Promise<unknown[]> // Claude Code's supportedModels() rows
  now(): number
  changed(list: CatalogList): void // tell the pickers
}

export interface RefreshResult {
  ok: boolean
  count: number // models in the list now
  list: CatalogList
  error?: string // plain words, when not ok
}

export function createCatalog(deps: CatalogDeps) {
  let list: CatalogList | null = null
  let asking: Promise<RefreshResult> | null = null
  let triedFirst = false

  function get(): CatalogList {
    if (!list) {
      try {
        list = parseSavedCatalog(deps.read()) ?? builtinCatalog()
      } catch {
        list = builtinCatalog()
      }
    }
    return list
  }

  function refresh(): Promise<RefreshResult> {
    asking ??= (async (): Promise<RefreshResult> => {
      const before = get()
      try {
        const models = normalizeCatalog(await deps.ask())
        if (!models.length) throw new Error('Claude Code returned no models.')
        list = mergeCatalog(models, before, deps.now())
        try {
          deps.write({ models: list.models, at: list.at ?? deps.now() })
        } catch {
          // Not saved (disk full or read-only): the list still works until the app closes.
        }
        deps.changed(list)
        return { ok: true, count: list.models.length, list }
      } catch (e) {
        const reason = e instanceof Error && e.message ? e.message : 'unknown error'
        const kept = fallbackCatalog(before)
        if (kept !== before) {
          list = kept
          deps.changed(kept)
        }
        return { ok: false, count: kept.models.length, list: kept, error: `Couldn’t get the model list: ${reason.replace(/\.$/, '')}. Showing the last list.` }
      }
    })().finally(() => {
      asking = null
    })
    return asking
  }

  function ensure(): void {
    if (triedFirst) return
    triedFirst = true
    void refresh()
  }

  return { get, refresh, ensure }
}

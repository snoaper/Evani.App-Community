// The models the chat's picker offers, and the effort levels each one takes.
//
// Claude Code reports them (the Agent SDK's supportedModels(); src/main/modelCatalog.ts asks and
// keeps the last good answer on disk). This file is the plain logic around that list, with no
// runtime imports, so tests and the renderer load it directly (tests/modelCatalog.test.mjs):
//   - normalizeCatalog   the SDK's rows -> our list
//   - mergeCatalog       the new answer, else the last good one plus the known models, else the built-in list
//   - effortsFor         only the efforts that model takes
//   - resolveSelection   the saved model and effort against the list (a vanished model included)

import type { ChatEffort } from './types'

export const EFFORT_ORDER: readonly ChatEffort[] = ['low', 'medium', 'high', 'xhigh', 'max']
export const EFFORT_LABEL: Record<ChatEffort, string> = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' }

// What the orchestrator has always run on, and its effort. Used when nothing else is chosen.
export const DEFAULT_CHAT_MODEL = 'claude-opus-5-5'
export const DEFAULT_CHAT_EFFORT: ChatEffort = 'high'

// Effort levels for a model that takes effort but didn't say which (the four the app has always offered).
const STANDARD_EFFORTS: ChatEffort[] = ['low', 'medium', 'high', 'xhigh']

export interface CatalogModel {
  id: string // passed to Claude Code as the model
  name: string // "Opus 5.5"
  efforts: ChatEffort[] // the levels this model takes, lowest first; empty: it takes none
}

export interface CatalogList {
  models: CatalogModel[]
  source: 'claude' | 'builtin' // reported by Claude Code, or the built-in list below
  at?: number // when Claude Code reported it
}

const ALL_EFFORTS: ChatEffort[] = ['low', 'medium', 'high', 'xhigh', 'max']
const NO_XHIGH: ChatEffort[] = ['low', 'medium', 'high', 'max']

// The models known when this was written (Claude Code 2.1.302), as it reports them. Used until
// Claude Code has reported its own list (and, with the last good list, when it can't be asked).
// Never a filter: whatever Claude Code reports is shown, known or not; a known model keeps the
// name here. A model released later needs no entry: it shows after Refresh models or a restart.
export const BUILTIN_CATALOG: CatalogModel[] = [
  { id: 'claude-opus-5-5', name: 'Opus 5.5', efforts: [...ALL_EFFORTS] },
  { id: 'claude-fable-5-1', name: 'Fable 5.1', efforts: [...ALL_EFFORTS] },
  { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5', efforts: [...ALL_EFFORTS] },
  { id: 'claude-haiku-5-5', name: 'Haiku 5.5', efforts: [...ALL_EFFORTS] },
  { id: 'claude-haiku-4-5-20251001', name: 'Haiku 4.5', efforts: [] },
  { id: 'claude-sonnet-5', name: 'Sonnet 5', efforts: [...ALL_EFFORTS] },
  { id: 'claude-opus-5', name: 'Opus 5', efforts: [...ALL_EFFORTS] },
  { id: 'claude-fable-5', name: 'Fable 5', efforts: [...ALL_EFFORTS] },
  { id: 'claude-opus-4-8', name: 'Opus 4.8', efforts: [...ALL_EFFORTS] },
  { id: 'claude-opus-4-7', name: 'Opus 4.7', efforts: [...ALL_EFFORTS] },
  { id: 'claude-opus-4-6', name: 'Opus 4.6', efforts: [...NO_XHIGH] },
  { id: 'claude-sonnet-4-6', name: 'Sonnet 4.6', efforts: [...NO_XHIGH] }
]

export const builtinCatalog = (): CatalogList => ({ models: BUILTIN_CATALOG.map((m) => ({ ...m, efforts: [...m.efforts] })), source: 'builtin' })

const knownModel = (id: string): CatalogModel | undefined => BUILTIN_CATALOG.find((m) => m.id === id)

const isEffort = (x: unknown): x is ChatEffort => typeof x === 'string' && (EFFORT_ORDER as readonly string[]).includes(x)

// Lowest first, no repeats, only levels we know.
export function sortEfforts(levels: unknown): ChatEffort[] {
  if (!Array.isArray(levels)) return []
  return EFFORT_ORDER.filter((e) => levels.includes(e))
}

// "claude-sonnet-5-5" -> "Sonnet 5.5", "claude-haiku-4-5-20251001" -> "Haiku 4.5", "sonnet" -> "Sonnet".
// "claude-fable-5-1[1m]" -> "Fable 5.1 (1M context)".
export function catalogModelName(id: string): string {
  const known = knownModel(id)
  if (known) return known.name
  const wide = /\[1m\]$/i.test(id ?? '')
  if (wide) return `${catalogModelName(id.replace(/\[1m\]$/i, ''))} (1M context)`
  const x = /claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/i.exec(id)
  if (x) return `${x[1].charAt(0).toUpperCase()}${x[1].slice(1)} ${x[2]}${x[3] ? `.${x[3]}` : ''}`
  return id ? id.charAt(0).toUpperCase() + id.slice(1) : id
}

// Claude Code's supportedModels() rows -> our list. Every model it reports, known or not: the full
// model id (an alias row like "sonnet" gives its resolvedModel), no "Default" row, no row Claude
// Code marks unavailable (disabled), no repeats, nothing malformed. Name: a known model keeps its
// name here; a new one takes Claude Code's, else one made from its id. Efforts: the levels the row
// lists; else a known model's own; else "supports effort" gets the usual four; else none (the safe
// default: a model sent no effort level never refuses it).
export function normalizeCatalog(reported: unknown): CatalogModel[] {
  if (!Array.isArray(reported)) return []
  const out: CatalogModel[] = []
  for (const row of reported) {
    if (!row || typeof row !== 'object') continue
    const r = row as { value?: unknown; resolvedModel?: unknown; displayName?: unknown; supportsEffort?: unknown; supportedEffortLevels?: unknown; disabled?: unknown }
    const value = typeof r.value === 'string' ? r.value.trim() : ''
    const id = (typeof r.resolvedModel === 'string' && r.resolvedModel.trim()) || value
    if (!id || value === 'default' || r.disabled === true || !/^[a-z0-9][a-z0-9._\-[\]]*$/i.test(id) || out.some((m) => m.id === id)) continue
    const known = knownModel(id)
    const reportedName = typeof r.displayName === 'string' && r.displayName.trim() && !/^default\b/i.test(r.displayName) ? r.displayName.trim() : ''
    const name = known?.name ?? (reportedName || catalogModelName(id))
    const listed = sortEfforts(r.supportedEffortLevels)
    const efforts = listed.length ? listed : known && r.supportsEffort !== false ? [...known.efforts] : r.supportsEffort === true ? [...STANDARD_EFFORTS] : []
    out.push({ id, name, efforts })
  }
  return out
}

// The saved file's contents (or anything else) -> a list, or null when it holds no usable model.
export function parseSavedCatalog(saved: unknown): CatalogList | null {
  if (!saved || typeof saved !== 'object') return null
  const s = saved as { models?: unknown; at?: unknown }
  if (!Array.isArray(s.models)) return null
  const models: CatalogModel[] = []
  for (const m of s.models) {
    if (!m || typeof m !== 'object') continue
    const r = m as { id?: unknown; name?: unknown; efforts?: unknown }
    if (typeof r.id !== 'string' || !r.id.trim() || models.some((x) => x.id === r.id)) continue
    models.push({ id: r.id, name: typeof r.name === 'string' && r.name.trim() ? r.name : catalogModelName(r.id), efforts: sortEfforts(r.efforts) })
  }
  return models.length ? { models, source: 'claude', at: typeof s.at === 'number' ? s.at : undefined } : null
}

// The list to use: what Claude Code just reported; failing that the fallback (fallbackCatalog).
export function mergeCatalog(fetched: CatalogModel[] | null | undefined, previous: CatalogList | null | undefined, at?: number): CatalogList {
  if (fetched?.length) return { models: fetched, source: 'claude', at }
  return fallbackCatalog(previous)
}

// When Claude Code can't be asked: the last good list plus any known model it lacks (appended, so
// its order and names stay), else the built-in list. The same object back when nothing is added.
export function fallbackCatalog(previous: CatalogList | null | undefined): CatalogList {
  if (!previous?.models?.length) return builtinCatalog()
  const missing = BUILTIN_CATALOG.filter((k) => !previous.models.some((m) => m.id === k.id))
  if (!missing.length) return previous
  return { ...previous, models: [...previous.models, ...missing.map((m) => ({ ...m, efforts: [...m.efforts] }))] }
}

export function findModel(list: CatalogList, id: string | undefined): CatalogModel | undefined {
  return id ? list.models.find((m) => m.id === id) : undefined
}

// The effort levels a model takes (empty: none, or the model isn't in the list).
export function effortsFor(list: CatalogList, id: string | undefined): ChatEffort[] {
  return findModel(list, id)?.efforts ?? []
}

// A level the model takes, as close to `wanted` as possible: the same one, else the next one down,
// else the lowest. undefined when the model takes no effort.
export function clampEffort(efforts: ChatEffort[], wanted: ChatEffort | undefined): ChatEffort | undefined {
  if (!efforts.length) return undefined
  if (wanted && efforts.includes(wanted)) return wanted
  const rank = wanted ? EFFORT_ORDER.indexOf(wanted) : EFFORT_ORDER.indexOf(DEFAULT_CHAT_EFFORT)
  const down = [...efforts].reverse().find((e) => EFFORT_ORDER.indexOf(e) <= rank)
  return down ?? efforts[0]
}

export interface Selection {
  model: string // the model new sessions use
  effort: ChatEffort | undefined // its effort (undefined: the model takes none)
  shownModel: string // what the picker shows as selected (the saved one even when it vanished)
  gone: boolean // the saved model isn't in the list any more
  note?: string // a small note for the picker
}

// The saved choice against the current list. A saved model that's no longer offered stays shown
// (as "(no longer offered)") but new sessions use the default instead, with a note. Never throws.
export function resolveSelection(list: CatalogList, saved: { model?: string; effort?: ChatEffort }): Selection {
  const savedModel = typeof saved.model === 'string' && saved.model.trim() ? saved.model.trim() : undefined
  const gone = !!savedModel && !findModel(list, savedModel)
  // The default model, or if even that isn't offered, the first one in the list.
  const fallback = findModel(list, DEFAULT_CHAT_MODEL) ?? list.models[0]
  const model = !savedModel || gone ? (fallback?.id ?? DEFAULT_CHAT_MODEL) : savedModel
  const effort = clampEffort(effortsFor(list, model), isEffort(saved.effort) ? saved.effort : DEFAULT_CHAT_EFFORT)
  return {
    model,
    effort,
    shownModel: savedModel ?? model,
    gone,
    note: gone ? `${catalogModelName(savedModel!)} isn’t offered any more, so new chats use ${findModel(list, model)?.name ?? catalogModelName(model)}.` : undefined
  }
}

// How the picker words a model: its name, or "(no longer offered)" for a saved one the list lacks.
export function modelOptionLabel(list: CatalogList, id: string): string {
  const m = findModel(list, id)
  return m ? m.name : `${catalogModelName(id)} (no longer offered)`
}

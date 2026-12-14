// Settings > Chat & agents > Models: shared availability for all model sources.
// New choices, defaults and automatic routes leave disabled models/efforts out.
// Off applies to saved choices too. Manual needs a trusted user choice for the current role.
//
// Saved in Settings as `disabledModels` (model ids) and `disabledEfforts` (levels); unset: all on.
// Legacy disabledEfforts applies globally; disabledModelEfforts scopes new effort controls.
//
// Plain logic, no runtime imports beyond the other shared files, so the renderer and the tests load
// it directly (tests/model-toggles.test.mjs). Main and the renderer each install where the list and
// the switches come from (installModelToggles); until then everything is on.

import type { ChatEffort } from './types'
import { EFFORT_LABEL, EFFORT_ORDER, catalogModelName, clampEffort, findModel, resolveSelection, type CatalogList, type CatalogModel, type Selection } from './modelCatalog'

export interface ModelToggles {
  offModels: string[]
  offEfforts: ChatEffort[]
  offModelEfforts?: Record<string, string[]>
  strict?: boolean
  modes?: Record<string, ModelMode>
}

// Cloud preferences are owned by the signed-in account. Its exposed efforts are already filtered.
export function accountModelToggles(t: ModelToggles, modes?: Record<string, ModelMode>, disabled?: Record<string, string[]>): ModelToggles {
  return modes ? { ...t, modes: { ...t.modes, ...modes }, offEfforts: [], offModelEfforts: disabled ?? {} } : t
}

export type ModelMode = 'off' | 'auto' | 'manual'
export const isModelMode = (v: unknown): v is ModelMode => v === 'off' || v === 'auto' || v === 'manual'
export function modelMode(id: string, t = currentToggles()): ModelMode {
  const alias = ['opus', 'sonnet', 'haiku'].includes(id) ? currentList()?.models.find((m) => familyOf(m.id) === id)?.id : undefined
  const key = alias ?? id
  return t.modes?.[key] ?? (t.offModels.includes(key) || t.offModels.includes(id) ? 'off' : 'auto')
}
export const modelAllowed = (id: string, userSelected = false, t = currentToggles()): boolean =>
  modelMode(id, t) === 'auto' || (userSelected && modelMode(id, t) === 'manual')
export function requireModelAllowed(id: string, userSelected = false): void {
  if (!id || !modelAllowed(id, userSelected)) throw new Error(`${id || 'This model'} is ${modelMode(id)} in Settings > Chat & agents > Models.${modelMode(id) === 'manual' ? ' Choose it yourself before using it.' : ''}`)
}
export function automaticModels<M extends { id: string; efforts?: readonly string[] }>(models: readonly M[], t = currentToggles()): M[] {
  return availableModels(models, t).filter((m) => modelMode(m.id, t) === 'auto')
}

export const ALL_ON: ModelToggles = { offModels: [], offEfforts: [] }

const isEffort = (x: unknown): x is ChatEffort => typeof x === 'string' && (EFFORT_ORDER as readonly string[]).includes(x)

// The saved switches, cleaned up. All five efforts off (a hand-edited file) counts as none off.
export function togglesOf(settings: { disabledModels?: unknown; disabledEfforts?: unknown; disabledModelEfforts?: unknown; modelSettingsVersion?: unknown; modelModes?: unknown } | null | undefined): ModelToggles {
  const models = Array.isArray(settings?.disabledModels) ? [...new Set(settings!.disabledModels.filter((m): m is string => typeof m === 'string' && !!m.trim()))] : []
  const efforts = Array.isArray(settings?.disabledEfforts) ? EFFORT_ORDER.filter((e) => (settings!.disabledEfforts as unknown[]).includes(e)) : []
  const perModel = settings?.disabledModelEfforts
  const offModelEfforts = perModel && typeof perModel === 'object' && !Array.isArray(perModel)
    ? Object.fromEntries(Object.entries(perModel).filter(([, v]) => Array.isArray(v)).map(([id, v]) => [id, [...new Set((v as unknown[]).filter((e): e is string => typeof e === 'string' && !!e.trim()))]]))
    : undefined
  const modes = settings?.modelModes && typeof settings.modelModes === 'object' && !Array.isArray(settings.modelModes)
    ? Object.fromEntries(Object.entries(settings.modelModes).flatMap(([id, mode]) => isModelMode(mode) ? [[id, mode]] : typeof mode === 'boolean' ? [[id, mode ? 'auto' : 'off']] : [])) as Record<string, ModelMode> : undefined
  const offModels = [...new Set([...models.filter((id) => !modes?.[id] || modes[id] === 'off'), ...Object.keys(modes ?? {}).filter((id) => modes![id] === 'off')])]
  return { offModels, offEfforts: efforts.length >= EFFORT_ORDER.length ? [] : efforts, ...(offModelEfforts ? { offModelEfforts } : {}), ...(modes ? { modes } : {}), ...(settings?.modelSettingsVersion === 1 || settings?.modelSettingsVersion === 2 || modes ? { strict: true } : {}) }
}

export const modelEffortOn = (t: ModelToggles, model: string, effort: string): boolean =>
  !t.offEfforts.includes(effort as ChatEffort) && !t.offModelEfforts?.[model]?.includes(effort)

// Shared by every provider's pickers, defaults, helpers and automatic routing. Explicit
// saved choices are handled separately, so a disabled model never becomes a new default.
export function availableModels<M extends { id: string; efforts?: readonly string[] }>(models: readonly M[], t = currentToggles()): M[] {
  return models.filter((m) => modelMode(m.id, t) !== 'off' && (!m.efforts?.length || m.efforts.some((e) => modelEffortOn(t, m.id, e))))
    .map((m) => ({ ...m, ...(m.efforts ? { efforts: m.efforts.filter((e) => modelEffortOn(t, m.id, e)) } : {}) }))
}

export function modelChoices<M extends { id: string; efforts?: readonly string[] }>(models: readonly M[], saved?: string | null, t = currentToggles()): M[] {
  return availableModels(models, t)
}

// Only these levels have an ordering. A provider's other modes (for example
// Persistent) are valid choices, but aren't cheaper than Low by virtue of -1.
const rankedEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']

export function allowedModelEffort(model: { id: string; efforts?: readonly string[] }, wanted?: string, t = currentToggles()): string | undefined {
  const on = model.efforts?.filter((e) => modelEffortOn(t, model.id, e)) ?? []
  if (wanted && on.includes(wanted)) return wanted
  const rank = rankedEfforts.indexOf(wanted && rankedEfforts.includes(wanted) ? wanted : 'high')
  for (let i = rank; i >= 0; i--) if (on.includes(rankedEfforts[i])) return rankedEfforts[i]
  return rankedEfforts.find(e => on.includes(e)) ?? on[0]
}

export const effortOn = (t: ModelToggles, e: ChatEffort): boolean => !t.offEfforts.includes(e)
export const enabledEfforts = (t: ModelToggles): ChatEffort[] => EFFORT_ORDER.filter((e) => effortOn(t, e))

// The efforts a model takes that are on. A model the list doesn't know: every level that's on.
function modelEffortsOn(list: CatalogList, t: ModelToggles, id: string): ChatEffort[] {
  const m = findModel(list, id)
  return (m ? m.efforts : [...EFFORT_ORDER]).filter((e) => modelEffortOn(t, id, e))
}

// A model can be used: not switched off, and if it takes effort, at least one of its levels is on.
function usable(t: ModelToggles, m: CatalogModel): boolean {
  return modelMode(m.id, t) !== 'off' && (!m.efforts.length || m.efforts.some((e) => modelEffortOn(t, m.id, e)))
}

export function modelOn(list: CatalogList, t: ModelToggles, id: string): boolean {
  const m = findModel(list, id)
  return m ? usable(t, m) : modelMode(id, t) !== 'off'
}

// The list the pickers show: only models that are on, each with only its levels that are on.
export function enabledCatalog(list: CatalogList, t: ModelToggles): CatalogList {
  return { ...list, models: availableModels(list.models, t) }
}

// ---- The last-one guard ----

export function canTurnOffModel(list: CatalogList, t: ModelToggles, id: string): boolean {
  return list.models.some((m) => m.id !== id && usable(t, m))
}

export function canTurnOffEffort(list: CatalogList, t: ModelToggles, e: ChatEffort): boolean {
  if (enabledEfforts(t).filter((x) => x !== e).length === 0) return false
  // ... and some model still works with it off.
  const next = { ...t, offEfforts: [...t.offEfforts, e] }
  return list.models.some((m) => usable(next, m))
}

// An empty connection stays empty; cleanup never re-enables a user's Off model.
export function cleanToggles(list: CatalogList, t: ModelToggles): ModelToggles {
  return t
}

// One switch flipped; a switch that would leave nothing on is ignored.
export function setModelToggle(list: CatalogList, t: ModelToggles, id: string, on: boolean): ModelToggles {
  if (on) return { ...t, offModels: t.offModels.filter((m) => m !== id) }
  if (t.offModels.includes(id) || !canTurnOffModel(list, t, id)) return t
  return { ...t, offModels: [...t.offModels, id] }
}

export function setEffortToggle(list: CatalogList, t: ModelToggles, e: ChatEffort, on: boolean): ModelToggles {
  if (on) return { ...t, offEfforts: t.offEfforts.filter((x) => x !== e) }
  if (t.offEfforts.includes(e) || !canTurnOffEffort(list, t, e)) return t
  return { ...t, offEfforts: EFFORT_ORDER.filter((x) => x === e || t.offEfforts.includes(x)) }
}

// ---- Fallbacks ----

export type Family = 'opus' | 'sonnet' | 'haiku'
const FAMILIES: Family[] = ['opus', 'sonnet', 'haiku']

export function familyOf(id: string): Family | undefined {
  const s = id.toLowerCase()
  return FAMILIES.find((f) => s.includes(f))
}

// "claude-opus-4-8" -> 408, "claude-sonnet-5" -> 500 (for "closest version").
export function versionOf(id: string): number {
  const x = /(?:opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?/i.exec(id)
  return x ? Number(x[1]) * 100 + Number(x[2] ?? 0) : 0
}

// Which tier to try next when a whole family is off: the next stronger, then weaker.
const TIER_ORDER: Record<Family, Family[]> = { opus: ['sonnet', 'haiku'], sonnet: ['opus', 'haiku'], haiku: ['sonnet', 'opus'] }

// The closest model that's on in one family (nearest version; a tie goes to the newer). undefined: none.
export function closestInFamily(list: CatalogList, t: ModelToggles, family: Family, near: string): CatalogModel | undefined {
  const v = versionOf(near)
  return list.models
    .filter((m) => familyOf(m.id) === family && modelOn(list, t, m.id))
    .sort((a, b) => Math.abs(versionOf(a.id) - v) - Math.abs(versionOf(b.id) - v) || versionOf(b.id) - versionOf(a.id))[0]
}

// The model to use instead of `id`: itself when on; else the closest on model of its family; else
// the newest of the next tier; else the first model that's on.
export function fallbackModel(list: CatalogList, t: ModelToggles, id: string): string {
  if (modelOn(list, t, id)) return id
  const fam = familyOf(id)
  if (fam) {
    const same = closestInFamily(list, t, fam, id)
    if (same) return same.id
    for (const f of TIER_ORDER[fam]) {
      const other = closestInFamily(list, t, f, `claude-${f}-99`)
      if (other) return other.id
    }
  }
  return list.models.find((m) => modelOn(list, t, m.id))?.id ?? ''
}

// The effort to use for a model: `wanted` when it's on (and the model takes it), else the nearest
// level below that's on, else the lowest that's on. undefined: the model takes none (or none asked).
export function fallbackEffort(list: CatalogList, t: ModelToggles, model: string, wanted: ChatEffort | undefined): ChatEffort | undefined {
  const m = findModel(list, model)
  if (m && !m.efforts.length) return undefined
  if (!wanted) return undefined
  const on = modelEffortsOn(list, t, model)
  return clampEffort(on.length ? on : enabledEfforts(t), wanted) ?? wanted
}

export interface Choice {
  model: string
  effort: ChatEffort | undefined
  note?: string // one plain line when something switched off was swapped
}

const modelName = (list: CatalogList, id: string) => findModel(list, id)?.name ?? catalogModelName(id)

// A wanted model and effort -> what runs, with a plain note when either was switched off.
export function resolveChoice(list: CatalogList, t: ModelToggles, wanted: { model: string; effort?: ChatEffort }): Choice {
  // A fallback is automatic even when its original request came from a picker.
  const fallbackToggles = { ...t, offModels: [...new Set([...t.offModels, ...Object.keys(t.modes ?? {}).filter((id) => t.modes![id] === 'manual')])], modes: undefined }
  const model = modelOn(list, t, wanted.model) ? wanted.model : fallbackModel(list, fallbackToggles, wanted.model)
  const effort = fallbackEffort(list, t, model, wanted.effort)
  const notes: string[] = []
  if (model !== wanted.model) notes.push(`${modelName(list, wanted.model)} is switched off in Settings, so this uses ${modelName(list, model)}.`)
  if (wanted.effort && effort && effort !== wanted.effort && !effortOn(t, wanted.effort)) notes.push(`${EFFORT_LABEL[wanted.effort]} effort is switched off in Settings, so this uses ${EFFORT_LABEL[effort]}.`)
  return { model, effort, ...(notes.length ? { note: notes.join(' ') } : {}) }
}

// The chat picker's saved choice (resolveSelection: a vanished model) and then the switches.
// `switched`: a short line for next to the picker ("Max is off: using Extra high").
export function resolveToggledSelection(list: CatalogList, t: ModelToggles, saved: { model?: string; effort?: ChatEffort }, keepInUse = false): Selection & { switched?: string } {
  if (keepInUse && saved.model && modelAllowed(saved.model, true, t) && findModel(list, saved.model)) {
    const selection = resolveSelection(list, saved)
    return { ...selection, effort: fallbackEffort(list, t, saved.model, selection.effort), ...(!modelOn(list, t, saved.model) ? { note: 'In use by this chat, hidden once you change it.' } : {}) }
  }
  const sel = resolveSelection(list, saved)
  const savedEffort = isEffort(saved.effort) ? saved.effort : undefined
  const fallbackToggles = sel.gone || !saved.model ? { ...t, modes: undefined, offModels: [...new Set([...t.offModels, ...Object.keys(t.modes ?? {}).filter((id) => t.modes![id] === 'manual')])] } : t
  const c = resolveChoice(list, fallbackToggles, { model: sel.model, effort: sel.effort ?? savedEffort })
  const effort = findModel(list, c.model)?.efforts.length === 0 ? undefined : c.effort
  const note = [sel.note, c.note].filter(Boolean).join(' ') || undefined
  const short: string[] = []
  if (c.model !== sel.model) short.push(`${modelName(list, sel.model)} is off: using ${modelName(list, c.model)}`)
  const asked = sel.effort ?? savedEffort
  if (asked && effort && effort !== asked && !effortOn(t, asked)) short.push(`${EFFORT_LABEL[asked]} is off: using ${EFFORT_LABEL[effort]}`)
  return {
    ...sel,
    model: c.model,
    effort,
    shownModel: c.model !== sel.model ? c.model : sel.shownModel,
    ...(note ? { note } : {}),
    ...(short.length ? { switched: short.join(' · ') } : {})
  }
}

// ---- Where the list and the switches come from (installed by main and by the renderer) ----

let source: { list(): CatalogList; toggles(): ModelToggles } | null = null

export function installModelToggles(s: { list(): CatalogList; toggles(): ModelToggles } | null): void {
  source = s
}

export const currentToggles = (): ModelToggles => source?.toggles() ?? ALL_ON
export const currentList = (): CatalogList | null => source?.list() ?? null

// For session starts outside the chat picker (EVANI AI, web chats, workers): what runs instead of
// a switched-off model or effort. Nothing installed: unchanged.
export function enforceChoice(model: string, effort?: ChatEffort, userSelected = false): Choice {
  const list = currentList()
  if (!list) { requireModelAllowed(model, userSelected); return { model, effort } }
  const t = currentToggles()
  if (modelMode(model, t) === 'off') requireModelAllowed(model, userSelected)
  const automatic = { ...t, offModels: [...new Set([...t.offModels, ...Object.keys(t.modes ?? {}).filter((id) => t.modes![id] === 'manual')])], modes: undefined, strict: true }
  const choice = resolveChoice(list, userSelected ? t : automatic, { model, effort })
  if (!choice.model) throw new Error('No models are enabled for this connection. Enable one in Settings > Chat & agents > Models.')
  return choice
}

import type { Project, Settings } from './types'
import type { ProviderModelGroup, ProviderModelRow } from './providerModelSettings'
import { accountModelToggles, allowedModelEffort, availableModels, modelAllowed, modelMode, togglesOf } from './modelToggles'
import { middleOrchestratorEffort, middleOrchestratorModel } from './orchestratorDefaults'
import { DEFAULT_CHAT_MODEL } from './modelCatalog'

// Only call on settings read from disk, before fresh-install defaults are merged.
// Older releases stored an effort but omitted the implicit Claude model. Keep
// that real saved choice identifiable while moving to account-owned defaults.
export function migrateSavedOrchestratorDefaults(s: Settings | undefined): void {
  if (!s || s.accountOrchestrators || s.orchestratorModel || s.defaultOrchestrator) return
  if (['low', 'medium', 'high', 'xhigh', 'max'].includes(s.orchestratorEffort)) {
    s.accountOrchestrators = { [orchestratorKey('claude', 'default')]: { model: DEFAULT_CHAT_MODEL, effort: s.orchestratorEffort, userSelected: false } }
  }
}

export type OrchestratorEngine = 'claude' | 'openai' | 'custom'
export const MODEL_DISCOVERY_UNAVAILABLE = 'This account’s model discovery has not completed successfully. Refresh its models in Settings; the saved choice is preserved.'
export interface OrchestratorRoute {
  engine: 'claude' | 'codex' | 'own'
  account: string
  model: string
  effort?: string
  userSelected: boolean
  note?: string
}
export const orchestratorKey = (engine: OrchestratorEngine, account: string): string => JSON.stringify([engine, account])
export function activeOrchestratorAccount(p?: Project): { engine: OrchestratorEngine; account: string } {
  return p?.chatAccount ? { engine: 'openai', account: p.chatAccount }
    : p?.chatProvider ? { engine: 'custom', account: p.chatProvider }
      : { engine: 'claude', account: p?.accountId || 'default' }
}
// A project whose chatProvider is the Evani Cloud account itself, with no Cloud model
// chosen anywhere. Only an inherited new-project default ever produced this: "Run this
// project on" shows its Claude account (no Cloud model is marked as the chat), and Cloud
// has no account-wide model to start, so the project really runs on that Claude account.
// A Cloud model chosen in the menu always saves chatProviderModel (or is a per-model id).
export function bareCloudChatProvider(p: Pick<Project, 'chatProvider' | 'chatProviderModel' | 'chatAccount' | 'chatOrchestrators'>, providers: readonly { id: string; managedCloud?: boolean | true; aliasModels?: Record<string, string> }[]): boolean {
  const id = p.chatProvider
  if (!id || p.chatAccount || p.chatProviderModel) return false
  const cloud = providers.find(v => v.managedCloud && v.id === id)
  if (!cloud || cloud.aliasModels?.[id]) return false
  return !p.chatOrchestrators?.[orchestratorKey('custom', id)]?.model
}
// Puts such a project back on its Claude account (its saved Claude orchestrator choice is
// untouched). Any earlier conversation was a Cloud session, so Claude starts a fresh one.
export function releaseBareCloudChat(p: Project, providers: Parameters<typeof bareCloudChatProvider>[1], newSessionId: () => string): boolean {
  if (!bareCloudChatProvider(p, providers)) return false
  delete p.chatProvider
  delete p.chatProviderModel
  p.chatModelUserSelected = false
  if (p.sessionId) p.sessionId = newSessionId()
  return true
}
const exactModel = (g: ProviderModelGroup, model?: string) => g.models.find(m => m.id === model)
  ?? (g.engine === 'claude' && ['opus', 'sonnet', 'haiku'].includes(model || '') ? g.models.find(m => m.id.includes(model!)) : undefined)

// No registry is needed to bind old chat choices to the account that owned them.
// The empty map also marks migration complete, so later account switches cannot rebind old fields.
export function migrateChatOrchestrator(p: Project): void {
  if (p.chatOrchestrators && typeof p.chatOrchestrators === 'object' && !Array.isArray(p.chatOrchestrators)) return
  const { engine, account } = activeOrchestratorAccount(p)
  const model = engine === 'openai' ? p.chatCodexModel : engine === 'custom' ? p.chatProviderModel : p.chatModel
  p.chatOrchestrators = typeof model === 'string' && model ? { [orchestratorKey(engine, account)]: { model, userSelected: p.chatModelUserSelected === true } } : {}
}

export function rememberChatOrchestrator(p: Project, model: string): void {
  migrateChatOrchestrator(p)
  const { engine, account } = activeOrchestratorAccount(p)
  const key = orchestratorKey(engine, account)
  p.chatOrchestrators![key] = { ...p.chatOrchestrators![key], model, userSelected: true }
  p.chatModelUserSelected = true
}

// A chat effort choice never grants permission for a Manual model.
export function rememberChatEffort(p: Project, route: OrchestratorRoute, effort: string): void {
  migrateChatOrchestrator(p)
  p.chatOrchestrators![orchestratorKey(activeOrchestratorAccount(p).engine, route.account)] = { model: route.model, userSelected: route.userSelected, effort }
}

// Migrate a legacy global choice only to its identifiable owner. Never spread it
// over every account or infer a connection from an independent PE override.
export function migrateAccountOrchestrators(s: Settings, groups: readonly ProviderModelGroup[]): void {
  if (!s.accountOrchestrators || typeof s.accountOrchestrators !== 'object' || Array.isArray(s.accountOrchestrators)) s.accountOrchestrators = {}
  const legacy = s.defaultOrchestrator
  const matches = legacy ? groups.filter(g => g.id === legacy.providerId && exactModel(g, legacy.model)) : []
  if (matches.length === 1) {
    const g = matches[0], key = orchestratorKey(g.engine || 'claude', g.id)
    s.accountOrchestrators[key] ??= { model: exactModel(g, legacy!.model)!.id, effort: s.orchestratorEffort, userSelected: legacy!.userSelected === true }
  }
  const key = orchestratorKey('claude', 'default')
  const g = groups.find(g => g.engine === 'claude' && g.id === 'default')
  if (!s.accountOrchestrators[key] && g && s.orchestratorModel && exactModel(g, s.orchestratorModel)) {
    s.accountOrchestrators[key] = { model: exactModel(g, s.orchestratorModel)!.id, effort: s.orchestratorEffort, userSelected: true }
  }
}

export function accountOrchestratorDefault(s: Settings, g: ProviderModelGroup, groups: readonly ProviderModelGroup[] = [g]): { model: string; effort?: string; userSelected?: boolean } | undefined {
  if (g.managedCloud) return undefined
  if (isClaude(g)) return claudeBundleDefault(s, g, groups)
  const copy = { ...s, accountOrchestrators: { ...s.accountOrchestrators } }
  migrateAccountOrchestrators(copy, groups)
  return copy.accountOrchestrators?.[orchestratorKey(g.engine || 'claude', g.id)]
}

// Persist a first eligible choice once the connection's catalog is available.
// Refreshes never replace saved intent, including temporarily missing/Off models.
export function initializeAccountOrchestrators(s: Settings, groups: readonly ProviderModelGroup[]): void {
  // The Claude bundle's one choice, carried over once from the accounts' old choices.
  if (!validBundle(s.claudeOrchestrator) && groups.some(isClaude)) s.claudeOrchestrator = carriedClaudeOrchestrator(s, groups)
  migrateAccountOrchestrators(s, groups)
  for (const group of groups) {
    if (group.managedCloud || isClaude(group)) continue
    const key = orchestratorKey(group.engine || 'claude', group.id)
    if (s.accountOrchestrators![key]) continue
    const model = middleOrchestratorModel(group, s)
    if (!model) continue
    const effort = middleOrchestratorEffort(model, accountModelToggles(togglesOf(s), group.modelModes, group.disabledModelEfforts))
    s.accountOrchestrators![key] = { model: model.id, ...(effort ? { effort } : {}), userSelected: false }
  }
}

export function selectAccountOrchestrator(s: Settings, groups: readonly ProviderModelGroup[], engine: OrchestratorEngine, account: string, model: string, effort?: string | null): NonNullable<Settings['accountOrchestrators']> {
  if (engine === 'claude') throw new Error('Claude accounts share one starting model: use selectClaudeOrchestrator.')
  const g = groups.find(g => g.engine === engine && g.id === account && g.eligible !== false)
  if (!g || !availableModels(g.models, accountModelToggles(togglesOf(s), g.modelModes, g.disabledModelEfforts)).some(m => m.id === model)) throw new Error('Choose an available Auto or Manual orchestrator on this account in Settings > Chat & agents > Models.')
  const copy = { ...s, accountOrchestrators: { ...s.accountOrchestrators } }
  migrateAccountOrchestrators(copy, groups)
  const row = g.models.find(m => m.id === model)!, t = accountModelToggles(togglesOf(s), g.modelModes, g.disabledModelEfforts)
  // Rust/remote JSON IPC represents omitted positional arguments as null.
  // Absence means choose a supported default; explicit invalid/disabled efforts still fail.
  if (effort != null && (!row.efforts.includes(effort) || !availableModels([row], t)[0]?.efforts.includes(effort))) throw new Error('Choose an enabled effort supported by this model.')
  const previous = copy.accountOrchestrators?.[orchestratorKey(engine, account)]
  const wanted = effort ?? (previous?.model === model ? previous.effort ?? s.orchestratorEffort : undefined)
  const selectedEffort = wanted && availableModels([row], t)[0]?.efforts.includes(wanted) ? wanted : middleOrchestratorEffort(row, t)
  return { ...copy.accountOrchestrators, [orchestratorKey(engine, account)]: { model, ...(selectedEffort ? { effort: selectedEffort } : {}), userSelected: true } }
}

// The model a chat moves to when its own was switched off (the owner, 2026-11-15; REPO-24): the account's
// starting model if it is on, else the usual middle model of those on. Never one that is off; undefined only when nothing usable is on.
export function offModelFallback(s: Settings, g: ProviderModelGroup, saved: { model: string; userSelected?: boolean } | undefined, t = accountModelToggles(togglesOf(s), g.modelModes, g.disabledModelEfforts)): { row: ProviderModelRow; userSelected: boolean } | undefined {
  const start = exactModel(g, saved?.model)
  if (start && modelMode(start.id, t) !== 'off' && modelAllowed(start.id, saved?.userSelected === true, t) && availableModels([start], t).length) return { row: start, userSelected: saved?.userSelected === true }
  const middle = middleOrchestratorModel(g, s)
  return middle ? { row: middle, userSelected: false } : undefined
}
export const offModelNote = (off: string, now: string): string => `${off} is switched off in Settings, so this chat moved to ${now} and carries on.`

// Shared by startup, the composer and every prompt-engineer invocation. Live values
// come only from the chat controller, never from a helper/agent's request options.
export function resolveOrchestrator(s: Settings, p: Project | undefined, groups: readonly ProviderModelGroup[], live?: { model?: string; userModel?: string; effort?: string }): OrchestratorRoute {
  const { engine, account } = activeOrchestratorAccount(p)
  const g = groups.find(g => (g.engine || 'claude') === engine && (g.id === account || g.aliases?.includes(account)))
  if (g?.eligible === false && g.inactiveModels) throw new Error('Evani Cloud has no active verified language model. Open Models to activate one, then choose it in this chat.')
  if (!g || g.eligible === false) throw new Error('This chat’s account is unavailable. Check it or choose an account in Settings > Accounts.')
  const t = accountModelToggles(togglesOf(s), g.modelModes, g.disabledModelEfforts), key = orchestratorKey(engine, account)
  const old = p ? { ...p } : undefined
  if (old) migrateChatOrchestrator(old)
  const chat = old?.chatOrchestrators?.[key]
  const saved = accountOrchestratorDefault(s, g, groups)
  const legacyCloud = g.aliasModels?.[account] ? { model: g.aliasModels[account], userSelected: true } : undefined
  // A pending user switch is the next orchestrator choice even before its old turn ends.
  const pick = live?.userModel ? { model: live.userModel, userSelected: true }
    : (chat?.userSelected === true ? chat : undefined) ?? legacyCloud ?? (g.managedCloud ? chat : undefined) ?? saved
      ?? (live?.model ? { model: live.model, userSelected: false } : undefined) ?? chat
  if (pick?.model && g.inactiveModels?.includes(pick.model)) throw new Error(`${pick.model} is inactive or unavailable on Evani Cloud. Open Models to activate it, or choose another active model in this chat.`)
  let row = exactModel(g, pick?.model)
  let userSelected = pick?.userSelected === true
  let note: string | undefined
  // A chat whose model was switched off moves by itself to one that is on (REPO-24): the account's
  // starting model when that one is on, else the usual middle model of those on. Its saved choice stays.
  // Evani Cloud models are paid per use: a chat there never moves to another paid model by itself (it asks, below).
  const fallback = row && modelMode(row.id, t) === 'off' && !g.managedCloud ? offModelFallback(s, g, saved, t) : undefined
  if (row && fallback) {
    const off = row
    row = fallback.row
    userSelected = fallback.userSelected
    note = offModelNote(off.name || off.id, row.name || row.id)
  }
  if (row && !modelAllowed(row.id, userSelected, t)) throw new Error(`${row.id} is ${modelMode(row.id, t)} in Settings > Chat & agents > Models. Choose an available orchestrator in this chat or that account's model panel.`)
  const wantedEffort = live?.effort ?? chat?.effort ?? saved?.effort ?? (pick ? s.orchestratorEffort : undefined)
  if (row?.efforts.length && !allowedModelEffort(row, wantedEffort, t)) throw new Error('No effort level is enabled for this orchestrator. Enable one in Settings > Chat & agents > Models.')
  if (!row) {
    if (g.modelsStatus === 'error' || g.modelsStatus === 'unknown') throw new Error(MODEL_DISCOVERY_UNAVAILABLE)
    if (g.managedCloud) throw new Error('Choose an enabled Evani Cloud language model in “Run this project on”. Cloud has no account-wide starting model.')
    row = middleOrchestratorModel(g, s)
    userSelected = false
    if (pick?.model) note = `${pick.model} is no longer offered by this account. Using ${row?.name || 'no model'}; choose an orchestrator in Settings > Chat & agents > Models.`
  }
  if (!row) throw new Error('No automatic orchestrator is available on this account. Choose an Auto or Manual model in Settings > Chat & agents > Models.')
  return { engine: engine === 'openai' ? 'codex' : engine === 'custom' ? 'own' : 'claude', account, model: row.id, effort: wantedEffort ? allowedModelEffort(row, wantedEffort, t) : middleOrchestratorEffort(row, t), userSelected, ...(note ? { note } : {}) }
}

// ---- One starting model for the whole Claude bundle ----
// The owner (2026-11-10): "They are all Claude accounts, so I should only have to do that once. It should
// be bundled." Every Claude account reads Settings.claudeOrchestrator: a model, or none for "Default"
// (middleOrchestratorModel, worked out again from the models that are on, so it never lands on one that is
// off). The model switches themselves were already one list for every account (modelToggles.ts). The old
// per-account entries in accountOrchestrators stay on disk, unchanged, so an older version still starts.
const isClaude = (g: ProviderModelGroup) => (g.engine || 'claude') === 'claude' && !g.managedCloud
type BundleChoice = NonNullable<Settings['claudeOrchestrator']>
const validBundle = (v: unknown): v is BundleChoice => !!v && typeof v === 'object' && !Array.isArray(v)
const text = (v: unknown): string | undefined => typeof v === 'string' && v.trim() ? v : undefined

// The carry-over from the accounts' old choices: kept when every account that had one agrees on the
// model (and the effort, when they agree on that too), otherwise Default. A choice Evani.App made by
// itself (userSelected false) counts as Default. Accounts no longer here are left out.
export function carriedClaudeOrchestrator(s: Settings, groups: readonly ProviderModelGroup[]): BundleChoice {
  const copy = { ...s, accountOrchestrators: { ...s.accountOrchestrators } }
  migrateAccountOrchestrators(copy, groups)
  const ids = new Set(groups.filter(isClaude).map(g => g.id))
  const picks = Object.entries(copy.accountOrchestrators ?? {}).flatMap(([key, v]) => {
    try {
      const [engine, account] = JSON.parse(key) as [string, string]
      return engine === 'claude' && (!ids.size || ids.has(account)) && v && typeof v === 'object' ? [v] : []
    } catch { return [] }
  })
  const chosen = picks.map(p => p.userSelected === true && text(p.model) ? { model: p.model, effort: text(p.effort) } : { model: undefined, effort: undefined })
  const first = chosen[0]
  if (!first?.model || chosen.some(c => c.model !== first.model)) return {}
  return first.effort && chosen.every(c => c.effort === first.effort) ? { model: first.model, effort: first.effort } : { model: first.model }
}

// The bundle's choice as saved, or (never chosen yet) the carry-over.
export function claudeBundleOrchestrator(s: Settings, groups: readonly ProviderModelGroup[]): BundleChoice {
  const saved = s.claudeOrchestrator
  if (!validBundle(saved)) return carriedClaudeOrchestrator(s, groups)
  const model = text(saved.model), effort = text(saved.effort)
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
}

// What "Default" is on this account now: the usual middle model of those that are on.
export function claudeDefaultModel(s: Settings, g: ProviderModelGroup): ProviderModelRow | undefined {
  return middleOrchestratorModel(g, s)
}

function claudeBundleDefault(s: Settings, g: ProviderModelGroup, groups: readonly ProviderModelGroup[]): { model: string; effort?: string; userSelected?: boolean } | undefined {
  const b = claudeBundleOrchestrator(s, groups)
  if (b.model) return { model: b.model, ...(b.effort ? { effort: b.effort } : {}), userSelected: true }
  const row = claudeDefaultModel(s, g)
  if (!row) return undefined
  const t = accountModelToggles(togglesOf(s), g.modelModes, g.disabledModelEfforts)
  const effort = (b.effort ? allowedModelEffort(row, b.effort, t) : undefined) ?? middleOrchestratorEffort(row, t)
  return { model: row.id, ...(effort ? { effort } : {}), userSelected: false }
}

// Settings' one choice for every Claude account: a model that is on (Auto or Manual) on every signed-in
// Claude account, or '' for Default; an effort that model takes and is on, or ''/null for its default.
// Returns the new Settings.claudeOrchestrator.
export function selectClaudeOrchestrator(s: Settings, groups: readonly ProviderModelGroup[], model: string, effort?: string | null): BundleChoice {
  const claude = groups.filter(g => isClaude(g) && g.eligible !== false)
  if (!claude.length) throw new Error('Sign in to a Claude account first, in Settings › Accounts.')
  const policy = (g: ProviderModelGroup) => accountModelToggles(togglesOf(s), g.modelModes, g.disabledModelEfforts)
  const g = claude[0]
  const wantedEffort = text(effort ?? undefined)
  if (!text(model)) {
    const row = claudeDefaultModel(s, g)
    if (wantedEffort && !(row && availableModels([row], policy(g))[0]?.efforts.includes(wantedEffort))) throw new Error('Choose an enabled effort supported by this model.')
    return wantedEffort ? { effort: wantedEffort } : {}
  }
  if (!claude.every(c => availableModels(c.models, policy(c)).some(m => m.id === model))) throw new Error('Choose an available model: one switched on (Auto or Manual) in Settings › AI & replies › Models.')
  const row = g.models.find(m => m.id === model)!
  const on = availableModels([row], policy(g))[0]?.efforts ?? []
  if (wantedEffort && !on.includes(wantedEffort)) throw new Error('Choose an enabled effort supported by this model.')
  // No effort given (a model change): keep the earlier effort when this model takes it.
  const previous = claudeBundleOrchestrator(s, groups)
  const kept = effort == null && previous.effort && on.includes(previous.effort) ? previous.effort : undefined
  const chosen = wantedEffort ?? kept
  return { model, ...(chosen ? { effort: chosen } : {}) }
}

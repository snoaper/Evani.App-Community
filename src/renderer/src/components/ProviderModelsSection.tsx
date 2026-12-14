import { useEffect, useState } from 'react'
import { api, errorText } from '../util'
import { setModelToggle, syncModelToggles, useModelToggles } from '../modelCatalogStore'
import { accountModelToggles, availableModels, modelEffortOn, modelMode, type ModelMode, type ModelToggles } from '../../../shared/modelToggles'
import { EFFORT_LABEL } from '../../../shared/modelCatalog'
import type { ProviderModelGroup } from '../../../shared/providerModelSettings'
import type { AppState, ChatEffort, Settings } from '../../../shared/types'
import AccountOrchestratorSelect from './AccountOrchestratorSelect'

export function ProviderModelsGroup({ group, groups = [group], bundle, settings, onChange, toggles, flip, refresh, setMode }: {
  group: ProviderModelGroup; toggles: ModelToggles
  // The Claude accounts this one block stands for (their choices are shared: src/shared/accountOrchestrator.ts).
  bundle?: ProviderModelGroup[]
  groups?: ProviderModelGroup[]; settings: Settings; onChange?: (state: AppState) => void
  flip: (kind: 'model' | 'modelEffort', key: string, on: boolean) => Promise<void>
  // Resolves to what the refresh found, in plain words (OpenAI), or nothing.
  refresh: () => Promise<string | void>
  setMode: (id: string, mode: ModelMode) => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const names = bundle?.map((g) => g.account).join(', ')
  return <section className="provider-model-group" data-test={bundle ? 'models-provider-claude-bundle' : `models-provider-${group.id}`} aria-label={bundle ? `${group.name}: all your Claude accounts` : `${group.name}: ${group.account}`}>
    <div className="provider-model-heading">
      <div className="provider-model-title">{bundle
        ? <><strong>{group.name}</strong><span className="muted small"> · {bundle.length === 1 ? 'your Claude account' : `all ${bundle.length} of your Claude accounts`}</span>
          <div className="muted small provider-model-accounts" title={names} data-test="models-bundle-accounts">{names}</div>
          <div className="provider-model-bundle-note small" data-test="models-bundle-note">These choices apply to all your Claude accounts, including any you add later.</div></>
        : <><strong>{group.name}</strong><span className="muted small"> · {group.account}</span></>}
        <div className="muted small">{availableModels(group.models, toggles).length} of {group.models.length} models on</div>
      </div>
      <button type="button" disabled={busy} data-test="models-refresh" onClick={async () => {
        setBusy(true); setStatus('')
        try { setStatus((await refresh()) || 'Model list refreshed.') } catch (e) { setStatus(errorText(e)) } finally { setBusy(false) }
      }}>{busy ? 'Refreshing…' : 'Refresh models'}</button>
    </div>
    {!group.managedCloud && <AccountOrchestratorSelect key={JSON.stringify([group.engine, group.id])} group={group} groups={groups} settings={settings} onChange={onChange} />}
    {status && <div className="muted small" role="status" data-test="models-refresh-status">{status}</div>}
    {!status && group.modelsNote && <div className="muted small" role="status" data-test="models-codex-outdated">{group.modelsNote}</div>}
    {group.modelsStatus === 'error' && <div className="muted small" role="status">Model discovery failed. Showing the last successful list; saved choices are preserved. Refresh models to retry.</div>}
    {!group.models.length && <p className="muted small">No model list available yet. Refresh models to read this connection’s list.</p>}
    <div className="models-toggles"><ul className="models-list">
      {group.models.map((m) => {
        const on = modelMode(m.id, toggles) !== 'off'
        const id = `provider-model-${group.engine}-${group.id}-${m.id}`
        return <li key={m.id} className={on ? '' : 'off'} data-test={`model-row-${m.id}`}>
          <span className="models-name" id={id}>{m.name}</span>
          <span className="model-mode-buttons" role="group" aria-label={`${m.name} mode`}>
            {(['off', 'auto', 'manual'] as const).map((mode) => <button type="button" key={mode} aria-pressed={modelMode(m.id, toggles) === mode} onClick={() => void setMode(m.id, mode)}>{mode[0].toUpperCase() + mode.slice(1)}</button>)}
          </span>
          <span className="effort-chips" aria-label={`${m.name} effort levels`}>
            {m.efforts.length ? m.efforts.map((e) => {
              const enabled = modelEffortOn(toggles, m.id, e)
              const last = enabled && m.efforts.filter((x) => modelEffortOn(toggles, m.id, x)).length === 1
              return <button key={e} type="button" role="switch" aria-checked={enabled} disabled={last}
                className={`effort-chip ${enabled ? 'on' : 'off'}`} title={last ? 'At least one effort level stays on' : `${e} effort for ${m.name}`}
                onClick={() => void flip('modelEffort', JSON.stringify([m.id, e]), !enabled)}>{EFFORT_LABEL[e as ChatEffort] || e}</button>
            }) : <span className="models-efforts">no effort setting</span>}
          </span>
          {!on && <span className="models-off-note">Off · cannot be used</span>}
        </li>
      })}
    </ul></div>
  </section>
}

export default function ProviderModelsSection({ settings, onChange }: { settings: Settings; onChange?: (state: AppState) => void }) {
  const toggles = useModelToggles()
  const [groups, setGroups] = useState<ProviderModelGroup[]>([])
  const [defaults, setDefaults] = useState(pickDefaults(settings))
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    let live = true
    const load = () => { void (async () => {
      try {
        const g = await api.getProviderModelGroups()
        // Discovery may initialize a new account's defaults. Read that persisted
        // result, so later catalog refreshes show the same choice routing uses.
        const state = await api.getState()
        if (live) { setGroups(g); setDefaults(pickDefaults(state.settings)); setError('') }
      } catch (e) { if (live) setError(errorText(e)) }
    })() }
    load()
    const remove = [api.onProviderAccounts?.(load), api.onAccounts?.(load), api.onModelProviders?.(load), api.onModelCatalog?.(load)]
    return () => { live = false; remove.forEach((off) => off?.()) }
  }, [settings])
  const changed = (state: AppState) => { setDefaults(pickDefaults(state.settings)); onChange?.(state) }
  const flip = async (kind: 'model' | 'modelEffort', key: string, on: boolean) => {
    try {
      const state = await setModelToggle(kind, key, on)
      onChange?.(state)
      setGroups(await api.getProviderModelGroups())
      setError('')
    } catch (e) { setError(`Couldn’t save: ${errorText(e)}`) }
  }
  const saveCloud = async (action: () => Promise<unknown>) => {
    if (saving) return
    setSaving(true)
    try { await action(); setGroups(await api.getProviderModelGroups()); setError('') }
    catch (e) { setError(`Couldn’t save: ${errorText(e)}`) }
    finally { setSaving(false) }
  }
  const save = async (action: () => Promise<AppState>) => {
    if (saving) return
    setSaving(true)
    try { const state = await action(); syncModelToggles(state.settings); onChange?.(state); setError('') }
    catch (e) { setError(`Couldn’t save: ${errorText(e)}`) }
    finally { setSaving(false) }
  }
  return <div data-test="models-toggles">
    <p className="muted small">Off: never used. Auto: you or the orchestrator can pick it. Manual: only when you pick it yourself. Choose your Cloud model in “Run this project on”. Changes save straight away.</p>
    <fieldset disabled={saving} className="model-settings-controls">
    {shownGroups(groups).map(({ group: g, bundle }) => <ProviderModelsGroup key={bundle ? 'claude-bundle' : JSON.stringify([g.engine, g.id])} group={g} bundle={bundle} groups={groups} settings={{ ...settings, ...defaults }} onChange={changed} toggles={accountModelToggles(toggles, g.modelModes, g.disabledModelEfforts)} flip={g.modelModes ? (kind, key, on) => saveCloud(() => { const [id, effort] = JSON.parse(key); return api.evaniCloudSetEffort(id, effort, on) }) : flip} setMode={(id, mode) => g.modelModes ? saveCloud(() => api.evaniCloudSetMode(id, mode)) : save(() => api.setModelMode(id, mode))} refresh={async () => {
      const refreshed = await api.refreshProviderModelGroup(g.id, g.engine)
      const state = await api.getState()
      // Models a refresh found for the first time start Off: every picker and the starting-model box see that at once.
      syncModelToggles(state.settings)
      setGroups(refreshed); changed(state)
      return refreshed.find((r) => r.id === g.id && r.engine === g.engine)?.refreshNote
    }} />)}
    </fieldset>
    {error && <div className="error-line" role="alert">{error}</div>}
  </div>
}

// What the section keeps of the saved settings between reloads: the starting-model choices.
function pickDefaults(s: Settings): Pick<Settings, 'accountOrchestrators' | 'claudeOrchestrator'> {
  return { accountOrchestrators: s.accountOrchestrators, claudeOrchestrator: s.claudeOrchestrator }
}

// One block for all the Claude accounts (they share one model list and one starting model; the
// first signed-in one stands for them), then each OpenAI account and model connection of its own.
export function shownGroups(groups: readonly ProviderModelGroup[]): { group: ProviderModelGroup; bundle?: ProviderModelGroup[] }[] {
  const claude = groups.filter((g) => (g.engine || 'claude') === 'claude' && !g.managedCloud)
  const lead = claude.find((g) => g.eligible !== false) ?? claude[0]
  return [
    ...(lead ? [{ group: lead, bundle: claude }] : []),
    ...groups.filter((g) => !claude.includes(g)).map((group) => ({ group }))
  ]
}

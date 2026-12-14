// Settings › Tabs › Optional and Default (src/shared/tabCatalog.ts has the model). Default: the
// built-in tabs, always there (a read-only list; hide one below). Optional: tabs made by Evani that
// you add yourself. Install puts one on the tab bar in every project (src/main/tabCatalog.ts asks
// the Evani server's catalog first; its code comes with the app, so it updates with the app).
// Uninstall takes it off again and keeps its saved sign-in and data, unless you also confirm
// deleting them in the uninstall step.

import { useState } from 'react'
import type { AppState, Settings } from '../../../shared/types'
import { DEFAULT_TABS, LABS_CATALOG_TABS, OPTIONAL_TABS, isTabInstalled } from '../../../shared/tabCatalog'
import { labsOn, withLabsTab } from '../../../shared/collab'
import { api, errorText } from '../util'
import { SettingGroup, SettingRow } from './SettingRow'

interface Props {
  settings: Settings
  onChange: (state: AppState) => void
}

// What uninstalling can delete, per optional tab (only after the confirm in the uninstall step). A tab
// with no entry (Live Stream: its YouTube sign-in and stream settings) offers no delete: they always stay.
const SAVED_DATA: Record<string, string> = {
  x: 'the saved X sign-in, page and post records in every project'
}

export default function TabCatalogSettings({ settings, onChange }: Props) {
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  // The uninstall step for one tab: 'ask' (keep or delete), then 'delete' (confirm deleting).
  const [uninstalling, setUninstalling] = useState<{ id: string; step: 'ask' | 'delete' } | null>(null)

  const run = async (key: string, fn: () => Promise<AppState>, done: string) => {
    setBusy(key)
    setError('')
    setNotice('')
    try {
      onChange(await fn())
      setUninstalling(null)
      setNotice(done)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy('')
    }
  }

  return (
    <>
      <div data-setting="tabCatalogOptional" data-test="tab-catalog-optional">
        <SettingGroup title="Optional" hint="Tabs made by Evani that you add when you want them. Installed tabs are in every project and update with Evani.App.">
          {OPTIONAL_TABS.map((t) => {
            const installed = isTabInstalled(settings, t.id)
            const id = `tabCatalog-${t.id}`
            const asking = uninstalling?.id === t.id ? uninstalling.step : null
            const data = SAVED_DATA[t.id] ?? 'its saved data'
            return (
              <SettingRow
                key={t.id}
                id={id}
                label={t.name}
                description={
                  <>
                    {t.description}
                    {asking === 'ask' && <span className="small"> Uninstall takes it off the tab bar in every project. Its saved sign-in and data are kept, so installing it again brings it back as it was.</span>}
                    {asking === 'delete' && (
                      <span className="error-line small" role="alert">
                        {' '}
                        Uninstall and delete {data}? This can’t be undone.
                      </span>
                    )}
                  </>
                }
                applies={null}
                labelFor={false}
              >
                {!installed ? (
                  <button type="button" className="primary" data-test={`tab-install-${t.id}`} disabled={!!busy} onClick={() => void run(id, () => api.installOptionalTab(t.id), `Installed ${t.name}. It’s on the tab bar in every project.`)}>
                    {busy === id ? 'Installing…' : 'Install'}
                  </button>
                ) : asking === 'ask' ? (
                  <>
                    <button type="button" className="primary" data-test={`tab-uninstall-keep-${t.id}`} disabled={!!busy} onClick={() => void run(id, () => api.uninstallOptionalTab(t.id, false), `Uninstalled ${t.name}. Its saved data is kept.`)}>
                      {busy === id ? 'Uninstalling…' : 'Uninstall, keep data'}
                    </button>
                    {SAVED_DATA[t.id] && (
                      <button type="button" data-test={`tab-uninstall-delete-${t.id}`} disabled={!!busy} onClick={() => setUninstalling({ id: t.id, step: 'delete' })}>
                        Also delete data…
                      </button>
                    )}
                    <button type="button" disabled={!!busy} onClick={() => setUninstalling(null)}>
                      Cancel
                    </button>
                  </>
                ) : asking === 'delete' ? (
                  <>
                    <button type="button" className="danger" data-test={`tab-uninstall-delete-confirm-${t.id}`} disabled={!!busy} onClick={() => void run(id, () => api.uninstallOptionalTab(t.id, true), `Uninstalled ${t.name} and deleted its saved data.`)}>
                      {busy === id ? 'Deleting…' : 'Yes, uninstall and delete'}
                    </button>
                    <button type="button" disabled={!!busy} onClick={() => setUninstalling({ id: t.id, step: 'ask' })}>
                      Back
                    </button>
                  </>
                ) : (
                  <>
                    <span className="muted small">Installed</span>
                    <button type="button" data-test={`tab-uninstall-${t.id}`} disabled={!!busy} onClick={() => setUninstalling({ id: t.id, step: 'ask' })}>
                      Uninstall
                    </button>
                  </>
                )}
              </SettingRow>
            )
          })}
        </SettingGroup>
      </div>

      <div data-setting="tabCatalogLabs" data-test="tab-catalog-labs">
        <SettingGroup title="Labs" hint="Early features made by Evani, still being tested. Off until you switch one on; switching it off again takes it off the tab bar and stops it, and keeps its data.">
          {LABS_CATALOG_TABS.map((t) => {
            const on = labsOn(settings, t.id)
            const id = `tabLabs-${t.id}`
            return (
              <SettingRow key={t.id} id={id} label={t.name} description={t.description} applies={null} labelFor={false}>
                {on && <span className="muted small">On</span>}
                <button
                  type="button"
                  className={on ? undefined : 'primary'}
                  data-test={`tab-labs-${t.id}`}
                  disabled={!!busy}
                  onClick={() => void run(id, () => api.setSettings({ labsTabs: withLabsTab(settings.labsTabs, t.id, !on) }), on ? `Switched ${t.name} off. Its data is kept.` : `Switched ${t.name} on. It’s on the tab bar in every project.`)}
                >
                  {on ? 'Switch off' : 'Switch on'}
                </button>
              </SettingRow>
            )
          })}
        </SettingGroup>
      </div>

      <SettingGroup title="Default" settingId="tabCatalogDefault" hint="Built into Evani.App and in every project. To hide one, use the switches below.">
        {DEFAULT_TABS.map((t) => (
          <SettingRow key={t.id} id={`tabCatalog-${t.id}`} label={t.name} description={t.description} applies={null} labelFor={false}>
            <span className="muted small">Built in</span>
          </SettingRow>
        ))}
      </SettingGroup>

      {notice && (
        <p className="muted small" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="error-line" role="alert">
          {error}
        </p>
      )}
    </>
  )
}

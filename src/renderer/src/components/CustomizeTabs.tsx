// "Customize tabs…" from a project's right-click menu: a small popup with a
// switch per tab, for this project only (src/shared/projectTabs.ts). It shows
// what the project really shows (the default list from Settings › Tabs plus the
// project's own choices), and a switch saves the least the project needs of its
// own. Off only hides the tab: nothing in it is deleted or changed, and on brings
// it back as it was. Threads is always shown. A hidden tab's tools are closed to
// the project's agents until it's shown again (src/shared/tabTools.ts).

import { useEffect, useState } from 'react'
import type { AppState, Project, Settings } from '../../../shared/types'
import { canHideTab, effectiveHiddenTabs, isTabShown, tabRegistry } from '../../../shared/projectTabs'
import { installedOnly } from '../../../shared/tabCatalog'
import { api, errorText } from '../util'
import { useCustomTabEntries } from '../customTabsStore'
import '../settings.css'
import '../customizeTabs.css'

interface Props {
  project: Project
  defaultHiddenTabs?: string[] // Settings › Tabs' default list
  installedTabs?: Settings['installedTabs'] // optional tabs not installed aren't listed (Settings › Tabs › Optional)
  labsTabs?: Settings['labsTabs'] // Labs tabs switched off aren't listed (Settings › Tabs › Labs)
  onChange: (state: AppState) => void
  onClose: () => void
}

export default function CustomizeTabs({ project, defaultHiddenTabs, installedTabs, labsTabs, onChange, onClose }: Props) {
  const hidden = effectiveHiddenTabs(project, defaultHiddenTabs)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  // Custom tabs (made by you or your AI) join the list after the built-in ones.
  const customEntries = useCustomTabEntries()
  const tabs = installedOnly(tabRegistry(customEntries), { installedTabs, labsTabs })

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const flip = async (id: string, shown: boolean) => {
    setBusy(id)
    setError('')
    try {
      onChange(await api.setProjectTabShown(project.id, id, shown))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal customize-tabs" data-test="customize-tabs" role="dialog" aria-label={`Customize tabs for ${project.name}`} onMouseDown={(e) => e.stopPropagation()}>
        <h2>Customize tabs</h2>
        <p className="muted small">
          Choose which tabs show in {project.name}. Turning one off only hides it: nothing in it is deleted, and turning it back on brings it back as it was. Agents in
          this project can’t use a hidden tab unless they ask and you say yes.
        </p>
        <p className="muted small">
          To choose for every project at once, or put this one back to the default, use{' '}
          <button
            type="button"
            className="link"
            data-test="customize-tabs-settings"
            onClick={() => {
              onClose()
              window.dispatchEvent(new CustomEvent('vibedeck:open-settings', { detail: { tab: 'tabs', setting: 'projectTabs' } }))
            }}
          >
            Settings › Tabs
          </button>
          .
        </p>
        <ul className="customize-tabs-list">
          {tabs.map((t) => {
            const locked = !canHideTab(t.id)
            const on = isTabShown(hidden, t.id)
            return (
              <li key={t.id} data-tab={t.id}>
                <label title={locked ? 'Always shown' : on ? `Hide the ${t.label} tab in this project` : `Show the ${t.label} tab in this project`}>
                  <span className="customize-tabs-name">{t.label}</span>
                  {locked && <span className="muted small">Always shown</span>}
                  <input
                    type="checkbox"
                    role="switch"
                    className="set-toggle"
                    checked={on}
                    disabled={locked || busy === t.id}
                    aria-label={`${t.label}: ${on ? 'shown' : 'hidden'}`}
                    onChange={(e) => void flip(t.id, e.target.checked)}
                  />
                </label>
              </li>
            )
          })}
        </ul>
        {error && <div className="error-line">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  )
}

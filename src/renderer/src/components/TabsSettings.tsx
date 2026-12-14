// Settings › Tabs (src/shared/projectTabs.ts has the model): which tabs show in
// every project (the default list), one project's own on / off / "use the
// default" for each tab (with Reset to default), and the custom tabs
// (CustomTabsSettings.tsx: make, change, remove, share, import). Hiding only takes
// a tab off the bar: nothing in it is deleted. Threads is always shown. At the top, the tabs
// catalog: Default (built in) and Optional (install / uninstall; TabCatalogSettings.tsx).

import { useEffect, useState } from 'react'
import type { AppState, Project, Settings } from '../../../shared/types'
import { canHideTab, hiddenTabsFor, isTabShown, projectTabChoice, projectTabOverrides, tabRegistry, type TabChoice } from '../../../shared/projectTabs'
import { useCustomTabEntries } from '../customTabsStore'
import { isCoreTabKey } from '../../../shared/customTabs'
import { api, errorText } from '../util'
import { SettingGroup, SettingRow, Toggle, controlId } from './SettingRow'
import CustomTabsSettings from './CustomTabsSettings'
import TabCatalogSettings from './TabCatalogSettings'
import EmeshSettings from './EmeshSettings'
import { installedOnly } from '../../../shared/tabCatalog'

interface Props {
  settings: Settings
  projects?: Project[]
  project?: { id: string; name: string } // the project on screen
  onChange: (state: AppState) => void
}

export default function TabsSettings({ settings, projects = [], project, onChange }: Props) {
  // Optional tabs only once installed (Settings › Tabs › Optional, TabCatalogSettings.tsx).
  const tabs = installedOnly(tabRegistry(useCustomTabEntries()), settings)
  const defaultHidden = settings.defaultHiddenTabs
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  // The project the "One project" card is about: the open one, else the first.
  const [pickedId, setPickedId] = useState(project?.id ?? projects[0]?.id ?? '')
  useEffect(() => {
    if (!projects.some((p) => p.id === pickedId)) setPickedId(project?.id ?? projects[0]?.id ?? '')
  }, [projects, pickedId, project?.id])
  const picked = projects.find((p) => p.id === pickedId)
  const overrides = projectTabOverrides(picked)

  const run = async (key: string, fn: () => Promise<AppState>) => {
    setBusy(key)
    setError('')
    try {
      onChange(await fn())
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy('')
    }
  }

  return (
    <>
      <TabCatalogSettings settings={settings} onChange={onChange} />

      <SettingGroup
        title="Tabs in every project"
        settingId="tabDefaults"
        hint="Turn a tab off and it leaves every project that hasn’t chosen for itself. Nothing in it is deleted, and turning it back on brings it back as it was."
      >
        {tabs.map((t) => {
          const locked = !canHideTab(t.id)
          const on = isTabShown(defaultHidden, t.id)
          const id = `tabDefault-${t.id}`
          return (
            <SettingRow key={t.id} id={id} label={t.label} description={locked ? 'Always shown.' : t.custom ? (isCoreTabKey(t.id) ? 'Part of Evani.App.' : 'Your custom tab.') : undefined} applies={null}>
              <Toggle
                id={id}
                checked={on}
                disabled={locked || busy === id}
                title={locked ? 'Always shown' : on ? `Hide the ${t.label} tab in every project` : `Show the ${t.label} tab in every project`}
                onChange={(shown) => void run(id, () => api.setDefaultTabShown(t.id, shown))}
              />
            </SettingRow>
          )
        })}
      </SettingGroup>

      <div data-setting="projectTabs" data-test="project-tabs">
        <SettingGroup
          title="One project"
          hint="A project’s own choice beats the list above. Right-click a tab in a project to do the same."
          actions={
            picked && overrides > 0 ? (
              <button type="button" data-test="project-tabs-reset" disabled={busy === 'reset'} onClick={() => void run('reset', () => api.resetProjectTabs(picked.id))}>
                Reset to default
              </button>
            ) : undefined
          }
        >
          {projects.length === 0 ? (
            <p className="muted small">No projects yet.</p>
          ) : (
            <>
              <SettingRow id="projectTabsPick" label="Project" description={overrides ? `${overrides} tab${overrides === 1 ? '' : 's'} set for this project.` : 'Uses the default for every tab.'} applies={null}>
                <select id={controlId('projectTabsPick')} value={pickedId} onChange={(e) => setPickedId(e.target.value)}>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </SettingRow>
              {picked &&
                tabs.map((t) => {
                  const locked = !canHideTab(t.id)
                  const choice = projectTabChoice(picked, t.id)
                  const shownHere = isTabShown(hiddenTabsFor(picked, settings), t.id)
                  const byDefault = isTabShown(defaultHidden, t.id) ? 'shown' : 'hidden'
                  const id = `projectTab-${t.id}`
                  return (
                    <SettingRow
                      key={t.id}
                      id={id}
                      label={t.label}
                      description={locked ? 'Always shown.' : `${shownHere ? 'Shown' : 'Hidden'} in ${picked.name}${choice === 'default' ? ' by default' : ''}.`}
                      applies={null}
                    >
                      <select
                        id={controlId(id)}
                        value={choice}
                        disabled={locked || busy === id}
                        aria-label={`${t.label} in ${picked.name}`}
                        onChange={(e) => void run(id, () => api.setProjectTabChoice(picked.id, t.id, e.target.value as TabChoice))}
                      >
                        <option value="default">Use default ({byDefault})</option>
                        <option value="shown">On</option>
                        {!locked && <option value="hidden">Off</option>}
                      </select>
                    </SettingRow>
                  )
                })}
            </>
          )}
        </SettingGroup>
      </div>

      {error && (
        <p className="error-line" role="alert">
          {error}
        </p>
      )}

      {/* E.Mesh (TOOL-47): only on a PC that can run it (EmeshSettings.tsx draws nothing elsewhere). */}
      <EmeshSettings />

      <CustomTabsSettings projectId={project?.id} projectName={project?.name} tabWorkspaces={settings.tabWorkspaces} onStateChange={onChange} />
    </>
  )
}

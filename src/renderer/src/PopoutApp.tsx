// A pop-out window's page (src/shared/popoutWindows.ts): one project tab, or the project's chat, in a window of
// its own, opened from a tab's right-click "Open in new window". Its project is its own: the top bar's picker
// changes it for this window only (the main window and other pop-outs stay where they are), and the tab then
// shows that project's content. The window holds that one tab and nothing else: no Orchestrator chat beside it
// (owner, 19 Nov 2026: "the windows seems to pop out with Orchestrator window and that is not supposed to be
// there"). Only the chat's own pop-out (its title's right-click) shows the chat, as that window's one tab.
//
// What only one window may do (EVANI AI's actions, custom tabs' background copies, Motion's hidden host, voice,
// restart and update prompts, tours, the account gate) stays with the main window: none of it is mounted here.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AppState, ProjectActivity } from '../../shared/types'
import { api } from './util'
import { initialActivity } from './activityReads'
import { isAssistant, userProjects } from '../../shared/assistant'
import { runsWorking } from '../../shared/chatSendGate'
import { POPOUT_CHAT } from '../../shared/popoutWindows'
import { EVANI_AI_TABS, PROJECT_TABS } from '../../shared/projectTabs'
import { useCustomTabEntries } from './customTabsStore'
import { useChatFlags } from './chatStore'
import { syncModelToggles } from './modelCatalogStore'
import { noteAccountMode } from './accountStore'
import { thisPopout, usePopouts } from './popoutStore'
import type { FileChanges } from './App'
import ChatPanel from './components/ChatPanel'
import ProjectPanel from './components/ProjectPanel'
import ErrorGuard from './components/ErrorGuard'
import './popout.css'

export default function PopoutApp() {
  const me = thisPopout!
  const [state, setState] = useState<AppState | null>(null)
  // This window's own project (never the main window's selected one).
  const [projectId, setProjectId] = useState(me.projectId)
  const [activities, setActivities] = useState<Record<string, ProjectActivity>>({})
  const [changes, setChanges] = useState<FileChanges>({ version: 0, paths: [] })
  // The chat's own pop-out: the chat is this window's tab.
  const isChat = me.tab === POPOUT_CHAT
  const projectRef = useRef(projectId)
  projectRef.current = projectId
  const { running } = useChatFlags()
  // Something in this window asked for a project switch (a link in the chat): main rebound this window only
  // (projects:select from a pop-out), and the list says so.
  const popouts = usePopouts()
  const mine = popouts.find((p) => p.id === me.id)
  useEffect(() => {
    if (mine && mine.projectId !== projectRef.current) setProjectId(mine.projectId)
  }, [mine?.projectId])

  useEffect(() => syncModelToggles(state?.settings), [state?.settings])
  useEffect(() => noteAccountMode(state?.settings), [state?.settings])

  // The saved state (projects, settings), read again when something changes it. Its selected project is the
  // main window's and is never used here.
  useEffect(() => {
    const load = () => void api.getState().then(setState).catch(() => {})
    load()
    const off = api.onStateChanged(load)
    window.addEventListener('vibedeck:reload-state', load)
    const offActivity = api.onActivity((id, a) => setActivities((prev) => ({ ...prev, [id]: a })))
    const offFiles = api.onFilesChanged((id, paths) => {
      if (id === projectRef.current) setChanges((c) => ({ version: c.version + 1, paths }))
    })
    return () => {
      off()
      offActivity()
      offFiles()
      window.removeEventListener('vibedeck:reload-state', load)
    }
  }, [])
  // Anything in this window that asks for a project's state change gets the state back; the project stays ours.
  const onStateChange = useCallback((next: AppState) => setState(next), [])

  const project = state?.projects.find((p) => p.id === projectId) ?? null
  // The project went from the list: main closes this window (popoutWindows.ts closePopoutsFor); until then, say so.
  useEffect(() => {
    if (!project) return
    api.watchFiles(project.id).catch(() => {})
    if (!activities[project.id]) initialActivity(project.id).then((a) =>
      setActivities((prev) => prev[project.id] ? prev : { ...prev, [project.id]: a })).catch(() => {})
  }, [project?.id, project?.path])

  const customEntries = useCustomTabEntries() as { id: string; label: string }[]
  const tabLabel = isChat ? 'Chat' : ([...PROJECT_TABS, ...EVANI_AI_TABS].find((t) => t.id === me.tab)?.label ?? customEntries.find((t) => t.id === me.tab)?.label ?? me.tab)
  useEffect(() => {
    document.title = project ? `${tabLabel} · ${project.name} – Evani.App` : `${tabLabel} – Evani.App`
  }, [tabLabel, project?.name])

  // The top bar's picker: this window only. Main hears it too, so it knows what this window shows.
  const choose = (id: string) => {
    if (!id || id === projectId) return
    setProjectId(id)
    setChanges({ version: 0, paths: [] })
    void api.popoutSetProject(id).catch(() => {})
  }
  const choices = useMemo(() => (state ? userProjects(state.projects).filter((p) => !isAssistant(p)) : []), [state?.projects])

  if (!state) return null

  return (
    <div className="app popout-app" data-popout={me.id} data-popout-tab={me.tab} data-project={projectId}>
      <header className="popout-bar" data-test="popout-bar">
        <span className="popout-bar-tab" title={tabLabel}>
          {tabLabel}
        </span>
        <label className="popout-bar-project" title="The project this window shows. Changing it here changes this window only.">
          <span className="popout-bar-word">Project</span>
          <select data-test="popout-project" value={projectId} onChange={(e) => choose(e.target.value)} aria-label="Project for this window">
            {!project && <option value={projectId}>(removed)</option>}
            {choices.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <span className="popout-bar-gap" />
      </header>
      <div className="popout-body">
        {!project ? (
          <div className="start-screen">
            <h2>This project isn’t in the list any more</h2>
            <p className="muted">Pick another project above, or close this window.</p>
          </div>
        ) : (
          <>
            {isChat && (
              <section className="chat-side popout-chat">
                <div className="chat-side-chat">
                  <ErrorGuard area="chat" resetKeys={[project.id]}>
                    <ChatPanel
                      key={project.id}
                      project={project}
                      effort={state.settings.orchestratorEffort}
                      settings={state.settings}
                      projects={state.projects}
                      onStateChange={onStateChange}
                      working={runsWorking(activities[project.id]?.runs)}
                    />
                  </ErrorGuard>
                </div>
              </section>
            )}
            {!isChat && (
              <section className="project-side popout-tab">
                <ProjectPanel
                  key={project.id}
                  single={me.tab}
                  project={project}
                  changes={changes}
                  activity={activities[project.id]}
                  orchestratorRunning={running.has(project.id)}
                  onStateChange={onStateChange}
                  defaultHiddenTabs={state.settings.defaultHiddenTabs}
                  installedTabs={state.settings.installedTabs}
                  tabWorkspaces={state.settings.tabWorkspaces}
                  labsTabs={state.settings.labsTabs}
                  threadGrouping={state.settings.threadGrouping}
                />
              </section>
            )}
          </>
        )}
      </div>
    </div>
  )
}

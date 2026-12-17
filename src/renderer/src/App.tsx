// Layout: projects on the left, then the chat side (only the project's one
// orchestrator) and, on the right, the project side (Threads, Files, Git, MCP).

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { bindSwitchState, takeMainState } from './projectSwitchStore'
import type { AppState, PauseState, ProjectActivity, RestartRequest, UpdateStatus } from '../../shared/types'
import { api } from './util'
import { createActivityLoader, initialActivity } from './activityReads'
import { noteAccountMode } from './accountStore'
import { setHaiku55 } from '../../shared/workers'
import { runsWorking } from '../../shared/chatSendGate'
import { openChat, openWebChat, useChatFlags } from './chatStore'
import { recall, remember } from './reloadMemory'
import { closeThreadView, noteShownChat, reopenThreadView, setThreadViewHost, threadViewNow, threadViewReturns, useThreadView } from './threadViewStore'
import { closeOnSwitch, showBack } from '../../shared/threadView'
import { rememberEvaniDevTab } from '../../shared/evaniDevGames'
import { PROJECT_TABS_KEY } from '../../shared/projectTabMemory'
import { useLiveUpdate } from './liveUpdateStore'
import { syncModelToggles } from './modelCatalogStore'
import Sidebar from './components/Sidebar'
import ChatPanel from './components/ChatPanel'
import WebChatPanel from './components/WebChatPanel'
import LobbyPanel from './components/LobbyPanel'
import ProjectPanel from './components/ProjectPanel'
import ProjectSide from './components/ProjectSide'
import type { SettingsTab } from './components/SettingsDialog'
import LoadingDialog from './components/LoadingDialog'
import { onDemand } from './onDemand'
import MotionHost from './components/MotionHost'
import { closeTranscriptViewer, useTranscriptTarget } from './transcriptStore'
import SchedulesDialog from './components/SchedulesDialog'
import ShareToX from './components/ShareToX'
import RestartDialog from './components/RestartDialog'
import StopWorkDialog from './components/StopWorkDialog'
import UpdateNotice from './components/UpdateNotice'
import StartupUpdateNotice from './components/StartupUpdateNotice'
import SignInBar from './components/SignInBar'
import CustomTabsNotice from './components/CustomTabsNotice'
import ShredNotice from './components/ShredNotice'
import RelayPageNotice from './components/RelayPageNotice'
import CliPathNotice from './components/CliPathNotice'
import UpdateReadyCard from './components/UpdateReadyCard'
import DesktopControlBar from './components/DesktopControlBar'
import CrashReportCard from './components/CrashReportCard'
import FeedbackDialog from './components/FeedbackDialog'
import WhatsNewDialog from './components/WhatsNewDialog'
import { closeCapacityDashboard, useCapacityDashboardOpen } from './capacityStore'
import { setCapacityWork } from './capacityWorkStore'
import WhatsNewVideo from './components/WhatsNewVideo'
import VisualCompare from './components/VisualCompare'
import TessView, { assistantActionContext } from './components/TessView'
import TessThreads from './components/TessThreads'
import { closeTess, openTess, toggleTess, useTess } from './tessStore'
import { isAssistant, userProjects } from '../../shared/assistant'
import { runTessAction } from './voice/tessActions'
import { useSpeechWarmUp } from './voice/warmUp'
import { voiceSettings } from '../../shared/voice'
import type { TessAction } from '../../shared/tessTools'
import { LINK_LANE_MIN, clampSidebarWidth, shownSidebarWidth } from '../../shared/panelWidth'
import { useLinkLane } from './linkLane'
import { dragWidth, nudgedWidth, shownProjectWidth as shownProjectWidthFor, splitFromWidth, splitRoom } from '../../shared/splitLayout'
import { resetSplit, setSplit, useSplit } from './splitLayoutStore'
import { useSidebarRail } from './sidebarRail'
import { startColumnDrag } from './columnDrag'
import { useGated } from './accountGateStore'
import Tours from './components/Tours'
import HelperLayer from './helper/HelperLayer'
import FirstRunReminder from './components/FirstRunReminder'
import ErrorGuard from './components/ErrorGuard'
import PopoutPlaceholder from './components/PopoutPlaceholder'
import ChatTitleMenu from './components/ChatTitleMenu'
import { usePoppedOut } from './popoutStore'
import { POPOUT_CHAT } from '../../shared/popoutWindows'

// Voice control ("Hey Evani"): loaded only while it's on in Settings > Voice.
const VoiceLayer = lazy(() => import('./voice/VoiceLayer'))
const SettingsDialog = onDemand(() => import('./components/SettingsDialog'), p => <LoadingDialog title="Settings" close={p.onClose} />)
const TranscriptViewer = onDemand(() => import('./components/TranscriptViewer'), () => <LoadingDialog title="transcript" close={closeTranscriptViewer} />)
const CapacityDashboard = onDemand(() => import('./components/CapacityDashboard'), () => <LoadingDialog title="AI Usage & Capacity" close={closeCapacityDashboard} />)

// Keep the subscriptions mounted, so requests arriving while a dialog's
// code is still loading open the latest target, or stay closed if dismissed.
function TranscriptDialog() {
  const target = useTranscriptTarget()
  return target && <TranscriptViewer key={target.opened} target={target} />
}

function CapacityDialog() {
  return useCapacityDashboardOpen() && <CapacityDashboard />
}

// Files changed on disk in the selected project. `version` goes up on every batch.
export interface FileChanges {
  version: number
  paths: string[]
}

export default function App() {
  // A click on a project changes this state at once, here in the window (projectSwitchStore.ts); a state from the
  // main process is taken through takeMainState, so one made before main heard of the newest switch can't flick
  // the window back to the project just left.
  const [state, setStateNow] = useState<AppState | null>(null)
  const setState = useCallback((next: AppState) => setStateNow(takeMainState(next)), [])
  useEffect(() => {
    bindSwitchState(setStateNow)
    return () => bindSwitchState(null)
  }, [])
  // Settings > Models' on/off switches, for every picker and worker list in this window.
  useEffect(() => syncModelToggles(state?.settings), [state?.settings])
  const [activities, setActivities] = useState<Record<string, ProjectActivity>>({})
  const activityLoader = useRef<ReturnType<typeof createActivityLoader> | null>(null)
  const [changes, setChanges] = useState<FileChanges>({ version: 0, paths: [] })
  // Open again after a window reload for a window update, if it was open (reloadMemory.ts).
  const [showSettings, setShowSettings] = useState(() => recall<boolean>('settings-open') === true)
  const settingsOpen = useRef(showSettings)
  settingsOpen.current = showSettings
  useEffect(() => remember('settings-open', () => settingsOpen.current || undefined), [])
  // Opened on a tab by something else, e.g. dictation needing the voice model.
  const [settingsIntent, setSettingsIntent] = useState<{ tab?: SettingsTab; setting?: string; notice?: string } | null>(null)
  const closeSettings = useCallback(() => {
    setShowSettings(false)
    setSettingsIntent(null)
  }, [])
  // The chat / project split: your ratio, or which side is made big (splitLayoutStore.ts). A pixel
  // width saved before the ratio existed still counts as yours until you drag or reset.
  const split = useSplit()
  const [legacyProjectWidth, setLegacyProjectWidth] = useState<number | null>(() => Number(localStorage.getItem('projectWidth')) || null)
  // In a narrower window the project side gives way (down to 320 px) so the chat
  // keeps its 420 px and nothing runs off the window's edge; your width comes back
  // when the window is wide again.
  const [windowWidth, setWindowWidth] = useState(() => window.innerWidth)
  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  // The left sidebar's width: drag its right edge; kept like the project side's.
  const [sidebarSaved, setSidebarSaved] = useState(() => {
    const raw = localStorage.getItem('sidebarWidth')
    return raw === null ? null : Number(raw)
  })
  const [sidebarCollapsed, setSidebarCollapsed] = useSidebarRail()
  // The Evani.Link status box at the top of the sidebar keeps the sidebar wide enough for its detail (linkLane.ts).
  const laneMin = useLinkLane() ? LINK_LANE_MIN : undefined
  const sidebarWidth = shownSidebarWidth(sidebarSaved, windowWidth, sidebarCollapsed, laneMin)
  const shownProjectWidth = shownProjectWidthFor(split, sidebarWidth, windowWidth, legacyProjectWidth)
  const { running } = useChatFlags()
  // The AI Capacity panel and dashboard mark the accounts that running work is on (capacityStore.ts).
  useEffect(() => setCapacityWork({ projects: state?.projects ?? [], running: [...running] }), [state?.projects, running])
  // Restart & update: the last update's outcome, the confirmation when asked,
  // and whether Evani.App is waiting for work to finish before updating.
  const [update, setUpdate] = useState<UpdateStatus | null>(null)
  const [restartRequest, setRestartRequest] = useState<RestartRequest | null>(null)
  const [pause, setPause] = useState<PauseState>({ phase: 'none' })
  const reopened = useRef(false)
  const pausePhase = useRef<PauseState['phase']>('none')

  // EVANI AI's own view (components/TessView.tsx) shows her project's chat and tabs instead.
  const tess = useTess()
  // She is a project of her own (src/shared/assistant.ts), shown only through her view.
  const assistant = state?.projects.find(isAssistant) ?? null
  const showAssistant = !!assistant && tess.open
  // The web chat open in the chat side, if any; an earlier one with no project has no project side of its own
  // (LobbyPanel.tsx). A chat in Chats is a project record (src/shared/quickChats.ts): it opens like a project.
  const webChat = state?.webChats?.find((w) => w.id === state.selectedWebChatId) ?? null
  const selected = webChat && !webChat.projectId ? null : (state?.projects.find((p) => p.id === (webChat?.projectId ?? state.selectedProjectId)) ?? null)
  const project = showAssistant ? assistant : selected
  const projectIdRef = useRef<string | null>(null)
  projectIdRef.current = project?.id ?? null
  // A thread opened full size in place of the project's chat (components/ThreadView.tsx). Another
  // project, a web chat or EVANI AI on screen closes it: back to that project's chat next time.
  const threadView = useThreadView()
  const shownChatNow = { projectId: project?.id ?? null, webChatId: webChat?.id ?? null, tess: showAssistant }
  const threadOpen = showBack(threadView, shownChatNow)
  // The project's chat opened in a window of its own (right-click its name: ChatTitleMenu.tsx): an empty, dotted
  // placeholder here with Bring to front; the chat stays mounted under it, as it was, until that window closes.
  const chatOut = usePoppedOut(project && !webChat && !showAssistant ? project.id : null, POPOUT_CHAT)
  const [chatMenu, setChatMenu] = useState<{ x: number; y: number } | null>(null)
  // The Threads list that draws the view asks what is on screen when it goes (threadViewStore.ts closeThreadView).
  noteShownChat(shownChatNow)
  // It comes back when its project's chat is on screen again (threadViewStore.ts), so switching away and back
  // leaves you where you were.
  useEffect(() => {
    if (closeOnSwitch(threadViewNow(), shownChatNow)) closeThreadView({ comesBack: true })
    else if (!threadViewNow() && project && !webChat && !showAssistant) reopenThreadView(project.id)
  }, [project?.id, webChat?.id, showAssistant, threadView])
  // The user's own projects, for voice (EVANI AI is not one of them; the voice files don't know her as a project).
  const voiceState = useMemo(() => (state ? { ...state, projects: userProjects(state.projects) } : null), [state])
  const latestState = useRef(state)
  latestState.current = state

  // EVANI AI from anywhere: Ctrl+J shows her own view (her sidebar entry), and again goes back.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === 'j') {
        e.preventDefault()
        toggleTess()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  // An evani://item/<id> link from the website (src/main/evaniLink.ts): show that item in the
  // Website tab of the project on screen. One that came in before the window was ready is asked for here.
  const linkReady = !!state
  useEffect(() => {
    if (!linkReady) return
    const show = (itemId: string) => {
      const projectId = projectIdRef.current
      if (!projectId) return
      window.dispatchEvent(new CustomEvent('vibedeck:open-tab', { detail: { projectId, tab: 'website' } }))
      void api.evaniSiteOpenItem(projectId, itemId).catch(() => {})
    }
    const off = api.onEvaniLink(show)
    void api.evaniLinkReady().then((id) => id && show(id)).catch(() => {})
    return off
  }, [linkReady])
  // An agent launched an Evani.dev game (evani_dev_show_game, src/main/evaniDevShowGameCore.ts): Evani.dev
  // becomes that project's open tab. Only that project's saved tab changes, and the open-tab event only
  // reaches the project on screen (ProjectPanel.tsx), so a user on another project stays where they are.
  useEffect(
    () =>
      api.onEvaniDevEvent((projectId, event) => {
        if (event.type !== 'show-tab' || !projectId) return
        localStorage.setItem(PROJECT_TABS_KEY, rememberEvaniDevTab(localStorage.getItem(PROJECT_TABS_KEY), projectId))
        window.dispatchEvent(new CustomEvent('vibedeck:open-tab', { detail: { projectId, tab: 'evanidev' } }))
      }),
    []
  )
  // The account gate (components/AccountGate.tsx) covers the app until this computer is
  // signed in to Evani. The app stays mounted behind it, so running work carries on,
  // but it is inert (no clicks or focus) and no key reaches it, not even the shortcuts
  // the window listens for. Voice control stays off.
  const gated = useGated()
  useEffect(() => {
    if (!gated) return
    const block = (e: KeyboardEvent) => {
      const t = e.target instanceof Element ? e.target : null
      if (t?.closest('.account-gate, .gate-pass') || e.key === 'Tab') return
      e.stopImmediatePropagation()
      e.preventDefault()
    }
    window.addEventListener('keydown', block, true)
    return () => window.removeEventListener('keydown', block, true)
  }, [gated])
  // Another project or web chat chosen (from anywhere: a link, a card, a notification): leave her view.
  // Her own project chosen (e.g. a question in her chat): show her view.
  const shownChat = `${state?.selectedProjectId ?? ''}|${state?.selectedWebChatId ?? ''}`
  const lastShown = useRef<string | null>(null)
  useEffect(() => {
    if (!state) return
    if (isAssistant(state.selectedProjectId) && !state.selectedWebChatId) openTess()
    else if (lastShown.current !== null && lastShown.current !== shownChat) closeTess()
    lastShown.current = shownChat
  }, [shownChat, state !== null])
  // Her view closed while her project is the selected one: back to one of yours.
  useEffect(() => {
    if (!state || tess.open || !isAssistant(state.selectedProjectId)) return
    const back = userProjects(state.projects).find((p) => p.id === state.lastActiveProjectId) ?? userProjects(state.projects)[0]
    if (back) void api.selectProject(back.id).then(setState).catch(() => {})
  }, [tess.open, state?.selectedProjectId])

  // Her orchestrator's actions across every project (src/main/assistant.ts): done here with the
  // same calls as the buttons, then the answer goes back to her.
  useEffect(
    () =>
      api.onAssistantAction(async (id: string, action: TessAction) => {
        try {
          const s = latestState.current
          if (!s) throw new Error('The window isn’t ready yet.')
          const r = await runTessAction(action, assistantActionContext(() => latestState.current ?? s, setState))
          await api.assistantActionDone(id, r.action !== 'failed', r.message)
        } catch (e) {
          await api.assistantActionDone(id, false, (e as Error).message || 'It didn’t work.').catch(() => {})
        }
      }),
    []
  )

  // Automatic accounts: badges say just "Claude" / "OpenAI" (accountStore.ts).
  useEffect(() => noteAccountMode(state?.settings), [state?.settings])

  // Something changed the saved state outside this window's own calls (e.g. a
  // "needs you" card allowed a folder, or a web chat got its title): read it again.
  useEffect(() => {
    const reload = () => void api.getState().then(setState).catch(() => {})
    window.addEventListener('vibedeck:reload-state', reload)
    const offStateChanged = api.onStateChanged(reload)
    return () => {
      window.removeEventListener('vibedeck:reload-state', reload)
      offStateChanged()
    }
  }, [])

  useEffect(() => {
    // Haiku 4.5 or 5.5 workers (labels, roster) before the first real render.
    api
      .haiku55()
      .then(setHaiku55, () => {})
      .then(() => api.getState())
      .then((s) => {
        if (activityLoader.current !== loader) return
        setState(s)
        // Orchestrators and web chats already running (e.g. the window reloaded
        // for a window update while they worked): show them again. Opening a
        // running one only fetches its chat; nothing new starts.
        api
          .runningChats()
          .then((ids) => {
            for (const id of ids) {
              if (s.webChats?.some((w) => w.id === id)) openWebChat(id).catch(() => {})
              else if (s.projects.some((p) => p.id === id)) openChat(id).catch(() => {})
            }
          })
          .catch(() => {})
        const selected = s.webChats?.find(w => w.id === s.selectedWebChatId)?.projectId ?? s.selectedProjectId
        void loader.start(s.projects, selected)
      })
    const offFiles = api.onFilesChanged((id, paths) => {
      if (id === projectIdRef.current) setChanges((c) => ({ version: c.version + 1, paths }))
    })
    // Activity updates from several busy projects are applied together, once a
    // frame (or within 250 ms while the window is hidden and frames pause).
    let heldActivity: Record<string, ProjectActivity> | null = null
    let activityFrame = 0
    let activityTimer: ReturnType<typeof setTimeout> | undefined
    const applyActivity = (): void => {
      cancelAnimationFrame(activityFrame)
      clearTimeout(activityTimer)
      const batch = heldActivity
      heldActivity = null
      if (batch) setActivities((prev) => ({ ...prev, ...batch }))
    }
    const loader = createActivityLoader(initialActivity, (id, activity) => {
      if (!heldActivity) {
        heldActivity = Object.create(null) as Record<string, ProjectActivity>
        activityFrame = requestAnimationFrame(applyActivity)
        activityTimer = setTimeout(applyActivity, 250)
      }
      heldActivity[id] = activity
    })
    activityLoader.current = loader
    const offActivity = api.onActivity(loader.changed)
    api.getUpdateStatus().then(setUpdate).catch(() => {})
    // Evani.App's own orchestrator asking to restart: show the same confirmation as the button.
    const offRestart = api.onRestartRequest((request) => setRestartRequest(request))
    // The tray's "Restart & update…": the same dialog as the sidebar button.
    const offTrayRestart = api.onOpenRestart(() => setRestartRequest((r) => r ?? {}))
    // The tray's "Pause all and quit…": the same dialog, quitting instead of updating.
    const offPauseAndQuit = api.onOpenPauseAndQuit(() => setRestartRequest({ quit: true }))
    api.getPauseState().then(setPause).catch(() => {})
    const offPause = api.onPauseState((next) => {
      setPause(next)
      // The update couldn't start: show why. A pause has begun (also from EVANI AI),
      // or something won't stop in time: show it, with Force and Cancel.
      const entered = next.phase !== pausePhase.current && (next.phase === 'pausing' || next.phase === 'stuck')
      pausePhase.current = next.phase
      if (next.error || entered) setRestartRequest((r) => r ?? {})
    })
    return () => {
      offFiles()
      offActivity()
      activityLoader.current = null
      loader.close()
      cancelAnimationFrame(activityFrame)
      clearTimeout(activityTimer)
      offRestart()
      offTrayRestart()
      offPauseAndQuit()
      offPause()
    }
  }, [])

  useEffect(() => {
    const onOpen = (e: Event) => {
      setSettingsIntent((e as CustomEvent<{ tab?: SettingsTab; setting?: string; notice?: string }>).detail ?? null)
      setShowSettings(true)
    }
    // "Hey Evani, close the settings"
    const onClose = () => {
      setShowSettings(false)
      setSettingsIntent(null)
    }
    window.addEventListener('vibedeck:open-settings', onOpen)
    window.addEventListener('vibedeck:close-settings', onClose)
    // Settings › General › Update anyway: the Restart & update dialog, even with nothing pending.
    const onRestartAnyway = () => setRestartRequest((r) => r ?? {})
    window.addEventListener('vibedeck:open-restart', onRestartAnyway)
    return () => {
      window.removeEventListener('vibedeck:open-restart', onRestartAnyway)
      window.removeEventListener('vibedeck:open-settings', onOpen)
      window.removeEventListener('vibedeck:close-settings', onClose)
    }
  }, [])

  // A window update finished without reloading the window (it failed, or
  // nothing in the window changed): show its outcome like after a restart.
  const live = useLiveUpdate()
  useEffect(() => {
    if (live.phase === 'done' || live.phase === 'failed') api.getUpdateStatus().then(setUpdate).catch(() => {})
  }, [live.phase, live.finishedAt])

  // The window is up: tell the main process (the updater's checks wait for this).
  useEffect(() => {
    if (state) api.rendererReady()
  }, [state !== null])
  // Then, in the background, the speech model is loaded and kept, so dictation starts at once.
  useSpeechWarmUp(state !== null, state ? voiceSettings(state.settings).model : null)

  // After a restart, start the orchestrators that were running before; each
  // continues its conversation. Then the main process picks up the paused work
  // (a labelled message about interrupted workers, then held messages).
  useEffect(() => {
    if (!state || !update || reopened.current) return
    reopened.current = true
    const ids = update.reopenChats.filter((id) => state.projects.some((p) => p.id === id))
    Promise.all(ids.map((id) => openChat(id).catch(() => {}))).then(() => api.resumeAfterRestart().catch(() => {}))
  }, [state !== null, update])

  // Watch the selected project's folder; load its threads if this is a new project.
  // EVANI AI's folder is made first if it's missing (her view's first opening).
  useEffect(() => {
    if (!project) return
    if (isAssistant(project)) void api.assistantPrepare().catch(() => {}).then(() => api.watchFiles(project.id).catch(() => {}))
    else api.watchFiles(project.id).catch(() => {})
    void activityLoader.current?.ensure(project.id)
    // A project moved to a new folder ("Change path…") is watched there.
  }, [project?.id, project?.path])

  // Drag the bar between the chat side and the project side to resize. What is kept is the project
  // side's share of the window (not pixels), so the split carries to another window size. While dragging, the
  // width goes straight onto the project side once a frame (the panels re-flow live, nothing re-renders); letting
  // go keeps it once (columnDrag.ts, shared/dragFrames.ts).
  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    const bar = event.currentTarget
    const side = bar.parentElement?.querySelector<HTMLElement>(':scope > .project-side')
    const room = Math.max(1, splitRoom(sidebarWidth, window.innerWidth))
    startColumnDrag(event, {
      startWidth: shownProjectWidth, // exactly as drawn (the side never shrinks), so the bar can't jump on the first move
      direction: -1,
      clamp: (w) => dragWidth(w, sidebarWidth, window.innerWidth),
      frame: (width) => {
        if (side) side.style.width = `${width}px`
        bar.setAttribute('aria-valuenow', String(Math.round((width / room) * 100)))
        bar.setAttribute('aria-valuetext', `Threads area ${Math.round(width)} pixels`)
      },
      commit: (width) => setSplit(splitFromWidth(width, sidebarWidth, window.innerWidth))
    })
  }
  const resetBar = () => {
    resetSplit()
    setLegacyProjectWidth(null)
  }
  // The bar from the keyboard: arrows move it (Shift: further), Home / End make a side big, Enter resets.
  const onSplitKey = (event: React.KeyboardEvent) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      resetBar()
      return
    }
    const width = nudgedWidth(shownProjectWidth, event.key, event.shiftKey, sidebarWidth, window.innerWidth)
    if (width === null) return
    event.preventDefault()
    setSplit(splitFromWidth(width, sidebarWidth, window.innerWidth))
  }
  // Drag the sidebar's right edge (up to 3x its usual width).
  const startSidebarResize = (event: React.PointerEvent<HTMLDivElement>) => {
    const nav = event.currentTarget.parentElement?.querySelector<HTMLElement>(':scope > .sidebar')
    startColumnDrag(event, {
      startWidth: sidebarWidth,
      direction: 1,
      clamp: (w) => clampSidebarWidth(w, window.innerWidth, laneMin),
      frame: (width) => {
        if (nav) nav.style.width = `${width}px`
      },
      commit: (width) => {
        setSidebarSaved(width)
        localStorage.setItem('sidebarWidth', String(width))
      }
    })
  }

  if (!state) return null

  return (
    <>
    {/* An account whose sign-in is gone: a bar across the top until it is signed in again (SignInBar.tsx). */}
    {!gated && (
      <ErrorGuard area="dialog" name="signin-bar">
        <SignInBar />
      </ErrorGuard>
    )}
    <div className="app" inert={gated}>
      <Sidebar
        state={state}
        running={running}
        activities={activities}
        onChange={setState}
        onSettingsIntent={SettingsDialog.preload}
        onOpenSettings={() => setShowSettings(true)}
        pause={pause}
        onRestart={() => setRestartRequest({})}
        onPauseAndQuit={() => setRestartRequest({ quit: true })}
        width={sidebarWidth}
        collapsed={sidebarCollapsed}
        onToggleCollapsed={() => setSidebarCollapsed((value) => !value)}
      />
      {!sidebarCollapsed && <div className="splitter sidebar-splitter" onPointerDown={startSidebarResize} />}
      <section className={threadOpen ? 'chat-side thread-view-open' : 'chat-side'}>
        {/* A thread opened full size (ThreadView.tsx) covers the chat; the chat stays mounted under it, untouched
            (its scroll and draft), and can't be reached until "← Orchestrator" goes back to it. */}
        <div className="thread-view-host" ref={setThreadViewHost} hidden={!threadOpen} />
        {chatOut && project && <PopoutPlaceholder info={chatOut} label="The chat" projectName={project.name} />}
        <div className="chat-side-chat" inert={threadOpen || !!chatOut} data-popped-out={chatOut ? '' : undefined}>
        {/* A chat that fails to draw shows a card here; the sidebar and the project side keep working. */}
        <ErrorGuard area="chat" resetKeys={[showAssistant ? 'tess' : webChat ? `web:${webChat.id}` : (project?.id ?? '')]}>
          {showAssistant ? (
            <TessView assistant={assistant!} state={state} onStateChange={setState} working={runsWorking(activities[assistant!.id]?.runs)} />
          ) : webChat ? (
            <WebChatPanel key={webChat.id} web={webChat} project={project} />
          ) : (
            <ChatPanel
              project={project}
              onTitleMenu={project ? (e) => (e.preventDefault(), setChatMenu({ x: e.clientX, y: e.clientY })) : undefined}
              effort={state.settings.orchestratorEffort}
              settings={state.settings}
              projects={state.projects}
              onStateChange={setState}
              working={!!project && runsWorking(activities[project.id]?.runs)}
            />
          )}
        </ErrorGuard>
        </div>
      </section>
      {chatMenu && project && <ChatTitleMenu at={chatMenu} project={project} out={chatOut} onClose={() => setChatMenu(null)} />}
      <div
        className="splitter project-splitter"
        data-test="splitter-chat-project"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize the orchestrator and the Threads area. Double-click to reset."
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round((shownProjectWidth / Math.max(1, splitRoom(sidebarWidth, windowWidth))) * 100)}
        aria-valuetext={`Threads area ${Math.round(shownProjectWidth)} pixels`}
        tabIndex={0}
        title="Drag to resize. Double-click to reset."
        onPointerDown={startResize}
        onKeyDown={onSplitKey}
        onDoubleClick={resetBar}
      />
      {/* On a switch to another project the side changes a moment after the chat (components/ProjectSide.tsx); a
          thread that comes back open full size is drawn by the side's Threads list, so then it comes with the chat. */}
      <ProjectSide
        shows={showAssistant ? `tess:${assistant!.id}` : webChat && !webChat.projectId ? 'lobby' : (project?.id ?? '')}
        now={threadOpen || (!showAssistant && !webChat && threadViewReturns(project?.id))}
        style={{ width: shownProjectWidth }}
      >
        {showAssistant ? (
          <ProjectPanel
            key={assistant!.id}
            project={assistant!}
            changes={changes}
            activity={activities[assistant!.id]}
            orchestratorRunning={running.has(assistant!.id)}
            onStateChange={setState}
            defaultHiddenTabs={state.settings.defaultHiddenTabs}
            installedTabs={state.settings.installedTabs}
            tabWorkspaces={state.settings.tabWorkspaces}
            labsTabs={state.settings.labsTabs}
            threadGrouping={state.settings.threadGrouping}
            everyProject={<TessThreads state={state} activities={activities} running={running} onStateChange={setState} bare />}
          />
        ) : webChat && !webChat.projectId ? (
          <LobbyPanel onStateChange={setState} />
        ) : project ? (
          <ProjectPanel
            key={project.id}
            openThreadsFull={!webChat}
            project={project}
            changes={changes}
            activity={activities[project.id]}
            orchestratorRunning={running.has(project.id)}
            onStateChange={setState}
            defaultHiddenTabs={state.settings.defaultHiddenTabs}
            installedTabs={state.settings.installedTabs}
            tabWorkspaces={state.settings.tabWorkspaces}
            labsTabs={state.settings.labsTabs}
            threadGrouping={state.settings.threadGrouping}
          />
        ) : (
          <div className="start-screen" data-tour="project-empty">
            <h2>No project selected</h2>
            <p className="muted">Create a project or add an existing folder from the list on the left.</p>
          </div>
        )}
      </ProjectSide>
      {showSettings && (
        <ErrorGuard area="settings" onClose={closeSettings}>
          <SettingsDialog
            settings={state.settings}
            onChange={setState}
            projects={state.projects}
            initialTab={settingsIntent?.tab}
            initialSetting={settingsIntent?.setting}
            voiceNotice={settingsIntent?.notice}
            project={project ? { id: project.id, name: project.name, workerModels: project.workerModels, accountId: project.accountId, accountPin: project.accountPin, geminiWorkers: project.geminiWorkers } : undefined}
            onClose={closeSettings}
          />
        </ErrorGuard>
      )}
      {state.settings.voice?.enabled && !gated && (
        <Suspense fallback={null}>
          <VoiceLayer state={voiceState!} activities={activities} onStateChange={setState} onOpenSettings={() => setShowSettings(true)} />
        </Suspense>
      )}
      <Tours settings={state.settings} ready gated={gated} onStateChange={setState} project={selected} />
      {/* The Evani helper: a "?" that now and then points at a feature (helper/HelperLayer.tsx). */}
      <ErrorGuard area="dialog" name="helper">
        <HelperLayer settings={state.settings} onStateChange={setState} hidden={gated} />
      </ErrorGuard>
      <FirstRunReminder hidden={gated} />
      {/* Each dialog has its own guard: one that fails to draw shows a card and leaves the others alone. */}
      <ErrorGuard area="dialog" name="schedules">
        <SchedulesDialog projects={state.projects} />
      </ErrorGuard>
      <ErrorGuard area="dialog" name="transcript" onClose={closeTranscriptViewer}>
        <TranscriptDialog />
      </ErrorGuard>
      <ErrorGuard area="dialog" name="compare">
        <VisualCompare />
      </ErrorGuard>
      <ErrorGuard area="dialog" name="stop">
        <StopWorkDialog />
      </ErrorGuard>
      <DesktopControlBar />
      <CrashReportCard />
      <ErrorGuard area="dialog" name="feedback">
        <FeedbackDialog />
      </ErrorGuard>
      <ErrorGuard area="dialog" name="whatsnew">
        <WhatsNewDialog />
      </ErrorGuard>
      {/* The AI Usage & Capacity dashboard, opened from the sidebar's AI Capacity panel (CapacityDashboard.tsx). */}
      <ErrorGuard area="dialog" name="capacity" onClose={closeCapacityDashboard}>
        <CapacityDialog />
      </ErrorGuard>
      <ErrorGuard area="dialog" name="whatsnew-video">
        <WhatsNewVideo hidden={gated} toursSeen={state.settings.toursSeen} />
      </ErrorGuard>
      <ErrorGuard area="dialog" name="share">
        <ShareToX project={project} />
      </ErrorGuard>
    </div>
    {/* Restart & update lives outside the inert app, so it stays visible and usable above the
        sign-in screen (accountGate.css lifts it over the gate). */}
    <div className="app gate-pass">
      {restartRequest && (
        <ErrorGuard area="dialog" name="restart" onClose={() => setRestartRequest(null)}>
          <RestartDialog
            request={restartRequest}
            pause={pause}
            projects={state.projects}
            unavailable={update?.unavailable}
            onClose={() => setRestartRequest(null)}
          />
        </ErrorGuard>
      )}
      {update?.lastResult && (
        <UpdateNotice result={update.lastResult} shrink={update.shrink} onDismiss={() => setUpdate({ ...update, lastResult: null })} />
      )}
      <StartupUpdateNotice />
      <CustomTabsNotice />
      {/* A background shred's result (ShredNotice.tsx, SAFE-50): a short notice, never a blocking window. */}
      <ShredNotice onChange={setState} />
      <RelayPageNotice />
      <CliPathNotice />
      <MotionHost />
      <UpdateReadyCard pausePhase={pause.phase} dialogOpen={!!restartRequest} noticeShown={!!update?.lastResult} onRestart={() => setRestartRequest({})} />
    </div>
    </>
  )
}

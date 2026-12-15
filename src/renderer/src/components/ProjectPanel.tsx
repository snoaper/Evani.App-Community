// The project side, the right-hand lane: Threads and Mail fixed first and second, then the workspace picker,
// the workspace's tabs (pinned ones first), More for the ones that don't fit, Search (Ctrl+K / Cmd+K) and +.
// Workspaces, pins, overflow and the launcher are navigation only (src/shared/tabWorkspaces.ts): they choose
// which tab buttons are on the bar, never which tab pages exist. A tab is loaded the first time you open it
// and then kept (hidden) so it remembers where you were; one hidden for 5 minutes sleeps (unloaded) and loads
// again from its saved state when opened (src/shared/tabSleep.ts). Switching workspace never closes, reloads
// or stops a tab: if the open tab isn't in the new workspace, the lane shows Threads, as if you had clicked it.

import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { AppState, Project, ProjectActivity, Settings } from '../../../shared/types'
import type { FileChanges } from '../App'
import ThreadsPanel from './ThreadsPanel'
import { onDemand } from '../onDemand'
import { ScheduleBadge } from './SchedulesDialog'
import { SplitExpandButton } from './SplitExpandButton'
import { useViewerBadge } from '../viewer/badge'
import { useDesignBadge } from '../designBadge'
import { EDIT_GOAL_EVENT } from './ProjectGoal'
import GitHubMark from './GitHubMark'
import { api } from '../util'
import { isAssistant } from '../../../shared/assistant'
import { mapScopeFor } from '../../../shared/evaniMapAll'
import { OPEN_TAB_EVENT, announcePanelReady, type OpenTabDetail } from '../projectTabOpen'
import { EVANI_AI_TABS, LOCKED_PROJECT_TABS, PROJECT_TABS, choiceFor, fallbackTab, isTabShown, hiddenTabsFor, projectTabChoice, visibleTabs, type ProjectTab, type TabChoice } from '../../../shared/projectTabs'
import { isCoreTabKey, isCustomTabKey } from '../../../shared/customTabs'
import { dropIndex } from '../../../shared/tabOrder'
import { PROJECT_TABS_KEY, parseTabMap, tabForProject, withProjectTab } from '../../../shared/projectTabMemory'
import { useCustomTabEntries, useCustomTabs, useCustomTabsArrived } from '../customTabsStore'
import CustomTabPage from './CustomTabPage'
import ErrorGuard from './ErrorGuard'
import { closeTabCard, currentTabCard, requestTabCard } from '../tabCardStore'
import { TAB_SLEEP_CHECK_MS, tabsToSleep } from '../../../shared/tabSleep'
import { afterPaint, tabFirstContent, tabOpenStarted } from '../tabOpenClock'
import { catalogTab, notInstalledTabs } from '../../../shared/tabCatalog'
import { labsOff } from '../../../shared/collab'
import {
  RECENT_TABS_KEY,
  activeWorkspace,
  addTabTo,
  badgeSum,
  barItems,
  fitTabs,
  isFixedTab,
  laneRoom,
  steadyRoom,
  type LaneRoom,
  type SteadyRoom,
  migrateWorkspaces,
  movePin,
  moveTabInWorkspace,
  parseRecent,
  pinTab,
  promote,
  pushRecent,
  reconcileWorkspaces,
  removeTabFrom,
  resetWorkspaceOrder,
  switchWorkspace,
  unpinTab,
  workspaceBadgeTotal,
  type BarItem,
  type LauncherEntry,
  type TabWorkspaces
} from '../../../shared/tabWorkspaces'
import TabLauncher, { type LauncherStart } from './TabLauncher'
import WorkspaceManager from './WorkspaceManager'
import { LAUNCHER_KEY, MoreMenu, WorkspaceMenu } from './LaneMenus'
import { textWidth } from '../textWidth'
import EvaniTabLabel from './EvaniTabLabel'
import { evaniTabMeasure, evaniTabRest } from '../../../shared/evaniTabLabel'
import { noteTab } from '../tabUsageClient'
import { bringToFront, popOut, usePopouts } from '../popoutStore'
import { canPopOut, placeholderFor, whyNotPopOut } from '../../../shared/popoutWindows'
import PopoutPlaceholder from './PopoutPlaceholder'
import { isInsideBox } from '../../../shared/domTarget'
import '../tabLane.css'

// One tab's page, with its own error guard: a tab that fails to draw shows a card; the other tabs keep working.
function TabPage({ id, hidden, children }: { id: string; hidden: boolean; children: React.ReactNode }) {
  return (
    <div className="tab-page" id={`tabpanel-${id}`} role="tabpanel" aria-label={id} hidden={hidden}>
      <ErrorGuard area="tab" name={id}>
        {children}
      </ErrorGuard>
    </div>
  )
}

// The Viewer (models, textures, scenery and approvals) brings three.js, so it's
// only loaded the first time you open its tab.
const ViewerPanel = lazy(() => import('../viewer/ViewerPanel'))
// The initial Threads page stays ready with the composer. For the other
// pages, the existing opened set now controls both loading and lifetime.
const FilesPanel = onDemand(() => import('./FilesPanel'))
const GitPanel = onDemand(() => import('./GitPanel'))
const McpPanel = onDemand(() => import('./McpPanel'))
const NextStepsPanel = onDemand(() => import('./NextStepsPanel'))
const CostsPanel = onDemand(() => import('./CostsPanel'))
const WorkflowsPanel = onDemand(() => import('./WorkflowsPanel'))
const EvaniMapPanel = onDemand(() => import('./EvaniMapPanel'))
const EvaniMapAllPanel = onDemand(() => import('./EvaniMapAllPanel'))
const DiskAllProjectsPanel = onDemand(() => import('./DiskAllProjectsPanel'))
const DesignPanel = onDemand(() => import('./DesignPanel'))
const preparePage: Partial<Record<ProjectTab, () => void>> = {
  files: FilesPanel.preload, git: GitPanel.preload, mcp: McpPanel.preload, next: NextStepsPanel.preload,
  costs: CostsPanel.preload, workflows: WorkflowsPanel.preload, disk: DiskAllProjectsPanel.preload, design: DesignPanel.preload
}
// App Studio (mobile app designs in a device frame) also loads on first use.
const AppStudioPanel = lazy(() => import('./AppStudioPanel'))
// The Browser (any web page, marked up for the orchestrator) also loads on first use.
const BrowserPanel = lazy(() => import('./BrowserPanel'))
// The X tab (the project's own X account, on the X website) also loads on first use.
const XPanel = lazy(() => import('./XPanel'))
// The GitHub tab (sign in, publish, upload) also loads on first use.
const GitHubPanel = lazy(() => import('./GitHubPanel'))
// The Mail tab (the project's own email accounts) also loads on first use.
const MailPanel = lazy(() => import('./MailPanel'))
// The Website tab (the Evani site, one page shared by every project) also loads on first use.
const WebsitePanel = lazy(() => import('./WebsitePanel'))
// The Evani.dev tab (the live game engine, with a chat to the orchestrator under it) also loads on first use.
const EvaniDevPanel = lazy(() => import('./EvaniDevPanel'))
// The Motion tab (a motion graphic built live as code, with its sound and exports) also loads on first use.
const MotionPanel = lazy(() => import('./MotionPanel'))
const LiveStreamPanel = lazy(() => import('./LiveStreamPanel'))
// Evani.Collaborate (Labs: only on the bar once Settings › Tabs › Labs switches it on) also loads on first use.
const CollaboratePanel = lazy(() => import('./CollaboratePanel'))

// The tabs and their order: src/shared/projectTabs.ts (Evani.dev right after Evani.app), then the
// user's own custom tabs (custom:<id>, src/main/customTabs.ts) in every project unless hidden there.
type Tab = ProjectTab | `custom:${string}`
const TABS = PROJECT_TABS

// Tabs that are always there, in every project: no path may close, hide or
// remove them (Customize tabs leaves them, and Threads, always on: src/shared/projectTabs.ts).
// The Website tab is the user's choice.
const LOCKED_TABS: ReadonlySet<string> = LOCKED_PROJECT_TABS

// EVANI AI's view (src/shared/assistant.ts): every project tab, then her own (Disk clean-up, for every project and the
// whole PC: it is never a project's tab), then her "Every project" list.
const ASSISTANT_TABS: { id: Tab; label: string }[] = [...TABS, ...EVANI_AI_TABS, { id: 'every', label: 'Every project' }]

const GAP = 2 // px between tab buttons (styles: .tabs gap)
const SLACK = 8 // px kept free when fitting: text measured on a canvas can differ from the page's layout by a pixel or two per tab
const MAX_FIT_CHANGES = 6 // the bar's fit changes in one frame before More stays (a real change settles in one or two)

interface Props {
  project: Project
  changes: FileChanges
  activity: ProjectActivity | undefined
  orchestratorRunning: boolean
  onStateChange: (state: AppState) => void
  everyProject?: React.ReactNode // EVANI AI's view: her "Every project" tab (TessThreads.tsx)
  openThreadsFull?: boolean // the project's orchestrator chat is on screen: a thread opens full size in its place
  defaultHiddenTabs?: string[] // Settings › Tabs: tabs off by default (the project's own choices win)
  installedTabs?: Settings['installedTabs'] // Settings › Tabs › Optional: optional tabs installed (others stay off the bar)
  labsTabs?: Settings['labsTabs'] // Settings › Tabs › Labs: early tabs switched on (others stay off the bar)
  threadGrouping?: Settings['threadGrouping'] // Settings › App › Look: the Threads tab groups by topic unless 'request'
  tabWorkspaces?: Settings['tabWorkspaces'] // the lane's workspaces and pins (src/shared/tabWorkspaces.ts); unset: made from your tabs
  // A pop-out window (PopoutApp.tsx): only this tab's page, without the lane's bar; nothing else opens here.
  single?: string
}

export default function ProjectPanel({ project, changes, activity, orchestratorRunning, onStateChange, everyProject, openThreadsFull, defaultHiddenTabs, installedTabs, labsTabs, threadGrouping, tabWorkspaces, single }: Props) {
  // EVANI AI's view keeps its own open tab, so going between her and a project doesn't change either.
  const assistant = isAssistant(project)
  // Which tabs show (src/shared/projectTabs.ts): the project's own on / off choices (Settings › Tabs,
  // right-click a tab, Customize tabs…), then the default list. Hidden tabs leave the bar, but a page
  // already loaded stays loaded (hidden), so turning the tab back on finds it as it was.
  const hiddenKey = JSON.stringify([project.hiddenTabs ?? [], project.shownTabs ?? [], defaultHiddenTabs ?? [], Object.keys(installedTabs ?? {}), labsTabs ?? []])
  const hidden = useMemo(() => hiddenTabsFor(project, { defaultHiddenTabs, installedTabs, labsTabs }), [hiddenKey])
  const hiddenRef = useRef(hidden) // read by listeners set up once per project
  hiddenRef.current = hidden
  const customViews = useCustomTabs()
  const customEntries = useCustomTabEntries() as { id: Tab; label: string; custom?: boolean }[]
  const customArrived = useCustomTabsArrived()
  const customRef = useRef(customEntries) // read by listeners set up once per project
  customRef.current = customEntries
  const allTabs = [...(assistant ? ASSISTANT_TABS : TABS), ...customEntries]
  // The tabs this project shows, in the registry's order; workspaces then choose which are on the bar.
  const tabs = visibleTabs([...(assistant ? ASSISTANT_TABS : TABS), ...customEntries], hidden)
  const availableIds = tabs.map((t) => t.id as string)
  const labelOf = (id: string) => allTabs.find((t) => t.id === id)?.label ?? id
  const tabKey = assistant ? 'assistantTab' : 'projectTab'
  const [tab, setTab] = useState<Tab>(() => {
    if (single) return single as Tab
    // Remembered per project (shared/projectTabMemory.ts); a stored tab that's gone falls back to Threads.
    return tabForProject(parseTabMap(localStorage.getItem(PROJECT_TABS_KEY)), project.id, tabs.map((t) => t.id), localStorage.getItem(tabKey)) as Tab
  })
  // The open tab got hidden: show Threads instead (a pop-out keeps its one tab and says it is off: below).
  useEffect(() => {
    if (single) return
    const next = fallbackTab(tab, hidden)
    if (next !== tab) open(next)
    // A custom tab that was deleted (or can't load at all any more): Threads too.
    else if (isCustomTabKey(tab) && !customEntries.some((t) => t.id === tab)) open('threads')
  }, [tab, hidden, customEntries])
  const [opened, setOpened] = useState<Set<Tab>>(() => new Set([tab]))
  // The tab whose custom-tab frame reports its own first paint (a cold open of a custom tab); null: the page drawn counts.
  const frameTiming = useRef<string | null>(null)
  useEffect(() => {
    if (frameTiming.current === tab) return
    const report = () => tabFirstContent(project.id, tab, 'page')
    const page = document.getElementById('tabpanel-' + tab)
    if (!page?.querySelector('[data-tab-loading]')) return afterPaint(report)
    // Measure real content instead of the temporary loading line.
    let cancel: (() => void) | undefined
    const observer = new MutationObserver(() => {
      if (page.querySelector('[data-tab-loading]')) return
      observer.disconnect()
      cancel = afterPaint(report)
    })
    observer.observe(page, { childList: true, subtree: true })
    return () => { observer.disconnect(); cancel?.() }
  }, [tab, project.id])
  // Hidden tabs sleep (src/shared/tabSleep.ts, SAFE-20): a loaded tab hidden for 5 minutes is unloaded; opening it again
  // loads it fresh from its saved state. When each loaded tab was last hidden:
  const hiddenSince = useRef<Record<string, number>>({})
  const tabRef = useRef(tab)
  tabRef.current = tab
  // Tab usage (shared/tabUsage.ts): which tab is in front, counted in totals only.
  useEffect(() => {
    noteTab(tab)
    return () => noteTab('')
  }, [tab])
  useEffect(() => {
    const t = setInterval(() => {
      setOpened((prev) => {
        const sleep = tabsToSleep([...prev], tabRef.current, hiddenSince.current, Date.now())
        if (!sleep.length) return prev
        for (const s of sleep) delete hiddenSince.current[s]
        return new Set([...prev].filter((x) => !sleep.includes(x)))
      })
    }, TAB_SLEEP_CHECK_MS)
    return () => clearInterval(t)
  }, [project.id])
  // Threads whose reports ask you something count too (ThreadsPanel reports them).
  const [asking, setAsking] = useState(0)
  const waiting = (activity?.waiting.length ?? 0) + asking
  // Assets to review: changed since a decision, or new/changed in git with none yet.
  const [viewerSummary, setViewerSummary] = useViewerBadge(project.id, changes)
  // Components changed since the last /design-sync.
  const [designSummary, setDesignSummary] = useDesignBadge(project.id, changes)
  // Each tab's count, for its button, More, the workspace totals and the launcher (counted once each; reading them marks nothing read).
  const badges: Record<string, number> = { threads: waiting, viewer: viewerSummary?.toReview ?? 0, design: designSummary?.changed ?? 0 }

  // ---- Workspaces (src/shared/tabWorkspaces.ts): saved in Settings; shown at once, saved behind ----
  const optionalRegistry = allTabs.map((t) => t.id as string).filter((id) => !isFixedTab(id))
  const registryKey = optionalRegistry.join('|')
  const savedWsRef = useRef(tabWorkspaces)
  savedWsRef.current = tabWorkspaces
  const [wsLocal, setWsLocal] = useState<TabWorkspaces | undefined>(tabWorkspaces)
  const savedWsKey = JSON.stringify(tabWorkspaces ?? null)
  useEffect(() => setWsLocal(tabWorkspaces), [savedWsKey])
  // First run after the update: every tab you have, in this project's order, in one workspace (nothing hidden).
  const ws = useMemo(() => wsLocal ?? migrateWorkspaces(optionalRegistry, project.tabOrder), [wsLocal, registryKey])
  const wsRef = useRef(ws)
  wsRef.current = ws
  const saveWs = (next: TabWorkspaces) => {
    if (next === wsRef.current) return
    wsRef.current = next
    setWsLocal(next)
    api
      .setSettings({ tabWorkspaces: next })
      .then(onStateChange)
      .catch(() => setWsLocal(savedWsRef.current))
  }
  // Save the first-run workspace, and place tabs that arrived since (a new custom tab, a tab added by an
  // update) once the custom tabs have loaded, so a tab you already had is never taken for a new one.
  useEffect(() => {
    if (!customArrived) return
    const base = wsLocal ?? migrateWorkspaces(optionalRegistry, project.tabOrder)
    const next = reconcileWorkspaces(base, optionalRegistry, Date.now()) ?? (wsLocal ? null : base)
    if (next) saveWs(next)
  }, [customArrived, registryKey, !!wsLocal])
  const active = activeWorkspace(ws)

  // The launcher's light history (separate from chat and project history): the tabs you opened, newest first.
  const [recent, setRecent] = useState<string[]>(() => parseRecent(localStorage.getItem(RECENT_TABS_KEY)))
  // Tabs picked from More this session: in view next time they fit (pins never move by recency).
  const [promoted, setPromoted] = useState<string[]>([])

  const open = (next: Tab) => {
    // A pop-out window shows its one tab only (a card's "Open Git" there does nothing; the main window has every tab).
    if (single) return
    // A hidden tab doesn't open (from a card, a voice command or a link); turn it on in Settings › Tabs.
    if (!isTabShown(hiddenRef.current, next)) return
    // Click to first content, for the timing log (src/shared/tabOpenTiming.ts): a custom tab whose page is made now
    // counts its frame's first paint (CustomTabPage.tsx); every other open counts its page drawn (below).
    if (next !== tab) {
      const cold = !opened.has(next)
      tabOpenStarted(project.id, next, cold)
      frameTiming.current = cold && isCustomTabKey(next) ? next : null
    }
    // The first time someone opens a tab, a small card says what it is for (TabCards.tsx); it shows once.
    if (next !== tab) requestTabCard(next)
    if (next !== tab) hiddenSince.current[tab] = Date.now()
    delete hiddenSince.current[next]
    setTab(next)
    setOpened((prev) => new Set(prev).add(next))
    localStorage.setItem(tabKey, next) // the last tab used anywhere (older builds and checks read this)
    localStorage.setItem(PROJECT_TABS_KEY, JSON.stringify(withProjectTab(parseTabMap(localStorage.getItem(PROJECT_TABS_KEY)), project.id, next)))
    setRecent((r) => {
      const list = pushRecent(r, next)
      try {
        localStorage.setItem(RECENT_TABS_KEY, JSON.stringify(list))
      } catch {
        /* storage full: the list still works this session */
      }
      return list
    })
  }
  // The Threads list's "Open Git", the same function every render (the list is memoised: ThreadsPanel.tsx).
  const openNow = useRef(open)
  openNow.current = open
  const openGit = useRef(() => openNow.current('git')).current

  // ---- The bar: which buttons fit, measured from the lane's real width (it follows resizes) ----
  const items = barItems(ws, availableIds, tab)
  const fixed = items.filter((i) => i.role === 'fixed')
  const flex = items.filter((i) => i.role !== 'fixed')
  const mainRef = useRef<HTMLDivElement>(null)
  const moreRef = useRef<HTMLButtonElement>(null)
  const fixedRef = useRef<HTMLDivElement>(null)
  const toolsRef = useRef<HTMLDivElement>(null)
  // `room` (state) re-renders the panel only when the lane's shape changes (its own row, the tab font); its newest
  // width and More's, which change on every frame of a divider drag, are kept in `roomNow` and only re-fit the bar,
  // so the panel (the Threads list and all) re-renders just when a tab really moves in or out of More.
  const [room, setRoom] = useState<(LaneRoom & { font: string; badgeFont: string; pad: number; laneW: number }) | null>(null)
  const roomNow = useRef(room)
  const steady = useRef<SteadyRoom | null>(null) // the room the bar was last fitted to, held while nothing real changes
  const [fit, setFit] = useState<{ shown: string[]; overflow: string[] } | null>(null)
  const fitNow = useRef(fit)
  fitNow.current = fit
  const fitChanges = useRef(0) // this frame's fit changes (the loop guard below)
  const refit = useRef<() => void>(() => {})
  const hasMore = !!fit?.overflow.length
  useLayoutEffect(() => {
    const el = mainRef.current
    if (!el) return
    const measure = () => {
      const cs = getComputedStyle(el)
      const inner = el.clientWidth - parseFloat(cs.paddingLeft || '0') - parseFloat(cs.paddingRight || '0')
      const more = moreRef.current ? moreRef.current.getBoundingClientRect().width + GAP : 0
      // A narrow lane puts the tabs on a row of their own under More (tabLane.css): More's width isn't theirs then.
      const tools = toolsRef.current
      const ownRow = !!tools && el.getBoundingClientRect().top >= tools.getBoundingClientRect().bottom - 1
      // The tabs' own font and padding (they differ by theme: Sticker tabs are bold), read off the Threads tab.
      const probe = fixedRef.current?.querySelector<HTMLElement>('.tab')
      const ps = probe ? getComputedStyle(probe) : null
      const font = ps ? `${ps.fontStyle} ${ps.fontWeight} ${ps.fontSize} ${ps.fontFamily}` : '13px sans-serif'
      const badgeFont = ps ? `600 11px ${ps.fontFamily}` : '600 11px sans-serif'
      const pad = ps ? parseFloat(ps.paddingLeft) + parseFloat(ps.paddingRight) + parseFloat(ps.borderLeftWidth || '0') + parseFloat(ps.borderRightWidth || '0') : 24
      const next = laneRoom(inner, more, ownRow)
      // The whole lane's width: set by the window and the divider, never by what the bar holds (steadyRoom's key).
      const laneW = el.parentElement?.clientWidth ?? 0
      const r = roomNow.current
      if (r && r.avail === next.avail && r.moreW === next.moreW && r.ownRow === next.ownRow && r.font === font && r.badgeFont === badgeFont && r.pad === pad && r.laneW === laneW) return
      // Only the tabs' own look (font, padding) and whether they have a row of their own re-render the panel; the
      // lane's width and More's width (its count changes as tabs move into it) only re-fit the bar.
      const shape = !r || r.ownRow !== next.ownRow || r.font !== font || r.badgeFont !== badgeFont || r.pad !== pad
      roomNow.current = { ...next, font, badgeFont, pad, laneW }
      el.dataset.room = `${next.avail}/${next.moreW}`
      if (shape) setRoom(roomNow.current)
      else refit.current() // only the width changed: fit the bar again, no re-render unless the fit changes
    }
    measure()
    const watch = new ResizeObserver(measure)
    watch.observe(el)
    if (moreRef.current) watch.observe(moreRef.current)
    const probe = fixedRef.current?.querySelector<HTMLElement>('.tab')
    if (probe) watch.observe(probe) // a theme change re-sizes the Threads tab, and so re-measures
    return () => watch.disconnect()
  }, [hasMore])
  const widthOf = (b: BarItem): number => {
    if (!room) return 80
    const n = badges[b.id] ?? 0
    return Math.ceil(evaniTabMeasure(labelOf(b.id), parseFloat(/(\d+(?:\.\d+)?)px/.exec(room.font)?.[1] ?? '13'), (x) => textWidth(x, room.font)) + room.pad + (n > 0 ? textWidth(String(n), room.badgeFont) + 18 : 0) + (b.role === 'pinned' ? 14 : 0) + (b.id === 'github' ? 18 : 0)) + 1
  }
  const fitKey = JSON.stringify([room, flex, promoted, tab, badges, labelOf.length])
  // Which tabs fit in the lane's newest width (roomNow); run after a render that changed what the bar holds, and
  // straight from the lane's measure when only its width changed.
  refit.current = () => {
    const now = roomNow.current
    if (!room || !now) return
    const widths = new Map(flex.map((b) => [b.id, widthOf(b)] as const))
    // More's widest drawn width; before it is drawn, a fair guess (its words, count and arrow). None when the tabs have
    // a row of their own: More is on the row above them. The room and More's width are held steady while the lane and
    // the tabs stay the same, so More's own count can't flip the fit (steadyRoom); only drawn widths are held.
    const held = (steady.current = steadyRoom(steady.current, `${now.laneW}|${fitKey}`, now.avail, room.ownRow ? 0 : now.moreW))
    const moreW = room.ownRow ? 0 : held.moreW || Math.ceil(textWidth('More 99', room.font) + 30 + (flex.some((b) => (badges[b.id] ?? 0) > 0) ? 26 : 0))
    const next = fitTabs(flex, widths, Math.max(0, held.avail - SLACK), moreW, tab, promoted, GAP)
    const f = fitNow.current
    if (f && f.shown.join('|') === next.shown.join('|') && f.overflow.join('|') === next.overflow.join('|')) return
    // The last guard: the fit and the lane's measure feed each other (More showing or not changes the room). Should
    // they ever disagree again, after a few changes in one frame the bar keeps More rather than loop (React #185).
    if (fitChanges.current++ === 0) requestAnimationFrame(() => (fitChanges.current = 0))
    if (fitChanges.current > MAX_FIT_CHANGES && f?.overflow.length && !next.overflow.length) return
    setFit(next)
  }
  useLayoutEffect(() => refit.current(), [fitKey])
  const shownSet = new Set(fit ? fit.shown : flex.map((b) => b.id))
  const overflow = fit?.overflow.filter((id) => flex.some((b) => b.id === id)) ?? []
  const overflowBadge = badgeSum(overflow, badges)

  // ---- Reorder: drag a pinned tab among the pins, or a workspace tab among the workspace's; or Ctrl+Shift+Left / Right ----
  // Saved on drop only (never while the pointer moves), in the workspace (or the pin list), for every project.
  const visibleOfRole = (role: BarItem['role']) => flex.filter((b) => b.role === role && shownSet.has(b.id)).map((b) => b.id)
  const reorder = (id: string, toIndex: number) => {
    const item = flex.find((b) => b.id === id)
    if (!item) return
    if (item.role === 'pinned') saveWs(movePin(ws, visibleOfRole('pinned'), id, toIndex))
    else if (item.role === 'workspace') saveWs(moveTabInWorkspace(ws, active.id, visibleOfRole('workspace'), id, toIndex))
  }
  const drag = useRef<{ id: string; role: BarItem['role']; pointerId: number; startX: number; active: boolean; index: number } | null>(null)
  const [dragView, setDragView] = useState<{ id: string; index: number } | null>(null) // index: place among the other tabs
  const justDragged = useRef(false) // the click that ends a drag must not open the tab
  const focusAfter = useRef<string | null>(null)
  const endDrag = () => {
    drag.current = null
    setDragView(null)
  }
  const onTabPointerDown = (e: React.PointerEvent<HTMLButtonElement>, b: BarItem) => {
    if (e.button !== 0 || e.pointerType === 'touch' || (b.role !== 'pinned' && b.role !== 'workspace')) return
    drag.current = { id: b.id, role: b.role, pointerId: e.pointerId, startX: e.clientX, active: false, index: 0 }
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      /* a synthetic pointer without capture still drags */
    }
  }
  const dragOthers = (d: { id: string; role: BarItem['role'] }) =>
    [...(mainRef.current?.querySelectorAll<HTMLElement>(':scope > .tab') ?? [])].filter((b) => !b.hidden && b.dataset.role === d.role && b.dataset.tabId !== d.id)
  const onTabPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = drag.current
    if (!d || d.pointerId !== e.pointerId) return
    if (!d.active) {
      if (Math.abs(e.clientX - d.startX) < 5) return // under a few pixels it is still a click
      d.active = true
    }
    const index = dropIndex(dragOthers(d).map((b) => b.getBoundingClientRect()), e.clientX)
    d.index = index
    setDragView((v) => (v && v.id === d.id && v.index === index ? v : { id: d.id, index }))
  }
  const onTabPointerUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = drag.current
    if (!d || d.pointerId !== e.pointerId) return
    if (d.active) {
      justDragged.current = true
      setTimeout(() => (justDragged.current = false), 80)
      reorder(d.id, d.index)
    }
    endDrag()
  }
  // Left / Right (and Home / End) move between the lane's tabs; Ctrl+Shift+Left / Right moves the tab itself.
  const laneTabs = () => [...(document.querySelectorAll<HTMLElement>('.project-panel > .tabs > .tab') ?? [])].filter((b) => !b.hidden)
  const onTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, b: BarItem) => {
    if (e.key === 'Escape' && drag.current?.active) {
      justDragged.current = true
      setTimeout(() => (justDragged.current = false), 80)
      endDrag()
      return
    }
    if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault()
      const list = visibleOfRole(b.role)
      const from = list.indexOf(b.id)
      if (from < 0) return
      focusAfter.current = b.id
      reorder(b.id, from + (e.key === 'ArrowLeft' ? -1 : 1))
      return
    }
    if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
      const list = laneTabs()
      const i = list.indexOf(e.currentTarget)
      const to = e.key === 'Home' ? 0 : e.key === 'End' ? list.length - 1 : i + (e.key === 'ArrowLeft' ? -1 : 1)
      if (to < 0 || to >= list.length) return
      e.preventDefault()
      list[to].focus()
    }
  }
  const flexIds = flex.map((b) => b.id).join('|')
  // A tab moved with the keyboard keeps the focus (the browser can drop it when the button moves).
  useEffect(() => {
    const id = focusAfter.current
    if (!id) return
    focusAfter.current = null
    for (const b of mainRef.current?.querySelectorAll<HTMLElement>(':scope > .tab') ?? []) if (b.dataset.tabId === id) b.focus()
  }, [flexIds])

  // ---- Menus, the launcher and the workspace window ----
  const [wsMenu, setWsMenu] = useState(false)
  const [moreMenu, setMoreMenu] = useState(false)
  const wsBtnRef = useRef<HTMLButtonElement>(null)
  const [launcher, setLauncher] = useState<LauncherStart | null>(null)
  const [manager, setManager] = useState<{ select?: string; creating?: boolean } | null>(null)
  const pickWorkspace = (id: string) => {
    setWsMenu(false)
    const s = switchWorkspace(ws, id, tab)
    saveWs(s.ws)
    if (s.tab !== tab) open(s.tab as Tab) // the open tab isn't in this workspace: Threads; its page stays as it was
  }
  const pickFromMore = (id: string) => {
    setMoreMenu(false)
    setPromoted((p) => promote(p, id))
    open(id as Tab)
  }
  // Ctrl+K (Cmd+K on a Mac) opens or closes the launcher, unless a code editor or terminal has the key, or
  // another window (a dialog) is open over the app.
  const launcherRef = useRef(launcher)
  launcherRef.current = launcher
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'k') return
      const t = e.target as HTMLElement | null
      if (t?.closest?.('.monaco-editor, .xterm, [data-own-shortcuts]')) return
      if (!launcherRef.current && document.querySelector('[aria-modal="true"]')) return
      e.preventDefault()
      setManager(null)
      setLauncher((l) => (l ? null : { filter: 'all' }))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  // A tab turned on from the launcher opens once the project's lists say it is shown.
  const pendingOpen = useRef<string | null>(null)
  useEffect(() => {
    const id = pendingOpen.current
    if (id && isTabShown(hidden, id)) {
      pendingOpen.current = null
      open(id as Tab)
    }
  }, [hidden])
  const notInstalled = new Set([...notInstalledTabs({ installedTabs }), ...labsOff({ labsTabs })])
  const labsIds = new Set(labsOff({ labsTabs: [] }))
  const launcherEntries: LauncherEntry[] = useMemo(
    () =>
      allTabs.map((t) => {
        const id = t.id as string
        const custom = isCustomTabKey(id)
        const cat = catalogTab(id)
        const view = custom ? customViews.find((v) => v.key === id) : undefined
        // A core tab on the custom tab bridge (Evani.commons) is listed as Evani.App's own (isCoreTabKey).
        const kind = custom && !isCoreTabKey(id) ? 'custom' : cat?.kind === 'optional' ? 'optional' : cat?.kind === 'labs' ? 'labs' : 'built-in'
        const status = notInstalled.has(id) ? (labsIds.has(id) ? 'labs-off' : 'not-installed') : isTabShown(hidden, id) ? 'shown' : 'hidden'
        const description = custom ? view?.description ?? '' : id === 'every' ? 'Every project’s threads in one list.' : cat?.description ?? ''
        return { id, label: t.label, kind, description, status, badge: badges[id] ?? 0 } as LauncherEntry
      }),
    [registryKey, hiddenKey, customViews, JSON.stringify(badges), allTabs.map((t) => t.label).join('|')]
  )
  const showHere = (id: string) => {
    pendingOpen.current = id
    setLauncher(null)
    api
      .setProjectTabChoice(project.id, id, choiceFor(defaultHiddenTabs, id, true))
      .then(onStateChange)
      .catch(() => (pendingOpen.current = null))
  }
  const openTabSettings = () => {
    setTabMenu(null)
    setLauncher(null)
    window.dispatchEvent(new CustomEvent('vibedeck:open-settings', { detail: { tab: 'tabs' } }))
  }
  const makeCustomTab = () => {
    setLauncher(null)
    window.dispatchEvent(new CustomEvent('vibedeck:open-settings', { detail: { tab: 'tabs', setting: 'customTabs' } }))
  }

  // Right-click a tab: pin it, take it off this workspace, put it in another, hide it here, or go back to the
  // default list's choice (Settings › Tabs). Each says what it does; none closes, stops or deletes anything.
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; id: string; label: string } | null>(null)
  const [tabMenuError, setTabMenuError] = useState('')
  const tabMenuRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!tabMenu) return
    // The window losing focus (a pop-out window taking it, another app) closes the menu. Its target is the window,
    // never a node, so it isn't asked whether it is inside the menu (that threw: crash report 2859085b, 19 Nov).
    const close = (e: Event) => {
      if (e.type === 'blur' || (e instanceof KeyboardEvent ? e.key === 'Escape' : !isInsideBox(tabMenuRef.current, e.target))) setTabMenu(null)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', close)
      window.removeEventListener('blur', close)
    }
  }, [tabMenu])
  const openTabMenu = (e: React.MouseEvent, t: { id: string; label: string }) => {
    e.preventDefault()
    setTabMenuError('')
    setTabMenu({ x: Math.min(e.clientX, window.innerWidth - 260), y: Math.min(e.clientY, window.innerHeight - 260), id: t.id, label: t.label })
  }
  const chooseTab = async (id: string, choice: TabChoice) => {
    try {
      onStateChange(await api.setProjectTabChoice(project.id, id, choice))
      setTabMenu(null)
    } catch (err) {
      setTabMenuError(err instanceof Error ? err.message : String(err))
    }
  }
  const menuDo = (fn: () => void) => () => {
    setTabMenu(null)
    fn()
  }
  // Pop-out windows (src/shared/popoutWindows.ts): a tab opened in a window of its own stays here as an empty,
  // dotted placeholder with "Bring to front" (PopoutPlaceholder.tsx) until that window closes. Its page here is
  // kept as it was (hidden), so it comes back exactly where you left it.
  const popouts = usePopouts()
  const outOf = (id: string) => (single ? null : placeholderFor(popouts, project.id, id))
  const popTab = async (id: string) => {
    try {
      await popOut(project.id, id)
      setTabMenu(null)
    } catch (err) {
      setTabMenuError(err instanceof Error ? err.message : String(err))
    }
  }

  // No auto-open: the Evani.dev tab's engine starts only when you open the tab (or a worker asks
  // for it, src/main/evaniDevIdleCore.ts), never just because a game project opened.

  // "Show" a thread (e.g. from the Chrome indicator): switch to Threads. If the
  // tab wasn't loaded yet, tell it again once it is.
  useEffect(() => {
    const onShow = (e: Event) => {
      const detail = (e as CustomEvent<{ projectId: string; agentId: string; again?: boolean }>).detail
      if (detail.projectId !== project.id || detail.again) return
      const loaded = opened.has('threads')
      open('threads')
      if (!loaded) setTimeout(() => window.dispatchEvent(new CustomEvent('vibedeck:show-thread', { detail: { ...detail, again: true } })), 50)
    }
    window.addEventListener('vibedeck:show-thread', onShow)
    return () => window.removeEventListener('vibedeck:show-thread', onShow)
  }, [project.id, opened])

  // "Set goal…" from the sidebar: switch to Threads, where the goal editor is
  // (ProjectGoal.tsx). If the tab wasn't loaded yet, tell it again once it is.
  useEffect(() => {
    const onEditGoal = (e: Event) => {
      const detail = (e as CustomEvent<{ projectId: string; again?: boolean }>).detail
      if (detail.projectId !== project.id || detail.again) return
      const loaded = opened.has('threads')
      open('threads')
      if (!loaded) setTimeout(() => window.dispatchEvent(new CustomEvent(EDIT_GOAL_EVENT, { detail: { ...detail, again: true } })), 50)
    }
    window.addEventListener(EDIT_GOAL_EVENT, onEditGoal)
    return () => window.removeEventListener(EDIT_GOAL_EVENT, onEditGoal)
  }, [project.id, opened])

  // Open a tab by name (e.g. "Hey Evani, show Git", a card's Open Git tab). The asker gets a reply when it
  // gave one (src/renderer/src/projectTabOpen.ts): opened, switched off here, or no such tab; a request for
  // another project gets none, so the asker brings that project on screen and asks again. A tab that isn't
  // in the workspace on the bar opens all the same (it shows on the bar while it is open).
  useEffect(() => {
    const onOpenTab = (e: Event) => {
      const { projectId, tab: wanted, reply } = (e as CustomEvent<OpenTabDetail>).detail
      // Another project's event is ignored and gets no reply, so nothing here switches projects.
      // The full list: open() itself refuses a hidden tab, so one just turned back on opens straight away.
      const match = [...(assistant ? ASSISTANT_TABS : TABS), ...customRef.current].find((t) => t.id === wanted)
      if (projectId && projectId !== project.id) return
      if (!match) return reply?.('unknown')
      if (!isTabShown(hiddenRef.current, match.id)) return reply?.('hidden')
      if (match && (!projectId || projectId === project.id)) open(match.id)
      reply?.('opened')
    }
    window.addEventListener(OPEN_TAB_EVENT, onOpenTab)
    announcePanelReady(project.id)
    return () => window.removeEventListener(OPEN_TAB_EVENT, onOpenTab)
  }, [project.id])

  // Open on a "while you were away" important-mail card: show the Mail tab (its Important view
  // opens there; a Mail tab that wasn't loaded yet picks the request up when it first shows).
  useEffect(
    () =>
      api.onMailAssistOpenImportant(({ projectId }) => {
        if (projectId !== project.id) return
        if (!opened.has('mail')) sessionStorage.setItem(`mail:openImportant:${project.id}`, '1')
        open('mail')
      }),
    [project.id, opened]
  )

  const badgeEl = (id: string) => {
    if (id === 'threads' && waiting > 0) return <span className="tab-count">{waiting}</span>
    if (id === 'viewer' && !!viewerSummary?.toReview)
      return (
        <span className="tab-count" title={`${viewerSummary.toReview} to review (${viewerSummary.approved} approved, ${viewerSummary.changes} changes requested, ${viewerSummary.rejected} rejected)`}>
          {viewerSummary.toReview}
        </span>
      )
    if (id === 'design' && !!designSummary?.changed)
      return (
        <span className="tab-count" title={`${designSummary.changed} of ${designSummary.cards} components changed since the last design sync`}>
          {designSummary.changed}
        </span>
      )
    return null
  }
  const roleTitle: Record<BarItem['role'], string> = {
    fixed: 'Always here. Right-click for more.',
    pinned: 'Pinned: on the bar in every workspace. Drag among the pins to move it, or press Ctrl+Shift+Left or Right. Right-click for more.',
    workspace: 'Drag to move this tab, or press Ctrl+Shift+Left or Right. Right-click for more.',
    visiting: `Open, but not in ${active.name}. Right-click to add it, or pin it.`
  }
  const others = dragView ? flex.filter((x) => x.id !== dragView.id && shownSet.has(x.id) && x.role === flex.find((b) => b.id === dragView.id)?.role) : []
  const renderTab = (t: BarItem) => {
    const drop = dragView && others.length ? (dragView.index < others.length ? (others[dragView.index].id === t.id ? 'before' : undefined) : others[others.length - 1].id === t.id ? 'after' : undefined) : undefined
    const label = labelOf(t.id)
    const prepare = t.id === 'map' ? (mapScopeFor(project.id).kind === 'all' ? EvaniMapAllPanel.preload : EvaniMapPanel.preload)
      : preparePage[t.id as ProjectTab]
    return (
      <button
        key={t.id}
        role="tab"
        id={`tabbtn-${t.id}`}
        aria-selected={t.id === tab}
        aria-label={evaniTabRest(label) === null ? undefined : label}
        aria-controls={opened.has(t.id as Tab) ? `tabpanel-${t.id}` : undefined}
        className={`${t.id === tab ? 'tab active' : 'tab'}${outOf(t.id) ? ' popped-out' : ''}`}
        data-popped-out={outOf(t.id) ? '' : undefined}
        hidden={(t.role !== 'fixed' && !shownSet.has(t.id)) || undefined}
        data-locked={LOCKED_TABS.has(t.id) || undefined}
        data-tour={'tab-' + t.id}
        data-tab-id={t.id}
        data-role={t.role}
        data-dragged={dragView?.id === t.id || undefined}
        data-drop={drop}
        title={outOf(t.id) ? `${label} is open in its own window. Right-click for more.` : t.role === 'fixed' ? roleTitle[t.role] : `${label}. ${roleTitle[t.role]}`}
        onPointerEnter={prepare}
        onFocus={prepare}
        onPointerDown={(e) => onTabPointerDown(e, t)}
        onPointerMove={onTabPointerMove}
        onPointerUp={onTabPointerUp}
        onPointerCancel={endDrag}
        onKeyDown={(e) => onTabKeyDown(e, t)}
        onClick={() => {
          if (!justDragged.current) open(t.id as Tab)
        }}
        onContextMenu={(e) => openTabMenu(e, { id: t.id, label })}
      >
        {t.id === 'github' && <GitHubMark size={13} style={{ verticalAlign: -2, marginRight: 5 }} />}
        <EvaniTabLabel label={label} />
        {badgeEl(t.id)}
      </button>
    )
  }
  const menuTab = tabMenu ? tabMenu.id : ''
  const menuFixed = isFixedTab(menuTab)
  const menuInActive = active.tabs.includes(menuTab)
  const menuPinned = ws.pins.includes(menuTab)
  const wsTotal = workspaceBadgeTotal(ws, active.id, badges, availableIds)
  const menuOut = tabMenu ? outOf(menuTab) : null
  const openOut = outOf(tab)
  const openTab = tab

  // Every loaded tab's page, the open one shown. In the main window a tab that is out in its own window keeps
  // its page here, hidden (and told it isn't visible) under the placeholder: here no page counts as the open one.
  function renderPages() {
    const tab: Tab | '' = openOut ? '' : openTab
    return (
      <>
            {assistant && opened.has('every') && (
              <TabPage id="every" hidden={tab !== 'every'}>
                {everyProject}
              </TabPage>
            )}
            {opened.has('threads') && (
              <TabPage id="threads" hidden={tab !== 'threads'}>
                <ThreadsPanel
                  groupBy={threadGrouping}
                  project={project}
                  activity={activity}
                  orchestratorRunning={orchestratorRunning}
                  onStateChange={onStateChange}
                  changes={changes}
                  onOpenGit={openGit}
                  onAsking={setAsking}
                  // A thread opens full size in place of the project's chat (ThreadView.tsx) when that chat is on screen.
                  openFull={!!openThreadsFull && !assistant}
                />
              </TabPage>
            )}
            {opened.has('mail') && (
              <TabPage id="mail" hidden={tab !== 'mail'}>
                <Suspense fallback={<p className="muted padded">Loading Evani.Mail…</p>}>
                  <MailPanel project={project} visible={tab === 'mail'} />
                </Suspense>
              </TabPage>
            )}
            {opened.has('website') && (
              <TabPage id="website" hidden={tab !== 'website'}>
                <Suspense fallback={<p className="muted padded">Loading the Evani site…</p>}>
                  <WebsitePanel project={project} visible={tab === 'website'} />
                </Suspense>
              </TabPage>
            )}
            {opened.has('evanidev') && (
              <TabPage id="evanidev" hidden={tab !== 'evanidev'}>
                <Suspense fallback={<p className="muted padded">Loading Evani.dev…</p>}>
                  <EvaniDevPanel project={project} visible={tab === 'evanidev'} />
                </Suspense>
              </TabPage>
            )}
            {opened.has('motion') && (
              <TabPage id="motion" hidden={tab !== 'motion'}>
                <Suspense fallback={<p className="muted padded">Loading Evani.Motion…</p>}>
                  <MotionPanel project={project} visible={tab === 'motion'} />
                </Suspense>
              </TabPage>
            )}
            {opened.has('live') && (
              <TabPage id="live" hidden={tab !== 'live'}>
                <Suspense fallback={<p className="muted padded">Loading Evani.live…</p>}>
                  <LiveStreamPanel project={project} visible={tab === 'live'} />
                </Suspense>
              </TabPage>
            )}
            {opened.has('files') && (
              <TabPage id="files" hidden={tab !== 'files'}>
                <FilesPanel project={project} changes={changes} />
              </TabPage>
            )}
            {opened.has('git') && (
              <TabPage id="git" hidden={tab !== 'git'}>
                <GitPanel project={project} changes={changes} visible={tab === 'git'} activity={activity} />
              </TabPage>
            )}
            {opened.has('github') && (
              <TabPage id="github" hidden={tab !== 'github'}>
                <Suspense fallback={<p className="muted padded">Loading GitHub…</p>}>
                  <GitHubPanel project={project} visible={tab === 'github'} />
                </Suspense>
              </TabPage>
            )}
            {opened.has('mcp') && (
              <TabPage id="mcp" hidden={tab !== 'mcp'}>
                <McpPanel project={project} />
              </TabPage>
            )}
            {opened.has('viewer') && (
              <TabPage id="viewer" hidden={tab !== 'viewer'}>
                <Suspense fallback={<p className="muted padded">Loading the viewer…</p>}>
                  <ViewerPanel project={project} changes={changes} visible={tab === 'viewer'} onSummary={setViewerSummary} />
                </Suspense>
              </TabPage>
            )}
            {opened.has('next') && (
              <TabPage id="next" hidden={tab !== 'next'}>
                <NextStepsPanel project={project} />
              </TabPage>
            )}
            {opened.has('workflows') && (
              <TabPage id="workflows" hidden={tab !== 'workflows'}>
                <WorkflowsPanel visible={tab === 'workflows'} projectId={project.id} />
              </TabPage>
            )}
            {opened.has('map') && (
              <TabPage id="map" hidden={tab !== 'map'}>
                {/* EVANI AI's (at the very top): every project, grouped by project; a project's own: that project alone. */}
                {mapScopeFor(project.id).kind === 'all' ? <EvaniMapAllPanel visible={tab === 'map'} /> : <EvaniMapPanel visible={tab === 'map'} projectId={project.id} />}
              </TabPage>
            )}
            {opened.has('design') && (
              <TabPage id="design" hidden={tab !== 'design'}>
                <DesignPanel project={project} changes={changes} visible={tab === 'design'} onSummary={setDesignSummary} />
              </TabPage>
            )}
            {opened.has('studio') && (
              <TabPage id="studio" hidden={tab !== 'studio'}>
                <Suspense fallback={<p className="muted padded">Loading App Studio…</p>}>
                  <AppStudioPanel project={project} visible={tab === 'studio'} />
                </Suspense>
              </TabPage>
            )}
            {opened.has('collab') && (
              <TabPage id="collab" hidden={tab !== 'collab'}>
                <Suspense fallback={<p className="muted padded">Loading Evani.Collaborate…</p>}>
                  <CollaboratePanel project={project} visible={tab === 'collab'} />
                </Suspense>
              </TabPage>
            )}
            {opened.has('costs') && (
              <TabPage id="costs" hidden={tab !== 'costs'}>
                <CostsPanel project={project} visible={tab === 'costs'} />
              </TabPage>
            )}
            {/* EVANI AI's alone: every project and the whole PC (a project has no Disk clean-up of its own). */}
            {assistant && opened.has('disk') && (
              <TabPage id="disk" hidden={tab !== 'disk'}>
                <DiskAllProjectsPanel visible={tab === 'disk'} />
              </TabPage>
            )}
            {opened.has('browser') && (
              <TabPage id="browser" hidden={tab !== 'browser'}>
                <Suspense fallback={<p className="muted padded">Loading the browser…</p>}>
                  {/* Out in a window of its own: the page is drawn there, never under this placeholder too. */}
                  <BrowserPanel project={project} visible={tab === 'browser' && !outOf('browser')} onStateChange={onStateChange} />
                </Suspense>
              </TabPage>
            )}
            {opened.has('x') && (
              <TabPage id="x" hidden={tab !== 'x'}>
                <Suspense fallback={<p className="muted padded">Loading X…</p>}>
                  <XPanel project={project} visible={tab === 'x'} />
                </Suspense>
              </TabPage>
            )}
            {/* Custom tabs: loaded the first time they're opened, then kept like the others (hidden ones too). */}
            {customViews
              .filter((v) => v.state !== 'broken' && opened.has(v.key as Tab))
              .map((v) => (
                <TabPage key={v.key} id={v.key} hidden={tab !== v.key}>
                  <CustomTabPage project={project} view={v} visible={tab === v.key} />
                </TabPage>
              ))}
      </>
    )
  }

  // A pop-out window: only its tab's page (the window's top bar names it and picks the project).
  if (single) {
    const shown = isTabShown(hidden, single) && allTabs.some((t) => t.id === single)
    return (
      <div className="project-panel lane popout-single" data-popout-tab={single}>
        <div className="tab-body">
          {shown ? renderPages() : <p className="muted padded">{labelOf(single)} is switched off in {project.name}. Pick another project above, or turn it on in Settings › Tabs.</p>}
        </div>
      </div>
    )
  }

  return (
    <div className="project-panel with-help lane" data-workspace={active.id}>
      {/* Threads and Mail: always first and second, in every workspace, never under More. */}
      <div className="tabs lane-fixed" role="tablist" aria-label="Always-there tabs" ref={fixedRef}>
        {fixed.map(renderTab)}
      </div>
      <div className="lane-ws">
        <button
          ref={wsBtnRef}
          type="button"
          className="lane-ws-btn"
          data-test="workspace-button"
          data-tour="workspace-button"
          aria-haspopup="menu"
          aria-expanded={wsMenu}
          aria-label={`Workspace: ${active.name}. Change workspace`}
          title={`Workspace: ${active.name}${wsTotal ? ` (${wsTotal} waiting)` : ''}. Click to change it or manage workspaces.`}
          onClick={() => setWsMenu((m) => !m)}
        >
          <svg className="lane-ws-icon" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M2 3.5h5v4H2zM9 3.5h5v4H9zM2 9.5h5v3H2zM9 9.5h5v3H9z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
          </svg>
          <span className="lane-ws-name">{active.name}</span>
          <span className="lane-caret" aria-hidden="true">▾</span>
        </button>
      </div>
      {/* The workspace's tabs: pinned first, then the workspace's own order. Ones that don't fit stay in the page,
          hidden, and are listed under More. */}
      <div ref={mainRef} className="tabs lane-tabs" role="tablist" aria-label={`${active.name} tabs`} data-dragging={dragView ? '' : undefined} data-room={room ? `${room.avail}/${room.moreW}` : undefined}>
        {flex.map(renderTab)}
      </div>
      <div className="lane-tools" ref={toolsRef}>
        {hasMore && (
          <button
            ref={moreRef}
            type="button"
            className="lane-more"
            data-test="more-tabs"
            aria-haspopup="menu"
            aria-expanded={moreMenu}
            aria-label={`More tabs: ${overflow.length}${overflowBadge ? `, ${overflowBadge} waiting` : ''}`}
            title={`${overflow.length} more tab${overflow.length === 1 ? '' : 's'} in ${active.name}`}
            onClick={() => setMoreMenu((m) => !m)}
          >
            <span className="lane-more-word">More </span>
            <span className="lane-more-n">{overflow.length}</span>
            {overflowBadge > 0 && <span className="tab-count">{overflowBadge}</span>}
            <span className="lane-caret" aria-hidden="true">▾</span>
          </button>
        )}
        <ScheduleBadge projectId={project.id} />
        <button type="button" className="lane-icon-btn" data-test="tab-search" aria-label={`Search tabs (${LAUNCHER_KEY})`} title={`Search every tab and workspace (${LAUNCHER_KEY})`} onClick={() => setLauncher({ filter: 'all' })}>
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
            <path d="M10.5 10.5L14 14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        </button>
        <button type="button" className="lane-icon-btn lane-add" data-test="tab-add" aria-label={`Add a tab to ${active.name}`} title={`Add a tab to ${active.name}`} onClick={() => setLauncher({ filter: 'all', mode: 'add' })}>
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        </button>
      </div>
      {wsMenu && (
        <WorkspaceMenu
          anchor={wsBtnRef.current}
          ws={ws}
          badges={badges}
          available={availableIds}
          onPick={pickWorkspace}
          onManage={() => (setWsMenu(false), setManager({ select: ws.active }))}
          onNew={() => (setWsMenu(false), setManager({ creating: true }))}
          onClose={() => setWsMenu(false)}
        />
      )}
      {moreMenu && hasMore && (
        <MoreMenu
          anchor={moreRef.current}
          items={overflow.map((id) => ({ id, label: labelOf(id), badge: badges[id] ?? 0, pinned: ws.pins.includes(id) }))}
          onPick={pickFromMore}
          onSearch={() => (setMoreMenu(false), setLauncher({ filter: `ws:${active.id}` }))}
          onClose={() => setMoreMenu(false)}
        />
      )}
      {launcher && (
        <TabLauncher
          entries={launcherEntries}
          ws={ws}
          recent={recent}
          current={tab}
          start={launcher}
          onOpen={(id) => {
            setLauncher(null)
            open(id as Tab)
          }}
          onPin={(id, pin) => saveWs(pin ? pinTab(wsRef.current, id) : unpinTab(wsRef.current, id))}
          onMember={(wid, id, on) => saveWs(on ? addTabTo(wsRef.current, wid, id) : removeTabFrom(wsRef.current, wid, id))}
          onShowHere={showHere}
          onTabSettings={openTabSettings}
          onMakeTab={makeCustomTab}
          onClose={() => setLauncher(null)}
        />
      )}
      {manager && <WorkspaceManager ws={ws} entries={launcherEntries} start={manager} onChange={(next) => saveWs(next)} onClose={() => setManager(null)} />}
      {tabMenu && (
        <div className="context-menu" ref={tabMenuRef} data-test="tab-menu" role="menu" style={{ left: tabMenu.x, top: tabMenu.y }}>
          {menuOut ? (
            <button role="menuitem" data-test="tab-menu-popout-front" onClick={menuDo(() => bringToFront(menuOut.id))} title="Its window is already open: this brings it in front.">
              Bring its window to front
            </button>
          ) : canPopOut(menuTab) ? (
            <button role="menuitem" data-test="tab-menu-popout" onClick={() => void popTab(menuTab)} title={`Opens ${tabMenu.label} in a window of its own, on ${project.name}. Its top bar can change the project for that window only. It comes back here when you close that window.`}>
              Open in new window
            </button>
          ) : (
            <button role="menuitem" data-test="tab-menu-popout" disabled aria-disabled="true" title={whyNotPopOut(menuTab)}>
              Open in new window
            </button>
          )}
          <div className="context-menu-sep" />
          {!menuFixed && (
            <button role="menuitem" data-test="tab-menu-pin" onClick={menuDo(() => saveWs(menuPinned ? unpinTab(ws, menuTab) : pinTab(ws, menuTab)))} title={menuPinned ? 'Takes it out of the pinned tabs. It stays in its workspaces.' : 'Keeps it on the bar, first, in every workspace.'}>
              {menuPinned ? `Unpin ${tabMenu.label}` : `Pin ${tabMenu.label}`}
            </button>
          )}
          {!menuFixed && menuInActive && (
            <button role="menuitem" data-test="tab-menu-remove-ws" onClick={menuDo(() => saveWs(removeTabFrom(ws, active.id, menuTab)))} title={`Takes it off ${active.name}’s bar only. The tab, its page and its data stay; find it with ${LAUNCHER_KEY}.`}>
              Remove from {active.name}
            </button>
          )}
          {!menuFixed && !menuInActive && (
            <button role="menuitem" data-test="tab-menu-add-ws" onClick={menuDo(() => saveWs(addTabTo(ws, active.id, menuTab)))}>
              Add to {active.name}
            </button>
          )}
          {!menuFixed && (
            <button role="menuitem" data-test="tab-menu-workspaces" onClick={menuDo(() => setLauncher({ filter: 'all', select: menuTab }))}>
              Workspaces for this tab…
            </button>
          )}
          {!menuFixed && <div className="context-menu-sep" />}
          {menuFixed ? (
            <button role="menuitem" disabled aria-disabled="true">
              {tabMenu.label} is always on the bar
            </button>
          ) : (
            <button role="menuitem" data-test="tab-menu-hide" onClick={() => void chooseTab(menuTab, 'hidden')} title="Takes it off this project’s tab bar and closes its tools for this project’s agents. Nothing in it is deleted.">
              Hide {tabMenu.label} in this project
            </button>
          )}
          {!menuFixed && projectTabChoice(project, menuTab) !== 'default' && (
            <button role="menuitem" data-test="tab-menu-default" onClick={() => void chooseTab(menuTab, 'default')} title="Forget this project’s own choice for this tab">
              Use default ({isTabShown(defaultHiddenTabs, menuTab) ? 'shown' : 'hidden'} in every project)
            </button>
          )}
          {!menuFixed && (menuInActive || menuPinned) && (
            <button role="menuitem" data-test="tab-menu-reset-order" onClick={menuDo(() => saveWs(resetWorkspaceOrder(ws, active.id, optionalRegistry)))} title={`Puts ${active.name}’s tabs back in the usual order. Nothing in them is changed.`}>
              Reset tab order
            </button>
          )}
          <div className="context-menu-sep" />
          <button role="menuitem" data-test="tab-menu-settings" onClick={openTabSettings}>
            Tab settings…
          </button>
          {tabMenuError && <div className="context-menu-path error-line">{tabMenuError}</div>}
        </div>
      )}
      <div className="tab-help-slot">
        <SplitExpandButton side="project" />
        <button
          className="tab-help"
          data-test="tab-help"
          title="What’s this tab?"
          aria-label="What’s this tab?"
          onClick={() => (currentTabCard()?.tab === tab ? closeTabCard() : requestTabCard(tab, true))}
        >
          ?
        </button>
      </div>
      <div className="tab-body">
        {openOut && <PopoutPlaceholder info={openOut} label={labelOf(tab)} projectName={project.name} />}
        {renderPages()}
      </div>
    </div>
  )
}

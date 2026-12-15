// Evani Remote's phone page (docs/remote.md): the desktop's own views as seven
// full-screen panes you swipe between, left and right (shared/remotePager.ts):
// Projects, Chat, Threads, Mail, the Evani library, Next steps and the Evani.Live stream deck. A slim strip at the top
// says where you are (tappable dots), whether the PC is connected, and the
// theme (Auto follows the phone; Light, Dark, Sticker). Everything rides the
// sealed connection (remoteApi.ts, remoteClient.ts). Before the panes: pairing
// (the check code to compare with the PC) and what to do when the phone isn't
// paired, was cut off, or the PC can't be reached.

import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { AppState, ProjectActivity } from '../../../shared/types'
import { ASSISTANT_ID, userProjects } from '../../../shared/assistant'
import { runsWorking } from '../../../shared/chatSendGate'
import { REMOTE_PANES, PANE_COUNT, clampIndex, dragOffset, paneAt, savedPane, settleMs, settlePane, shouldMount, swipeAxis, velocityOf, type PaneId, type TouchSample } from '../../../shared/remotePager'
import { REMOTE_PC_THEME_KEY, REMOTE_THEME_KEY, REMOTE_THEME_LABEL, lookFor, nextThemeChoice, parsePcTheme, parseThemeChoice, statusBarColour, type PcTheme, type RemoteThemeChoice } from '../../../shared/remoteTheme'
import { useChatFlags } from '../chatStore'
import { syncModelToggles } from '../modelCatalogStore'
import { api, errorText } from '../util'
import { applyLook } from '../theme'
import { closeTess, openTess, useTess } from '../tessStore'
import { client, currentRoute, subscribeWaitingElsewhere, waitingElsewhereNow } from './remoteApi'
import { ROUTE_WORDS, type ClientStatus, type RemoteRoute } from '../../../shared/remoteClient'
import { fetchHostVersion, getHandoff, pageBuild, subscribeHandoff, type Handoff } from './appUpdate'
import { APP_SCAN_LINK, APP_SCAN_TAG, appShell, appShellVersion, updateOffer, type UpdateOffer } from '../../../shared/remoteUpdate'
import { startSilentReload } from './silentReload'
import { RELAY_PAGE_WORDS, STALE_HIDDEN_STORE, phonePageStale, staleHidden, staleHideKey } from '../../../shared/relayPage'
import { PAGES_WORDS, cleanPagesState, type PagesState } from '../../../shared/phonePages'
import Sidebar from '../components/Sidebar'
import ChatPanel from '../components/ChatPanel'
import ThreadsPanel from '../components/ThreadsPanel'
import PhoneThreadView from './PhoneThreadView'
import { RestartFooter, RestartNotice, RestartOverlay, RestartSheet, useRestartWatch } from './RestartPanel'
import PhoneApprovals from './PhoneApprovals'
import { adminApprovalStore, approvalStore } from './remoteApprovals'
import AdminApprovals from './AdminApprovals'
import { startDeck } from './deckStore'
import { PcSwitch } from './PcSwitch'
import { pcsNow } from './pcSpace'
import { pcLabel } from '../../../shared/phonePcs'

// Phone approvals (docs/remote.md): always on (Bible PHONE-01): listen from the start.
approvalStore.start()
// The stream deck (deckStore.ts): synced from the start, so the screen stays awake while live whichever pane is on show.
startDeck()
import { NoticeBell, NoticeSheet, useNotices } from './NoticeBell'
import { usePhoneStale } from '../phoneJobs'
import { STALE_TAIL, staleLine } from '../../../shared/jobPhone'
import type { NoticeRow } from '../../../shared/noticeList'

const MailPanel = lazy(() => import('../components/MailPanel'))
const EvaniPane = lazy(() => import('./EvaniPane'))
const NextStepsPane = lazy(() => import('./NextStepsPane'))
const DeckPane = lazy(() => import('./DeckPane'))
const CleanupPane = lazy(() => import('./CleanupPane'))

const PANE_KEY = 'evani.remote.pane'
const EASE = 'cubic-bezier(0.22, 0.8, 0.24, 1)'

const subscribeStatus = (cb: () => void) => client.onStatus(() => cb())
const useStatus = (): ClientStatus => useSyncExternalStore(subscribeStatus, client.status)
const useHandoff = (): Handoff | null => useSyncExternalStore(subscribeHandoff, getHandoff)

const noop = () => {}

// ---- Light, dark, Sticker ----

const read = (key: string, store: Storage | undefined): string | null => {
  try {
    return store?.getItem(key) ?? null
  } catch {
    return null
  }
}
const write = (key: string, value: string, store: Storage | undefined): void => {
  try {
    store?.setItem(key, value)
  } catch {
    /* private mode: it's forgotten next time */
  }
}

const darkQuery = () => window.matchMedia('(prefers-color-scheme: dark)')

function drawLook(choice: RemoteThemeChoice, pcTheme: PcTheme, fade: boolean): void {
  const look = lookFor(choice, darkQuery().matches, pcTheme)
  applyLook(look.theme, look.skin === 'sticker', fade)
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', statusBarColour(look))
}

// Before the first paint (mount.tsx): no flash of the other theme.
export function startRemoteLook(): void {
  drawLook(parseThemeChoice(read(REMOTE_THEME_KEY, localStorage)), parsePcTheme(read(REMOTE_PC_THEME_KEY, localStorage)), false)
}

// pcTheme: the PC's own theme (undefined until heard; the last one heard is used till then).
function useRemoteLook(pcTheme: unknown): [RemoteThemeChoice, () => void] {
  const [choice, setChoice] = useState<RemoteThemeChoice>(() => parseThemeChoice(read(REMOTE_THEME_KEY, localStorage)))
  const known = pcTheme !== undefined
  const pc = known ? parsePcTheme(pcTheme) : parsePcTheme(read(REMOTE_PC_THEME_KEY, localStorage))
  useEffect(() => {
    if (known) write(REMOTE_PC_THEME_KEY, pc ?? 'system', localStorage)
  }, [known, pc])
  useEffect(() => {
    drawLook(choice, pc, true)
    const q = darkQuery()
    const follow = () => drawLook(choice, pc, true)
    q.addEventListener('change', follow)
    return () => q.removeEventListener('change', follow)
  }, [choice, pc])
  const next = useCallback(() => {
    setChoice((c) => {
      const n = nextThemeChoice(c)
      write(REMOTE_THEME_KEY, n, localStorage)
      return n
    })
  }, [])
  return [choice, next]
}

// ---- The page ----

export default function RemoteApp() {
  const status = useStatus()
  const [state, setState] = useState<AppState | null>(null)
  // The PC's Settings > Models switches: the chat's pickers leave out what's off.
  useEffect(() => syncModelToggles(state?.settings), [state])
  const [activities, setActivities] = useState<Record<string, ProjectActivity>>({})
  const [index, setIndex] = useState(() => savedPane(read(PANE_KEY, sessionStorage)))
  const [visited, setVisited] = useState<Set<number>>(() => new Set([index]))
  const [error, setError] = useState('')
  const [themeChoice, nextTheme] = useRemoteLook(state ? (state.settings.theme ?? null) : undefined)
  const { running } = useChatFlags()
  // Questions waiting on the PC that the phone can't show: they still count in the project list.
  const waitingOnPc = useSyncExternalStore(subscribeWaitingElsewhere, waitingElsewhereNow)
  const tess = useTess()
  const handoff = useHandoff()
  const ready = status.kind === 'ready'
  const scope = ready ? status.scope : null
  const shown = !!state && (ready || status.kind === 'offline')
  // Restart & update from the phone (RestartPanel.tsx): what the PC's update is doing, on every (re)connection.
  useRestartWatch()
  // Keeping up with the PC: a newer page loads by itself (no prompt), "Get the new app", and a page older than the PC's (relay).
  const updates = useUpdateOffer()
  // Stage 5 S7 (PHONE-033, switch jobs.phone on): the link is down, so what the panes show dates from the last update.
  const staleSince = usePhoneStale()

  const viewportRef = useRef<HTMLDivElement>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  const indexRef = useRef(index)
  indexRef.current = index

  // Move to a pane: animated (a tap on a dot, the end of a swipe) or at once.
  const slideTo = useCallback((target: number, ms = 320) => {
    const next = clampIndex(target, PANE_COUNT)
    const track = trackRef.current
    if (track) {
      track.style.transition = ms > 0 ? `transform ${ms}ms ${EASE}` : 'none'
      track.style.transform = `translate3d(${-next * 100}%, 0, 0)`
    }
    setIndex(next)
    setVisited((s) => (s.has(next) ? s : new Set([...s, next])))
    write(PANE_KEY, paneAt(next), sessionStorage)
  }, [])

  // Where the track sits when the panes first show.
  useLayoutEffect(() => {
    const track = trackRef.current
    if (!track) return
    track.style.transition = 'none'
    track.style.transform = `translate3d(${-indexRef.current * 100}%, 0, 0)`
  }, [shown])

  // The swipe: the finger drags the panes 1:1 (a rubber band at the ends) once it
  // is clearly moving sideways; up and down stays the pane's own scrolling.
  useEffect(() => {
    const el = viewportRef.current
    const track = trackRef.current
    if (!el || !track) return
    let start: { x: number; y: number } | null = null
    let axis: 'x' | 'y' | null = null
    let from = 0
    let samples: TouchSample[] = []
    const draw = (dx: number) => {
      track.style.transform = `translate3d(calc(${-from * 100}% + ${dragOffset(dx, from, el.clientWidth)}px), 0, 0)`
    }
    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        if (start && axis === 'x') slideTo(from, 220)
        start = null
        return
      }
      const t = e.touches[0]
      start = { x: t.clientX, y: t.clientY }
      axis = null
      from = indexRef.current
      samples = [{ t: e.timeStamp, x: t.clientX }]
    }
    const onMove = (e: TouchEvent) => {
      if (!start) return
      const t = e.touches[0]
      const dx = t.clientX - start.x
      const dy = t.clientY - start.y
      if (!axis) {
        axis = swipeAxis(dx, dy)
        if (axis !== 'x') return
        track.style.transition = 'none'
        el.dataset.dragging = '1'
      }
      if (axis !== 'x') return
      if (e.cancelable) e.preventDefault() // the pane under the finger doesn't scroll while the pages move
      samples.push({ t: e.timeStamp, x: t.clientX })
      if (samples.length > 24) samples.shift()
      draw(dx)
    }
    const onEnd = (e: TouchEvent) => {
      if (!start) return
      const s = start
      start = null
      delete el.dataset.dragging
      if (axis !== 'x') return
      const t = e.changedTouches[0]
      const dx = (t?.clientX ?? s.x) - s.x
      if (t) samples.push({ t: e.timeStamp, x: t.clientX })
      const vx = velocityOf(samples)
      const width = el.clientWidth
      const next = settlePane({ index: from, dx, vx, width })
      const remaining = (from - next) * width - dragOffset(dx, from, width)
      slideTo(next, settleMs(remaining, vx))
    }
    const onCancel = () => {
      if (start && axis === 'x') slideTo(from, 220)
      start = null
      delete el.dataset.dragging
    }
    el.addEventListener('touchstart', onStart, { passive: true })
    el.addEventListener('touchmove', onMove, { passive: false })
    el.addEventListener('touchend', onEnd, { passive: true })
    el.addEventListener('touchcancel', onCancel, { passive: true })
    return () => {
      el.removeEventListener('touchstart', onStart)
      el.removeEventListener('touchmove', onMove)
      el.removeEventListener('touchend', onEnd)
      el.removeEventListener('touchcancel', onCancel)
    }
  }, [shown, slideTo])

  // The frames round the panes never scroll themselves (phone.css clips them; this is for browsers without
  // overflow: clip): a box getting the focus, or the keyboard opening, would otherwise scroll a pane's frame and
  // leave the panes shifted, half off the screen, until a reload.
  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const onScroll = (e: Event) => {
      const t = e.target
      if (!(t instanceof HTMLElement) || (t !== el && !t.classList.contains('remote-page'))) return
      if (t.scrollLeft || t.scrollTop) t.scrollTo(0, 0)
    }
    el.addEventListener('scroll', onScroll, true)
    return () => el.removeEventListener('scroll', onScroll, true)
  }, [shown])

  // A keyboard (a tablet's, or a browser on a PC): the arrow keys turn the page.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (e.altKey || e.ctrlKey || e.metaKey || (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)))) return
      if (e.key === 'ArrowRight') slideTo(indexRef.current + 1)
      else if (e.key === 'ArrowLeft') slideTo(indexRef.current - 1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [slideTo])

  // The project list, and each project's threads (for the list's counts and the Threads pane). One load at a
  // time: asked again meanwhile (a reconnection and the PC's changes together), it loads once more after.
  const loading = useRef({ busy: false, again: false })
  const load = useCallback(async () => {
    const l = loading.current
    if (l.busy) {
      l.again = true
      return
    }
    l.busy = true
    l.again = false
    try {
      await loadOnce()
    } finally {
      l.busy = false
      if (l.again) void load()
    }
  }, [])
  const loadOnce = async () => {
    try {
      const s = await api.getState()
      setState(s)
      setError('')
      const ids = userProjects(s.projects)
        .map((p) => p.id)
        .slice(0, 30)
      const all = await Promise.all(ids.map((id) => api.getActivity(id).then((a) => [id, a] as const, () => null)))
      setActivities(Object.fromEntries(all.filter((x): x is readonly [string, ProjectActivity] => !!x)))
    } catch (e) {
      setError(errorText(e))
    }
  }

  // Each (re)connection: everything fresh.
  useEffect(() => client.on('remote:ready', () => void load()), [load])
  useEffect(() => {
    if (client.status().kind === 'ready') void load()
  }, [load])
  // The app's state changed on the PC (projects added, renamed, picked): look again.
  useEffect(() => api.onStateChanged(() => void load()), [load])
  useEffect(() => api.onActivity((id, activity) => setActivities((a) => ({ ...a, [id]: activity }))), [])

  // EVANI AI at the top of Projects: her chat is a project's chat (shared/assistant.ts), so
  // tapping her picks her project and slides to Chat; picking a project closes her (Sidebar.tsx).
  const selectedId = state?.selectedProjectId ?? null
  const onAssistant = selectedId === ASSISTANT_ID
  // Whether the selection itself just moved to or from her (first load, or a pick on the PC),
  // as against her opening or closing here: picking a project closes her a moment before the
  // new selection arrives, and that gap mustn't open her again.
  const wasOnAssistant = useRef<boolean | null>(null)
  useEffect(() => {
    if (!state) return
    const moved = wasOnAssistant.current !== onAssistant
    wasOnAssistant.current = onAssistant
    if (tess.open && !onAssistant) {
      if (moved) closeTess() // another project was picked (on the PC): she closes
      else
        void api.selectProject(ASSISTANT_ID).then((next) => {
          setState(next)
          slideTo(REMOTE_PANES.findIndex((p) => p.id === 'chat'))
        })
    } else if (!tess.open && onAssistant && moved) openTess() // she's the one picked: her entry shows picked
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tess.open, tess.opened, onAssistant, !!state])

  // The bell: the computer's notification list (NoticeBell.tsx). A tap on a row opens that thread (the Threads pane's
  // own thread view, as a tap on the thread there does), or the project's chat for the orchestrator's own.
  const names = useMemo(() => Object.fromEntries((state?.projects ?? []).map((p) => [p.id, p.name])), [state?.projects])
  const notices = useNotices(names)
  const [noticesOpen, setNoticesOpen] = useState(false)
  const [sheetTop, setSheetTop] = useState(0)
  const [pendingThread, setPendingThread] = useState<{ projectId: string; agentId: string } | null>(null)
  const toggleNotices = () => {
    setSheetTop(viewportRef.current?.getBoundingClientRect().top ?? 0)
    setNoticesOpen((o) => !o)
  }
  const openNotice = async (row: NoticeRow) => {
    notices.see([row.id])
    setNoticesOpen(false)
    if (state && state.selectedProjectId !== row.projectId) setState(await api.selectProject(row.projectId))
    if (!row.agentId || row.agentId === 'orchestrator') return slideTo(REMOTE_PANES.findIndex((p) => p.id === 'chat'))
    slideTo(REMOTE_PANES.findIndex((p) => p.id === 'threads'))
    setPendingThread({ projectId: row.projectId, agentId: row.agentId })
  }
  // Once that project's Threads pane is on show, ask it to open the thread.
  useEffect(() => {
    if (!pendingThread || state?.selectedProjectId !== pendingThread.projectId || paneAt(index) !== 'threads') return
    const t = setTimeout(() => {
      window.dispatchEvent(new CustomEvent('vibedeck:show-thread', { detail: pendingThread }))
      setPendingThread(null)
    }, 120)
    return () => clearTimeout(t)
  }, [pendingThread, state?.selectedProjectId, index])

  if (!shown)
    return (
      <div className="remote-app remote-gate" data-status={handoff ? 'handoff' : status.kind}>
        {!handoff && (
          <div className="remote-gate-pc">
            <PcSwitch connected={false} />
          </div>
        )}
        <Gate status={status} error={error} handoff={handoff} />
        <UpdatePrompt offer={updates} />
        <RestartOverlay status={status} />
      </div>
    )

  const project = state.projects.find((p) => p.id === state.selectedProjectId) ?? null
  // Picking a project opens its chat.
  const onChange = (next: AppState) => {
    const switched = next.selectedProjectId !== state.selectedProjectId
    setState(next)
    if (switched) slideTo(REMOTE_PANES.findIndex((p) => p.id === 'chat'))
  }
  const current: PaneId = paneAt(index)
  const pickFirst = <p className="remote-empty muted">Pick a project first: swipe right to Projects.</p>

  const paneBody = (id: PaneId) => {
    switch (id) {
      case 'projects':
        return (
          <>
            <Sidebar state={state} running={running} activities={activities} onChange={onChange} onOpenSettings={noop} pause={{ phase: 'none' }} onRestart={noop} onPauseAndQuit={noop} readOnly extraWaiting={waitingOnPc} />
            <RestartFooter canAct={scope === 'send'} />
          </>
        )
      case 'chat':
        return (
          <>
            <ChatPanel project={project} effort={state.settings.orchestratorEffort} settings={state.settings} projects={state.projects} onStateChange={setState} working={!!project && runsWorking(activities[project.id]?.runs)} />
            {scope === 'view' && project && <div className="remote-viewonly">This phone can view only. To send messages from it, pair it again: scan the QR code in Evani.App under Settings › Evani Remote (it gives full access).</div>}
          </>
        )
      case 'threads':
        // A tap on a thread opens its thread view over the list (PhoneThreadView.tsx), as on the desktop.
        return project ? (
          <>
            {staleSince !== null && (
              <div className="phone-asof" data-remote="stale-mark" role="status" title={`What you see here is from ${new Date(staleSince).toLocaleString()}: it updates by itself when your PC is back.`}>
                <span className="phone-asof-when">{staleLine(staleSince, Date.now())}</span>
                <span className="phone-asof-why"> · {STALE_TAIL}</span>
              </div>
            )}
            <ThreadsPanel key={project.id} project={project} activity={activities[project.id]} orchestratorRunning={running.has(project.id)} onStateChange={setState} openFull groupBy={state.settings.threadGrouping} />
            <PhoneThreadView projectId={project.id} activities={activities} setActivities={setActivities} reload={() => void load()} />
          </>
        ) : (
          pickFirst
        )
      case 'mail':
        return project ? (
          <Suspense fallback={<p className="remote-empty muted">Loading…</p>}>
            <MailPanel key={project.id} project={project} visible={current === 'mail'} />
          </Suspense>
        ) : (
          pickFirst
        )
      case 'evani':
        return (
          <Suspense fallback={<p className="remote-empty muted">Loading…</p>}>
            <EvaniPane visible={current === 'evani'} />
          </Suspense>
        )
      case 'nextsteps':
        return project ? (
          <Suspense fallback={<p className="remote-empty muted">Loading…</p>}>
            <NextStepsPane key={project.id} project={project} visible={current === 'nextsteps'} connected={ready} scope={scope} />
          </Suspense>
        ) : (
          pickFirst
        )
      case 'deck':
        return (
          <Suspense fallback={<p className="remote-empty muted">Loading…</p>}>
            <DeckPane visible={current === 'deck'} scope={scope} />
          </Suspense>
        )
      case 'cleanup':
        return (
          <Suspense fallback={<p className="remote-empty muted">Loading…</p>}>
            <CleanupPane visible={current === 'cleanup'} connected={ready} scope={scope} />
          </Suspense>
        )
    }
  }

  return (
    <div
      className="app remote-app"
      data-scope={scope ?? 'view'}
      data-pane={current}
      data-stale={staleSince !== null ? 'true' : undefined}
      // Desktop gestures (rename on double-click, right-click menus) stay on the desktop.
      onDoubleClickCapture={(e) => e.stopPropagation()}
      onContextMenuCapture={(e) => e.stopPropagation()}
    >
      <header className="remote-top">
        <div className="remote-top-row">
          <PcSwitch connected={ready} top={() => viewportRef.current?.getBoundingClientRect().top ?? 0} />
          <span className="remote-title" data-remote="title">
            {REMOTE_PANES[index].label}
            {project && (current === 'chat' || current === 'threads' || current === 'mail' || current === 'nextsteps') && <span className="remote-subtitle"> · {project.name}</span>}
          </span>
          <span className="remote-spacer" />
          {scope === 'view' && <span className="remote-chip">View only</span>}
          <span className={`remote-link ${ready ? 'on' : 'off'}`} title={ready ? 'Connected to Evani.App' : status.kind === 'offline' ? status.why : ''}>
            {ready ? 'Live' : 'Reconnecting…'}
          </span>
          <NoticeBell count={notices.count} open={noticesOpen} onClick={toggleNotices} />
          <button type="button" className="remote-theme" data-remote="theme" data-choice={themeChoice} onClick={nextTheme} aria-label={`Look: ${REMOTE_THEME_LABEL[themeChoice]}. Tap to change.`}>
            <ThemeIcon choice={themeChoice} />
            <span>{REMOTE_THEME_LABEL[themeChoice]}</span>
          </button>
        </div>
        <nav className="remote-dots" aria-label="Panes">
          {REMOTE_PANES.map((p, i) => (
            <button key={p.id} type="button" className={i === index ? 'on' : ''} data-pane-dot={p.id} aria-label={p.label} aria-current={i === index ? 'page' : undefined} onClick={() => slideTo(i)}>
              <span />
            </button>
          ))}
        </nav>
        <RestartNotice />
      </header>
      <StaleBanner hideKey={updates.reload ? null : updates.staleKey} />
      {!ready && status.kind === 'offline' && (
        <div className="remote-banner remote-banner-offline" data-remote="offline-banner">
          <span>{status.why}</span>
          <button type="button" className="remote-banner-retry" data-remote="try-again" onClick={() => client.retryNow()}>
            Try again
          </button>
        </div>
      )}
      {error && <div className="remote-banner">{error}</div>}
      <div className="remote-viewport" ref={viewportRef}>
        <div className="remote-track" ref={trackRef}>
          {REMOTE_PANES.map((p, i) => (
            <section key={p.id} className="remote-page" data-page={p.id} aria-label={p.label} aria-hidden={i !== index} inert={i !== index}>
              {shouldMount(i, index, visited) ? paneBody(p.id) : null}
            </section>
          ))}
        </div>
      </div>
      {noticesOpen && <NoticeSheet notices={notices} top={sheetTop} viewOnly={scope === 'view'} onOpen={(row) => void openNotice(row)} onClose={() => setNoticesOpen(false)} />}
      <UpdatePrompt offer={updates} />
      <PhoneApprovals store={approvalStore} canAct={scope === 'send'} />
      <AdminApprovals store={adminApprovalStore} canAct={scope === 'send'} />
      <RestartSheet canAct={scope === 'send'} />
      <RestartOverlay status={status} />
    </div>
  )
}

// ---- Keeping up with the PC (shared/remoteUpdate.ts) ----

const CHECK_MS = 5 * 60_000

// Asks the PC which build it serves: a little after the page opens, on every
// (re)connection (the PC restarts when Evani.App updates), when the PC says the phone screens changed
// ('page:changed', after it refreshed the relay's copy), when the phone comes back to the page, and every few
// minutes while it's on show. A different build reloads the page by itself at a safe moment (silentReload.ts):
// nothing is shown and nothing is asked (owner, 2026-11-09).
// Also asks the PC itself (page.build, over the paired connection) which page build it has: a page served by
// the relay can be older than the PC's while the relay's own /version.json still matches it, and then only a
// refresh of the relay's copy helps (shared/relayPage.ts phonePageStale). A PC without that call: no banner.
async function pcPageBuild(): Promise<string | null> {
  try {
    const r = (await client.call('page.build')) as { build?: unknown } | null
    return typeof r?.build === 'string' ? r.build : null
  } catch {
    return null
  }
}

function useUpdateOffer(): UpdateOffer & { staleKey: string | null } {
  const [offer, setOffer] = useState<UpdateOffer>({ reload: false, newApp: null })
  const [staleKey, setStaleKey] = useState<string | null>(null) // set while the banner applies: the build pair it is about
  useEffect(() => {
    const build = pageBuild()
    // Only the Android app is offered a newer app (an APK); the iPhone app updates from its store.
    const shell = appShell(navigator.userAgent)
    const androidShell = shell?.platform === 'android' ? shell.version : null
    let alive = true
    const silent = startSilentReload({ pageBuild, inFlight: () => client.inFlight(), reload: () => location.reload() })
    const check = async (why: 'reconnect' | 'idle' = 'idle') => {
      const [host, pc] = await Promise.all([fetchHostVersion(), client.status().kind === 'ready' ? pcPageBuild() : Promise.resolve(null)])
      if (!alive) return
      if (host) setOffer(updateOffer(build, androidShell, host)) // can't ask: keep what we had
      if (pc && host) setStaleKey(phonePageStale(build, host.build, pc) ? staleHideKey(build, pc) : null) // either unknown: keep what we had
      if (host) silent.seen(host, why)
    }
    const first = setTimeout(() => void check(), 1500)
    const every = setInterval(() => {
      if (document.visibilityState === 'visible') void check()
    }, CHECK_MS)
    const onShow = () => {
      if (document.visibilityState === 'visible') void check()
    }
    document.addEventListener('visibilitychange', onShow)
    const off = client.on('remote:ready', () => void check('reconnect'))
    const offPage = client.on('page:changed', () => void check('idle'))
    return () => {
      alive = false
      silent.stop()
      offPage()
      clearTimeout(first)
      clearInterval(every)
      document.removeEventListener('visibilitychange', onShow)
      off()
    }
  }, [])
  return { ...offer, staleKey }
}

// "This phone screen is older than Evani.App on your PC": a calm strip under the top bar, in the page's own
// flow (it pushes the panes down a little, never covers a control). Hide (in both the older and the newer wording) is
// remembered for that pair of builds (shared/relayPage.ts staleHideKey): it stays hidden until a build really changes.
const PAGES_RELOAD_KEY = 'evani.remote.pagesReloadAt' // one reload per update (never a loop)

// Older than the PC's, and the PC can refresh the relay's copy: nothing shows. The PC refreshes it by itself after
// its update (remote.ts autoRefreshPages; the owner's choice, 2026-11-09: "Yes, refresh it by itself") and then
// tells the phone ('page:changed'), which reloads by itself (silentReload.ts). Only if that refresh failed does
// "Update phone screens" (shared/phonePages.ts) show, which starts it again at once (no Yes/No). The PC does the update
// (pages.update, send scope: only a paired phone allowed to act); this polls pages.status, shows "Updating phone screens…",
// and reloads once the PC says it is done (the relay then serves the new screens). When the PC can't refresh it, it only
// says so. When the PC says the relay's copy is NEWER than its own, or has no such call (an older PC: this page is the
// newer one), it only says so: no button.
function StaleBanner({ hideKey }: { hideKey: string | null }) {
  const stale = hideKey !== null
  const [hiddenKey, setHiddenKey] = useState<string | null>(() => {
    try {
      return localStorage.getItem(STALE_HIDDEN_STORE)
    } catch {
      return null
    }
  })
  const hidden = staleHidden(hiddenKey, hideKey)
  const [pages, setPages] = useState<PagesState | null | undefined>(undefined) // undefined: not asked yet; null: an older PC
  const [error, setError] = useState('')
  const pressed = useRef(false) // this page started it (or saw it running): only then does "done" mean reload
  const running = pages?.phase === 'running'
  useEffect(() => {
    if (!stale) return
    let alive = true
    const look = async () => {
      try {
        const next = cleanPagesState(await client.call('pages.status'))
        if (alive) setPages(next)
      } catch {
        if (alive) setPages(null)
      }
    }
    void look()
    if (!running) return () => void (alive = false)
    const timer = setInterval(() => void look(), 3000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [stale, running])
  useEffect(() => {
    if (pages?.phase === 'running') pressed.current = true
    if (pages?.phase !== 'done' || !pressed.current) return
    pressed.current = false
    try {
      const last = Number(sessionStorage.getItem(PAGES_RELOAD_KEY) ?? 0)
      if (Date.now() - last < 60_000) return
      sessionStorage.setItem(PAGES_RELOAD_KEY, String(Date.now()))
    } catch {
      // Private mode: reload once anyway.
    }
    location.reload()
  }, [pages])
  if (!stale || hidden || pages === undefined) return null
  // The PC refreshes the relay's copy itself (or is doing it): nothing to show, the page reloads by itself after.
  if (pages && pages.relay !== 'newer' && pages.available && pages.phase !== 'failed') return null
  const hide = () => {
    setHiddenKey(hideKey)
    try {
      if (hideKey) localStorage.setItem(STALE_HIDDEN_STORE, hideKey)
    } catch {
      // Private mode: hidden until the page reloads.
    }
  }
  const newer = pages === null || pages.relay === 'newer'
  const go = async () => {
    setError('')
    pressed.current = true
    try {
      const next = cleanPagesState(await client.call('pages.update'))
      if (next) setPages(next)
    } catch (e) {
      pressed.current = false
      setError(e instanceof Error && e.message ? e.message : PAGES_WORDS.failed)
    }
  }
  if (newer) {
    return (
      <div className="remote-stale" role="status" data-remote="update-stale">
        <span>{pages?.relay === 'newer' && pages.line ? pages.line : RELAY_PAGE_WORDS.phoneNewer}</span>
        <button type="button" className="remote-stale-hide" onClick={hide} data-remote="update-stale-hide">
          {RELAY_PAGE_WORDS.phoneDismiss}
        </button>
      </div>
    )
  }
  const line = error || (pages && (running || !pages.available || pages.phase === 'failed') ? pages.line : '')
  return (
    <div className="remote-stale" role="status" data-remote="update-stale">
      <span>{running ? PAGES_WORDS.running : RELAY_PAGE_WORDS.phone}</span>
      <button type="button" className="remote-stale-hide remote-stale-primary" disabled={!pages?.available || running} onClick={() => void go()} data-remote="update-pages">
        {PAGES_WORDS.button}
      </button>
      <button type="button" className="remote-stale-hide" onClick={hide} data-remote="update-stale-hide">
        {RELAY_PAGE_WORDS.phoneDismiss}
      </button>
      {line && <small className="remote-stale-line" data-remote="update-pages-line">{line}</small>}
    </div>
  )
}

// A newer page needs no prompt (it loads by itself: silentReload.ts); only a newer Android app is offered here.
function UpdatePrompt({ offer }: { offer: UpdateOffer }) {
  const [laterApp, setLaterApp] = useState(false)
  if (!offer.newApp || laterApp) return null
  return (
    <div className="remote-updates" role="status">
      {offer.newApp && !laterApp && (
        <div className="remote-update" data-remote="update-app">
          <span>A newer Evani Remote app is on your PC.</span>
          <a href={offer.newApp} className="remote-update-get">
            Get the new app
          </a>
          <button type="button" className="remote-update-later" onClick={() => setLaterApp(true)} aria-label="Not now">
            Later
          </button>
        </div>
      )}
    </div>
  )
}

function ThemeIcon({ choice }: { choice: RemoteThemeChoice }) {
  const d =
    choice === 'dark'
      ? 'M15 11.5A6 6 0 0 1 8.5 5a6 6 0 1 0 6.5 6.5z'
      : choice === 'light'
        ? 'M10 6.5a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7zM10 2v2M10 16v2M2 10h2M16 10h2M4.3 4.3l1.4 1.4M14.3 14.3l1.4 1.4M4.3 15.7l1.4-1.4M14.3 5.7l1.4-1.4'
        : choice === 'sticker'
          ? 'M4 4h9l3 3v9H4zM13 4v3h3'
          : choice === 'sticker-dark'
            ? 'M4 4h9l3 3v9H4zM13 4v3h3M12.5 13.2A3.2 3.2 0 0 1 9 9.6a3.2 3.2 0 1 0 3.5 3.6z'
            : 'M10 3a7 7 0 1 0 0 14zM10 3a7 7 0 0 1 0 14'
  return (
    <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
      <path d={d} stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

// Before the panes: pairing, or why there's nothing to show yet.
function Gate({ status, error, handoff }: { status: ClientStatus; error: string; handoff: Handoff | null }) {
  // Connecting: says which way it is trying (the relay or the home network), when known.
  let route: RemoteRoute | null = null
  try {
    route = currentRoute()
  } catch {
    route = null
  }
  // With several PCs, which one it is reaching (the top-left PC button switches).
  const pcs = pcsNow()
  let title = pcs.pcs.length > 1 ? `Connecting to ${pcLabel(pcs, pcs.active)}…` : 'Connecting to your PC…'
  let body: React.ReactNode = (
    <p className="muted" data-remote="connecting-route">
      {route ? `Connecting ${ROUTE_WORDS[route]}. This takes a moment.` : 'This takes a moment.'}
    </p>
  )
  const inApp = appShellVersion(navigator.userAgent) !== null
  // In the Android app: "Pair again" opens its QR scanner (android/remote/,
  // the evani-remote://scan link). A phone with no pairing goes there by itself.
  const unpairedInApp = inApp && status.kind === 'unpaired' && !handoff
  useEffect(() => {
    if (unpairedInApp) console.log(APP_SCAN_TAG)
  }, [unpairedInApp])
  const scanAgain = (
    <a className="remote-gate-button primary" data-remote="scan-again" href={APP_SCAN_LINK}>
      {status.kind === 'unpaired' ? 'Scan the QR code' : 'Pair again'}
    </a>
  )
  if (handoff) {
    title = 'Pair this phone'
    body = (
      <>
        <p className="muted">Pair the Evani Remote app, or use Evani Remote here in the browser.</p>
        <a className="remote-gate-button primary" data-remote="open-app" href={handoff.link}>
          Open in the Evani Remote app
        </a>
        <button type="button" className="remote-gate-button" data-remote="use-browser" onClick={handoff.here}>
          Use it in this browser
        </button>
        <p className="muted small">No app yet? The first button gets it from your PC. The code works for 2 minutes.</p>
      </>
    )
  } else if (status.kind === 'unpaired') {
    title = 'Pair this phone'
    body = inApp ? (
      <>
        <p className="muted">On your PC, open Evani.App, then Settings › Evani Remote, and scan the QR code there.</p>
        {scanAgain}
      </>
    ) : (
      <p className="muted">On your PC, open Evani.App, then Settings › Evani Remote, and scan the QR code there with this phone’s camera.</p>
    )
  } else if (status.kind === 'waiting') {
    title = 'Pairing with your PC…'
    body = <p className="muted">This takes a moment.</p>
  } else if (status.kind === 'refused') {
    title = 'Not connected'
    body = (
      <>
        <p className="muted">{status.why}</p>
        {inApp && scanAgain}
      </>
    )
  } else if (status.kind === 'offline') {
    title = pcs.pcs.length > 1 ? `Can’t reach ${pcLabel(pcs, pcs.active)}` : status.pcOff ? 'Can’t reach your PC' : 'Can’t reach Evani.App'
    body = (
      <>
        <p className="muted" data-remote="offline-why">{status.why}</p>
        <button type="button" className="remote-gate-button primary" data-remote="try-again" onClick={() => client.retryNow()}>
          Try again
        </button>
        {inApp && (
          <a className="remote-gate-button" data-remote="scan-again" href={APP_SCAN_LINK}>
            Pair again
          </a>
        )}
      </>
    )
  } else if (status.kind === 'ready') {
    title = 'Loading…'
    body = error ? <p className="muted">{error}</p> : null
  }
  return (
    <div className="remote-gate-card" data-remote="gate">
      <img className="remote-logo" src="/icon-512.png" alt="" width={56} height={56} onError={(e) => (e.currentTarget.hidden = true)} />
      <h1>{title}</h1>
      {body}
    </div>
  )
}

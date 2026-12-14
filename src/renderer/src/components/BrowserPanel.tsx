// The Browser tab: any web page (your dev server or any site), and marking it
// up for the orchestrator. Mark up → Element (click a part of the page), Area
// (drag a box) or Text (select words), each with a note; then "Send to
// orchestrator" sends the notes and a screenshot with their numbers on it.
//
// Each project has its own pages, like the other tabs, one per tab of the strip
// at the top ("+" or Ctrl+T opens one, × or Ctrl+W closes it, Ctrl+Tab and
// Ctrl+Shift+Tab move between them): each with its own address, history and
// marks (browserStore.ts). All tabs share one session, so sign-ins carry
// across. The toolbar, mark-up and Monitor work on the active tab; the screen
// size is the project's. Each page itself is a separate, locked-down view
// drawn by the main process (src/main/browser.ts) over the placeholder below.
// This component keeps it lined up: it sends the project and the placeholder's
// position every time it changes, and hides the page while another tab is open
// or anything of Evani.App's (a dialog, EVANI AI, a popover) is on top of it, so the
// page never covers Evani.App.

import { useEffect, useRef, useState } from 'react'
import type { AppState, Project } from '../../../shared/types'
import type { DevServer } from '../../../shared/viewer'
import { MARK_LABELS, clip, isFavicon, type BrowserMark, type BrowserPageState, type MarkupMode, type MonitorStatus } from '../../../shared/browser'
import { MAX_BROWSER_TABS, pageKey, tabLabel } from '../../../shared/browserTabs'
import { CUSTOM_MAX, CUSTOM_MIN, FRAME_PAD, deviceChoices, emulatedScreen, fitDevice, viewportLabel, type BrowserViewport } from '../../../shared/browserViewport'
import { KILLED_TEXT, heaviness, isKillKey, loadLabel, reloadButton, type PageLoad } from '../../../shared/browserLoad'
import { api } from '../util'
import { useProjectProcs } from '../procStore'
import { RevealButton, pickReveal, useReveal } from './RevealButton'
import { pageChangeCount, watchPageChanges } from '../viewSlot'
import {
  browserTab,
  closeTab,
  cycleTabs,
  killPage,
  newTab,
  openFromElsewhere,
  selectTab,
  useBrowserTabs,
  cancelLeave,
  clearMarks,
  confirmLeave,
  deepRecord,
  dismissMonitor,
  dismissNotice,
  editMark,
  go,
  lastBrowserUrl,
  loadBrowserState,
  loadViewport,
  navigate,
  openMonitorFolder,
  removeMark,
  revealMark,
  sendMarks,
  sendThenLeave,
  setComment,
  setMode,
  setViewport,
  takePendingUrl,
  tellOrchestrator,
  toggleMonitor,
  useBrowser,
  usePendingUrl
} from '../browserStore'
import '../browser.css'
import Dictate from './Dictate'
import PasswordSavePrompt from './PasswordSavePrompt'
import { useImageAttach } from '../useImageAttach'
import { ImageBox, ImagePickButton } from './ImageAttach'

interface Props {
  project: Project
  visible: boolean
  onStateChange?: (state: AppState) => void
}

// Evani.App's own overlays that may sit over the page.
// (Anything else on top is found by sampling what's drawn over the placeholder.)
const OVERLAYS = [
  '.modal-backdrop',
  '.lightbox',
  '.tess',
  '.update-notice',
  '.viewer-panel.expanded',
  '.transcript-backdrop',
  '.menu',
  '.context-menu',
  '.context-meter-menu',
  '.chrome-popover',
  '.account-menu',
  '.dictate-bubble',
  '[role="dialog"]',
  '[role="menu"]',
  '[role="listbox"]'
].join(', ')

const TOOLS: { mode: Exclude<MarkupMode, 'off'>; label: string; hint: string; title: string }[] = [
  { mode: 'element', label: 'Element', hint: 'Point at part of the page and click it.', title: 'Mark one part of the page: point at it and click' },
  { mode: 'area', label: 'Area', hint: 'Drag a box around anything.', title: 'Mark an area: drag a box around it' },
  { mode: 'text', label: 'Text', hint: 'Select words on the page (or double-click one).', title: 'Mark some words: select them on the page' }
]

const SECURITY: Record<string, { label: string; title: string }> = {
  secure: { label: '🔒', title: 'Secure connection (https)' },
  insecure: { label: 'Not secure', title: 'This page isn’t encrypted (http). Don’t type passwords here.' },
  local: { label: 'Local', title: 'A page on this computer' }
}

const overlaps = (a: DOMRect, b: DOMRect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom

// Is anything of Evani.App's drawn over the placeholder?
function isCovered(el: HTMLElement, r: DOMRect): boolean {
  for (const o of document.querySelectorAll(OVERLAYS)) {
    if (o.contains(el)) continue // around the tab, not on top of it
    const b = o.getBoundingClientRect()
    if (b.width && b.height && overlaps(b, r)) return true
  }
  for (const fx of [0.01, 0.25, 0.5, 0.75, 0.99]) {
    for (const fy of [0.01, 0.25, 0.5, 0.75, 0.99]) {
      const top = document.elementFromPoint(r.left + r.width * fx, r.top + r.height * fy)
      if (top && top !== el && !el.contains(top)) return true
    }
  }
  return false
}

function target(m: BrowserMark): string {
  if (m.kind === 'text') return `“${clip(m.text ?? '', 60)}”`
  if (m.kind === 'area') return `Box in ${m.selector}`
  return m.selector
}

function NoteBox({ projectId, mark }: { projectId: string; mark: BrowserMark }) {
  return (
    <Dictate>
      <textarea
        className="browser-note"
        data-slash={projectId}
        autoFocus
        rows={2}
        placeholder="What should change here? (Enter to save)"
        value={mark.comment}
        onChange={(e) => setComment(projectId, mark.id, e.target.value)}
        onBlur={() => editMark(projectId, null)}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Escape' || (e.key === 'Enter' && !e.shiftKey)) {
            e.preventDefault()
            editMark(projectId, null)
          }
        }}
      />
    </Dictate>
  )
}

// The axe (Kill page), drawn so it looks the same everywhere.
function AxeIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" style={{ display: 'block' }}>
      <path d="M3 14.5 L10.2 4.3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" fill="none" />
      <path d="M8.2 2.2 C10.4 0.9 13.6 1.6 14.9 4.2 C13.2 4.3 11.9 5.3 11.3 6.9 Z" fill="currentColor" />
    </svg>
  )
}

// How heavy the page is, every 2 seconds while the tab shows it (cheap: the
// page's process figures, which the browser keeps anyway).
function usePageLoad(projectId: string, on: boolean): PageLoad | null {
  const [load, setLoad] = useState<PageLoad | null>(null)
  useEffect(() => {
    setLoad(null)
    if (!on) return
    let alive = true
    let timer = 0
    const tick = async () => {
      const next = await api.browserLoad(projectId).catch(() => null)
      if (!alive) return
      setLoad(next)
      timer = window.setTimeout(tick, 2000)
    }
    // The first figure for CPU is always 0: start a moment in.
    timer = window.setTimeout(tick, 600)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [projectId, on])
  return load
}

// Monitor: watch the page (mainly games) without slowing it, and save a report
// for the orchestrator. The button shows the live frame rate and errors while on;
// its menu has Deep record.
function monitorLive(m: MonitorStatus | null): string {
  if (!m) return ''
  if (m.state === 'starting') return 'Starting…'
  if (m.state === 'saving') return 'Saving…'
  if (m.state !== 'on') return ''
  const parts: string[] = []
  parts.push(typeof m.fps === 'number' ? `${Math.round(m.fps)} FPS` : '… FPS')
  const errors = m.errors ?? 0
  parts.push(errors === 1 ? '1 error' : `${errors} errors`)
  if (m.deep === 'recording') parts.push(`Deep record ${m.deepSeconds ?? 0} s`)
  else if (m.deep === 'saving') parts.push('saving Deep record…')
  return parts.join(' · ')
}

function MonitorControl({ projectId, monitor, canStart }: { projectId: string; monitor: MonitorStatus | null; canStart: boolean }) {
  const [menu, setMenu] = useState(false)
  const box = useRef<HTMLSpanElement>(null)
  const on = !!monitor && (monitor.state === 'starting' || monitor.state === 'on' || monitor.state === 'saving')
  const live = monitorLive(monitor)
  const deepBusy = monitor?.deep === 'recording' || monitor?.deep === 'saving'
  useEffect(() => {
    if (!menu) return
    const close = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setMenu(false)
    }
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setMenu(false)
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', esc)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', esc)
    }
  }, [menu])
  return (
    <span className="browser-monitor" ref={box}>
      <button
        className={on ? 'browser-monitor-button on' : 'browser-monitor-button'}
        disabled={(!on && !canStart) || monitor?.state === 'saving'}
        aria-pressed={on}
        aria-label={on ? 'Stop monitor' : 'Monitor'}
        onClick={() => toggleMonitor(projectId)}
        title={
          on
            ? 'Stop Monitor and save the report into this project for its orchestrator'
            : 'Monitor this page without slowing it: frame rate, stutters, errors, memory and graphics. Saves a report into this project for its orchestrator.'
        }
      >
        <span className="browser-monitor-dot" aria-hidden="true" />
        <span className="browser-monitor-label">{on ? 'Stop monitor' : 'Monitor'}</span>
        {live &&<span className="browser-monitor-live">{live}</span>}
      </button>
      <button
        className="browser-monitor-more"
        aria-haspopup="menu"
        aria-expanded={menu}
        disabled={!on && !canStart}
        title="More Monitor choices"
        onClick={() => setMenu(!menu)}
      >
        ▾
      </button>
      {menu && (
        <div className="menu browser-monitor-menu" role="menu">
          <button
            role="menuitem"
            disabled={deepBusy || monitor?.state === 'saving'}
            onClick={() => {
              setMenu(false)
              deepRecord(projectId)
            }}
          >
            Deep record (for hard problems)
            <span className="muted small">A detailed 30-second recording of everything the page does, added to the report. Only when the report alone isn’t enough: it’s bigger, and the page may run a little slower while it records.</span>
          </button>
        </div>
      )}
    </span>
  )
}

// Unhide browser: this project's hidden test browser (one its tests started out of
// sight), shown on screen or watched live. Nothing here while it has none.
function HiddenBrowserButton({ projectId, projectName, visible }: { projectId: string; projectName: string; visible: boolean }) {
  const group = useProjectProcs(projectId)
  const pids = (group?.items ?? []).filter((i) => i.kind === 'browser').map((i) => i.pid)
  const info = pickReveal(useReveal(pids, visible))
  const row = (group?.items ?? []).find((i) => i.pid === info?.pid)
  return info ? <RevealButton info={info} where={projectName} className="browser-reveal" ask={{ projectId, startedAt: row?.startedAt ?? 0, label: row?.label }} /> : null
}

const DEVICES = deviceChoices()

// The screen size: fit to the panel, a phone or tablet, or a custom size; turn it; how big it's shown.
function ViewportPicker({ projectId, viewport, scale }: { projectId: string; viewport: BrowserViewport; scale: number | null }) {
  const screen = emulatedScreen(viewport)
  const [w, setW] = useState(String(viewport.width ?? 1280))
  const [h, setH] = useState(String(viewport.height ?? 800))
  useEffect(() => {
    setW(String(viewport.width ?? 1280))
    setH(String(viewport.height ?? 800))
  }, [viewport.width, viewport.height])
  const commit = () => {
    const width = Number(w)
    const height = Number(h)
    if (Number.isFinite(width) && Number.isFinite(height)) setViewport(projectId, { ...viewport, device: 'custom', width, height })
  }
  const size = (e: React.KeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation()
    if (e.key === 'Enter') commit()
  }
  return (
    <span className="browser-viewport">
      <select
        value={viewport.device}
        title="Screen size: fit the page to the panel, or see it as a phone or tablet (emulated: touch, mobile layout)"
        onChange={(e) => {
          const device = e.target.value
          if (device === 'custom') setViewport(projectId, { device, width: screen?.width ?? 1280, height: screen?.height ?? 800, orientation: 'portrait' })
          else setViewport(projectId, { device, orientation: viewport.orientation })
        }}
      >
        <option value="fit">Fit to panel</option>
        <optgroup label="Phones">
          {DEVICES.phones.map((d) => (
            <option key={d.id} value={d.id}>
              {d.label} ({d.width}×{d.height})
            </option>
          ))}
        </optgroup>
        <optgroup label="Tablets">
          {DEVICES.tablets.map((d) => (
            <option key={d.id} value={d.id}>
              {d.label} ({d.width}×{d.height})
            </option>
          ))}
        </optgroup>
        <option value="custom">Custom size…</option>
      </select>
      {viewport.device === 'custom' && (
        <>
          <input className="browser-size" type="number" min={CUSTOM_MIN} max={CUSTOM_MAX} value={w} onChange={(e) => setW(e.target.value)} onBlur={commit} onKeyDown={size} title="Width (CSS pixels)" />
          ×
          <input className="browser-size" type="number" min={CUSTOM_MIN} max={CUSTOM_MAX} value={h} onChange={(e) => setH(e.target.value)} onBlur={commit} onKeyDown={size} title="Height (CSS pixels)" />
        </>
      )}
      <button
        className="icon-button"
        disabled={!screen}
        onClick={() => setViewport(projectId, { ...viewport, orientation: viewport.orientation === 'portrait' ? 'landscape' : 'portrait' })}
        title={screen ? `Turn it (now ${viewport.orientation})` : 'Turn it (pick a phone, tablet or custom size first)'}
      >
        ⟲
      </button>
      {scale !== null && (
        <span className="browser-zoom muted small" title="Shown at this size to fit the panel; the page itself sees the full device size">
          {Math.round(scale * 100)}%
        </span>
      )}
    </span>
  )
}

// A tab's icon: the site's own (a small picture the page gave), else its first letter.
function TabIcon({ page, label }: { page: BrowserPageState; label: string }) {
  if (isFavicon(page.favicon)) return <img className="browser-tab-icon" src={page.favicon} alt="" draggable={false} />
  const letter = page.url ? (label.match(/[A-Za-z0-9]/)?.[0] ?? '•').toUpperCase() : '+'
  return (
    <span className="browser-tab-icon letter" aria-hidden="true">
      {letter}
    </span>
  )
}

// Ctrl+T, Ctrl+W, Ctrl+Tab, Ctrl+Shift+Tab (and Ctrl+PageDown/PageUp): which, or null.
function tabKey(e: KeyboardEvent): 'new' | 'close' | 'next' | 'prev' | null {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return null
  const k = e.key.toLowerCase()
  if (k === 't' && !e.shiftKey) return 'new'
  if (k === 'w' && !e.shiftKey) return 'close'
  if (k === 'tab') return e.shiftKey ? 'prev' : 'next'
  if (k === 'pagedown' && !e.shiftKey) return 'next'
  if (k === 'pageup' && !e.shiftKey) return 'prev'
  return null
}

export default function BrowserPanel({ project, visible, onStateChange }: Props) {
  const pid = project.id
  const strip = useBrowserTabs(pid)
  const pageId = pageKey(pid, strip.active) // the active tab: the toolbar, marks and Monitor work on it
  const s = useBrowser(pageId)
  const viewport = useBrowser(pid).viewport // the project's, for all its tabs
  const tabList = useRef<HTMLDivElement>(null)
  const pendingUrl = usePendingUrl()
  const [address, setAddress] = useState(s.page.url)
  const [typing, setTyping] = useState(false)
  const [wide, setWide] = useState(true)
  const [servers, setServers] = useState<DevServer[] | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  // Pictures to send with the notes (the Send bar); a project's own, so cleared when it changes.
  const attach = useImageAttach()
  useEffect(() => attach.clear(), [pid]) // eslint-disable-line react-hooks/exhaustive-deps
  const slot = useRef<HTMLDivElement>(null)
  const [area, setArea] = useState({ width: 0, height: 0 })
  const viewportNow = useRef(viewport)
  viewportNow.current = viewport
  const screen = emulatedScreen(viewport)
  const device = screen && area.width > 0 && area.height > 0 ? fitDevice(area, screen) : null
  const body = useRef<HTMLDivElement>(null)
  const addressInput = useRef<HTMLInputElement>(null)
  const hasPage = !!s.page.url
  const killed = !!s.page.killed
  const canMark = hasPage && !s.page.crashed && !killed && !s.sending
  const load = usePageLoad(pageId, visible && hasPage && !killed && !s.page.crashed)
  const last = hasPage ? null : lastBrowserUrl(pid)

  // This project's tabs and pages as they are now.
  useEffect(() => {
    loadBrowserState(pid)
    loadViewport(pid)
  }, [pid])

  // Another tab shown (or the project's panel goes): stop marking on the one that was;
  // the address bar shows the new tab's address; the strip scrolls to it.
  useEffect(() => {
    setTyping(false)
    setAddress(browserTab(pageId).page.url)
    tabList.current?.querySelector('.browser-tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    return () => {
      if (browserTab(pageId).mode !== 'off') setMode(pageId, 'off')
    }
  }, [pageId])

  // The address bar follows the page unless you're typing in it.
  useEffect(() => {
    if (!typing) setAddress(s.page.url)
  }, [s.page.url, typing])

  // Ctrl+L (in the page or here): the address bar.
  useEffect(() => {
    if (s.focusAddress && visible) addressInput.current?.select()
  }, [s.focusAddress])

  // A page asked for from elsewhere ("Open in Browser tab").
  useEffect(() => {
    if (!visible || !pendingUrl) return
    const url = takePendingUrl(pid)
    if (url) openFromElsewhere(pid, url)
  }, [visible, pendingUrl, pid])

  // No page yet: offer this project's running dev servers.
  useEffect(() => {
    if (hasPage || servers) return
    api
      .viewerDevServers(project.id)
      .then((found) => setServers(found.filter((x) => x.running)))
      .catch(() => setServers([]))
  }, [project.id, hasPage])

  // The tab's size, for the device frame.
  useEffect(() => {
    const el = slot.current
    if (!el) return
    const observer = new ResizeObserver(() => setArea({ width: el.clientWidth, height: el.clientHeight }))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  // Side list beside the page when there's room, else below it.
  useEffect(() => {
    const el = body.current
    if (!el) return
    const observer = new ResizeObserver(() => setWide(el.clientWidth >= 720))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  // Keep the page over the placeholder: every frame, compare where it is; check
  // what's on top of it a few times a second and whenever the window's content changes.
  useEffect(() => {
    if (!visible) {
      void api.browserBounds(pid, null).catch(() => {})
      return
    }
    let raf = 0
    let last = ''
    let frame = 0
    let seen = pageChangeCount()
    let covered = false
    const stopWatching = watchPageChanges() // the window's content changing (shared, viewSlot.ts)
    const tick = () => {
      const el = slot.current
      let rect: { x: number; y: number; width: number; height: number } | null = null
      if (seen !== pageChangeCount()) {
        seen = pageChangeCount()
        frame = 0 // something changed: check now
      }
      if (el && document.visibilityState === 'visible') {
        const r = el.getBoundingClientRect()
        if (r.width >= 2 && r.height >= 2) {
          if (frame++ % 6 === 0) covered = isCovered(el, r)
          if (!covered) rect = { x: r.left, y: r.top, width: r.width, height: r.height }
          // A phone, tablet or custom size: the device's screen, centred and scaled to fit.
          const emulated = emulatedScreen(viewportNow.current)
          if (rect && emulated) {
            const d = fitDevice({ width: r.width, height: r.height }, emulated)
            rect = { x: r.left + d.x, y: r.top + d.y, width: d.width, height: d.height }
          }
        }
      }
      const key = rect ? `${rect.x.toFixed(1)},${rect.y.toFixed(1)},${rect.width.toFixed(1)},${rect.height.toFixed(1)}` : 'hidden'
      if (key !== last) {
        last = key
        void api.browserBounds(pid, rect).catch(() => {})
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(raf)
      stopWatching()
      void api.browserBounds(pid, null).catch(() => {})
    }
  }, [visible, pid])

  // Esc leaves mark-up mode (or closes "Leave this page?"); Ctrl+L goes to the address bar.
  // The tab keys (Ctrl+T, Ctrl+W, Ctrl+Tab, Ctrl+Shift+Tab) only while the keyboard is in this
  // Browser tab (its toolbar, strip or notes; in the page itself they come as 'key' events).
  useEffect(() => {
    if (!visible) return
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      const inField = !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)
      const tabAction = tabKey(e)
      if (tabAction) {
        if (!t?.closest?.('.browser-panel') || document.querySelector('.modal-backdrop')) return
        e.preventDefault()
        e.stopPropagation()
        if (tabAction === 'new') newTab(pid)
        else if (tabAction === 'close') closeTab(pageId)
        else cycleTabs(pid, tabAction === 'next' ? 1 : -1)
      } else if (isKillKey(e)) {
        e.preventDefault()
        killPage(pageId)
      } else if (e.key === 'Escape' && !inField && !document.querySelector('.modal-backdrop')) {
        if (browserTab(pageId).leave) cancelLeave(pageId)
        else if (browserTab(pageId).mode !== 'off') setMode(pageId, 'off')
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'l' && !e.shiftKey && !e.altKey) {
        e.preventDefault()
        addressInput.current?.select()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [visible, pid, pageId])

  const showInChat = async (projectId: string) => {
    if (projectId !== project.id) {
      try {
        const next = await api.selectProject(projectId)
        onStateChange?.(next)
      } catch {
        return
      }
    }
    setTimeout(() => {
      document.querySelector('.chat-scroll')?.scrollTo({ top: 1e9, behavior: 'smooth' })
      ;(document.querySelector('.composer textarea') as HTMLTextAreaElement | null)?.focus()
    }, 80)
  }

  const security = SECURITY[s.page.security]
  const tool = TOOLS.find((t) => t.mode === s.mode)
  const showList = s.mode !== 'off' || s.marks.length > 0

  return (
    <div className="browser-panel">
      <div className="browser-tabs">
        <div className="browser-tab-list" role="tablist" aria-label="Browser tabs" ref={tabList}>
          {strip.tabs.map((t) => {
            const label = tabLabel(t.page)
            const active = t.id === strip.active
            return (
              <div
                key={t.id}
                role="tab"
                tabIndex={0}
                aria-selected={active}
                className={active ? 'browser-tab active' : 'browser-tab'}
                title={t.page.url ? `${label}\n${t.page.url}` : label}
                onClick={() => selectTab(pid, t.id)}
                onMouseDown={(e) => {
                  // Middle-click closes it, as in other browsers.
                  if (e.button === 1) {
                    e.preventDefault()
                    closeTab(pageKey(pid, t.id))
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    selectTab(pid, t.id)
                  }
                }}
              >
                <TabIcon page={t.page} label={label} />
                <span className="browser-tab-title ellipsis">{label}</span>
                {t.page.loading && <span className="browser-tab-busy" aria-label="Loading" />}
                <button
                  className="browser-tab-close"
                  title="Close tab (Ctrl+W)"
                  aria-label={`Close ${label}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    closeTab(pageKey(pid, t.id))
                  }}
                >
                  ×
                </button>
              </div>
            )
          })}
        </div>
        <button
          className="icon-button browser-tab-new"
          onClick={() => newTab(pid)}
          disabled={strip.tabs.length >= MAX_BROWSER_TABS}
          title={strip.tabs.length >= MAX_BROWSER_TABS ? `${MAX_BROWSER_TABS} tabs is the most the Browser keeps open. Close one to open another.` : 'New tab (Ctrl+T)'}
          aria-label="New tab"
        >
          +
        </button>
      </div>
      <div
        className="browser-toolbar"
        onKeyDown={(e) => {
          // Esc on the toolbar's buttons: stop loading.
          if (e.key === 'Escape' && browserTab(pageId).page.loading) {
            e.preventDefault()
            go(pageId, 'stop')
          }
        }}
      >
        <button className="icon-button" disabled={!s.page.canGoBack} onClick={() => go(pageId, 'back')} title="Back (Alt+Left)">
          ←
        </button>
        <button className="icon-button" disabled={!s.page.canGoForward} onClick={() => go(pageId, 'forward')} title="Forward (Alt+Right)">
          →
        </button>
        {reloadButton(s.page) === 'stop' ? (
          <button className="icon-button" onClick={() => go(pageId, 'stop')} title="Stop loading (Esc)">
            ✕
          </button>
        ) : (
          <button className="icon-button" disabled={!hasPage} onClick={() => go(pageId, 'reload')} title="Reload (F5)">
            ⟳
          </button>
        )}
        <button className="icon-button browser-kill" disabled={!hasPage || killed} onClick={() => killPage(pageId)} title="Kill page: stop it now and free its memory and graphics (Ctrl+Shift+K)" aria-label="Kill page">
          <AxeIcon />
        </button>
        {load && hasPage && !killed && (
          <span className={`browser-heavy ${heaviness(load)}`} title={loadLabel(load).title}>
            {loadLabel(load).text}
          </span>
        )}
        <form
          className="browser-address"
          onSubmit={(e) => {
            e.preventDefault()
            setTyping(false)
            addressInput.current?.blur()
            navigate(pageId, address)
          }}
        >
          {security && (
            <span className={`browser-security ${s.page.security}`} title={security.title}>
              {security.label}
            </span>
          )}
          <input
            ref={addressInput}
            value={address}
            spellCheck={false}
            placeholder="Type an address, like example.com or localhost:5173"
            title={s.page.title || undefined}
            onChange={(e) => {
              setTyping(true)
              setAddress(e.target.value)
            }}
            onFocus={(e) => e.currentTarget.select()}
            onBlur={() => setTyping(false)}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (isKillKey(e)) {
                e.preventDefault()
                killPage(pageId)
              } else if (e.key === 'Escape') {
                if (s.page.loading) go(pageId, 'stop')
                setTyping(false)
                setAddress(s.page.url)
                e.currentTarget.blur()
              }
            }}
          />
        </form>
        <button className="icon-button" disabled={!hasPage} onClick={() => api.browserOpenExternal(s.page.url)} title="Open this page in your normal browser">
          ↗
        </button>
      </div>

      <div className="browser-markbar">
        {s.mode === 'off' ? (
          <>
            <ViewportPicker projectId={pid} viewport={viewport} scale={device ? device.scale : null} />
            <span className="browser-title ellipsis" title={s.page.title}>
              {hasPage ? s.page.title || s.page.url : 'No page open'}
            </span>
            <span className="spacer" />
            <HiddenBrowserButton projectId={pid} projectName={project.name} visible={visible} />
            <MonitorControl projectId={pageId} monitor={s.monitor} canStart={hasPage && !s.page.crashed && !killed} />
            <button
              className="browser-markup-button"
              disabled={!canMark}
              onClick={() => setMode(pageId, 'element')}
              title="Mark up this page: point at parts of it, draw boxes or select words, each with a note"
            >
              ✎ Mark up
            </button>
          </>
        ) : (
          <>
            <span className="browser-tools">
              {TOOLS.map((t) => (
                <button key={t.mode} className={s.mode === t.mode ? 'seg active' : 'seg'} onClick={() => setMode(pageId, t.mode)} title={t.title}>
                  {t.label}
                </button>
              ))}
            </span>
            <span className="muted small ellipsis">{tool?.hint}</span>
            <span className="spacer" />
            <HiddenBrowserButton projectId={pid} projectName={project.name} visible={visible} />
            <MonitorControl projectId={pageId} monitor={s.monitor} canStart={hasPage && !s.page.crashed && !killed} />
            <button onClick={() => setMode(pageId, 'off')} title="Stop marking up (Esc). Your notes stay until you send or clear them.">
              Done <kbd>Esc</kbd>
            </button>
          </>
        )}
      </div>
      <div className={s.page.loading ? 'browser-loading on' : 'browser-loading'} />

      {s.leave && (
        <div className="banner">
          {s.leave.kind === 'close' ? 'Close this tab?' : 'Leave this page?'} Your {s.marks.length === 1 ? 'note' : `${s.marks.length} notes`} on it will be lost.
          <span className="spacer" />
          <button onClick={() => void sendThenLeave(pageId, project.name, attach.payload()).then((ok) => ok && attach.clear())} title="Send your notes to the orchestrator, then go">
            Send them first
          </button>
          <button className="danger" onClick={() => confirmLeave(pageId)}>
            {s.leave.kind === 'close' ? 'Close tab' : 'Leave page'}
          </button>
          <button onClick={() => cancelLeave(pageId)}>Stay</button>
        </div>
      )}
      {/* "Save this login?" after you sign in on the page (passwordVault.ts). */}
      <PasswordSavePrompt projectId={pid} />
      {s.page.error && (
        <div className="error-line row">
          <span>{s.page.error}</span>
          <span className="spacer" />
          <button onClick={() => go(pageId, 'reload')}>Try again</button>
        </div>
      )}
      {s.monitor?.state === 'saved' && (
        <div className="info-line row browser-monitor-note">
          <span>
            {s.monitor.text ? `${s.monitor.text} ` : ''}Saved a monitor report for your orchestrator
            {s.monitor.deep === 'saved' ? ', with a Deep record' : ''}.
          </span>
          <span className="spacer" />
          <button onClick={() => openMonitorFolder(pageId)} disabled={!s.monitor.name} title="Show the report’s folder in this project">
            Open folder
          </button>
          <button className="primary" onClick={() => tellOrchestrator(pageId)} disabled={!s.monitor.name} title="Put a short message in the chat box asking the orchestrator to read the report">
            Tell the orchestrator
          </button>
          <button className="icon-button small" title="Dismiss" onClick={() => dismissMonitor(pageId)}>
            ×
          </button>
        </div>
      )}
      {s.notice && (
        <div className={s.notice.tone === 'error' ? 'error-line row' : s.notice.tone === 'warn' ? 'banner' : 'info-line row'}>
          <span>{s.notice.text}</span>
          <span className="spacer" />
          {s.notice.file && <button onClick={() => api.browserShowDownload(s.notice!.file!)}>Show in folder</button>}
          {s.notice.chatProjectId && (
            <button className="text-button link" onClick={() => void showInChat(s.notice!.chatProjectId!)}>
              Show in chat
            </button>
          )}
          <button className="icon-button small" title="Dismiss" onClick={() => dismissNotice(pageId)}>
            ×
          </button>
        </div>
      )}

      <div className={`browser-body ${wide ? 'side' : 'below'}`} ref={body}>
        <div className={device ? 'browser-slot emulated' : 'browser-slot'} ref={slot}>
          {hasPage && device && (
            <div
              className="browser-device"
              style={{ left: device.x - FRAME_PAD, top: device.y - FRAME_PAD, width: device.width + 2 * FRAME_PAD, height: device.height + 2 * FRAME_PAD }}
              title={viewportLabel(viewport) ?? undefined}
            />
          )}
          {killed ? (
            <div className="start-screen browser-start browser-killed">
              <h2>{KILLED_TEXT}</h2>
              <p className="muted">Its memory and graphics are free again. Reload when you’re ready to open it again.</p>
              <div className="row wrap">
                <button className="primary" onClick={() => go(pageId, 'reload')} title={`Open ${s.page.url} again`}>
                  Reload
                </button>
              </div>
            </div>
          ) : hasPage ? (
            <p className="muted small browser-slot-note">The page is hidden while something is open on top of it.</p>
          ) : (
            <div className="start-screen browser-start">
              <h2>Browser</h2>
              <p className="muted">Open any website or your dev server, mark up what you want changed, and send it to the orchestrator.</p>
              {last && (
                <div className="row wrap">
                  <button className="primary" onClick={() => navigate(pageId, last)} title="The page this project's Browser tab showed last time">
                    Reopen {clip(last.replace(/^https?:\/\//, ''), 60)}
                  </button>
                </div>
              )}
              {!!servers?.length && (
                <div className="row wrap">
                  {servers.map((x) => (
                    <button key={x.port} onClick={() => navigate(pageId, `http://localhost:${x.port}/`)} title={x.source}>
                      localhost:{x.port}
                    </button>
                  ))}
                </div>
              )}
              <p className="muted small">Pages open in a separate, locked-down browser: they can’t reach Evani.App, your files, your camera or your microphone.</p>
            </div>
          )}
        </div>

        {showList && (
          <aside className="browser-marks" onPaste={attach.onPaste}>
            <div className="row browser-marks-head">
              <strong>Notes</strong>
              {s.marks.length > 0 && <span className="muted small">{s.marks.length}</span>}
              <span className="spacer" />
              {s.marks.length > 0 && (
                <button
                  className="text-button small"
                  onClick={() => {
                    if (!confirmClear) {
                      setConfirmClear(true)
                      setTimeout(() => setConfirmClear(false), 3000)
                    } else {
                      setConfirmClear(false)
                      clearMarks(pageId)
                    }
                  }}
                >
                  {confirmClear ? 'Click again to clear' : 'Clear all'}
                </button>
              )}
            </div>
            {s.marks.length === 0 && <p className="muted small">{tool ? tool.hint : 'No notes yet.'} Each mark gets a number and a note.</p>}
            <ol className="browser-mark-list">
              {s.marks.map((m, i) => (
                <li key={m.id} className={s.editing === m.id ? 'browser-mark editing' : 'browser-mark'}>
                  <div className="row">
                    <span className="browser-badge">{i + 1}</span>
                    <button className="text-button browser-mark-target ellipsis" onClick={() => revealMark(pageId, m.id)} title={`Show it on the page\n${m.kind === 'text' ? m.text : m.selector}`}>
                      <span className="browser-mark-kind">{MARK_LABELS[m.kind]}</span> {target(m)}
                    </button>
                    <span className="spacer" />
                    <button className="icon-button small" title="Delete this note" onClick={() => removeMark(pageId, m.id)}>
                      ×
                    </button>
                  </div>
                  {s.editing === m.id ? (
                    <NoteBox projectId={pageId} mark={m} />
                  ) : (
                    <button className="browser-mark-note" onClick={() => editMark(pageId, m.id)} title="Edit the note">
                      {m.comment.trim() ? m.comment : <span className="muted">Add a note…</span>}
                    </button>
                  )}
                </li>
              ))}
            </ol>
            <ImageBox attach={attach} className="browser-send">
              <div className="row">
                <button className="primary" disabled={!s.marks.length || s.sending || attach.adding} onClick={() => void sendMarks(pageId, project.name, attach.payload()).then((ok) => ok && attach.clear())}>
                  {s.sending ? 'Sending…' : 'Send to orchestrator'}
                </button>
                <ImagePickButton attach={attach} />
              </div>
              <p className="muted small">
                Your notes go with a screenshot of what you can see, numbered to match, and any pictures you add here (paste, drop or +). If the orchestrator is busy, they wait in the queue.
              </p>
            </ImageBox>
          </aside>
        )}
      </div>
    </div>
  )
}

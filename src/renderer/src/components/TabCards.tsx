// A small card for each tab (the words are TAB_CARDS in src/shared/tours.ts; a custom tab's come from its own
// manifest). The first time someone opens a tab, a card hangs under that tab's button: its name and a sentence or
// two on what it is for. "Got it" closes it for good; "Show all tabs" plays the whole tabs tour. The "?" in the tab
// bar (ProjectPanel.tsx) opens the open tab's card again, any time. Seen-state: settings.toursSeen, under
// "tabcard:<tab>" (shared/toursSeen.ts).
//
// It never gets in the way: no dimming, nothing is locked, and it takes no focus (a text box you are typing in
// keeps it). Esc, a click anywhere outside, or Got it closes it. It waits while a tour, a dialog or the sign-in
// screen is up, and it does not start by itself in a hidden test window (tours=off) or before the setup tour has
// been shown. It is role="dialog" only so the native pages (Browser, X, Evani.dev…) step aside behind it while
// it shows (viewSlot.ts), as they do for any card.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { AppState, Settings } from '../../../shared/types'
import { TAB_CARDS, TOURS, customTabCard, type TabCardText } from '../../../shared/tours'
import { isCustomTabId, markTabCardSeen, tabCardSeen, tourSeen } from '../../../shared/toursSeen'
import { placeBelow, boxMoved, type Box } from '../../../shared/tourPlace'
import { api } from '../util'
import { useCustomTabs } from '../customTabsStore'
import { activeTour, startTour, triedThisSession, toursAutomatic, useActiveTour } from '../tourStore'
import { closeTabCard, closedThisSession, currentTabCard, rememberClosed, useTabCardRequest } from '../tabCardStore'
import { findTarget, visibleRect, windowCovered } from '../tourDom'
import '../tours.css'

const CARD_W = 320
const PAD = 4
const WAIT_MS = 1500 // how long to look for the tab's button after a request
const RECHECK_MS = 250

interface Props {
  settings: Settings
  ready: boolean // the saved state has loaded
  gated: boolean // the account gate is up
  onStateChange: (state: AppState) => void
}

// A tour that would start by itself soon (the setup tour is still to come): the tab cards wait for it.
const tourPending = (seen: unknown): boolean => TOURS.some((t) => t.auto !== false && t.host === 'app' && !tourSeen(seen, t) && !triedThisSession(t.id))

const tabButton = (tab: string): HTMLElement | null => {
  try {
    return findTarget('tab-' + tab)
  } catch {
    return null
  }
}

const editable = (el: EventTarget | null): boolean => el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))

export default function TabCards({ settings, ready, gated, onStateChange }: Props) {
  const req = useTabCardRequest()
  const tour = useActiveTour()
  const views = useCustomTabs()
  const latest = useRef(settings)
  latest.current = settings
  const viewsNow = useRef(views)
  viewsNow.current = views
  // A custom tab's card comes back only when its manifest's major version goes up (toursSeen.tabCardVersion).
  const manifestVersion = (id: string): string | undefined => viewsNow.current.find((x) => x.key === id)?.version
  const [el, setEl] = useState<HTMLElement | null>(null) // the tab's button, once found and allowed to show
  const tab = req?.tab ?? ''

  // The words: a built-in tab's from the shared list, a custom tab's from its own manifest.
  const card: TabCardText | null = useMemo(() => {
    if (!tab) return null
    if (isCustomTabId(tab)) {
      const v = views.find((x) => x.key === tab)
      return v ? customTabCard(v) : null
    }
    return TAB_CARDS[tab] ?? null
  }, [tab, views])

  // A request came in: show it if it should be shown, once the tab's button is on screen.
  useEffect(() => {
    setEl(null)
    if (!req) return
    const auto = !req.manual
    if (auto && (!ready || gated || !toursAutomatic() || tabCardSeen(latest.current.toursSeen, req.tab, manifestVersion(req.tab)) || closedThisSession(req.tab))) {
      closeTabCard()
      return
    }
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const t0 = performance.now()
    const look = () => {
      if (stopped) return
      const blocked = !!activeTour() || (auto && (tourPending(latest.current.toursSeen) || windowCovered(false) || document.hidden))
      const found = blocked ? null : tabButton(req.tab)
      if (found) return setEl(found)
      if (performance.now() - t0 > WAIT_MS) {
        // Nothing to point at (a hidden tab) or something in the way: no card, and nothing marked.
        if (currentTabCard()?.n === req.n) closeTabCard()
        return
      }
      timer = setTimeout(look, 60)
    }
    look()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [req?.n, ready, gated])

  // A tour began, or the tab's words went away (a custom tab deleted): close without marking anything.
  useEffect(() => {
    if (req && (tour || (tab && !card))) closeTabCard()
  }, [tour, card, req, tab])

  const close = useCallback(
    (how: 'got-it' | 'all-tabs' | 'quiet') => {
      const mine = currentTabCard()
      if (!mine) return
      closeTabCard()
      if (how === 'quiet') return // the button went away: nothing was read, so nothing is marked
      rememberClosed(mine.tab)
      const seen = latest.current.toursSeen
      const next = markTabCardSeen(seen, mine.tab, Date.now(), manifestVersion(mine.tab))
      if (JSON.stringify(next) !== JSON.stringify(seen ?? {})) void api.setSettings({ toursSeen: next }).then(onStateChange, () => {})
      if (how === 'all-tabs') startTour('tabs', true)
    },
    [onStateChange]
  )

  if (!req || !el || !card || tour || gated) return null
  return createPortal(<CardView key={req.n} tab={req.tab} card={card} el={el} onClose={close} />, document.body)
}

function CardView({ tab, card, el, onClose }: { tab: string; card: TabCardText; el: HTMLElement; onClose: (how: 'got-it' | 'all-tabs' | 'quiet') => void }) {
  const layer = useRef<HTMLDivElement>(null)
  const callout = useRef<HTMLDivElement>(null)
  const [geom, setGeom] = useState<{ box: Box; view: { w: number; h: number } } | null>(null)
  const [size, setSize] = useState({ w: CARD_W, h: 150 })
  const closeRef = useRef(onClose)
  closeRef.current = onClose

  // Follow the tab's button: its box now, and again when the window or the bar changes or scrolls.
  useEffect(() => {
    let raf = 0
    const measure = () => {
      raf = 0
      const host = layer.current
      if (!host) return
      if (!el.isConnected) return closeRef.current('quiet')
      const o = host.getBoundingClientRect()
      const r = visibleRect(el)
      if (!r) return // scrolled out of the tab bar: keep the card where it was
      const box = { x: Math.max(0, r.left - o.left - PAD), y: Math.max(0, r.top - o.top), w: r.width + PAD * 2, h: r.height }
      const view = { w: o.width, h: o.height }
      setGeom((prev) => (prev && prev.view.w === view.w && prev.view.h === view.h && !boxMoved(prev.box, box) ? prev : { box, view }))
    }
    const again = () => {
      if (!raf) raf = requestAnimationFrame(measure)
    }
    again()
    const ro = new ResizeObserver(again)
    ro.observe(el)
    window.addEventListener('resize', again)
    document.addEventListener('scroll', again, true)
    const tick = setInterval(again, RECHECK_MS)
    return () => {
      cancelAnimationFrame(raf)
      clearInterval(tick)
      ro.disconnect()
      window.removeEventListener('resize', again)
      document.removeEventListener('scroll', again, true)
    }
  }, [el])

  useLayoutEffect(() => {
    const c = callout.current
    if (c && (c.offsetWidth !== size.w || c.offsetHeight !== size.h)) setSize({ w: c.offsetWidth, h: c.offsetHeight })
  }, [geom, card])

  // Esc closes it (not swallowed when you are typing in a box: that Esc is yours); a click or press anywhere
  // outside closes it too, and still goes through to what you clicked. The "?" button toggles it itself.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return
      if (!editable(e.target)) {
        e.preventDefault()
        e.stopImmediatePropagation()
      }
      closeRef.current('got-it')
    }
    const onDown = (e: PointerEvent) => {
      const t = e.target
      if (!(t instanceof Node) || callout.current?.contains(t) || (t instanceof Element && t.closest('[data-test="tab-help"]'))) return
      closeRef.current('got-it')
    }
    window.addEventListener('keydown', onKey, true)
    document.addEventListener('pointerdown', onDown, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      document.removeEventListener('pointerdown', onDown, true)
    }
  }, [])

  const place = useMemo(() => (geom ? placeBelow(geom.box, size, geom.view) : null), [geom, size])
  const width = Math.min(CARD_W, (geom?.view.w ?? CARD_W) - 24)
  const builtIn = !isCustomTabId(tab)
  return (
    <div ref={layer} className="tabcard-layer on" data-test="tabcard" data-tab={tab} data-placed={place ? '1' : '0'}>
      <div
        ref={callout}
        className={`tour-callout side-${place?.side ?? 'bottom'}`}
        role="dialog"
        aria-modal="false"
        aria-labelledby="tabcard-title"
        aria-describedby="tabcard-body"
        style={{ width, transform: place ? `translate(${place.x}px, ${place.y}px)` : undefined, visibility: place ? 'visible' : 'hidden' }}
      >
        {place && place.side !== 'inside' && <span className="tour-arrow" style={place.side === 'left' || place.side === 'right' ? { top: place.arrow } : { left: place.arrow }} aria-hidden="true" />}
        <div className="tour-card">
          <div className="tour-text">
            <div className="tour-count">
              <span>About this tab</span>
            </div>
            <h2 id="tabcard-title" className="tour-title" data-test="tabcard-title">
              {card.title}
            </h2>
            <p id="tabcard-body" className="tour-body" data-test="tabcard-body">
              {card.body}
            </p>
          </div>
          <div className="tour-actions">
            {builtIn && (
              <button type="button" className="tour-btn quiet" onClick={() => onClose('all-tabs')} data-test="tabcard-all" title="Play the short tour of every tab">
                Show all tabs
              </button>
            )}
            <span className="tour-spacer" />
            <button type="button" className="tour-btn primary" onClick={() => onClose('got-it')} data-test="tabcard-ok" title="Close this card (Esc)">
              Got it
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

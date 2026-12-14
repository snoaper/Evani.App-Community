// First-use walkthroughs (src/shared/tours.ts has the tours as data). A tour dims the window with
// a cut-out around the real control a step points at, puts a callout next to it, and glides from
// step to step. It starts by itself once: the setup tour after sign-in (never over the account gate
// or any dialog); the Settings tour plays one tab's steps the first time you click that tab (opening
// Settings starts nothing). Finishing or skipping marks it
// seen (settings.toursSeen); Settings › General › Show tutorials replays it.
//
// The overlay is role="dialog", so the native views (Browser tab, phones) hide behind it
// (viewSlot.ts). Keys: Esc skips, the arrow keys move, Tab stays between its own buttons (Esc and
// Skip are the way out; focus goes back to where it was). Measuring is one getBoundingClientRect
// per animation frame while something moves, and a check every quarter second while a card shows.
//
// Placement: the cut-out is only drawn over the part of the control you can actually see (inside
// its scrolling or clipped panels and the window). A control that is scrolled away is scrolled
// into view first; one that still can't be seen gets a centred card with no cut-out, never a
// highlight over the wrong place. The AI step's words fit the accounts you have (shared/aiReady.ts).

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { AppState, Project, Settings } from '../../../shared/types'
import { TOURS, tourFor, type Tour } from '../../../shared/tours'
import { markSeen, markSettingsTabSeen, newStepsOnly, settingsTabDue, settingsTabSeen, settingsTabTour, tourSeen } from '../../../shared/toursSeen'
import { boxMoved, placeCallout, type Box } from '../../../shared/tourPlace'
import { api } from '../util'
import { useAiSetup } from '../aiSetup'
import { activeTour, endTour, startTour, toursAutomatic, triedThisSession, useActiveTour } from '../tourStore'
import { openSettingsSection, resolveStep, settingsOpen, visibleRect, windowCovered, type Resolved } from '../tourDom'
import TabCards from './TabCards'
import '../tours.css'

const PAD = 6 // spotlight margin around the control
const CALLOUT_W = 340
const RECHECK_MS = 250 // while a card shows: has its control moved, gone or been covered?
const SCROLL_TRIES = 4 // a control out of sight: scroll it into view this many times before centring the card
// How long a step waits for its control before it is skipped: longer when it first opens a Settings
// section (the section has to draw), short when the control is either on screen or isn't.
const WAIT_SECTION_MS = 900
const WAIT_PLAIN_MS = 150

interface Props {
  settings: Settings
  ready: boolean // the saved state has loaded
  gated: boolean // the account gate is up
  onStateChange: (state: AppState) => void
  project?: Pick<Project, 'id' | 'chatProvider'> | null // the one on screen (the AI step's words)
}

// The tours, and the small card each tab shows the first time it opens (TabCards.tsx).
export default function Tours(props: Props) {
  return (
    <>
      <ToursHost {...props} />
      <TabCards settings={props.settings} ready={props.ready} gated={props.gated} onStateChange={props.onStateChange} />
    </>
  )
}

function ToursHost({ settings, ready, gated, onStateChange, project }: Props) {
  const active = useActiveTour()
  const ai = useAiSetup(project)
  const latest = useRef(settings)
  latest.current = settings

  // Starting by themselves. Once every automatic tour is seen the check stops (no idle 400 ms
  // timer); resetting tours in Settings changes toursSeen, which starts it again.
  const anyDue = TOURS.some((t) => t.auto !== false && !tourSeen(settings.toursSeen, t))
  useEffect(() => {
    if (!ready || gated || !anyDue || !toursAutomatic()) return
    let since = 0 // since when things have been quiet
    const due = (t: Tour) => t.auto !== false && !tourSeen(latest.current.toursSeen, t) && !triedThisSession(t.id)
    const tick = () => {
      const now = performance.now()
      const open = settingsOpen()
      if (activeTour() || document.hidden) {
        since = now
        return
      }
      // The setup tour: a moment after the window is clear (no gate, no dialog, not in Settings).
      if (open || windowCovered(false)) {
        since = now
        return
      }
      if (now - since >= 1500) {
        const t = TOURS.find((x) => x.host === 'app' && due(x))
        if (t) startTour(t.id)
        since = now
      }
    }
    const timer = setInterval(tick, 400)
    return () => clearInterval(timer)
  }, [ready, gated, anyDue])

  // Settings tabs: clicking a tab in Settings plays that tab's steps, once. Opening Settings starts nothing.
  useEffect(() => {
    if (!ready || gated || !toursAutomatic()) return
    const settingsTour = TOURS.find((t) => t.id === 'settings')
    if (!settingsTour) return
    const onClick = (e: MouseEvent) => {
      const btn = e.target instanceof Element ? e.target.closest<HTMLElement>('button[data-section]') : null
      if (!btn || !btn.closest('[data-dialog="settings"]') || !btn.dataset.tour?.startsWith('settings-nav-')) return
      const tab = btn.dataset.section
      if (!tab || activeTour() || triedThisSession(`settings:${tab}`)) return
      if (!settingsTabDue(latest.current.toursSeen, settingsTour, tab)) return
      startTour('settings', false, tab)
    }
    document.addEventListener('click', onClick)
    return () => document.removeEventListener('click', onClick)
  }, [ready, gated])

  // The words are fixed while a step shows; a sign-in finishing part-way rewords the AI step.
  const tour = useMemo(() => {
    if (active?.card) return active.card // the Evani helper's one card (shared/helperTips.ts)
    const full = active ? tourFor(active.id, ai) : undefined
    if (full && active?.tab) return settingsTabTour(full, active.tab)
    return full && active ? newStepsOnly(latest.current.toursSeen, full, active.replay) : full
  }, [active?.id, active?.replay, active?.tab, active?.card, ai.mix, ai.openAiKeyOnly, ai.ownChat])
  if (!active || gated || !tour) return null

  const finish = (how: 'done' | 'skip' | 'abort') => {
    endTour()
    // Nothing was shown (no step's control was on screen): not seen, so it can try again later.
    // The helper's card keeps its own seen-state (helperCore.ts).
    if (how === 'abort' || active.card) return
    const seen = latest.current.toursSeen
    if (active.tab) {
      if (!settingsTabSeen(seen, active.tab)) void api.setSettings({ toursSeen: markSettingsTabSeen(seen, active.tab, Date.now()) }).then(onStateChange, () => {})
      return
    }
    if (tourSeen(seen, tour)) return // a replay changes nothing
    void api.setSettings({ toursSeen: markSeen(seen, tour, Date.now()) }).then(onStateChange, () => {})
  }
  return createPortal(<TourOverlay key={tour.id} tour={tour} onFinish={finish} />, document.body)
}

interface Shown extends Resolved {
  i: number
}

function TourOverlay({ tour, onFinish }: { tour: Tour; onFinish: (how: 'done' | 'skip' | 'abort') => void }) {
  const [shown, setShown] = useState<Shown | null>(null)
  const [geom, setGeom] = useState<{ box: Box | null; view: { w: number; h: number } } | null>(null)
  const [size, setSize] = useState({ w: CALLOUT_W, h: 200 })
  const layer = useRef<HTMLDivElement>(null)
  const callout = useRef<HTMLDivElement>(null)
  const nextButton = useRef<HTMLButtonElement>(null)
  const seq = useRef(0) // a newer search for a step cancels the older one
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const first = useRef(-1) // the first step that was shown
  const lastDir = useRef<1 | -1>(1)
  const searching = useRef(true) // a step is being looked for (the old control may be going away meanwhile)
  const before = useRef<Element | null>(document.activeElement)
  const finishRef = useRef(onFinish)
  finishRef.current = onFinish
  // The steps' words can change while the tour shows (the AI step, once the accounts are known):
  // the search reads the latest, and the step on screen stays where it is.
  const tourRef = useRef(tour)
  tourRef.current = tour

  // Find step `from` (or the next one that has a control on screen, in direction `dir`) and show it.
  const show = useCallback(
    (from: number, dir: 1 | -1) => {
      const tour = tourRef.current
      const mine = ++seq.current
      clearTimeout(timer.current)
      lastDir.current = dir
      searching.current = true
      let i = from
      const tryStep = () => {
        if (mine !== seq.current) return
        if (i < 0 || i >= tour.steps.length) {
          searching.current = false
          if (dir === 1) finishRef.current(first.current >= 0 ? 'done' : 'abort')
          return // going back past the first step: stay where we are
        }
        const step = tour.steps[i]
        if (step.section) openSettingsSection(step.section)
        if (step.liveStep) window.dispatchEvent(new CustomEvent('evani:live-step', { detail: step.liveStep }))
        const t0 = performance.now()
        const poll = () => {
          if (mine !== seq.current) return
          const found = resolveStep(step)
          if (found) {
            if (first.current < 0) first.current = i
            searching.current = false
            setShown({ ...found, i })
            return
          }
          if (performance.now() - t0 > (step.section || step.liveStep ? WAIT_SECTION_MS : WAIT_PLAIN_MS)) {
            i += dir
            tryStep()
            return
          }
          timer.current = setTimeout(poll, 50)
        }
        poll()
      }
      tryStep()
    },
    []
  )

  useEffect(() => {
    show(0, 1)
    return () => {
      seq.current++
      clearTimeout(timer.current)
    }
  }, [show])

  // New words for the steps (tourFor): the step on screen takes them in place.
  const wordsFor = useRef(tour)
  useEffect(() => {
    if (wordsFor.current === tour) return
    wordsFor.current = tour
    if (!shown || searching.current) return
    const found = resolveStep(tour.steps[shown.i])
    if (found && (found.text.title !== shown.text.title || found.text.body !== shown.text.body || found.el !== shown.el)) setShown({ ...found, i: shown.i })
  }, [tour, shown])

  // Which steps have a control to point at (for "n of N" and the last button).
  const available = useMemo(() => tour.steps.map((s) => !!s.section || !!resolveStep(s)), [tour, shown])
  const total = available.filter(Boolean).length
  const position = shown ? available.slice(0, shown.i + 1).filter(Boolean).length : 0
  const hasLater = shown ? available.slice(shown.i + 1).some(Boolean) : false
  const hasEarlier = shown ? shown.i > first.current : false

  const next = () => (hasLater ? show((shown?.i ?? -1) + 1, 1) : onFinish('done'))
  const back = () => hasEarlier && show((shown?.i ?? 0) - 1, -1)
  const skip = () => onFinish('skip')
  const keys = useRef({ next, back, skip })
  keys.current = { next, back, skip }

  // Follow the control: one measurement per frame while things settle or move, and a check every
  // RECHECK_MS while the card shows. A null box: nothing of the control can be seen (centred card).
  useEffect(() => {
    if (!shown) return
    const el = shown.el
    let raf = 0
    let settleUntil = performance.now() + 700
    let tries = 0
    const measure = () => {
      raf = 0
      const host = layer.current
      if (!host) return
      if (!el.isConnected) {
        // It went away (a panel changed): look again, unless a step is already being looked for.
        if (!searching.current) show(shown.i, lastDir.current)
        return
      }
      const o = host.getBoundingClientRect()
      let r = visibleRect(el)
      if (!r && tries < SCROLL_TRIES) {
        // Scrolled away inside its panel: bring it into view, then measure again.
        tries++
        el.scrollIntoView({ block: 'center', inline: 'nearest' })
        settleUntil = Math.max(settleUntil, performance.now() + 200)
        r = visibleRect(el)
      }
      const view = { w: o.width, h: o.height }
      let box: Box | null = null
      if (r) {
        const x0 = Math.max(0, r.left - o.left - PAD)
        const y0 = Math.max(0, r.top - o.top - PAD)
        const x1 = Math.min(o.width, r.right - o.left + PAD)
        const y1 = Math.min(o.height, r.bottom - o.top + PAD)
        box = { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) }
      }
      setGeom((prev) => {
        if (prev && prev.view.w === view.w && prev.view.h === view.h && (box && prev.box ? !boxMoved(prev.box, box) : box === prev.box)) return prev
        return { box, view }
      })
      if (performance.now() < settleUntil) raf = requestAnimationFrame(measure)
    }
    const again = () => {
      settleUntil = Math.max(settleUntil, performance.now() + 120)
      if (!raf) raf = requestAnimationFrame(measure)
    }
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    again()
    const ro = new ResizeObserver(again)
    ro.observe(el)
    window.addEventListener('resize', again)
    document.addEventListener('scroll', again, true)
    const tick = setInterval(() => {
      if (!raf) raf = requestAnimationFrame(measure)
    }, RECHECK_MS)
    return () => {
      cancelAnimationFrame(raf)
      clearInterval(tick)
      ro.disconnect()
      window.removeEventListener('resize', again)
      document.removeEventListener('scroll', again, true)
    }
  }, [shown, show])

  // The callout's own size, before it is drawn.
  useLayoutEffect(() => {
    const c = callout.current
    if (c && (c.offsetWidth !== size.w || c.offsetHeight !== size.h)) setSize({ w: c.offsetWidth, h: c.offsetHeight })
  }, [shown, geom])

  // No visible control: the card sits in the middle of the window, with no cut-out and no arrow.
  const place = useMemo(
    () =>
      geom
        ? geom.box
          ? placeCallout(geom.box, size, geom.view)
          : { x: Math.max(12, (geom.view.w - size.w) / 2), y: Math.max(12, (geom.view.h - size.h) / 2), side: 'inside' as const, arrow: 0 }
        : null,
    [geom, size]
  )

  // Keys. Capture phase, so Settings' own Esc doesn't also close it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return
      const stop = () => {
        e.preventDefault()
        e.stopImmediatePropagation()
      }
      if (e.key === 'Escape') {
        stop()
        keys.current.skip()
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        stop()
        keys.current.next()
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        stop()
        keys.current.back()
      } else if (e.key === 'Tab') {
        const all = [...(callout.current?.querySelectorAll<HTMLElement>('button:not(:disabled)') ?? [])]
        if (!all.length) return
        stop()
        const at = all.indexOf(document.activeElement as HTMLElement)
        const to = e.shiftKey ? (at <= 0 ? all.length - 1 : at - 1) : at < 0 || at === all.length - 1 ? 0 : at + 1
        all[to].focus()
      }
    }
    const onFocusIn = (e: FocusEvent) => {
      if (callout.current && e.target instanceof Node && !callout.current.contains(e.target)) nextButton.current?.focus({ preventScroll: true })
    }
    window.addEventListener('keydown', onKey, true)
    document.addEventListener('focusin', onFocusIn)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      document.removeEventListener('focusin', onFocusIn)
    }
  }, [])

  // The first step takes the keyboard (Enter goes on); closing gives it back.
  const focused = useRef(false)
  useEffect(() => {
    if (shown && place && !focused.current) {
      focused.current = true
      nextButton.current?.focus({ preventScroll: true })
    }
  }, [shown, place])
  useEffect(
    () => () => {
      const b = before.current
      if (b instanceof HTMLElement && b.isConnected) b.focus({ preventScroll: true })
    },
    []
  )

  // No control in sight: an empty cut-out in the middle keeps the whole window dimmed, unmarked.
  const box = geom ? (geom.box ?? { x: geom.view.w / 2, y: geom.view.h / 2, w: 0, h: 0 }) : null
  const centred = !!geom && !geom.box
  const width = Math.min(CALLOUT_W, (geom?.view.w ?? CALLOUT_W) - 24)
  return (
    <div
      ref={layer}
      className={`tour${geom ? ' on' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-labelledby="tour-title"
      aria-describedby="tour-body"
      data-test="tour"
      data-tour-id={tour.id}
      data-step={shown?.i ?? -1}
      data-target={shown?.text.target ?? ''}
      data-centred={centred ? '1' : '0'}
    >
      {box && <div className={`tour-spot${centred ? ' none' : ''}`} style={{ transform: `translate(${box.x}px, ${box.y}px)`, width: box.w, height: box.h }} aria-hidden="true" />}
      <div
        ref={callout}
        className={`tour-callout side-${place?.side ?? 'inside'}`}
        style={{ width, transform: place ? `translate(${place.x}px, ${place.y}px)` : undefined, visibility: place ? 'visible' : 'hidden' }}
      >
        {place && place.side !== 'inside' && <span className="tour-arrow" style={place.side === 'left' || place.side === 'right' ? { top: place.arrow } : { left: place.arrow }} aria-hidden="true" />}
        <div className="tour-card" aria-live="polite">
          <div className="tour-text" key={shown?.i ?? -1}>
            <div className="tour-count">
              <span className="tour-dots" aria-hidden="true">
                {Array.from({ length: total }, (_, n) => (
                  <i key={n} className={n + 1 === position ? 'now' : n + 1 < position ? 'past' : ''} />
                ))}
              </span>
              <span>
                {tour.title}: {position} of {total}
              </span>
            </div>
            <h2 id="tour-title" className="tour-title">
              {shown?.text.title}
            </h2>
            <p id="tour-body" className="tour-body">
              {shown?.text.body}
            </p>
          </div>
          <div className="tour-actions">
            <button type="button" className="tour-btn quiet" onClick={skip} data-test="tour-skip" title="Close the tour (Esc)">
              Skip
            </button>
            <span className="tour-spacer" />
            <button type="button" className="tour-btn" onClick={back} disabled={!hasEarlier} data-test="tour-back" title="Previous step (left arrow)">
              Back
            </button>
            <button ref={nextButton} type="button" className="tour-btn primary" onClick={next} data-test="tour-next" title={hasLater ? 'Next step (right arrow)' : 'Finish the tour'}>
              {hasLater ? 'Next' : 'Done'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

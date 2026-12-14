// The Evani helper: a sticker "?" that now and then climbs out of a tiny zipper, goes to something on
// screen (walking along the bottom, or climbing a window or panel edge), points at it and says
// "Click me". Clicking it opens that feature's tutorial card (the same card the tours show:
// shared/helperTips.ts); with no click in 5 seconds it leaves. The rules for when it may come out
// are in shared/helperCore.ts, where it goes in shared/helperRoute.ts, the drawing in helperArt.tsx.
//
// Cheap when it's away: no polling. Input listeners note when you last used the window, and one
// setTimeout waits for the next appearance; nothing else runs and nothing is drawn. While it is out,
// a check every 400 ms sends it away if a dialog opens, the window is hidden or a tour starts.
// The layer never takes clicks except on the helper and its bubble, and never takes the keyboard.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { AppState, Settings } from '../../../shared/types'
import {
  BUBBLE_MS,
  IDLE_MS,
  TYPING_QUIET_MS,
  addActive,
  afterClicked,
  afterIgnored,
  afterShown,
  autoWaitMs,
  helperOf,
  helperToSave,
  matchesShortcut,
  pickTip,
  presenceBlock,
  summonBlock,
  type Helper,
  type Presence
} from '../../../shared/helperCore'
import { HELPER_TIPS, helperCard, type HelperTip } from '../../../shared/helperTips'
import { legMs, planRoute, type Point, type Route } from '../../../shared/helperRoute'
import { findTarget, visibleRect, windowCovered } from '../tourDom'
import { activeTour, startCard } from '../tourStore'
import { anyNeedsYou } from '../pet/petSeen'
import { api } from '../util'
import { HelperFigure, HelperZipper, type HelperPose } from './helperArt'
import './helper.css'

// The helper's box on screen (the drawing is 120 x 164).
const SIZE = { w: 68, h: 93 }
const WATCH_MS = 400
const RETRY_BLOCKED_MS = 5_000
const RETRY_NO_TIP_MS = 60_000

// Ask it to come out now (Settings' "Show it now", the hidden-window checks): the same as the shortcut.
export const HELPER_SUMMON_EVENT = 'vibedeck:helper-summon'

// This window session: how long it has been in active use, and the last inputs.
const session = { activeMs: 0, lastInputAt: 0, lastKeyAt: 0, buttons: 0, lastTipId: null as string | null }

type Ending = 'clicked' | 'ignored' | 'cancelled'

interface Outing {
  key: number
  tip: HelperTip
  route: Route
  summoned: boolean
  target: HTMLElement
}

const reducedMotion = (): boolean => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

// The first of a tip's anchors that is on screen now.
function anchorOf(tip: HelperTip): HTMLElement | null {
  for (const id of tip.anchors) {
    const el = findTarget(id)
    if (el && visibleRect(el)) return el
  }
  return null
}

function presenceNow(): Presence {
  const now = Date.now()
  return {
    visible: document.visibilityState === 'visible',
    focused: document.hasFocus(),
    sinceInputMs: session.lastInputAt ? now - session.lastInputAt : Number.POSITIVE_INFINITY,
    sinceKeyMs: session.lastKeyAt ? now - session.lastKeyAt : Number.POSITIVE_INFINITY,
    covered: windowCovered(false),
    needsYou: anyNeedsYou(),
    busy: session.buttons !== 0 || !!activeTour() || !!document.querySelector('.tour, .tabcard-layer')
  }
}

// The vertical bars between the panels, as edges it can climb.
function panelEdges(): number[] {
  const out: number[] = []
  for (const s of document.querySelectorAll('.splitter')) {
    const b = s.getBoundingClientRect()
    if (b.width > 0 && b.height > window.innerHeight * 0.5) out.push(b.left + b.width / 2)
  }
  return out
}

interface Props {
  settings: Settings
  onStateChange: (state: AppState) => void
  hidden: boolean // the sign-in screen is up
}

export default function HelperLayer({ settings, onStateChange, hidden }: Props) {
  // The saved state, and what this window has saved since (the new settings arrive a moment later).
  const fromSettings = useMemo(() => helperOf(settings.helper), [settings.helper])
  const latest = useRef<Helper>(fromSettings)
  const seenRaw = useRef(settings.helper)
  if (seenRaw.current !== settings.helper) {
    seenRaw.current = settings.helper
    latest.current = fromSettings
  }
  const enabled = fromSettings.enabled
  const [outing, setOuting] = useState<Outing | null>(null)
  const outingRef = useRef<Outing | null>(null)
  outingRef.current = outing
  const seq = useRef(0)
  const changed = useRef(onStateChange)
  changed.current = onStateChange

  const save = useCallback((next: Helper) => {
    latest.current = next
    void api.setSettings({ helper: helperToSave(next) }).then((s) => changed.current(s), () => {})
  }, [])

  // Out of the zipper and on its way to a tip's control. False: nothing of it is on screen.
  const appear = useCallback(
    (tip: HelperTip, summoned: boolean): boolean => {
      const el = anchorOf(tip)
      const r = el ? visibleRect(el) : null
      if (!el || !r) return false
      const route = planRoute({
        view: { w: window.innerWidth, h: window.innerHeight },
        target: { x: r.left, y: r.top, w: r.width, h: r.height },
        edges: panelEdges(),
        size: SIZE,
        how: tip.how
      })
      session.lastTipId = tip.id
      setOuting({ key: ++seq.current, tip, route, summoned, target: el })
      if (!summoned) save(afterShown(latest.current, Date.now()))
      return true
    },
    [save]
  )

  const ended = useCallback(
    (o: Outing, how: Ending) => {
      if (outingRef.current?.key === o.key) setOuting(null)
      const now = Date.now()
      if (how === 'clicked') save(afterClicked(latest.current, now, o.tip.id))
      else if (how === 'ignored' && !o.summoned) save(afterIgnored(latest.current, now))
    },
    [save]
  )

  // Off, or the sign-in screen: gone at once.
  useEffect(() => {
    if (!enabled || hidden) setOuting(null)
  }, [enabled, hidden])

  // Listening for you, the schedule and the shortcut.
  useEffect(() => {
    if (!enabled || hidden) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let dueAt = 0
    let retryAt = 0
    let lastMove = 0

    const summon = () => {
      if (!latest.current.enabled || summonBlock(presenceNow())) return
      const tip = pickTip(HELPER_TIPS, latest.current.seenTips, (t) => !!anchorOf(t), outingRef.current?.tip.id ?? session.lastTipId, true)
      if (tip) appear(tip, true)
    }

    const fire = () => {
      timer = undefined
      const h = latest.current
      const now = Date.now()
      const wait = autoWaitMs(h, now, session.activeMs)
      if (wait === null || outingRef.current) return
      const p = presenceNow()
      // Away, minimised or in another window: the next input starts the wait again.
      if (!p.visible || !p.focused || p.sinceInputMs >= IDLE_MS) return
      if (wait > 0) return arm()
      const block = presenceBlock(p)
      if (block === 'typing') return arm()
      if (block) {
        retryAt = now + RETRY_BLOCKED_MS
        return
      }
      const tip = pickTip(HELPER_TIPS, h.seenTips, (t) => !!anchorOf(t), session.lastTipId, false)
      if (!tip || !appear(tip, false)) retryAt = now + RETRY_NO_TIP_MS
    }

    // One timer at a time. A later input that makes it due sooner (the clock moved, the PC slept)
    // moves the timer earlier; otherwise the armed one stands.
    const arm = () => {
      if (outingRef.current) return
      const h = latest.current
      if (!h.enabled || HELPER_TIPS.every((t) => h.seenTips.includes(t.id))) return
      const now = Date.now()
      const wait = autoWaitMs(h, now, session.activeMs)
      if (wait === null) return
      const quiet = session.lastKeyAt ? TYPING_QUIET_MS - (now - session.lastKeyAt) : 0
      const delay = Math.max(wait, quiet, retryAt - now, 250)
      // Compared on the timers' own (monotonic) clock: a wall-clock jump never strands the timer.
      const due = performance.now() + delay
      if (timer && due >= dueAt - 50) return
      clearTimeout(timer)
      dueAt = due
      timer = setTimeout(fire, delay)
    }

    const note = (key: boolean) => {
      const now = Date.now()
      session.activeMs = addActive(session.activeMs, session.lastInputAt, now)
      session.lastInputAt = now
      if (key) session.lastKeyAt = now
      arm()
    }
    const onKey = (e: KeyboardEvent) => {
      if (!e.repeat && matchesShortcut(e, latest.current.shortcut)) {
        e.preventDefault()
        summon()
        return
      }
      note(true)
    }
    const onMove = (e: PointerEvent) => {
      session.buttons = e.buttons
      const now = Date.now()
      if (now - lastMove < 1000) return
      lastMove = now
      note(false)
    }
    const onDown = (e: PointerEvent) => {
      session.buttons = e.buttons
      note(false)
    }
    const onUp = () => {
      session.buttons = 0
    }
    const onWheel = () => note(false)
    const onFocus = () => note(false)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('pointermove', onMove, { passive: true })
    window.addEventListener('pointerdown', onDown, { passive: true, capture: true })
    window.addEventListener('pointerup', onUp, { passive: true, capture: true })
    window.addEventListener('wheel', onWheel, { passive: true })
    window.addEventListener('focus', onFocus)
    window.addEventListener(HELPER_SUMMON_EVENT, summon)
    arm()
    return () => {
      clearTimeout(timer)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('wheel', onWheel)
      window.removeEventListener('focus', onFocus)
      window.removeEventListener(HELPER_SUMMON_EVENT, summon)
    }
  }, [enabled, hidden, appear])

  if (!outing || !enabled || hidden) return null
  return createPortal(
    <div className="eh-layer" data-test="helper" data-tip={outing.tip.id}>
      <OutingView key={outing.key} outing={outing} onEnd={(how) => ended(outing, how)} />
    </div>,
    document.body
  )
}

const tr = (p: Point): string => `translate(${Math.round(p.x)}px, ${Math.round(p.y)}px)`

function OutingView({ outing, onEnd }: { outing: Outing; onEnd: (how: Ending) => void }) {
  const { route, tip } = outing
  const reduced = useMemo(reducedMotion, [])
  const first = route.legs[0]?.to ?? route.perch
  const [pose, setPose] = useState<HelperPose>(reduced ? 'point' : 'zipOpen')
  const [facing, setFacing] = useState<'left' | 'right'>(reduced ? route.facing : first.x < route.start.x ? 'left' : 'right')
  const [zip, setZip] = useState<'open' | 'close' | null>(reduced ? null : 'open')
  const [bubble, setBubble] = useState<'off' | 'on' | 'leaving'>('off')
  const pos = useRef<HTMLDivElement>(null)
  const hop = useRef<HTMLDivElement>(null)
  const leaving = useRef(false)
  const endRef = useRef(onEnd)
  endRef.current = onEnd

  const leave = useCallback(
    (how: Ending) => {
      if (leaving.current) return
      leaving.current = true
      setBubble((b) => (b === 'on' ? 'leaving' : 'off'))
      setPose('exit')
      if (reduced && pos.current) pos.current.style.opacity = '0'
      setTimeout(() => endRef.current(how), how === 'cancelled' ? 180 : reduced ? 220 : 430)
    },
    [reduced]
  )

  // Open the tip's card: the same card the tours show for this feature.
  const click = () => {
    if (leaving.current) return
    startCard(helperCard(tip))
    leave('clicked')
  }

  // The whole outing, step by step.
  useEffect(() => {
    let alive = true
    const timers: ReturnType<typeof setTimeout>[] = []
    const anims: Animation[] = []
    const wait = (ms: number) => new Promise<void>((done) => timers.push(setTimeout(done, ms)))
    const el = pos.current
    if (!el) return
    const place = (p: Point) => {
      el.style.transform = tr(p)
    }
    const run = async () => {
      if (reduced) {
        place(route.perch)
        el.style.opacity = '0'
        requestAnimationFrame(() => {
          el.style.opacity = '1'
        })
      } else {
        place(route.start)
        await wait(560)
        if (!alive) return
        setPose('climbOut')
        await wait(660)
        if (!alive) return
        setZip('close')
        setPose('jump')
        await wait(470)
        if (!alive) return
        setPose('wave')
        await wait(820)
        if (!alive) return
        setZip(null)
        let at = route.start
        for (const leg of route.legs) {
          const ms = legMs(at, leg)
          if (ms >= 30) {
            if (leg.kind === 'walk' && Math.abs(leg.to.x - at.x) > 2) setFacing(leg.to.x < at.x ? 'left' : 'right')
            setPose(leg.kind === 'walk' ? 'walk' : leg.kind === 'climb' ? 'climbEdge' : 'hop')
            const a = el.animate([{ transform: tr(at) }, { transform: tr(leg.to) }], { duration: ms, easing: leg.kind === 'hop' ? 'ease-in-out' : 'linear', fill: 'forwards' })
            anims.push(a)
            if (leg.kind === 'hop' && hop.current) {
              const lift = Math.min(64, 26 + ms / 18)
              anims.push(hop.current.animate([{ transform: 'translateY(0)' }, { transform: `translateY(-${lift}px)`, offset: 0.45 }, { transform: 'translateY(0)' }], { duration: ms, easing: 'ease-in-out' }))
            }
            try {
              await a.finished
            } catch {
              return
            }
            if (!alive) return
            place(leg.to)
            a.cancel()
          }
          at = leg.to
        }
        setFacing(route.facing)
        setPose('point')
      }
      setBubble('on')
      await wait(BUBBLE_MS)
      if (alive) leave('ignored')
    }
    void run()
    return () => {
      alive = false
      timers.forEach(clearTimeout)
      anims.forEach((a) => a.cancel())
    }
  }, [route, reduced, leave])

  // Away at once if a dialog opens, the window hides, a tour starts or the window changes size.
  useEffect(() => {
    const check = () => {
      if (leaving.current) return
      if (document.hidden || windowCovered(false) || activeTour() || document.querySelector('.tour, .tabcard-layer') || !outing.target.isConnected) leave('cancelled')
    }
    const tick = setInterval(check, WATCH_MS)
    const onResize = () => leave('cancelled')
    window.addEventListener('resize', onResize)
    document.addEventListener('visibilitychange', check)
    return () => {
      clearInterval(tick)
      window.removeEventListener('resize', onResize)
      document.removeEventListener('visibilitychange', check)
    }
  }, [outing.target, leave])

  const zipAt = { x: route.start.x + SIZE.w / 2 - 43, y: route.start.y + SIZE.h - 19 }
  const clipped = pose === 'zipOpen' || pose === 'climbOut'
  const look = { x: 0.8, y: Math.max(-1, Math.min(1, route.angle / 70)) }
  const label = `Evani helper: ${tip.card.title}. Click for its card.`
  return (
    <>
      {zip && (
        <div className="eh-zip" data-zip={zip} style={{ ['--eh-zip-at' as string]: tr(zipAt) }}>
          <HelperZipper state={zip} />
        </div>
      )}
      <div ref={pos} className="eh-pos" style={{ width: SIZE.w, height: SIZE.h, transform: tr(route.start) }} data-pose={pose}>
        {bubble !== 'off' && (
          <div
            className="eh-bubble"
            data-at={route.bubble}
            data-leaving={bubble === 'leaving' ? '1' : undefined}
            data-test="helper-bubble"
            style={{ ['--eh-bubble-ms' as string]: `${BUBBLE_MS}ms` }}
            onMouseDown={(e) => e.preventDefault()}
            onClick={click}
          >
            Click me
            <span className="eh-bubble-time" aria-hidden="true" />
          </div>
        )}
        <div ref={hop} className="eh-hop">
          <div className="eh-rise" data-clip={clipped ? '1' : undefined}>
            <div className="eh-face" data-facing={facing}>
              <button type="button" className="eh-btn" tabIndex={-1} aria-label={label} title={label} data-test="helper-button" onMouseDown={(e) => e.preventDefault()} onClick={click}>
                <HelperFigure pose={pose} angle={route.angle} look={look} onEdge={route.onEdge} />
              </button>
            </div>
          </div>
        </div>
      </div>
    </>
  )
}

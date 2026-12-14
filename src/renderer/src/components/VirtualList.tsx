// A scrolling list that only draws the items on screen (and a margin around
// them), so lists of tens of thousands of entries stay quick. Items can be any
// height: each is measured once it has been drawn; until then an estimate
// stands in. It starts at the bottom and stays there while items arrive,
// unless you've scrolled up. Items added or removed above what you're reading
// (e.g. older ones trimmed away) don't move it. The sums are in
// src/shared/chatWindow.ts. With a `memoryKey`, where it was scrolled to
// survives the window reloading for a window update (reloadMemory.ts).

import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type Ref,
  type WheelEvent as ReactWheelEvent
} from 'react'
import { followsAfterScroll, indexAt, needsRedraw, visibleRange } from '../../../shared/chatWindow'
import { recall, remember } from '../reloadMemory'

export interface VirtualListHandle {
  scrollToIndex: (index: number) => void
  scrollToTop: () => void
  scrollToBottom: () => void
  // Stop a scrollToIndex that's still settling (e.g. to show a spot inside an item instead).
  stopScrolling: () => void
  firstVisible: () => number
  element: () => HTMLDivElement | null
}

type Key = string | number

interface Props {
  count: number
  itemKey: (index: number) => Key // stable across changes to the list
  estimate: (index: number) => number // height in px until it's measured
  render: (index: number) => ReactNode
  className?: string
  // Within this many px of the bottom counts as "at the bottom" (it stays there).
  stickWithin?: number
  // Keep the scroll position across a window reload under this name.
  memoryKey?: string
  ref?: Ref<VirtualListHandle>
}

// Where a list was scrolled to: at the bottom, or this item and how far into it.
interface ScrollSpot {
  bottom: boolean
  key?: string
  offset?: number
}

const RESTORE_WITHIN_MS = 15_000 // the items a saved spot names must show up within this

// Where each remembered list was scrolled to when it last left the page: a project's chat is drawn afresh each
// time its project comes on screen, and goes back to where you were reading (not to the bottom).
const leftAt = new Map<string, ScrollSpot>()

const MARGIN = 1000 // px drawn above and below what's visible
const MAX_REDRAWS_IN_A_ROW = 8 // before paint, from the after-render check (React stops at 50)

// Whether a wheel turn up over rom scrolls something inside the list (a code block, an open step) rather than the list.
function scrollsInside(from: HTMLElement | null, list: HTMLElement): boolean {
  for (let el = from; el && el !== list; el = el.parentElement) {
    if (el.scrollTop > 0 && el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY)) return true
  }
  return false
}

export default function VirtualList({ count, itemKey, estimate, render, className, stickWithin = 30, memoryKey, ref }: Props) {
  const scroller = useRef<HTMLDivElement>(null)
  const heights = useRef(new Map<string, number>())
  const [version, setVersion] = useState(0)
  const [view, setView] = useState({ top: 0, height: 0 })
  const stick = useRef(true)
  // You're holding the scroll bar: it isn't pulled to the bottom meanwhile.
  const holding = useRef(false)
  // A jump to an item, settling over a few renders as heights are measured; `offset`: px into it.
  const target = useRef<{ index: number; tries: number; offset?: number } | null>(null)
  // Where it was before a window reload, until its item shows up.
  const restore = useRef<(ScrollSpot & { until: number }) | null>(null)
  const restoreKey = useRef<string | undefined>(undefined)
  if (memoryKey && restoreKey.current !== memoryKey) {
    restoreKey.current = memoryKey
    const spot = recall<ScrollSpot>(`scroll:${memoryKey}`) ?? leftAt.get(memoryKey)
    restore.current = spot && !spot.bottom && spot.key !== undefined ? { ...spot, until: Date.now() + RESTORE_WITHIN_MS } : null
  }

  // Where each item starts (tops[count] is the total height).
  const tops = useMemo(() => {
    const t = new Float64Array(count + 1)
    for (let i = 0; i < count; i++) t[i + 1] = t[i] + (heights.current.get(String(itemKey(i))) ?? estimate(i))
    return t
  }, [count, itemKey, estimate, version])
  const topsRef = useRef(tops)
  topsRef.current = tops
  const keyRef = useRef(itemKey)
  keyRef.current = itemKey
  const countRef = useRef(count)
  countRef.current = count

  // Saved just before a window reload: at the bottom, or the first item on screen and how far into it.
  const spotNow = (): ScrollSpot => {
    const el = scroller.current
    const n = countRef.current
    if (!el || !n || stick.current) return { bottom: true }
    const first = indexAt(topsRef.current, n, el.scrollTop)
    return { bottom: false, key: String(keyRef.current(first)), offset: el.scrollTop - topsRef.current[first] }
  }
  useEffect(() => {
    if (!memoryKey) return
    return remember(`scroll:${memoryKey}`, spotNow)
  }, [memoryKey])
  // ... and when the list leaves the page (its project is switched away from): read before its rows are removed.
  useLayoutEffect(() => {
    if (!memoryKey) return
    return () => void leftAt.set(memoryKey, spotNow())
  }, [memoryKey])

  const { start, end } = visibleRange(tops, count, view.top, view.height, MARGIN)
  const drawn = useRef({ start, end })
  drawn.current = { start, end }

  // The list's full height as drawn: set by each render, and straight away when
  // an item changes size (below), before React catches up.
  const sizer = useRef<HTMLDivElement>(null)
  const total = useRef(0)

  // Measure items as they're drawn and whenever they change size. This runs
  // after layout but before the frame is painted, so the list's height and its
  // scroll position are put right here, in the same frame: a reply growing, a
  // row drawn taller or shorter than its estimate, a picture or a bar arriving
  // never shows as a frame with a gap at the bottom or a jump.
  const observer = useMemo(
    () =>
      new ResizeObserver((entries) => {
        const el = scroller.current
        let shift = 0
        let grown = 0
        let changed = false
        for (const entry of entries) {
          const node = entry.target as HTMLElement
          if (!node.isConnected) continue
          const key = node.dataset.key!
          const index = Number(node.dataset.index)
          const height = entry.borderBoxSize?.[0]?.blockSize ?? node.offsetHeight
          const t = topsRef.current
          const old = heights.current.get(key) ?? (index + 1 < t.length ? t[index + 1] - t[index] : height)
          heights.current.set(key, height)
          if (Math.abs(height - old) < 0.5) continue
          changed = true
          grown += height - old
          // Something above the view changed size: keep what you're reading still.
          if (el && !stick.current && !target.current && index < t.length && t[index] < el.scrollTop) shift += height - old
        }
        if (!changed) return
        total.current = Math.max(0, total.current + grown)
        if (sizer.current) sizer.current.style.height = `${total.current}px`
        if (el) {
          if (stick.current && !target.current && !holding.current) el.scrollTop = el.scrollHeight
          else if (shift) el.scrollTop += shift
          scrolledTo.current = el.scrollTop
        }
        setVersion((v) => v + 1)
      }),
    []
  )
  useEffect(() => () => observer.disconnect(), [observer])

  const measure = useMemo(
    () => (el: HTMLDivElement | null) => {
      if (!el) return
      observer.observe(el)
      return () => observer.unobserve(el)
    },
    [observer]
  )

  // Redraw only when an item that should be drawn isn't (not on every scroll event, and
  // not just because fewer are needed: see needsRedraw). Says whether it asked for one.
  const follow = (el: HTMLDivElement): boolean => {
    const next = visibleRange(topsRef.current, count, el.scrollTop, el.clientHeight, MARGIN)
    if (!needsRedraw(drawn.current, next)) return false
    setView({ top: el.scrollTop, height: el.clientHeight })
    return true
  }
  const followRef = useRef(follow)
  followRef.current = follow

  // Follow the list's own size (the window being resized).
  useLayoutEffect(() => {
    const el = scroller.current!
    setView({ top: el.scrollTop, height: el.clientHeight })
    // Where the list's own edges were on screen, to tell "something above it changed height"
    // (its top moved, its bottom stayed: e.g. the chat header going to two rows) from a resize.
    let edges = el.getBoundingClientRect()
    const ro = new ResizeObserver(() => {
      const was = edges
      edges = el.getBoundingClientRect()
      const pushed = edges.top - was.top
      if (stick.current && !target.current && !holding.current) el.scrollTop = el.scrollHeight
      // Not at the bottom: keep what you're reading where it is on screen, rather than letting
      // it ride up or down with the list's top edge.
      else if (!target.current && !holding.current && Math.abs(pushed) >= 0.5 && Math.abs(edges.bottom - was.bottom) < 0.5) el.scrollTop += pushed
      scrolledTo.current = el.scrollTop
      followRef.current(el)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Items added or removed above (the first item or the count changed): keep the
  // item you're reading where it is on screen.
  const last = useRef<{ count: number; first: Key | undefined; tops: Float64Array; key: (index: number) => Key } | null>(null)
  // Where the list was scrolled to as of the last render or scroll event. (By the
  // time a change is drawn, the browser may already have moved scrollTop, e.g.
  // clamped it because items above were removed and the list got shorter.)
  const scrolledTo = useRef(0)

  // Redraws the check below asked for, one commit after another (each is drawn
  // before paint, so they chain without a frame in between). A few settle a jump or
  // new rows; more means something keeps undoing what's drawn, so the next one waits
  // a frame instead of looping until React gives up and the window goes blank (#185).
  const asked = useRef(false)
  const inARow = useRef(0)
  const later = useRef(0)
  useEffect(() => () => cancelAnimationFrame(later.current), [])

  // After each render: settle a jump to an item, stay at the bottom, or keep
  // your place; then, before anything is painted, draw what's now in view.
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    // (Set here too: the observer may have changed it since React last did.)
    total.current = tops[count]
    if (sizer.current && sizer.current.style.height !== `${tops[count]}px`) sizer.current.style.height = `${tops[count]}px`
    const before = last.current
    const first = count ? itemKey(0) : undefined
    // Back to where it was before a window reload, once its item is here.
    const spot = restore.current
    if (spot && count) {
      if (Date.now() > spot.until) restore.current = null
      else {
        for (let i = 0; i < count; i++) {
          if (String(itemKey(i)) !== spot.key) continue
          restore.current = null
          stick.current = false
          target.current = { index: i, tries: 8, offset: spot.offset ?? 0 }
          break
        }
      }
    }
    if (target.current) {
      el.scrollTop = Math.max(0, tops[Math.min(target.current.index, count)] + (target.current.offset ?? -12))
      if (--target.current.tries <= 0) target.current = null
    } else if (stick.current && !holding.current) {
      // Only when something changed (not on a redraw for your own scrolling,
      // which would pull you back down while you're scrolling up).
      if (!before || before.tops !== tops || before.count !== count) el.scrollTop = el.scrollHeight
    } else if (before && before.count && count && (before.count !== count || before.first !== first)) {
      const old = indexAt(before.tops, before.count, scrolledTo.current)
      const key = before.key(old)
      const offset = before.tops[old] - scrolledTo.current
      for (let i = 0; i < count; i++) {
        if (itemKey(i) !== key) continue
        el.scrollTop = Math.max(0, tops[i] - offset)
        break
      }
    }
    last.current = { count, first, tops, key: itemKey }
    scrolledTo.current = el.scrollTop
    inARow.current = asked.current ? inARow.current + 1 : 0
    asked.current = false
    if (inARow.current < MAX_REDRAWS_IN_A_ROW) asked.current = follow(el)
    else if (!later.current)
      later.current = requestAnimationFrame(() => {
        later.current = 0
        // Still counted: while something keeps undoing what's drawn, one redraw a frame.
        if (scroller.current) asked.current = followRef.current(scroller.current)
      })
  })

  useImperativeHandle(
    ref,
    () => ({
      scrollToIndex: (index: number) => {
        stick.current = false
        target.current = { index, tries: 6 }
        setVersion((v) => v + 1)
      },
      scrollToTop: () => {
        stick.current = false
        target.current = { index: 0, tries: 3 }
        setVersion((v) => v + 1)
      },
      scrollToBottom: () => {
        stick.current = true
        target.current = null
        setVersion((v) => v + 1)
      },
      stopScrolling: () => {
        target.current = null
      },
      firstVisible: () => (count ? indexAt(topsRef.current, count, scroller.current?.scrollTop ?? 0) : 0),
      element: () => scroller.current
    }),
    [count]
  )

  // Following the bottom: it stops the moment you scroll up (even a little, even
  // while a reply streams in) and starts again only once you're back at the bottom.
  const onScroll = () => {
    const el = scroller.current!
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight
    stick.current = followsAfterScroll({ following: stick.current, before: scrolledTo.current, top: el.scrollTop, gap, within: stickWithin, holding: holding.current })
    scrolledTo.current = el.scrollTop
    follow(el)
  }
  // Scrolling yourself cancels a jump that's still settling (and going back to a saved spot).
  const cancel = () => {
    target.current = null
    restore.current = null
  }
  // A wheel or touchpad turn up stops following at once, before the scroll it
  // starts has moved anything (a reply streaming in would otherwise pull it back
  // down). Not when it scrolls something inside a row instead, e.g. a code block.
  const onWheel = (e: ReactWheelEvent<HTMLDivElement>) => {
    cancel()
    const el = scroller.current!
    if (e.deltaY < 0 && el.scrollTop > 0 && !scrollsInside(e.target as HTMLElement, el)) stick.current = false
  }
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    cancel()
    const t = e.target as HTMLElement
    if (t.closest('input, textarea, select, [contenteditable="true"]')) return
    if ((e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Home' || (e.key === ' ' && e.shiftKey)) && scroller.current!.scrollTop > 0) stick.current = false
  }
  // Dragging the scroll bar: it isn't pulled back to the bottom while you hold it.
  const onMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    cancel()
    const el = scroller.current!
    if (e.target !== el || e.nativeEvent.offsetX < el.clientWidth) return
    holding.current = true
    const release = () => {
      holding.current = false
      window.removeEventListener('mouseup', release)
      window.removeEventListener('blur', release)
      if (el.scrollHeight - el.scrollTop - el.clientHeight < stickWithin) stick.current = true
    }
    window.addEventListener('mouseup', release)
    window.addEventListener('blur', release)
  }

  const items: ReactNode[] = []
  for (let i = start; i < end; i++) {
    const key = String(itemKey(i))
    items.push(
      <div key={key} data-key={key} data-index={i} ref={measure}>
        {render(i)}
      </div>
    )
  }

  return (
    <div className={className} ref={scroller} onScroll={onScroll} onWheel={onWheel} onMouseDown={onMouseDown} onKeyDown={onKeyDown} tabIndex={-1}>
      {/* The rows above what's drawn are an empty block of their height, so the
          drawn rows never move when that changes (a moving wrapper counted as a layout shift). */}
      <div ref={sizer} style={{ height: tops[count], position: 'relative', display: 'flow-root' }}>
        <div style={{ height: tops[start] }} />
        {items}
      </div>
    </div>
  )
}

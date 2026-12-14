// Measures the chat header bar (ChatPanel.tsx's .toolbar) and says how it fits:
// 'full' (search box shown), 'icon' (search is an icon button), 'tight' (the Models and
// Transcript words shorten too) or 'wrap' (the title gets its own row). The rule itself is
// in src/shared/chatHeaderFit.ts; this only reads the widths, from the header's own space
// (a ResizeObserver on the bar and its items), so a split view or a narrow window both count.
//
// Items that may shorten their words carry the class "toolbar-shrink" (on the item or a
// button inside it); their full width is read from scrollWidth and their floor is the fixed
// SHRINK_MIN (not their CSS min-width, which the fit itself changes), so shortening them never
// changes the answer (no flicker).

import { useLayoutEffect, useRef, useState } from 'react'
import { chatHeaderFit, shrinkRoom, titleMinWidth, type HeaderFit } from '../../shared/chatHeaderFit'

const SEARCH = '.chat-search, .chat-search-toggle'

const px = (v: string) => parseFloat(v) || 0
const inFlow = (el: Element) => {
  const cs = getComputedStyle(el)
  return cs.display !== 'none' && cs.position !== 'absolute' && cs.position !== 'fixed'
}
const full = (el: HTMLElement) => Math.max(el.getBoundingClientRect().width, el.scrollWidth + (el.offsetWidth - el.clientWidth))
const margins = (el: Element) => {
  const cs = getComputedStyle(el)
  // An auto margin (the search's) is free space, not width the item needs.
  return (cs.marginLeft === 'auto' ? 0 : px(cs.marginLeft)) + (cs.marginRight === 'auto' ? 0 : px(cs.marginRight))
}

export function measureHeader(bar: HTMLElement, prev?: HeaderFit): { fit: HeaderFit; titleMin: number } {
  const cs = getComputedStyle(bar)
  const width = bar.clientWidth - px(cs.paddingLeft) - px(cs.paddingRight)
  const gap = px(cs.columnGap)
  const kids = [...bar.children].filter((el): el is HTMLElement => el instanceof HTMLElement)
  const titleEl = kids.find((el) => el.classList.contains('toolbar-title'))
  const hasSearch = kids.some((el) => el.matches(SEARCH))
  let title = 0
  if (titleEl) {
    const parts = [...titleEl.children].filter((el): el is HTMLElement => el instanceof HTMLElement && inFlow(el))
    title = parts.reduce((sum, el) => sum + full(el), 0) + Math.max(0, parts.length - 1) * px(getComputedStyle(titleEl).columnGap)
  }
  let others = 0
  let shrinkable = 0
  let count = 0
  for (const el of kids) {
    if (el === titleEl || el.matches(SEARCH) || !inFlow(el)) continue
    count++
    const shrink = el.matches('.toolbar-shrink') ? el : el.querySelector<HTMLElement>('.toolbar-shrink')
    if (shrink) {
      const natural = full(shrink)
      others += el.getBoundingClientRect().width - shrink.getBoundingClientRect().width + natural + margins(el)
      shrinkable += shrinkRoom(natural)
    } else {
      others += el.getBoundingClientRect().width + margins(el)
    }
  }
  const titleMin = titleMinWidth(title)
  if (!hasSearch) return { fit: 'full', titleMin }
  return { fit: chatHeaderFit({ width, gap, count: count + 2, title, others, shrinkable, prev }), titleMin }
}

// `el`: the header bar (from a callback ref, so a bar that mounts later is measured too).
export function useHeaderFit(el: HTMLElement | null): { fit: HeaderFit; titleMin: number } {
  const [state, setState] = useState<{ fit: HeaderFit; titleMin: number }>({ fit: 'full', titleMin: 0 })
  const last = useRef(state)
  useLayoutEffect(() => {
    if (!el) return
    let frame = 0
    const update = () => {
      frame = 0
      const next = measureHeader(el, last.current.fit)
      if (next.fit !== last.current.fit || next.titleMin !== last.current.titleMin) {
        last.current = next
        setState(next)
      }
    }
    const later = () => {
      if (!frame) frame = requestAnimationFrame(update)
    }
    const sizes = new ResizeObserver(later)
    const watchAll = () => {
      sizes.disconnect()
      sizes.observe(el)
      for (const kid of el.children) sizes.observe(kid)
      const title = el.querySelector('.toolbar-title')
      if (title) for (const part of title.children) sizes.observe(part)
      later()
    }
    // Items come and go (the search's icon and box, the account pill): watch the new ones too.
    const items = new MutationObserver(watchAll)
    items.observe(el, { childList: true })
    const titleBox = el.querySelector('.toolbar-title')
    if (titleBox) items.observe(titleBox, { childList: true })
    watchAll()
    update()
    return () => {
      if (frame) cancelAnimationFrame(frame)
      sizes.disconnect()
      items.disconnect()
    }
  }, [el])
  return state
}

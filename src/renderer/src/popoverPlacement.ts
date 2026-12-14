// Keeps a chip's popup menu inside the window (the decision is src/shared/popoverPlacement.ts).
// `usePopoverInWindow(open, anchor, '.account-menu')`: while `open`, the menu (a direct child of
// the anchor box) is pinned with fixed coordinates next to the anchor, on the side that has room,
// so no scrolling or clipping parent can cut it off. It follows the window being resized, a parent
// scrolling and the menu's own content changing size. Looks, width and scrolling stay the menu's own.

import * as React from 'react'
import type { RefObject } from 'react'
import { placePopover } from '../../shared/popoverPlacement'

const MARGIN = 8

// The sideways span of the nearest parent that clips or scrolls its content (a panel): the menu
// stays inside it when it fits, so it doesn't land on top of the sidebar next to the panel.
function clippingSpan(el: HTMLElement): { left: number; right: number } | undefined {
  for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
    const o = getComputedStyle(p).overflowX
    if (o === 'visible') continue
    const r = p.getBoundingClientRect()
    if (r.width > 0) return { left: r.left, right: r.left + p.clientWidth }
  }
  return undefined
}

export function placeMenu(anchor: HTMLElement, menu: HTMLElement): void {
  const s = menu.style
  // Never animated into place: with Windows' animations off (prefers-reduced-motion), look.css gives
  // every element a 1 ms transition, so the position read back below would be the old one mid-move
  // and the correction would throw the menu off the window.
  s.transition = 'none'
  s.position = 'fixed'
  s.right = 'auto'
  s.bottom = 'auto'
  s.width = ''
  s.maxHeight = ''
  const cap = parseFloat(getComputedStyle(menu).maxHeight) // the menu's own CSS cap (NaN: none)
  const a = anchor.getBoundingClientRect()
  const vw = document.documentElement.clientWidth
  const vh = document.documentElement.clientHeight
  const p = placePopover({
    anchor: { left: a.left, top: a.top, right: a.right, bottom: a.bottom },
    size: { width: menu.offsetWidth, height: menu.scrollHeight + (menu.offsetHeight - menu.clientHeight) },
    viewport: { width: vw, height: vh },
    bounds: clippingSpan(anchor),
    margin: MARGIN,
    maxHeight: Number.isFinite(cap) ? cap : undefined
  })
  if (p.width < menu.offsetWidth) s.width = `${p.width}px`
  s.maxHeight = `${p.maxHeight}px`
  s.left = `${p.left}px`
  s.top = `${p.top}px`
  // A parent that moves fixed children (a transform or filter) shifts the result: measure and correct.
  const r = menu.getBoundingClientRect()
  const dx = r.left - p.left
  const dy = r.top - p.top
  if (Math.abs(dx) > 0.5) s.left = `${p.left - dx}px`
  if (Math.abs(dy) > 0.5) s.top = `${p.top - dy}px`
}

// Before the first paint where React allows it (no one-frame flash at the old spot).
const useBeforePaint: typeof React.useEffect = React.useLayoutEffect ?? React.useEffect

export function usePopoverInWindow(open: boolean, anchor: RefObject<HTMLElement | null>, menuSelector: string): void {
  useBeforePaint(() => {
    const box = anchor.current
    const menu = open && box ? (box.querySelector(`:scope > ${menuSelector}`) as HTMLElement | null) : null
    if (!box || !menu) return
    const go = () => placeMenu(box, menu)
    go()
    window.addEventListener('resize', go)
    window.addEventListener('scroll', go, true)
    const watch = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(go)
    watch?.observe(menu)
    return () => {
      window.removeEventListener('resize', go)
      window.removeEventListener('scroll', go, true)
      watch?.disconnect()
    }
  }, [open, anchor, menuSelector])
}

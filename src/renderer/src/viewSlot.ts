// Keeps a page the main process draws over the window (a WebContentsView, like
// the X tab's) lined up with its placeholder: every frame it compares where the
// placeholder is, and a few times a second (and whenever the window's content
// changes) checks whether anything of Evani.App's is on top of it, a dialog,
// EVANI AI, a menu..., hiding the page meanwhile so it never covers Evani.App.
// The same rules as the Browser tab (BrowserPanel.tsx).

import { useEffect, type RefObject } from 'react'

type Rect = { x: number; y: number; width: number; height: number }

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

const overlaps = (a: DOMRect, b: DOMRect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom

export function isCovered(el: HTMLElement, r: DOMRect): boolean {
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

// "The window's content changed": one watcher for every placed page (this
// file's, the Browser tab's, App Studio's), counting batches of changes, rather
// than one whole-window watcher each. A loop that sees the count move checks
// what's on top of its page on that frame, as its own watcher did.
let pageChanges = 0
let pageWatchers = 0
let pageObserver: MutationObserver | null = null

export function watchPageChanges(): () => void {
  if (!pageWatchers++) {
    pageObserver = new MutationObserver(() => pageChanges++)
    pageObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden', 'style'] })
  }
  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    if (!--pageWatchers) {
      pageObserver?.disconnect()
      pageObserver = null
    }
  }
}

export const pageChangeCount = (): number => pageChanges

// `send(rect)`: where the page goes now (CSS pixels), or null to hide it.
export function useViewSlot(slot: RefObject<HTMLDivElement | null>, visible: boolean, key: string, send: (rect: Rect | null) => void): void {
  useEffect(() => {
    if (!visible) {
      send(null)
      return
    }
    let raf = 0
    let last = ''
    let frame = 0
    let seen = pageChanges
    let covered = false
    const stopWatching = watchPageChanges()
    const tick = () => {
      const el = slot.current
      let rect: Rect | null = null
      if (seen !== pageChanges) {
        seen = pageChanges
        frame = 0 // something changed: check now
      }
      if (el && document.visibilityState === 'visible') {
        const r = el.getBoundingClientRect()
        if (r.width >= 2 && r.height >= 2) {
          if (frame++ % 6 === 0) covered = isCovered(el, r)
          if (!covered) rect = { x: r.left, y: r.top, width: r.width, height: r.height }
        }
      }
      const now = rect ? `${rect.x.toFixed(1)},${rect.y.toFixed(1)},${rect.width.toFixed(1)},${rect.height.toFixed(1)}` : 'hidden'
      if (now !== last) {
        last = now
        send(rect)
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(raf)
      stopWatching()
      send(null)
    }
  }, [visible, key])
}

// Dragging a divider: the bar between the chat and the project side, the left sidebar's edge (App.tsx) and the
// lines between the sidebar's sections (sidebarPanes.ts). The frame-by-frame logic is in shared/dragFrames.ts;
// this is the page side of it: the pointer, held on the divider while dragging (pointer capture, so the drag
// keeps going when the pointer leaves the thin bar or the window), and the browser's animation frames.
//
// During the drag `frame` writes the size straight onto the page (an element's style), so the panels re-flow live
// without any React render; on release `commit` keeps it (React state, saved) once.

import type { PointerEvent as ReactPointerEvent } from 'react'
import { dragFrames, type FrameClock } from '../../shared/dragFrames'

const browserClock: FrameClock = {
  request: (run) => requestAnimationFrame(run),
  cancel: (id) => cancelAnimationFrame(id)
}

/** Follow one divider drag from its pointerdown. Returns a stop (ends it as if let go), or null for a press that
 *  isn't a drag (not the main button). `axis` is which pointer coordinate moves the divider; `bodyClass` is set on
 *  <body> while dragging (the resize cursor, no text selection); the divider gets the class `dragging`. */
export function startDividerDrag<V>(
  event: ReactPointerEvent,
  opts: { axis: 'x' | 'y'; bodyClass: string; valueAt: (delta: number) => V; frame: (value: V) => void; commit: (value: V) => void; same?: (a: V, b: V) => boolean }
): (() => void) | null {
  if (event.button !== 0) return null
  event.preventDefault() // no text selection or focus change from the press
  const handle = event.currentTarget as HTMLElement
  const id = event.pointerId
  const start = opts.axis === 'x' ? event.clientX : event.clientY
  const at = (e: PointerEvent) => (opts.axis === 'x' ? e.clientX : e.clientY) - start
  const drag = dragFrames({ valueAt: opts.valueAt, frame: opts.frame, commit: opts.commit, same: opts.same, clock: browserClock })
  try {
    handle.setPointerCapture(id)
  } catch {
    // not a live pointer (a synthetic event in a test): the window listeners below still follow it
  }
  // With the pointer captured, its events go to the divider and still bubble up to the window.
  const onMove = (e: PointerEvent) => {
    if (e.pointerId === id) drag.move(at(e))
  }
  const onUp = (e: PointerEvent) => {
    if (e.pointerId === id) stop(at(e))
  }
  const onLost = () => stop()
  const onKey = (e: KeyboardEvent) => e.key === 'Escape' && stop()
  const stop = (delta?: number) => {
    if (drag.done) return
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onLost)
    window.removeEventListener('blur', onLost)
    handle.removeEventListener('lostpointercapture', onLost)
    document.removeEventListener('keydown', onKey)
    try {
      if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id)
    } catch {
      // already released
    }
    document.body.classList.remove(opts.bodyClass)
    handle.classList.remove('dragging')
    drag.end(delta) // the size dragged to so far is kept (also on Esc, blur or a lost pointer)
  }
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  window.addEventListener('pointercancel', onLost)
  window.addEventListener('blur', onLost)
  handle.addEventListener('lostpointercapture', onLost)
  document.addEventListener('keydown', onKey)
  document.body.classList.add(opts.bodyClass)
  handle.classList.add('dragging')
  return () => stop()
}

/** A column's width: `direction` is 1 when moving the pointer right makes the column wider (the left sidebar) and
 *  -1 when it makes it narrower (the project side on the right). */
export function startColumnDrag(
  event: ReactPointerEvent,
  opts: { startWidth: number; direction: 1 | -1; clamp: (width: number) => number; frame: (width: number) => void; commit: (width: number) => void }
): (() => void) | null {
  return startDividerDrag(event, {
    axis: 'x',
    bodyClass: 'resizing',
    valueAt: (dx) => opts.clamp(opts.startWidth + opts.direction * dx),
    frame: opts.frame,
    commit: opts.commit
  })
}

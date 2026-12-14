// The "Drop files to attach them" overlay: when it shows and, above all, when it
// goes away. Pure (no React, no window), so the tests drive it with synthetic events.
//
// Why it used to stick: the overlay was driven by a counter of dragenter/dragleave
// that only the element's own onDrop/onDragLeave reset. A drop caught by an inner
// drop target (which stops the event), a drag cancelled with Esc, or one that ended
// outside the window never reached it, so the dashed outline stayed on for good.
// Now: only drags that carry files turn it on, and window-level listeners (capture
// phase, so no inner stopPropagation hides them) switch it off on any way a drag can end.

import { hasFiles } from './dropFiles'

// The slice of a drag event the handlers read, so tests can pass plain objects.
export interface DragLike {
  dataTransfer?: { types?: ArrayLike<string>; files?: ArrayLike<unknown>; dropEffect?: string } | null
  preventDefault?: () => void
  stopPropagation?: () => void
}

export interface FileDropHandlers<E extends DragLike> {
  onDragEnter: (e: E) => void
  onDragOver: (e: E) => void
  onDragLeave: (e: E) => void
  onDrop: (e: E) => void
}

// The handlers for one drop target. `setOver` shows or hides the overlay;
// `reset` forces it off (the safety nets call it).
export function createFileDrop<E extends DragLike, F>(
  setOver: (over: boolean) => void,
  onFiles: (files: F[]) => void
): { handlers: FileDropHandlers<E>; reset: () => void; isOver: () => boolean } {
  let depth = 0 // dragenter/dragleave fire for every child element: count them
  let over = false
  const show = (on: boolean) => {
    if (over === on) return
    over = on
    setOver(on)
  }
  const reset = () => {
    depth = 0
    show(false)
  }
  const handlers: FileDropHandlers<E> = {
    onDragEnter: (e) => {
      if (!hasFiles(e.dataTransfer?.types)) return // text, links, tabs, thread rows: never
      e.preventDefault?.()
      depth++
      show(true)
    },
    onDragOver: (e) => {
      if (!hasFiles(e.dataTransfer?.types)) return
      e.preventDefault?.()
      e.stopPropagation?.() // the window-level guard needn't see it
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    },
    onDragLeave: () => {
      if (!over) return
      depth = Math.max(0, depth - 1)
      if (!depth) show(false)
    },
    onDrop: (e) => {
      const files = hasFiles(e.dataTransfer?.types)
      if (files) {
        e.preventDefault?.()
        e.stopPropagation?.()
      }
      reset()
      if (!files) return
      const list = Array.from((e.dataTransfer?.files ?? []) as ArrayLike<F>)
      if (list.length) onFiles(list)
    }
  }
  return { handlers, reset, isOver: () => over }
}

// What the window-level safety net listens on (a Window or Document in the app,
// plain EventTargets in the tests).
type Source = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>

export interface DragWatchOptions {
  win: Source & { innerWidth?: number; innerHeight?: number }
  doc: Source & { visibilityState?: string }
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (id: unknown) => void
  // A file drag fires dragover every ~350 ms while it is over the window; this long
  // without one means it ended somewhere we heard nothing about.
  quietMs?: number
}

// While the overlay is shown, switch it off whenever a drag cannot still be going on.
// Returns the cleanup. Install it when the overlay turns on, remove it when it turns off.
export function watchFileDragEnd(reset: () => void, opts: DragWatchOptions): () => void {
  const { win, doc } = opts
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = opts.clearTimer ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>))
  const quietMs = opts.quietMs ?? 2500
  let timer: unknown
  const arm = () => {
    if (timer !== undefined) clearTimer(timer)
    timer = setTimer(reset, quietMs)
  }
  const on = (target: Source, type: string, fn: (e: any) => void, capture = true) => {
    target.addEventListener(type, fn, capture)
    return () => target.removeEventListener(type, fn, capture)
  }
  const off = [
    // The drop landed anywhere (even on a target that stops the event), or the drag ended.
    on(win, 'drop', reset),
    on(win, 'dragend', reset),
    on(doc, 'drop', reset),
    on(doc, 'dragend', reset),
    // Moving the pointer with no button down: no drag can be going on.
    on(win, 'mousemove', (e) => { if (!e.buttons) reset() }),
    on(win, 'pointermove', (e) => { if (!e.buttons) reset() }),
    on(win, 'blur', reset),
    on(win, 'keydown', (e) => { if (e.key === 'Escape') reset() }),
    on(doc, 'visibilitychange', () => { if (doc.visibilityState && doc.visibilityState !== 'visible') reset() }),
    // The drag left the window: a dragleave with nothing it went to, at or past the edge.
    on(win, 'dragleave', (e) => {
      if (e.relatedTarget) return
      const w = win.innerWidth ?? Infinity
      const h = win.innerHeight ?? Infinity
      if (e.clientX <= 0 || e.clientY <= 0 || e.clientX >= w - 1 || e.clientY >= h - 1) reset()
    }),
    // Still dragging: keep the quiet-timer waiting.
    on(win, 'dragover', arm),
    on(win, 'dragenter', arm)
  ]
  arm()
  return () => {
    if (timer !== undefined) clearTimer(timer)
    timer = undefined
    for (const fn of off) fn()
  }
}

// The left sidebar's sections and the drag lines between them (Sidebar.tsx; the sizes and
// their limits are in shared/sidebarLayout.ts). Sizes are kept in localStorage, like the
// sidebar's width and the Devices section being open.

import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, RefObject } from 'react'
import {
  KEY_STEP,
  KEY_STEP_BIG,
  dragBoundary,
  footerLimit,
  footerStyle,
  paneStyle,
  parseLayout,
  resetBoundary,
  serializeLayout,
  type Boundary,
  type Heights,
  type PaneId,
  type SidebarLayout
} from '../../shared/sidebarLayout'
import { startDividerDrag } from './columnDrag'

const STORAGE_KEY = 'sidebarLayout'

const sameSizes = (a: Partial<SidebarLayout>, b: Partial<SidebarLayout>): boolean => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<PaneId>
  for (const k of keys) if (a[k] !== b[k]) return false
  return true
}

type PaneStyle = { flex: string; maxHeight: string }

export interface SidebarPanes {
  refs: { projects: RefObject<HTMLDivElement | null>; devices: RefObject<HTMLDivElement | null>; lobby: RefObject<HTMLDivElement | null>; footer: RefObject<HTMLDivElement | null>; footerBody: RefObject<HTMLDivElement | null> }
  style: { devices?: PaneStyle; lobby?: PaneStyle; footer?: PaneStyle }
  /** Props for the drag line at a boundary. */
  splitter: (boundary: Boundary, label: string) => Record<string, unknown>
}

// The AI Capacity part is one line that opens its own window (UsageMeter.tsx), so nothing in the bottom
// area grows by itself any more: every section keeps the size its line was dragged to.
export function useSidebarPanes(): SidebarPanes {
  const [sizes, setSizes] = useState<SidebarLayout>(() => parseLayout(localStorage.getItem(STORAGE_KEY)))
  useEffect(() => localStorage.setItem(STORAGE_KEY, serializeLayout(sizes)), [sizes])
  const projects = useRef<HTMLDivElement>(null)
  const devices = useRef<HTMLDivElement>(null)
  const lobby = useRef<HTMLDivElement>(null)
  const footer = useRef<HTMLDivElement>(null)
  const footerBody = useRef<HTMLDivElement>(null)
  const stopDrag = useRef<(() => void) | null>(null)
  useEffect(() => () => stopDrag.current?.(), [])

  // What is on screen now: each section's height, whether Devices is open, how tall the bottom area may be.
  // The bottom area's most is the sidebar less the room it leaves above (sidebarLayout.ts footerLimit), not
  // its content: capping it at its content is what made its line feel stuck when everything already fitted.
  const measure = () => {
    const h = (el: HTMLElement | null) => el?.getBoundingClientRect().height ?? 0
    const heights: Heights = { projects: h(projects.current), devices: h(devices.current), lobby: h(lobby.current), footer: h(footer.current) }
    const devicesOpen = !!devices.current?.querySelector('.devices-list')
    const sidebar = footer.current?.parentElement
    const footerMax = sidebar ? footerLimit(sidebar.clientHeight) : heights.footer
    return { heights, devicesOpen, footerMax }
  }

  const paneEl: Partial<Record<PaneId, RefObject<HTMLDivElement | null>>> = { devices, lobby, footer }
  const apply = (boundary: Boundary, delta: number, start: ReturnType<typeof measure>) => {
    const next = dragBoundary({ boundary, delta, ...start })
    setSizes((s) => ({ ...s, ...next }))
  }

  const splitter = (boundary: Boundary, label: string) => ({
    role: 'separator',
    'aria-orientation': 'horizontal',
    'aria-label': label,
    tabIndex: 0,
    title: 'Drag to resize. Double-click to reset.',
    'data-boundary': boundary,
    // Pointer events (mouse, pen, touch), captured on the line while dragging; the capture is released on
    // pointerup or cancel, when the window loses focus and on Esc (the size dragged to so far is kept).
    // While dragging, the sections' sizes go straight onto the page once a frame (no re-render of the sidebar);
    // letting go keeps them once (columnDrag.ts, shared/dragFrames.ts).
    onPointerDown: (event: ReactPointerEvent) => {
      stopDrag.current?.()
      const start = measure()
      const stop = startDividerDrag(event, {
        axis: 'y',
        bodyClass: 'resizing-rows',
        valueAt: (dy) => dragBoundary({ boundary, delta: dy, ...start }),
        same: sameSizes,
        frame: (next) => {
          for (const [id, size] of Object.entries(next) as [PaneId, number | null][]) {
            const el = paneEl[id]?.current
            const style = id === 'footer' ? footerStyle(size) : paneStyle(size)
            if (!el || !style) continue
            el.style.flex = style.flex
            el.style.maxHeight = style.maxHeight
          }
        },
        commit: (next) => {
          stopDrag.current = null
          setSizes((s) => ({ ...s, ...next }))
        }
      })
      stopDrag.current = stop
    },
    onKeyDown: (event: ReactKeyboardEvent) => {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
      event.preventDefault()
      const step = event.shiftKey ? KEY_STEP_BIG : KEY_STEP
      apply(boundary, event.key === 'ArrowUp' ? -step : step, measure())
    },
    onDoubleClick: () => {
      const { devicesOpen } = measure()
      setSizes((s) => ({ ...s, ...resetBoundary(boundary, devicesOpen) }))
    }
  })

  return {
    refs: { projects, devices, lobby, footer, footerBody },
    style: { devices: paneStyle(sizes.devices), lobby: paneStyle(sizes.lobby), footer: footerStyle(sizes.footer) },
    splitter
  }
}

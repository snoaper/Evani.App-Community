// The project side (the tabs: Threads, Files, Git, ...) on a switch to another project: drawn a moment after the
// chat, not with it (the owner, 18 Nov 2026: the chat and controls first, then the file list and change status).
//
// Before, one click redrew the chat and built the whole project side in a single piece of work (52-73 ms in the
// window with a long Threads list, scripts/project-switch-bench.mjs), and nothing could be clicked or typed until
// all of it was done. Now the click draws the chat and its message box; the side keeps what it showed (it can't
// be clicked meanwhile) until that frame is on screen and the window has nothing else to do, then it changes.
//
//   <ProjectSide shows={what it is for} now={no wait} style={...}>{the panel}</ProjectSide>
//   afterChatPaint(run)    run once the next frame is painted and the window is free (or after AT_MOST_MS)

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { markSwitch } from '../projectSwitchStore'

export const AT_MOST_MS = 150 // never kept waiting longer than this (a window that draws no frames, a busy one)

type Idle = { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void }

export function afterChatPaint(run: () => void): () => void {
  let over = false
  const go = (): void => {
    if (over) return
    over = true
    clearTimeout(limit)
    run()
  }
  const w = window as unknown as Idle
  let frame = 0
  let idle = 0
  let soon: ReturnType<typeof setTimeout> | undefined
  const limit = setTimeout(go, AT_MOST_MS)
  // A hidden window draws no frames: straight after this piece of work.
  if (document.visibilityState !== 'visible') soon = setTimeout(go, 0)
  else
    frame = requestAnimationFrame(() => {
      // Asked for while the frame is being made: it comes once that frame is drawn and clicks and keys waiting
      // have been taken.
      if (w.requestIdleCallback) idle = w.requestIdleCallback(go, { timeout: AT_MOST_MS })
      else soon = setTimeout(go, 0)
    })
  return () => {
    over = true
    clearTimeout(limit)
    clearTimeout(soon)
    cancelAnimationFrame(frame)
    if (idle) w.cancelIdleCallback?.(idle)
  }
}

interface Props {
  shows: string // what the side is for: a project's id, or a name for the other things it can show
  now?: boolean // no wait (a thread open full size is drawn by this side's Threads list: it comes with the chat)
  style?: CSSProperties
  children: ReactNode
}

export default function ProjectSide({ shows, now = false, style, children }: Props) {
  const [drawn, setDrawn] = useState(shows)
  const kept = useRef<ReactNode>(children)
  const waiting = shows !== drawn && !now
  // While it waits the side is the very same element as before, so nothing in it is drawn again.
  if (!waiting) kept.current = children
  useEffect(() => {
    if (shows === drawn) return
    if (now) return setDrawn(shows)
    return afterChatPaint(() => setDrawn(shows))
  }, [shows, drawn, now])
  // The switch's timing: the project side is in the page (projectSwitchStore.ts).
  useLayoutEffect(() => {
    if (!waiting) markSwitch(shows, 'sideMs')
  }, [shows, waiting])
  return (
    <section className="project-side" style={style} inert={waiting}>
      {kept.current}
    </section>
  )
}

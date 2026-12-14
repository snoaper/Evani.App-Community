// Right-click the chat's name (the project's orchestrator, ChatPanel.tsx's header): open the chat in a window of
// its own (src/shared/popoutWindows.ts), or bring that window in front when it is already out.

import { useEffect, useRef, useState } from 'react'
import type { Project } from '../../../shared/types'
import { POPOUT_CHAT, type PopoutInfo } from '../../../shared/popoutWindows'
import { bringToFront, popOut } from '../popoutStore'
import { isInsideBox } from '../../../shared/domTarget'

export default function ChatTitleMenu({ at, project, out, onClose }: { at: { x: number; y: number }; project: Project; out: PopoutInfo | null; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    const close = (e: Event) => {
      // Losing focus (the new window taking it) closes the menu: its target is the window, never a node.
      if (e.type === 'blur' || (e instanceof KeyboardEvent ? e.key === 'Escape' : !isInsideBox(ref.current, e.target))) onClose()
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', close)
      window.removeEventListener('blur', close)
    }
  }, [onClose])
  const left = Math.min(at.x, window.innerWidth - 260)
  const top = Math.min(at.y, window.innerHeight - 120)
  return (
    <div className="context-menu" ref={ref} data-test="chat-menu" role="menu" style={{ left, top }}>
      {out ? (
        <button role="menuitem" data-test="chat-menu-popout-front" onClick={() => (bringToFront(out.id), onClose())}>
          Bring its window to front
        </button>
      ) : (
        <button
          role="menuitem"
          data-test="chat-menu-popout"
          title={`Opens ${project.name}’s chat in a window of its own. Its top bar can change the project for that window only. It comes back here when you close that window.`}
          onClick={() =>
            void popOut(project.id, POPOUT_CHAT).then(onClose, (e) => setError(e instanceof Error ? e.message : String(e)))
          }
        >
          Open in new window
        </button>
      )}
      {error && <div className="context-menu-path error-line">{error}</div>}
    </div>
  )
}

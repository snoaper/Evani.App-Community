// The app's custom hover label, drawn in a layer of its own (a portal on document.body, fixed
// position) so no panel's overflow clips it and no column covers it. It sits above the anchor,
// flips below when there's no room above, and is shifted to stay wholly inside the window.
// Use: const tip = useFloatTip(text); <span {...tip.bind}>…{tip.node}</span>

import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

const MARGIN = 8
const GAP = 7

function FloatTip({ anchor, text, className }: { anchor: HTMLElement; text: string; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  useLayoutEffect(() => {
    const place = () => {
    const el = ref.current
    if (!el) return
    const a = anchor.getBoundingClientRect()
    const w = el.offsetWidth
    const h = el.offsetHeight
    const vw = document.documentElement.clientWidth
    const left = Math.max(MARGIN, Math.min(a.left + a.width / 2 - w / 2, vw - w - MARGIN))
    let top = a.top - h - GAP
    if (top < MARGIN) top = a.bottom + GAP
    setPos({ left, top })
    }
    place()
    // The chat scrolls under a label that stays open (a keyboard focus scrolls its target into view): it follows its anchor.
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    return () => {
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
    }
  }, [anchor, text])
  return createPortal(
    <span ref={ref} className={`ftip${className ? ` ${className}` : ''}${pos ? ' on' : ''}`} role="tooltip" style={{ left: pos?.left ?? 0, top: pos?.top ?? 0 }}>
      {text}
    </span>,
    document.body
  )
}

// `className`: an extra class on the label (a longer, wrapping one: "pc-tip" in projectSync.css).
export function useFloatTip(text: string, className?: string): { bind: { onMouseEnter: (e: React.MouseEvent<HTMLElement>) => void; onMouseLeave: () => void; onFocus: (e: React.FocusEvent<HTMLElement>) => void; onBlur: () => void }; node: ReactNode } {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const show = useCallback((e: { currentTarget: HTMLElement }) => setAnchor(e.currentTarget), [])
  const hide = useCallback(() => setAnchor(null), [])
  return { bind: { onMouseEnter: show, onMouseLeave: hide, onFocus: show, onBlur: hide }, node: anchor ? <FloatTip anchor={anchor} text={text} className={className} /> : null }
}

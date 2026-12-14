import { useEffect, useState } from 'react'
import type { HTMLAttributes } from 'react'
import { createPortal } from 'react-dom'

// A portal keeps names readable outside the narrow, scrolling rail. Names are
// also on the buttons themselves, so assistive readers need no tooltip.
export function useRailTooltip(enabled: boolean) {
  const [tip, setTip] = useState<{ label: string; top: number; left: number } | null>(null)
  const hide = () => setTip(null)
  useEffect(() => {
    if (!enabled) hide()
    window.addEventListener('blur', hide)
    window.addEventListener('resize', hide)
    window.addEventListener('scroll', hide, true)
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') hide() }
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('blur', hide)
      window.removeEventListener('resize', hide)
      window.removeEventListener('scroll', hide, true)
      window.removeEventListener('keydown', key)
    }
  }, [enabled])
  const bind = (label: string): HTMLAttributes<HTMLElement> => {
    const show = (e: { currentTarget: HTMLElement }) => {
      if (!enabled) return
      const rect = e.currentTarget.getBoundingClientRect()
      setTip({ label, top: Math.min(rect.top, window.innerHeight - 48), left: rect.right + 8 })
    }
    return enabled ? { onMouseEnter: show, onMouseLeave: hide, onFocus: show, onBlur: hide, onClick: hide } : {}
  }
  const tooltip = enabled && tip ? createPortal(
    <span className="sidebar-rail-tooltip" aria-hidden="true" style={{ top: Math.max(4, tip.top), left: tip.left }}>{tip.label}</span>, document.body
  ) : null
  return { bind, tooltip, hide }
}

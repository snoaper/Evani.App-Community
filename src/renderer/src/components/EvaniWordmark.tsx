// The big multicolour "Evani" wordmark from the evani.app home page: pink E, blue v,
// lime a, orange n, violet i, a chunky outline and a hard offset shadow, with letters that
// drop in one after another and bounce. Look: platform/site/style.css (.mega .l); timing:
// platform/site/fx.js hero() and evani-loader.js (a spring with stiffness 300 and damping
// 13, from 220 px up, turned 40 degrees at 0.4 size, one letter every 0.07 s). Still
// when the person prefers reduced motion. Sizes itself to the width it is given.

import { useEffect, useRef } from 'react'
import '../evaniWordmark.css'

const LETTERS = ['E', 'v', 'a', 'n', 'i']

const W0 = Math.sqrt(300)
const ZETA = 13 / (2 * W0)
const WD = W0 * Math.sqrt(1 - ZETA * ZETA)
const spring = (t: number) => 1 - Math.exp(-ZETA * W0 * t) * (Math.cos(WD * t) + ((ZETA * W0) / WD) * Math.sin(WD * t))

// Where letter j is `t` seconds after the start: an inline style, or null when it has landed.
export function letterStyle(j: number, t: number): { opacity: string; transform: string } | null {
  const lt = t - (0.05 + j * 0.07)
  if (lt < 0) return { opacity: '0', transform: 'none' }
  if (lt > 1.4) return null
  const p = spring(lt)
  return {
    opacity: String(Math.min(1, lt / 0.2)),
    transform: `translateY(${(-220 * (1 - p)).toFixed(2)}px) scale(${(0.4 + 0.6 * p).toFixed(4)}) rotate(${((j % 2 ? 40 : -40) * (1 - p)).toFixed(2)}deg)`
  }
}

export default function EvaniWordmark({ className }: { className?: string }) {
  const root = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const el = root.current
    if (!el) return
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    const letters = [...el.querySelectorAll<HTMLElement>('.evw-l')]
    if (reduced) return
    const t0 = performance.now()
    let raf = 0
    const tick = () => {
      const t = (performance.now() - t0) / 1000
      let busy = false
      letters.forEach((l, j) => {
        const s = letterStyle(j, t)
        if (!s) {
          l.style.transform = 'none'
          l.style.opacity = '1'
          return
        }
        busy = true
        l.style.opacity = s.opacity
        l.style.transform = s.transform
      })
      if (busy) raf = requestAnimationFrame(tick)
    }
    // Hold the letters hidden until the first frame, so they never flash in place first.
    letters.forEach((l) => (l.style.opacity = '0'))
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [])
  return (
    <span className={`evw-box${className ? ` ${className}` : ''}`}>
      <span ref={root} className="evw" role="img" aria-label="Evani" data-test="evani-wordmark">
        {LETTERS.map((c, i) => (
          <span key={i} className={`evw-l c${i + 1}`} aria-hidden="true">
            {c}
          </span>
        ))}
      </span>
    </span>
  )
}

// The count-up for Disk clean-up's numbers (maths: src/shared/countUp.ts). A figure that changes eases from what it
// showed to the new value over about half a second; a change that arrives while it is still moving carries on from where
// it is, so a figure fed several times a second flows instead of jumping. With "reduce motion" on it jumps at once.

import { useEffect, useRef, useState } from 'react'
import { countUpDuration, countUpValue } from '../../shared/countUp'

export const prefersReducedMotion = (): boolean => {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

// The number to show now for `target`. The first value shows as it is (a tab opening is not an event).
export function useCountUp(target: number): number {
  const [shown, setShown] = useState(target)
  const current = useRef(target)
  useEffect(() => {
    const duration = countUpDuration(prefersReducedMotion())
    const from = current.current
    if (from === target || duration === 0) {
      current.current = target
      setShown(target)
      return
    }
    const began = performance.now()
    let frame = 0
    const step = (now: number) => {
      const v = countUpValue(from, target, now - began, duration)
      current.current = v
      setShown(v)
      if (v !== target) frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame)
  }, [target])
  return shown
}

// A test-only hook for the error guards. Only a headless run (VIBEDECK_HEADLESS=1,
// seen by the preload as window.api.testHeadless) can use it: the check calls
//   window.__evaniCrashTest.fire('tab:git')   (an area, or area:name)
// and that guard's part throws while drawing; .clear() puts it right again.
// In a normal run nothing here is installed and the probe draws nothing.

import { useEffect, useState } from 'react'
import type { GuardArea } from '../../shared/errorGuard'

type Hook = { armed: Set<string>; fire(target: string): void; clear(target?: string): void }
declare global {
  interface Window {
    __evaniCrashTest?: Hook
  }
}

const headless = (): boolean => (window.api as { testHeadless?: boolean } | undefined)?.testHeadless === true

if (typeof window !== 'undefined' && headless()) {
  const armed = new Set<string>()
  const ping = () => window.dispatchEvent(new Event('evani-crash-test'))
  window.__evaniCrashTest = {
    armed,
    fire: (t) => (armed.add(t), ping()),
    clear: (t) => (t ? armed.delete(t) : armed.clear(), ping())
  }
}

export function CrashProbe({ area, name }: { area: GuardArea; name?: string }): null {
  const [, bump] = useState(0)
  useEffect(() => {
    if (!window.__evaniCrashTest) return
    const on = () => bump((n) => n + 1)
    window.addEventListener('evani-crash-test', on)
    return () => window.removeEventListener('evani-crash-test', on)
  }, [])
  const armed = window.__evaniCrashTest?.armed
  if (armed && (armed.has(area) || (name && armed.has(`${area}:${name}`)))) throw new Error(`Test crash in ${name ? `${area}:${name}` : area}`)
  return null
}

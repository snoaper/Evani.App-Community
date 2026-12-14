// The rules for the error guards (renderer/components/ErrorGuard.tsx): when one
// part of the window fails to draw, only that part shows a plain card; the rest
// keeps working. Kept free of React so the rules can be tested.
//
// Reporting reuses the window's existing path unchanged (renderer health.ts
// reportUncaught -> 'app:rendererError' -> kind window-error): the guard only
// decides WHEN to report, once per distinct error.

export type GuardArea = 'chat' | 'tab' | 'settings' | 'dialog' | 'root'

export const GUARD_WORDS = {
  tryAgain: 'Try again',
  send: 'Send to Evani support',
  close: 'Close',
  details: 'Details',
  reportOpened: 'The report box is open: choose Send there. If you already answered it, it is taken care of.',
  rest: 'The rest of Evani.App is still working.'
} as const

const TITLES: Record<GuardArea, string> = {
  chat: 'This chat ran into a problem.',
  tab: 'This tab ran into a problem.',
  settings: 'Settings ran into a problem.',
  dialog: 'This window ran into a problem.',
  root: 'Evani.App ran into a problem.'
}
export const guardTitle = (area: GuardArea): string => TITLES[area]

// The state of one guard. `tries` changes the key under the guarded part, so a
// reset draws it afresh (all its state starts over).
export type GuardState = { failed: boolean; hidden: boolean; error: unknown; tries: number }
export const guardStart = (): GuardState => ({ failed: false, hidden: false, error: null, tries: 0 })
export const guardCaught = (s: GuardState, error: unknown): GuardState => ({ ...s, failed: true, error })
// Try again: the card goes, the part is drawn again from scratch.
export const guardReset = (s: GuardState): GuardState => ({ failed: false, hidden: false, error: null, tries: s.tries + 1 })
// Close (dialogs): the card goes and the part is not drawn, so it cannot fail again.
export const guardHide = (s: GuardState): GuardState => ({ ...s, hidden: true })

// A different project, chat or tab than the one that failed: start afresh.
export function keysChanged(a: readonly unknown[] | undefined, b: readonly unknown[] | undefined): boolean {
  const x = a ?? []
  const y = b ?? []
  return x.length !== y.length || x.some((v, i) => !Object.is(v, y[i]))
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

// The same error is the same signature: its kind and first line, numbers blurred
// (so "item 3" and "item 4" are one error).
export function errorSignature(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error
  return `${name}:${message(error).split('\n')[0].replace(/\d+/g, '#').slice(0, 200)}`
}

// The raw text under "Details" (stack first, clipped).
export function detailText(error: unknown, max = 4000): string {
  const text = error instanceof Error ? error.stack || error.message : String(error)
  return text.length > max ? `${text.slice(0, max)}\n…` : text
}

// One report per distinct error, however often it fails again (Try again, many
// guards, the same error drawn twice). A cap keeps a flood from becoming spam.
// Anything after the error (React's component stack, the guard's name) is passed on as it is.
export function createOnceReporter<A extends unknown[] = []>(send: (error: unknown, ...rest: A) => void, limit = 20): (error: unknown, ...rest: A) => boolean {
  const seen = new Set<string>()
  return (error, ...rest) => {
    const sig = errorSignature(error)
    if (seen.has(sig) || seen.size >= limit) return false
    seen.add(sig)
    try {
      send(error, ...rest)
    } catch {
      // reporting must never be what fails
    }
    return true
  }
}

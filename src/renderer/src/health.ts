// Tells the main process about errors nothing caught in the window. It logs
// them, and while the updater is checking a new version they count as a
// failed start (see src/main/health.ts). Imported first by main.tsx.
//
// With each error goes what the window knew (shared/errorContext.ts): which
// tab, dialog or popover was open, the last few actions (breadcrumbs: what was
// clicked, by its developer-written names only, never its text), the window's
// size and memory, and React's component stack when there is one. Main checks
// it again (cleanContext) and the report is scrubbed before it is kept.

import { causeChain, cleanComponentStack, createBreadcrumbs, describeTarget, type WindowErrorContext } from '../../shared/errorContext'
import { benignWindowNotice } from '../../shared/benignWindowErrors'

const errorText = (error: unknown) => (error instanceof Error ? error.stack || error.message : String(error))

const crumbs = createBreadcrumbs()

// What the user did, by the names developers gave things. Capture phase, so a
// handler that stops the event (or throws) still leaves its crumb first.
function listen(): void {
  try {
    document.addEventListener('pointerdown', (e) => crumbs.add(`click ${describeTarget(e.target)}`), { capture: true, passive: true })
    document.addEventListener(
      'keydown',
      (e) => {
        // Only keys that move between views; never what was typed.
        if (e.key === 'Escape' || e.key === 'Enter' || e.key === 'Tab') crumbs.add(`key ${e.key} ${describeTarget(e.target)}`)
      },
      { capture: true, passive: true }
    )
    window.addEventListener('blur', () => crumbs.add('window blur'))
    window.addEventListener('focus', () => crumbs.add('window focus'))
    document.addEventListener('visibilitychange', () => crumbs.add(`page ${document.visibilityState}`))
  } catch {
    // no DOM (tests): reports go without breadcrumbs
  }
}
listen()

const names = (sel: string, max = 5): string[] => {
  try {
    return Array.from(document.querySelectorAll(sel))
      .slice(0, max)
      .map((el) => describeTarget(el))
      .filter(Boolean)
  } catch {
    return []
  }
}

// What was on screen and the window's state, at the moment of the error.
export function windowContext(extra: { componentStack?: string; guard?: { area: string; name?: string }; error?: unknown } = {}): WindowErrorContext {
  const ctx: WindowErrorContext = {}
  const cs = cleanComponentStack(extra.componentStack)
  if (cs) ctx.componentStack = cs
  if (extra.guard) ctx.guard = extra.guard
  try {
    const tab = document.querySelector('.project-panel .tabs .tab.active')
    const view: NonNullable<WindowErrorContext['view']> = {
      ...(tab ? { tab: describeTarget(tab) } : {}),
      dialogs: names('[role="dialog"], [aria-modal="true"], .modal-backdrop'),
      popovers: names('[role="menu"], [role="listbox"], [data-popover], .popover'),
      ...(document.activeElement && document.activeElement !== document.body ? { focus: describeTarget(document.activeElement) } : {}),
      hidden: document.visibilityState === 'hidden',
      focused: document.hasFocus()
    }
    if (!view.dialogs?.length) delete view.dialogs
    if (!view.popovers?.length) delete view.popovers
    ctx.view = view
    ctx.window = { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio, locale: navigator.language, online: navigator.onLine }
    const mem = (performance as unknown as { memory?: { usedJSHeapSize?: number; jsHeapSizeLimit?: number } }).memory
    if (mem && typeof mem.usedJSHeapSize === 'number') ctx.memory = { usedMB: Math.round(mem.usedJSHeapSize / 1048576), ...(typeof mem.jsHeapSizeLimit === 'number' ? { limitMB: Math.round(mem.jsHeapSizeLimit / 1048576) } : {}) }
  } catch {
    // whatever was gathered goes
  }
  const crumbList = crumbs.list()
  if (crumbList.length) ctx.breadcrumbs = crumbList
  const cause = causeChain(extra.error)
  if (cause) ctx.cause = cause
  return ctx
}

function report(kind: 'error' | 'rejection', message: string, context?: WindowErrorContext): void {
  try {
    window.api.reportError(kind, message, context)
  } catch {
    // The bridge itself is broken; the main process still sees the console error.
  }
}

const safeContext = (extra: Parameters<typeof windowContext>[0]): WindowErrorContext | undefined => {
  try {
    return windowContext(extra)
  } catch {
    return undefined
  }
}

window.addEventListener('error', (event) => {
  // A benign browser notice (a ResizeObserver loop that settles next frame) is no window error (report 12607ccc).
  if (benignWindowNotice(event.error ? errorText(event.error) : event.message)) return
  report('error', event.error ? errorText(event.error) : `${event.message} (${event.filename}:${event.lineno})`, safeContext({ error: event.error }))
})

window.addEventListener('unhandledrejection', (event) => report('rejection', errorText(event.reason), safeContext({ error: event.reason })))

// For React's onUncaughtError and the error guards: a render error, with
// React's component stack (`info`) and the guard that caught it.
export function reportUncaught(error: unknown, info?: { componentStack?: string | null }, guard?: { area: string; name?: string }): void {
  console.error(error)
  report('error', errorText(error), safeContext({ error, componentStack: info?.componentStack ?? undefined, guard }))
}

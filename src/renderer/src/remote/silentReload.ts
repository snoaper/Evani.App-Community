// The phone page keeping up with the PC by itself (docs/remote.md, "Updates"; the rules are in
// shared/remoteUpdate.ts reloadPlan and safeToReload). When the page's server holds a different build (the PC was
// updated, or the relay's phone screens were refreshed), the page reloads itself with no prompt, at a safe moment:
// when the connection to the PC comes back, or once the phone has been left alone for a few seconds. A page that needs
// a newer Evani Remote app stays as it is and only logs it. No React: RemoteApp.tsx starts it with the page.

import { RELOAD_MARK_KEY, appShell, parseReloadMark, reloadPlan, safeToReload, type HostVersion, type PageActivity } from '../../../shared/remoteUpdate'

export interface SilentReloadDeps {
  pageBuild: () => string | null
  inFlight: () => number // calls to the PC still on their way
  reload: () => void
  now?: () => number
  log?: (line: string) => void
}

const EDITABLE = 'textarea, input:not([type]), input[type=text], input[type=search], input[type=email], input[type=url], input[type=number], [contenteditable=""], [contenteditable="true"]'
// Sheets, cards and menus the page draws (role=dialog / aria-modal), the restart sheet and the phone's own sheets.
const OPEN_LAYER = '[role="dialog"], [aria-modal="true"], [role="menu"], [role="alertdialog"]'

// What the page is doing right now, read from the page itself.
export function pageActivity(lastInputAt: number, inFlight: number, now: number): PageActivity {
  const active = document.activeElement
  const editing = !!active && active !== document.body && (active as Element).matches?.(EDITABLE) === true
  let unsentText = false
  for (const el of Array.from(document.querySelectorAll<HTMLTextAreaElement | HTMLElement>('textarea, [contenteditable=""], [contenteditable="true"]'))) {
    const text = el instanceof HTMLTextAreaElement ? el.value : el.textContent
    if (text && text.trim()) {
      unsentText = true
      break
    }
  }
  const dialogOpen = Array.from(document.querySelectorAll<HTMLElement>(OPEN_LAYER)).some((el) => el.getClientRects().length > 0)
  return { now, lastInputAt, editing, unsentText, dialogOpen, callsInFlight: inFlight, pairing: /[#&]pair=/.test(location.hash) }
}

function readMark() {
  try {
    return parseReloadMark(sessionStorage.getItem(RELOAD_MARK_KEY))
  } catch {
    return null
  }
}

export interface SilentReload {
  seen(host: HostVersion | null, reason: 'reconnect' | 'idle'): void // the server's build, just looked at
  stop(): void
}

export function startSilentReload(deps: SilentReloadDeps): SilentReload {
  const now = deps.now ?? (() => Date.now())
  const log = deps.log ?? ((line: string) => console.info(line))
  let lastInputAt = 0
  let target: string | null = null // the build to reload into, once it's safe
  let reason: 'reconnect' | 'idle' = 'idle'
  let held = '' // what was last logged as held, so it's said once
  let timer: ReturnType<typeof setInterval> | null = null
  const touched = () => {
    lastInputAt = now()
  }
  // Only what a person does: a streaming chat scrolls by itself, so scrolling isn't on the list (a moving finger is).
  const events = ['pointerdown', 'touchstart', 'touchmove', 'keydown', 'input', 'wheel'] as const
  for (const e of events) window.addEventListener(e, touched, { capture: true, passive: true })

  const tryNow = () => {
    if (!target) return
    if (!safeToReload(pageActivity(lastInputAt, deps.inFlight(), now()), reason)) return
    const from = deps.pageBuild()
    if (!from) return
    try {
      sessionStorage.setItem(RELOAD_MARK_KEY, JSON.stringify({ from, to: target, at: now() }))
    } catch {
      // Private mode: the plan's own checks still stop a loop within this page.
    }
    log(`[remote] phone screen ${from} → ${target}: reloading by itself`)
    const t = target
    target = null
    stopTimer()
    if (t) deps.reload()
  }
  const stopTimer = () => {
    if (timer) clearInterval(timer)
    timer = null
  }

  return {
    seen(host, why) {
      const plan = reloadPlan(deps.pageBuild(), host, appShell(navigator.userAgent), readMark(), now())
      if (plan.kind === 'none') {
        target = null
        stopTimer()
        return
      }
      if (plan.kind === 'hold') {
        target = null
        stopTimer()
        const key = `${plan.to}:${plan.why}`
        if (held !== key) {
          held = key
          log(
            plan.why === 'needs-app'
              ? `[remote] phone screen ${plan.to} needs a newer Evani Remote app than this one (${navigator.userAgent.match(/EvaniRemote\w*\/\d+/g)?.join(' ') ?? 'unknown'}): staying on ${deps.pageBuild()}`
              : `[remote] phone screen ${plan.to}: already reloaded for it and still on ${deps.pageBuild()}; trying again later`
          )
        }
        return
      }
      target = plan.to
      reason = why
      tryNow()
      if (target && !timer) timer = setInterval(tryNow, 1000)
    },
    stop() {
      stopTimer()
      for (const e of events) window.removeEventListener(e, touched, { capture: true })
    }
  }
}

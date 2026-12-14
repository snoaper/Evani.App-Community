// The Browser tab page's mouse lock guard (runs in the page's preload,
// browserGuest.ts, in its isolated world). A game or 3D view may lock the mouse
// pointer after your own click (browserPages.ts decides that); this makes sure
// it always lets go:
//   - while it's locked, a small "Press Esc to free your mouse" hint shows at the
//     top of the page, above everything (the browser's top layer, so even a
//     full-screen game can't cover it);
//   - the lock is released when the window loses focus, the page is hidden or
//     left, the page throws an error, and on the main process's 'unlock' command
//     (Esc, a tab switch, minimising, a crash next door, "Free my mouse");
//   - every start and end is reported (GuestEvent 'lock'), with what ended it.
// The page's own scripts can't reach any of this.

import { LOCK_HINT, type LockReleaseWhy } from '../shared/realInput'
import type { GuestEvent } from '../shared/browser'

export interface LockGuard {
  release(why: LockReleaseWhy): void
  locked(): boolean
}

export function createLockGuard(send: (event: GuestEvent) => void, win: Window = window): LockGuard {
  const doc = win.document
  let held = false
  let pendingWhy: LockReleaseWhy | null = null
  let hint: HTMLElement | null = null

  const css = (el: HTMLElement, props: Record<string, string>) => {
    for (const [k, v] of Object.entries(props)) el.style.setProperty(k, v, 'important')
  }

  function showHint(): void {
    try {
      if (!hint) {
        hint = doc.createElement('vibedeck-lockhint')
        hint.setAttribute('popover', 'manual')
        css(hint, {
          all: 'initial',
          position: 'fixed',
          inset: 'auto',
          top: '14px',
          left: '50%',
          transform: 'translateX(-50%)',
          margin: '0',
          padding: '7px 14px',
          border: '1px solid rgba(255,255,255,0.18)',
          'border-radius': '999px',
          background: 'rgba(20, 24, 33, 0.88)',
          color: '#fff',
          font: '600 13px/1.3 system-ui, "Segoe UI", sans-serif',
          'box-shadow': '0 6px 24px rgba(0,0,0,0.35)',
          'pointer-events': 'none',
          'user-select': 'none',
          'z-index': '2147483647',
          overflow: 'visible'
        })
        const root = hint.attachShadow({ mode: 'closed' })
        const text = doc.createElement('span')
        text.textContent = LOCK_HINT
        root.append(text)
      }
      if (!hint.isConnected) (doc.documentElement ?? doc).appendChild(hint)
      // A popover sits in the top layer: above a full-screen element too.
      const p = hint as HTMLElement & { showPopover?: () => void; hidePopover?: () => void }
      try {
        p.hidePopover?.()
      } catch {
        // Not showing yet.
      }
      p.showPopover?.()
      css(hint, { display: 'block' })
    } catch {
      // A page that won't take the hint still gets released below.
    }
  }

  function hideHint(): void {
    if (!hint) return
    try {
      ;(hint as HTMLElement & { hidePopover?: () => void }).hidePopover?.()
    } catch {
      // Already hidden.
    }
    css(hint, { display: 'none' })
    hint.remove()
  }

  function onChange(): void {
    const now = !!doc.pointerLockElement
    if (now === held) return
    held = now
    if (now) {
      showHint()
      send({ type: 'lock', on: true, why: 'page' })
    } else {
      hideHint()
      send({ type: 'lock', on: false, why: pendingWhy ?? 'page' })
    }
    pendingWhy = null
  }

  // Let go of the mouse and the keyboard (the keyboard lock is refused anyway; this is belt and braces).
  function release(why: LockReleaseWhy): void {
    try {
      ;(win.navigator as Navigator & { keyboard?: { unlock?: () => void } }).keyboard?.unlock?.()
    } catch {
      // No keyboard lock here.
    }
    if (!doc.pointerLockElement) {
      if (held) {
        held = false
        hideHint()
        send({ type: 'lock', on: false, why })
      }
      return
    }
    pendingWhy = why
    try {
      doc.exitPointerLock()
    } catch {
      // The change event (or the main process's blur) still ends it.
    }
  }

  doc.addEventListener('pointerlockchange', onChange, true)
  doc.addEventListener('pointerlockerror', () => onChange(), true)
  win.addEventListener('blur', () => release('blur'), true)
  doc.addEventListener('visibilitychange', () => doc.visibilityState === 'hidden' && release('hidden'), true)
  win.addEventListener('pagehide', () => release('pagehide'), true)
  win.addEventListener('beforeunload', () => release('navigate'), true)
  // A crash in the page's code shouldn't leave you stuck: only acts while it holds the mouse.
  win.addEventListener('error', () => (held || doc.pointerLockElement) && release('error'), true)
  win.addEventListener('unhandledrejection', () => (held || doc.pointerLockElement) && release('error'), true)

  return { release, locked: () => held || !!doc.pointerLockElement }
}

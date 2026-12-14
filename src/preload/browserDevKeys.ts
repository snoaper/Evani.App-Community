// The Evani.dev tab's chat key and mouse button, inside the engine page (runs in
// the page's preload, browserGuest.ts, in its isolated world; off in every other
// page until the main process sends the 'devKeys' command).
//
// Your own key or mouse press (isTrusted: a page script can't fake one) that
// matches the setting is kept from the game, frees the mouse, and is reported
// (GuestEvent 'devHotkey'); the main process then opens Evani.App's chat strip.
// It never carries text: what you type goes in Evani.App's own chat box.
// F11 and Esc (the tab's full screen, shared/evaniDevFullscreen.ts) are reported
// too: F11 is kept from the game; Esc never is (games use it), and says whether
// the game held the mouse, so that Esc only frees it then.
// The listeners go on before the page's own scripts run, so the game (and the
// engine's own chat panel) never sees these presses.

import type { GuestEvent } from '../shared/browser'
import { buttonMatches, hotkeyMatches, type DevHotkey, type DevMouseButton } from '../shared/evaniDev'
import { fullscreenKey } from '../shared/evaniDevFullscreen'

export interface DevKeys {
  set(config: { hotkey: DevHotkey; mouseButton: DevMouseButton } | null): void
}

const textBox = (el: EventTarget | null): boolean => {
  const e = el as HTMLElement | null
  if (!e || typeof e !== 'object' || !('tagName' in e)) return false
  const tag = String(e.tagName).toLowerCase()
  if (tag === 'textarea' || tag === 'select') return true
  if (tag === 'input') {
    const type = String((e as HTMLInputElement).type || 'text').toLowerCase()
    return !['button', 'checkbox', 'radio', 'range', 'color', 'submit', 'reset', 'image', 'file'].includes(type)
  }
  return !!e.isContentEditable
}

const plainF11 = (e: KeyboardEvent) => e.key === 'F11' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey

export function createDevKeys(send: (event: GuestEvent) => void, release: () => void, win: Window = window): DevKeys {
  let config: { hotkey: DevHotkey; mouseButton: DevMouseButton } | null = null
  let last = 0

  const fire = (via: 'key' | 'mouse') => {
    const now = Date.now()
    if (now - last < 250) return // one press, one report
    last = now
    release()
    send({ type: 'devHotkey', via })
  }
  const swallow = (e: Event) => {
    e.preventDefault()
    e.stopImmediatePropagation()
  }

  win.addEventListener(
    'keydown',
    (e) => {
      if (!config || !e.isTrusted) return
      if (plainF11(e)) swallow(e)
      // on: true asks only "is this an F11 or Esc that counts"; the main process knows if full screen is on.
      if (fullscreenKey(e, { on: true, locked: false })) {
        send({ type: 'devKey', key: e.key === 'F11' ? 'F11' : 'Escape', locked: !!win.document?.pointerLockElement })
        return
      }
      if (plainF11(e)) return
      const active = (e.composedPath?.()[0] ?? e.target) as EventTarget | null
      if (!hotkeyMatches(config.hotkey, e, textBox(active))) return
      swallow(e)
      if (!e.repeat) fire('key')
    },
    true
  )
  // Its key up and key press too, so the game never sees half a press.
  for (const type of ['keyup', 'keypress'] as const) {
    win.addEventListener(
      type,
      (e) => {
        if (config && e.isTrusted && (plainF11(e) || hotkeyMatches(config.hotkey, e, textBox(e.target)))) swallow(e)
      },
      true
    )
  }
  // The mouse button: reported on press; the rest of the click (and the browser's
  // own Back or Forward for the side buttons) never happens.
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'auxclick', 'click'] as const) {
    win.addEventListener(
      type,
      (e) => {
        if (!config || !e.isTrusted || !buttonMatches(config.mouseButton, (e as MouseEvent).button)) return
        swallow(e)
        // pointerdown comes first (and, kept from the page, stops the mousedown that would follow).
        if (type === 'pointerdown' || type === 'mousedown') fire('mouse')
      },
      true
    )
  }

  return {
    set(next) {
      config = next
    }
  }
}

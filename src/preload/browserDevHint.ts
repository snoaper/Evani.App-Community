// The Evani.dev tab's full screen hint ("Press F11 or Esc to leave full screen"),
// drawn over the game for a moment and then faded out (src/main/evaniDev.ts sends
// the GuestCommand 'devHint'). It lives in the page because the game page is drawn
// over Evani.App's own window: nothing of Evani.App's can show on top of it.
//
// In a closed shadow root the page's styles and scripts can't reach; it never takes
// the mouse (pointer-events: none) and goes away by itself. Runs in the page's
// preload (browserGuest.ts), in its isolated world.

import { FULLSCREEN_HINT_MS } from '../shared/evaniDevFullscreen'

export interface DevHint {
  show(text: string | null): void
}

const FADE_MS = 600

export function createDevHint(doc: Document = document, timers: { set: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>; clear: (id: ReturnType<typeof setTimeout>) => void } = {
    // Wrapped: a browser's setTimeout called as a method of another object throws (Illegal invocation).
    set: (fn, ms) => setTimeout(fn, ms),
    clear: (id) => clearTimeout(id)
  }
): DevHint {
  let host: HTMLElement | null = null
  let label: HTMLElement | null = null
  let fade: ReturnType<typeof setTimeout> | null = null
  let gone: ReturnType<typeof setTimeout> | null = null

  const stop = () => {
    if (fade) timers.clear(fade)
    if (gone) timers.clear(gone)
    fade = gone = null
  }
  const remove = () => {
    stop()
    host?.remove()
    host = label = null
  }

  const build = () => {
    const h = doc.createElement('div')
    h.setAttribute('data-evani-hint', '')
    h.style.cssText = 'all: initial; position: fixed; inset: 0; pointer-events: none; z-index: 2147483647;'
    const root = h.attachShadow({ mode: 'closed' })
    const style = doc.createElement('style')
    style.textContent = `
      .hint { position: fixed; top: 28px; left: 50%; transform: translateX(-50%); padding: 10px 18px; border-radius: 10px;
        background: rgba(20, 20, 24, 0.82); color: #fff; font: 500 15px/1.3 "Segoe UI", system-ui, sans-serif;
        box-shadow: 0 4px 18px rgba(0, 0, 0, 0.4); opacity: 1; transition: opacity ${FADE_MS}ms ease; white-space: nowrap; }
      .hint.out { opacity: 0; }`
    const l = doc.createElement('div')
    l.className = 'hint'
    l.setAttribute('role', 'status')
    root.append(style, l)
    ;(doc.body ?? doc.documentElement).append(h)
    host = h
    label = l
  }

  return {
    show(text) {
      if (!text) return remove()
      stop()
      if (!host || !host.isConnected) build()
      if (!label) return
      label.textContent = text // text only: never markup
      label.classList.remove('out')
      fade = timers.set(() => label?.classList.add('out'), FULLSCREEN_HINT_MS)
      gone = timers.set(remove, FULLSCREEN_HINT_MS + FADE_MS)
    }
  }
}

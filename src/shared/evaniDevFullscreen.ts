// The Evani.dev tab's full screen (src/main/evaniDev.ts, EvaniDevPanel.tsx,
// src/preload/browserDevKeys.ts): F11 or the toolbar's "Full screen" button makes
// the game fill the screen (the window goes full screen and the app's own chrome
// is covered); F11 again, or Esc, puts back the layout and the window exactly as
// they were (maximised or not, same size).
//
// Esc and games: a game holding the mouse lock gets Esc first. Esc then only frees
// the mouse (as everywhere in Evani.App) and the game stays full screen; the next
// Esc, with the mouse free, leaves full screen. The game always sees Esc too
// (it's never swallowed); only F11 is kept from the game.
//
// Pure: no Electron or DOM, so tests/evaniDevFullscreen.test.mjs loads it in Node.

export const FULLSCREEN_HINT = 'Press F11 or Esc to leave full screen'
export const FULLSCREEN_HINT_MS = 2600 // shown, then it fades out
export const FULLSCREEN_BUTTON = 'Full screen (F11)'
// A lock that ended this recently still counts: Esc that freed the mouse doesn't also leave.
export const LOCK_GRACE_MS = 400

export type FullscreenAction = 'toggle' | 'enter' | 'leave'
export const isFullscreenAction = (a: unknown): a is FullscreenAction => a === 'toggle' || a === 'enter' || a === 'leave'

export interface KeyLike {
  key: string
  type?: string // 'keydown' / 'keyDown' (Electron's input) or absent (a DOM keydown)
  repeat?: boolean
  isAutoRepeat?: boolean
  altKey?: boolean
  ctrlKey?: boolean
  shiftKey?: boolean
  metaKey?: boolean
  alt?: boolean
  control?: boolean
  shift?: boolean
  meta?: boolean
}

const down = (k: KeyLike) => !k.type || /^key-?down$/i.test(k.type)
const modified = (k: KeyLike) => !!(k.altKey || k.ctrlKey || k.shiftKey || k.metaKey || k.alt || k.control || k.shift || k.meta)

// What a key press does to full screen: F11 (alone, not held down) toggles it;
// Esc leaves it, but only while it's on and the game doesn't hold the mouse.
export function fullscreenKey(k: KeyLike, o: { on: boolean; locked: boolean }): FullscreenAction | null {
  if (!down(k) || k.repeat || k.isAutoRepeat) return null
  if (k.key === 'F11') return modified(k) ? null : 'toggle'
  if (k.key === 'Escape' && o.on && !o.locked && !modified(k)) return 'leave'
  return null
}

// Is the mouse lock held now (or did it end so recently that this Esc ended it)?
export function lockHeld(o: { pageLocked: boolean; mainLocked: boolean; lockEndedAt: number; now: number }): boolean {
  return o.pageLocked || o.mainLocked || o.now - o.lockEndedAt < LOCK_GRACE_MS
}

// ---- The window: going full screen and coming back exactly as it was ----

export interface FullscreenWindow {
  isDestroyed(): boolean
  isFullScreen(): boolean
  isMaximized(): boolean
  getBounds(): { x: number; y: number; width: number; height: number }
  setFullScreen(on: boolean): void
  maximize(): void
  setBounds?(b: { x: number; y: number; width: number; height: number }): void
}

export interface SavedWindow {
  fullScreen: boolean // it was full screen already (the Browser tab's page): left so
  maximized: boolean
  bounds: { x: number; y: number; width: number; height: number }
}

export type LeaveWhy = 'key' | 'button' | 'escape' | 'tabSwitch' | 'closed' | 'error' | 'crash' | 'window'

export interface DevFullscreen {
  readonly on: boolean
  readonly saved: SavedWindow | null
  enter(): boolean
  leave(why: LeaveWhy): boolean
  toggle(why?: LeaveWhy): boolean
}

const sameBox = (a: SavedWindow['bounds'], b: SavedWindow['bounds']) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height

// deps.window: Evani.App's window (null when closed). deps.canEnter: the game is on
// screen. deps.changed: tell the tab (and place the page again). deps.later: wait
// until the window has left full screen before checking it came back as it was.
export function createDevFullscreen(deps: {
  window: () => FullscreenWindow | null
  canEnter: () => boolean
  changed: (on: boolean, why: LeaveWhy | 'enter') => void
  later: (fn: () => void, ms: number) => void
  restoreMs?: number
}): DevFullscreen {
  let on = false
  let saved: SavedWindow | null = null
  let run = 0

  const live = () => {
    const w = deps.window()
    return w && !w.isDestroyed() ? w : null
  }

  const self: DevFullscreen = {
    get on() {
      return on
    },
    get saved() {
      return saved
    },
    enter() {
      if (on || !deps.canEnter()) return false
      const w = live()
      if (!w) return false
      saved = { fullScreen: w.isFullScreen(), maximized: w.isMaximized(), bounds: w.getBounds() }
      on = true
      run++
      if (!saved.fullScreen) w.setFullScreen(true)
      deps.changed(true, 'enter')
      return true
    },
    leave(why) {
      if (!on) return false
      on = false
      const was = saved
      saved = null
      const mine = ++run
      const w = live()
      if (w && was && !was.fullScreen) {
        w.setFullScreen(false)
        // Windows puts a window back as it was itself; make sure (once it has settled).
        deps.later(() => {
          if (mine !== run || on) return
          const now = live()
          if (!now || now.isFullScreen()) return
          if (was.maximized) {
            if (!now.isMaximized()) now.maximize()
          } else if (!now.isMaximized() && now.setBounds && !sameBox(now.getBounds(), was.bounds)) now.setBounds(was.bounds)
        }, deps.restoreMs ?? 300)
      }
      deps.changed(false, why)
      return true
    },
    toggle(why = 'key') {
      return on ? self.leave(why) : self.enter()
    }
  }
  return self
}

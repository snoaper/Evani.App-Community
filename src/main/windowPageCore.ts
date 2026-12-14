// Evani.App's own window page, as the engine sees it: up; reloading while the shell mends a
// crashed page in the same window (rust-shell/shell/src/visible.rs: a reload, or a rebuild when
// WebView2 itself ended, at most 3 in 5 minutes); or down when it couldn't, and a restart was
// offered. While it isn't up, what needs the page (custom tabs' hidden copies run in it) is
// refused at once, instead of waiting for a page that isn't there. customTabs.ts wires it to the
// main window's render-process-gone and did-finish-load. Electron-free. The rule: SAFE-23.

import { WINDOW_RELOADING_TEXT } from '../shared/bible/safety'

export type WindowPageState = 'up' | 'reloading' | 'down'

export interface WindowPageRefusal {
  code: string
  text: string
}

export const WINDOW_RELOADING: WindowPageRefusal = {
  code: 'window-reloading',
  text: WINDOW_RELOADING_TEXT
}

export const WINDOW_DOWN: WindowPageRefusal = {
  code: 'window-down',
  text: 'The window crashed and didn’t come back by itself (Evani.App offered a restart), so custom tabs can’t run now. Carry on without the tab and say so in your report.'
}

export interface WindowPage {
  state(): WindowPageState
  // The page's process ended. `recovering`: the shell is mending it (Electron's own reload when
  // not said: crashReport.ts recoverWindow); false: it stays down until a restart.
  gone(recovering?: boolean): void
  // A page finished loading in the window: up again.
  loaded(): void
  // Why a call that needs the page is refused now; null while it is up.
  refusal(): WindowPageRefusal | null
}

export function createWindowPage(): WindowPage {
  let state: WindowPageState = 'up'
  return {
    state: () => state,
    gone(recovering) {
      state = recovering === false ? 'down' : 'reloading'
    },
    loaded() {
      state = 'up'
    },
    refusal: () => (state === 'reloading' ? WINDOW_RELOADING : state === 'down' ? WINDOW_DOWN : null)
  }
}

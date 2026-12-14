// Live Stream's background services follow the optional tab's install (Settings › Tabs › Optional;
// src/shared/tabCatalog.ts). Without Electron; src/main/index.ts wires it to liveStream.ts:
//   not installed   nothing of the tab runs: its window link is never made (so no stream, helper, AI
//                   session or YouTube call can start or report), and its requests are refused. The
//                   saved YouTube sign-in and stream settings are not touched.
//   installed       the window link is made once the window exists, and requests are answered.
//   uninstalled     whatever the tab started ends (stream, helpers and AI sessions, by PID), the same
//                   as at quit. Saved settings and sign-ins stay, so installing again picks up there.
// Gating sits here, where the services are started, not inside liveStream.ts. tests/liveServices.test.mjs.

export const LIVE_NOT_INSTALLED = 'Evani.live isn’t installed. Add it in Settings › Tabs › Optional.'

export interface LiveServicesDeps<W> {
  installed: () => boolean // is the Live Stream tab installed right now (settings.installedTabs)
  start: (window: W) => void // link the tab to the window (liveStream.setLiveUi)
  stop: () => void // end everything the tab started (liveStream.stopLive)
}

export function createLiveServices<W>(d: LiveServicesDeps<W>) {
  let window: W | null = null
  let on = false

  // Bring the services in line with the install state. Idempotent; safe to call from any change.
  function sync(): void {
    const want = d.installed() && window !== null
    if (want === on) return
    on = want
    if (want) d.start(window as W)
    else d.stop()
  }

  return {
    sync,
    // The app's window (again, if it is re-made): services start only once there is one and the tab is installed.
    setWindow(w: W | null): void {
      window = w
      if (on && w !== null) d.start(w)
      else sync()
    },
    get running(): boolean {
      return on
    },
    // A request handler that answers only while the tab is installed.
    guard<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
      return (...args: A): R => {
        if (!d.installed()) throw new Error(LIVE_NOT_INSTALLED)
        return fn(...args)
      }
    }
  }
}

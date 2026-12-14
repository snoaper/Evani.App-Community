// The preload of the Website tab's page (src/main/evaniSite.ts): the Evani
// website's one way to ask Evani.App for something. It is not Evani.App's
// bridge (index.ts): the page gets exactly window.evaniHarness = { download,
// fork, save, upload, status }, each a plain request over one channel that the
// main process answers only for this page, only while it shows the Evani site,
// and only after you say yes in Evani.App's own window. Answers are plain
// words ({ ok, text }); no token, key or link ever comes back.
//
// Built as its own sandboxed preload (electron.vite.config.ts): it may only
// require 'electron', so it shares no code with index.ts. The channel names
// match src/shared/evaniSite.ts (SITE_BRIDGE, SITE_THEME).

import { contextBridge, ipcRenderer } from 'electron'

const BRIDGE = 'evaniSite:bridge'
const THEME = 'evaniSite:theme'
const ID = /^[A-Za-z0-9_-]{1,64}$/

type Reply = { ok: boolean; text: string }

// Only a click (or key press) in the page itself may start a download, fork,
// save or upload: never a script on its own.
const userActed = () => {
  try {
    return navigator.userActivation?.isActive !== false
  } catch {
    return true
  }
}

function ask(action: 'download' | 'fork' | 'save', itemId: unknown): Promise<Reply> {
  if (typeof itemId !== 'string' || !ID.test(itemId)) return Promise.resolve({ ok: false, text: 'That item can’t be found.' })
  if (!userActed()) return Promise.resolve({ ok: false, text: 'Click the button to do that.' })
  return ipcRenderer.invoke(BRIDGE, { action, itemId }).then(plain, () => ({ ok: false, text: 'Evani.App couldn’t do that right now.' }))
}

function plain(r: unknown): Reply {
  const o = (r ?? {}) as { ok?: unknown; text?: unknown }
  return { ok: o.ok === true, text: typeof o.text === 'string' ? o.text.slice(0, 400) : '' }
}

contextBridge.exposeInMainWorld(
  'evaniHarness',
  Object.freeze({
    version: 1,
    download: (itemId: string) => ask('download', itemId),
    fork: (itemId: string) => ask('fork', itemId),
    save: (itemId: string) => ask('save', itemId),
    upload: (): Promise<Reply> =>
      userActed() ? ipcRenderer.invoke(BRIDGE, { action: 'upload' }).then(plain, () => ({ ok: false, text: 'Evani.App couldn’t do that right now.' })) : Promise.resolve({ ok: false, text: 'Click the button to do that.' }),
    status: (): Promise<{ inHarness: true; signedIn: boolean; handle?: string; project?: string }> =>
      ipcRenderer.invoke(BRIDGE, { action: 'status' }).then(
        (r: any) => ({
          inHarness: true as const,
          signedIn: r?.signedIn === true,
          ...(typeof r?.handle === 'string' ? { handle: r.handle.slice(0, 40) } : {}),
          ...(typeof r?.project === 'string' ? { project: r.project.slice(0, 80) } : {})
        }),
        () => ({ inHarness: true as const, signedIn: false })
      )
  })
)

// Evani.App's theme (dark or light) for the site, unless its own toggle chose one.
ipcRenderer.on(THEME, (_event, theme: unknown) => {
  if (theme !== 'dark' && theme !== 'light') return
  const apply = () => {
    try {
      if (localStorage.getItem('evani-theme')) return
    } catch {
      // storage blocked: follow Evani.App
    }
    document.documentElement.setAttribute('data-theme', theme)
    document.dispatchEvent(new Event('evani-theme-changed'))
  }
  if (document.documentElement) apply()
  else window.addEventListener('DOMContentLoaded', apply, { once: true })
})

// The preload of the Browser tab's web page (src/main/browser.ts). It is not
// Evani.App's bridge (index.ts): nothing here is exposed to the page, which
// can't reach this script's isolated world at all. It only runs the mark-up
// script (browserAnnotator.ts) and passes its messages over two channels, which
// the main process checks (browserCore.ts parseGuestEvent) before using.
//
// Built as its own sandboxed preload (electron.vite.config.ts): it may only
// require 'electron', so it must not share code chunks with index.ts.

import { ipcRenderer } from 'electron'
import { GUEST_COMMAND, GUEST_EVENT, type GuestCommand } from '../shared/browser'
import { createAnnotator } from './browserAnnotator'
import { createLockGuard } from './browserLockGuard'
import { createDevKeys } from './browserDevKeys'
import { createDevHint } from './browserDevHint'
import { watchLogins } from './browserLogin'

const annotator = createAnnotator((event) => ipcRenderer.send(GUEST_EVENT, event))
// The mouse lock always lets go (blur, hidden, error, Esc...): browserLockGuard.ts.
const lockGuard = createLockGuard((event) => ipcRenderer.send(GUEST_EVENT, event))
// The Evani.dev tab's chat key and mouse button (browserDevKeys.ts): off until its page turns them on.
const devKeys = createDevKeys(
  (event) => ipcRenderer.send(GUEST_EVENT, event),
  () => lockGuard.release('escape')
)
// The Evani.dev tab's full screen hint (browserDevHint.ts): shown only when the main process asks.
const devHint = createDevHint()
// A login you submit: the main process may offer to save it (browserLogin.ts, passwordVault.ts). Never fills anything in.
watchLogins((event) => ipcRenderer.send(GUEST_EVENT, event))
// The page's own visibility: Windows can still pause a page whose window is minimised or covered,
// and the Evani.dev tab then says "paused" at once (shared/evaniDevHidden.ts). Only a yes or no.
if (typeof document !== 'undefined') {
  const sendVisibility = () => ipcRenderer.send(GUEST_EVENT, { type: 'pageVisibility', hidden: document.visibilityState === 'hidden' })
  document.addEventListener('visibilitychange', sendVisibility)
  sendVisibility()
}
ipcRenderer.on(GUEST_COMMAND, (_event, command: GuestCommand) => {
  if (command?.type === 'unlock') lockGuard.release(command.why)
  else if (command?.type === 'devKeys') devKeys.set(command.config)
  else if (command?.type === 'devHint') devHint.show(typeof command.text === 'string' ? command.text.slice(0, 200) : null)
  else annotator.command(command)
})

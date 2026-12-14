// Evani Remote's phone page (remote.html; docs/remote.md).
// First, before any view loads: window.api is the remote adapter. The views
// (util.ts, theme.ts) read window.api the moment they load, so they come in
// only through the dynamic import below: a shared chunk loaded by a static
// import would run before this file's own code and find no window.api.
import { NotOnPhone, client, offerLink } from './remoteApi'
import { fetchHostVersion, setHandoff } from './appUpdate'
import { appHandoffLink, appShellVersion, isAndroid, offerAppForPairing } from '../../../shared/remoteUpdate'

// The views ask for desktop-only things now and then; the adapter says no
// (remoteApi.ts). That's expected here, not an error worth reporting.
window.addEventListener('unhandledrejection', (e) => {
  const reason = e.reason as { name?: unknown } | null
  if (reason instanceof NotOnPhone || reason?.name === 'NotOnPhone') e.preventDefault()
})

// Installable: the service worker keeps the page's own files (never anything
// from the connection). Browsers allow it on https and on this PC itself; on a
// plain-http Wi-Fi address it waits for the https relay (phase 2).
if ('serviceWorker' in navigator && window.isSecureContext) void navigator.serviceWorker.register('/sw.js').catch(() => {})

// A pairing link opened while the page is already showing (the Android app
// opening a new link, or one pasted into the address bar): load it afresh so
// the code is read.
window.addEventListener('hashchange', () => {
  if (/[#&]pair=/.test(location.hash)) location.reload()
})

// On Android in the browser with a pairing code, and the PC offers the app:
// ask first whether to pair the Evani Remote app instead (RemoteApp's Gate).
// Nothing is sent to the PC until a choice is made.
async function begin(): Promise<void> {
  const ua = navigator.userAgent
  if (offerLink && isAndroid(ua) && appShellVersion(ua) === null) {
    const host = await fetchHostVersion(2000)
    if (offerLink && offerAppForPairing(ua, true, host)) {
      setHandoff({
        link: appHandoffLink(offerLink, location.origin),
        here: () => {
          setHandoff(null)
          client.start()
        }
      })
      return
    }
  }
  client.start()
}
void begin()

void import('./mount')

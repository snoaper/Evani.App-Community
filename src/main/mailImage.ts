// The picture proxy's side of Electron (logic: mailImageCore.ts): the mailimg://
// address the reading pane's pictures use, answered here with no cookies, no
// referrer and a generic browser name.

import { app, protocol } from 'electron'
import path from 'node:path'
import { createImageProxy, MAILIMG_SCHEME, type ImageProxy } from './mailImageCore'

// Joins the app-wide list of special addresses (assetProtocol.ts), which must be set up before the app is ready.
export const MAILIMG_PRIVILEGES = { scheme: MAILIMG_SCHEME, privileges: { standard: true, secure: true } } as const

let proxy: ImageProxy | null = null

export function theMailImages(allowPrivate: boolean): ImageProxy {
  if (!proxy) {
    proxy = createImageProxy({
      fetch: globalThis.fetch as unknown as Parameters<typeof createImageProxy>[0]['fetch'],
      cacheDir: path.join(app.getPath('userData'), 'mail-image-cache'),
      allowPrivate
    })
  }
  return proxy
}

let serving = false
export function serveMailImages(allowPrivate: boolean): void {
  if (serving) return
  serving = true
  void app.whenReady().then(() => {
    const images = theMailImages(allowPrivate)
    protocol.handle(MAILIMG_SCHEME, async (request) => {
      const r = await images.serve(request.url)
      return new Response(new Uint8Array(r.body), {
        status: r.status,
        headers: { 'Content-Type': r.type, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' }
      })
    })
  })
}

// Test copies only (headless, VIBEDECK_RESET_TEST=1): a handle on the usage-reset
// windows for scripts/usage-reset-ui-check.mjs, so it can look at the account's
// session, sign in to the local stand-in page, and photograph the window. Not
// there in a normal run. Nothing here can use a reset.

import { app, session as sessions } from 'electron'
import { headless } from './health'
import { openResetWindow, testing } from './usageResetWindow'
import { BROWSER_LINK, resetPartition, type ResetWho, type StripState } from './usageResetWindowCore'

if (headless && process.env.VIBEDECK_RESET_TEST === '1') {
  const byAccount = (accountId: string) => testing.windows().find((o) => o.accountId === accountId)
  ;(globalThis as any).__vibedeckResetTest = {
    open: (accountId: string, who: ResetWho) => openResetWindow(accountId, who),
    windows: () =>
      testing.windows().map((o) => ({
        accountId: o.accountId,
        partition: o.partition,
        title: o.win.getTitle(),
        url: o.page.getURL(),
        pageStorage: o.page.session.storagePath ?? null,
        pageIsStripSession: o.page.session === o.strip.session,
        stripState: o.state
      })),
    outside: () => testing.outside(),
    refusedDownloads: () => testing.refusedDownloads(),
    // Photographs of the two parts. A hidden window has nothing to capture, so for the
    // moment of the capture it is shown beyond every display: click-through, unfocusable,
    // off the taskbar, never on a screen (checked), hidden again straight after.
    async shots(accountId: string) {
      const o = byAccount(accountId)
      if (!o) return null
      const { screen } = await import('electron')
      const w = o.win
      w.setFocusable(false)
      w.setIgnoreMouseEvents(true)
      w.setSkipTaskbar(true)
      w.setAlwaysOnTop(false)
      const ds = screen.getAllDisplays().map((d) => d.bounds)
      const x = Math.max(...ds.map((b) => b.x + b.width)) + 3000
      const y = Math.max(...ds.map((b) => b.y + b.height)) + 3000
      w.setBounds({ x, y, width: 1100, height: 820 })
      const touches = () => {
        const b = w.getBounds()
        return ds.some((d) => b.x < d.x + d.width && b.x + b.width > d.x && b.y < d.y + d.height && b.y + b.height > d.y)
      }
      if (touches()) throw new Error('the test window would be on a screen')
      w.showInactive()
      try {
        if (touches()) throw new Error('moved onto a screen when shown')
        await new Promise((r) => setTimeout(r, 400))
        const grab = async (wc: Electron.WebContents) => (await wc.capturePage()).toDataURL()
        return { strip: await grab(o.strip), page: await grab(o.page) }
      } finally {
        w.hide()
      }
    },
    navigate: (accountId: string, url: string) => byAccount(accountId)?.page.loadURL(url).catch(() => {}),
    run: (accountId: string, code: string) => byAccount(accountId)?.page.executeJavaScript(code, true),
    restrip: (accountId: string, state: StripState) => {
      const o = byAccount(accountId)
      if (o) testing.showStrip(o, state)
    },
    // The strip's link, clicked with a synthetic click inside the hidden strip.
    async clickBrowserLink(accountId: string) {
      const o = byAccount(accountId)
      if (!o) return false
      const r = await o.strip.executeJavaScript(`(() => { const r = document.querySelector('[data-test="reset-strip-browser"]')?.getBoundingClientRect(); return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null })()`)
      if (!r) return false
      for (const type of ['mouseDown', 'mouseUp'] as const) o.strip.sendInputEvent({ type, x: Math.round(r.x), y: Math.round(r.y), button: 'left', clickCount: 1 })
      return BROWSER_LINK
    },
    stripText: (accountId: string) => byAccount(accountId)?.strip.executeJavaScript(`document.querySelector('[data-test="reset-strip-text"]')?.textContent ?? ''`),
    close: (accountId: string) => byAccount(accountId)?.win.close(),
    cookies: async (accountId: string) => (await sessions.fromPartition(resetPartition(accountId)).cookies.get({})).map((c) => ({ name: c.name, value: c.value, domain: c.domain })),
    appPath: app.getAppPath()
  }
}

// The web tabs' sign-ins from the Electron app, set in the Rust app's own
// cookie stores once, after the switch-over (browserCookieImportCore.ts says
// how and why; rust-shell/scripts/browserCookies.mjs writes the file).
//
// Only in the Rust app (its sidecar), only when <userData>/import/
// browser-cookies.v10 is there, and in the background a little after the
// window is up: start-up never waits for it.

import { app, BrowserWindow, safeStorage, session, WebContentsView } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { IMPORT_FILE, runCookieImport, type CookieDetails } from './browserCookieImportCore'
import { inShell } from './shellSelfBuild'
import { appendUpdateLog } from './update'

const START_AFTER_MS = 10_000
const RETRY_MS = 30_000
const TRIES = 10

// A hidden, empty page of the partition in the main window while its cookies
// are set (browserCookieImportCore.ts, Hold: why). Never shown, 0 x 0.
async function hold(partition: string): Promise<() => void> {
  const win = BrowserWindow.getAllWindows()[0]
  if (!win || win.isDestroyed()) throw new Error('no window')
  const view = new WebContentsView({ webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false } })
  view.setVisible(false)
  view.setBounds({ x: 0, y: 0, width: 0, height: 0 })
  win.contentView.addChildView(view)
  await view.webContents.loadURL('about:blank').catch(() => {})
  return () => {
    try {
      if (!win.isDestroyed()) win.contentView.removeChildView(view)
    } catch {}
    view.webContents.close()
  }
}

function attempt(dir: string, triesLeft: number): void {
  if (!fs.existsSync(path.join(dir, IMPORT_FILE))) {
    // Nothing to import; still tidies week-old kept files.
    void runCookieImport({ dir, decrypt: () => '', set: async () => {}, log: () => {} }).catch(() => {})
    return
  }
  // No key or no window yet: the file isn't claimed, so a later try (or the next start) has it.
  const ready = safeStorage.isEncryptionAvailable() && BrowserWindow.getAllWindows().some((w) => !w.isDestroyed())
  if (!ready) {
    if (triesLeft > 1) setTimeout(() => attempt(dir, triesLeft - 1), RETRY_MS).unref?.()
    else console.error('[cookie import] no key or window yet; trying again next start')
    return
  }
  void runCookieImport({
    dir,
    decrypt: (blob) => safeStorage.decryptString(blob),
    set: (partition, details: CookieDetails) => session.fromPartition(partition).cookies.set(details),
    hold,
    log: (line) => {
      console.log(line)
      appendUpdateLog(line)
    }
  }).catch((e) => console.error(`[cookie import] failed: ${(e as Error).message}`))
}

export function startBrowserCookieImport(): void {
  if (!inShell()) return
  const dir = path.join(app.getPath('userData'), 'import')
  setTimeout(() => attempt(dir, TRIES), START_AFTER_MS).unref?.()
}

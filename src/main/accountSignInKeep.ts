// Keeping an AI account window's sign-in (accountWebWindowCore.ts accountKeptCookies says why): its cookies that
// last only while the browser runs are set again with an expiry, inside the browser's own cookie store, and a
// hidden blank page holds the account's storage open while its window is (in the Rust shell a window's pages end
// with it, and the storage's session cookies with its last page). Used by the account windows (accountWebWindow.ts)
// and the usage-reset window (usageResetWindow.ts), which share a Claude account's storage. No cookie value is
// kept, logged or shown here.

import { BrowserWindow, session as sessions, type Session } from 'electron'
import { accountKeptCookies } from './accountWebWindowCore'

/**
 * Keeps an account storage's sign-in past the browser's end: its cookies that last only while the browser runs are
 * set again with an expiry. Inside the browser's own cookie store only. Returns how many were kept; never throws.
 */
export async function keepSignIn(partition: string): Promise<number> {
  if (!partition.startsWith('persist:') || notKept.has(partition)) return 0
  const ses = sessions.fromPartition(partition)
  let list: Electron.Cookie[]
  try {
    list = await ses.cookies.get({})
  } catch {
    return 0
  }
  let kept = 0
  for (const d of accountKeptCookies(list, Date.now() / 1000)) {
    if (notKept.has(partition)) break
    try {
      await ses.cookies.set(d)
      kept++
    } catch {
      // That one stays as the site set it.
    }
  }
  return kept
}

// Storages being cleared ("Sign out and forget", a removed account): nothing is kept in them meanwhile.
const notKept = new Set<string>()
/** Runs `clear` with keeping paused for that storage (its windows' closing would otherwise keep the sign-in again). */
export async function keepSignInPaused(partition: string, clear: () => Promise<void>): Promise<void> {
  notKept.add(partition)
  try {
    await clear()
  } finally {
    // A sign-in made after this is kept again; the window that was closing has had its few seconds.
    setTimeout(() => notKept.delete(partition), 5000).unref?.()
  }
}

/**
 * Holds an account storage open while its window is, so its sign-in can still be kept when the window closes.
 * The hold is a hidden blank page in that storage (`session`, the account's locked-down one), in a window never
 * shown, that goes nowhere and opens nothing. `release` (the window closed) keeps the sign-in, then ends the hold.
 */
export function signInHold(partition: string, session: Session): { release(): void } {
  let hold: BrowserWindow | null = null
  try {
    hold = new BrowserWindow({
      width: 1,
      height: 1,
      show: false,
      focusable: false,
      skipTaskbar: true,
      title: 'Evani.App',
      webPreferences: { session, contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, webviewTag: false, spellcheck: false }
    })
    hold.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    hold.webContents.on('will-navigate', (event) => event.preventDefault())
    hold.webContents.setAudioMuted(true)
    void hold.loadURL('about:blank').catch(() => {})
  } catch {
    hold = null
  }
  let released = false
  return {
    release() {
      if (released) return
      released = true
      const end = () => {
        if (hold && !hold.isDestroyed()) hold.destroy()
      }
      const timer = setTimeout(end, 5000)
      void keepSignIn(partition).finally(() => {
        clearTimeout(timer)
        end()
      })
    }
  }
}

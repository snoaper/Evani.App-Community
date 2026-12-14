// Tells the owner once, with a desktop notification, when a connected account loses its sign-in
// (shared/signInAlert.ts SignInWatch): once per account each time it goes from fine to signed out,
// never on every poll. The bar across the top of the app (SignInBar.tsx) shows it until it is fixed.
// Clicking the notification brings Evani.App forward. Nothing in it comes from a login itself.

import { BrowserWindow, Notification } from 'electron'
import { headless } from './health'
import { SignInWatch, signInAlertText, type SignInEntry } from '../shared/signInAlert'

const watch = new SignInWatch()

export function noteSignInProblems(scope: 'claude' | 'openai', entries: readonly SignInEntry[]): void {
  const fired = watch.update(scope, entries)
  if (!fired.length || headless) return
  try {
    if (!Notification.isSupported()) return
    for (const e of fired) {
      const n = new Notification({ title: `Sign back in to ${e.label}`, body: signInAlertText({ ...e, action: e.kind === 'bad-key' ? 'key' : 'sign-in' }) })
      n.on('click', () => {
        const win = BrowserWindow.getAllWindows()[0]
        if (!win) return
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
      })
      n.show()
    }
  } catch {
    // The bar still shows it; a notification is only the extra nudge.
  }
}

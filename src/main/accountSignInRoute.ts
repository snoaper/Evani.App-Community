// Where a sign-in program's page opens: the account's own window (accountWebWindow.ts registers itself here at
// load). accounts.ts (Claude) and providerAccounts.ts (Codex) ask for it; nothing else opens their pages, and
// with no account window to open them in (a headless run) the sign-in fails visibly: there is no fallback to the
// normal browser. Rules: accountSignInCore.ts.

import type { WebProvider } from './accountWebWindowCore'

export interface SignInPage {
  provider: WebProvider
  accountId: string
  /** The sign-in page to load (accountSignInCore.ts signInPageAllowed). Never logged. */
  url: string
  /** What the window's strip tells the user while it runs. */
  note: string
  /** Claude: the code page's `code#state`, handed to Claude Code (in memory only). */
  onCode?: (code: string) => void
  /** The user closed the window or pressed Cancel sign-in: the sign-in program is ended. */
  onClosed: () => void
}

export interface SignInPageHandle {
  /** The sign-in finished, failed or was cancelled: the window stops watching for it (it stays open, saying why). */
  end(signedIn: boolean, problem?: string): void
}

let opener: ((page: SignInPage) => SignInPageHandle) | null = null

export function setSignInPageOpener(fn: ((page: SignInPage) => SignInPageHandle) | null): void {
  opener = fn
}

export const NO_ACCOUNT_WINDOW = 'Evani.App couldn’t open this account’s own sign-in window, so the sign-in stopped. Nothing was opened in your normal browser. Try again.'

/** Opens the sign-in page in the account's own window. Throws when it can't (never another browser). */
export function openSignInPage(page: SignInPage): SignInPageHandle {
  if (!opener) throw new Error(NO_ACCOUNT_WINDOW)
  return opener(page)
}

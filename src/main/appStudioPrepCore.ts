// Getting one App Studio frame ready before you see it (src/shared/previewManifest.ts):
//
//   1. the setup ("Signing in to the demo"): cookies into the frame's session
//      and a script that puts the storage in place before the page's own
//      scripts run; only for a preview on this computer
//   2. "Opening <screen>": load the address (with the demo flags), then look
//      at the page a few times a second until the screen's `waitFor` shows, or
//      (without one) until it shows something that isn't a sign-in screen
//   3. out of time: a plain-words reason (still signed out, never got there,
//      didn't load), so the window shows it with Retry instead of a stuck frame
//
// No Electron here: appStudioPanes.ts passes the real calls in, the tests fakes.

import { initScriptSource, judgeScreen, prepFailureText, probeScriptSource, type PanePrep, type PreviewCookie, type ScreenProbe } from '../shared/previewManifest'

export interface PrepDeps {
  step(label: string): void
  setCookies(origin: string, cookies: PreviewCookie[]): Promise<void>
  // Runs `source` before the page's scripts on every new document; false when that isn't possible.
  addInitScript(source: string): Promise<boolean>
  // The fallback: run it in the page now (then the page is loaded again).
  runInPage(source: string): Promise<unknown>
  load(url: string): Promise<{ error?: string }>
  probe(source: string): Promise<ScreenProbe | null>
  sleep(ms: number): Promise<void>
  now(): number
  cancelled(): boolean
}

export type PrepResult = { ok: true } | { ok: false; cancelled?: boolean; error: string; kind: 'signin' | 'missing' | 'load' | 'cancelled' }

const POLL_MS = 400
// Without a waitFor, the page has to look right twice in a row (apps often flash a loader first).
const STABLE_LOOKS = 2

export async function runPanePrep(prep: PanePrep, url: string, key: string, d: PrepDeps): Promise<PrepResult> {
  const cancelled = (): PrepResult => ({ ok: false, cancelled: true, error: '', kind: 'cancelled' })
  let origin = ''
  try {
    origin = new URL(url).origin
  } catch {
    return { ok: false, error: 'The page’s address isn’t valid.', kind: 'load' }
  }
  const hasStorage = Object.keys(prep.storage).length + Object.keys(prep.sessionStorage).length > 0
  let inPageFallback = false
  if (prep.local && prep.setupLabel) {
    d.step(prep.setupLabel)
    if (prep.cookies.length) await d.setCookies(origin, prep.cookies)
    if (hasStorage) inPageFallback = !(await d.addInitScript(initScriptSource({ origin, key, storage: prep.storage, sessionStorage: prep.sessionStorage })))
    if (d.cancelled()) return cancelled()
  } else if (prep.local && (prep.cookies.length || hasStorage)) {
    // Storage or cookies on a screen of an app without a named setup step.
    if (prep.cookies.length) await d.setCookies(origin, prep.cookies)
    if (hasStorage) inPageFallback = !(await d.addInitScript(initScriptSource({ origin, key, storage: prep.storage, sessionStorage: prep.sessionStorage })))
  }

  d.step(`Opening ${prep.screen}`)
  let loaded = await d.load(url)
  if (d.cancelled()) return cancelled()
  if (inPageFallback && !loaded.error) {
    // No way to run it before the page's scripts: put it in now and load the page again.
    await d.runInPage(initScriptSource({ origin, key, storage: prep.storage, sessionStorage: prep.sessionStorage })).catch(() => {})
    loaded = await d.load(url)
    if (d.cancelled()) return cancelled()
  }
  if (loaded.error) return { ok: false, error: prepFailureText({ prep, probe: null, signedOut: false, loadError: loaded.error }), kind: 'load' }

  const source = probeScriptSource(prep.waitFor)
  const deadline = d.now() + prep.timeoutMs
  let last: ScreenProbe | null = null
  let signedOut = false
  let good = 0
  for (;;) {
    if (d.cancelled()) return cancelled()
    const probe = await d.probe(source).catch(() => null)
    if (probe) {
      last = probe
      const v = judgeScreen(probe, prep)
      if (v.state === 'ok') {
        good++
        if (prep.waitFor || good >= STABLE_LOOKS) return { ok: true }
      } else {
        good = 0
        signedOut = v.signedOut
      }
    }
    if (d.now() >= deadline) break
    await d.sleep(POLL_MS)
  }
  if (d.cancelled()) return cancelled()
  return { ok: false, error: prepFailureText({ prep, probe: last, signedOut }), kind: signedOut ? 'signin' : 'missing' }
}

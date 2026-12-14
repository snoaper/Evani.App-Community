// Evani Remote keeping up with the PC (docs/remote.md, "Updates"): pure rules
// shared by the PC's server (src/main/remoteServer.ts) and the phone page
// (src/renderer/src/remote/). No DOM, no Node.
//
// - The page carries the build it was served from (<meta name="evani-build">).
//   The PC answers /version.json with the build it serves now, and the Android
//   app it offers. A different build reloads the page by itself, with no prompt,
//   at a safe moment (reloadPlan and safeToReload, below).
// - The Android app (android/remote/) adds "EvaniRemoteApp/<versionCode>" to its
//   user agent. A newer app on the PC means "Get the new app".
// - On Android in the browser, a pairing link can be handed to the app
//   (an intent: link naming the app's package; the browser falls back to the
//   PC's download page when the app isn't installed).

export const APP_PACKAGE = 'app.evani.remote'
export const APP_SCHEME = 'evani-remote'
export const APP_UA_TAG = 'EvaniRemoteApp'
export const APK_PATH = '/evani-remote.apk'
export const ANDROID_PAGE_PATH = '/android'
export const VERSION_PATH = '/version.json'
export const BUILD_META = 'evani-build'
// The app's QR scanner ("Pair again"): a link the page shows inside the app, and
// the console line a page with no pairing says so the app opens it by itself
// (the app has no JavaScript bridge; android/remote/ MainActivity).
export const APP_SCAN_LINK = `${APP_SCHEME}://scan`
export const APP_SCAN_TAG = 'evani-remote:scan'

// What android/remote/build.mjs writes next to the APK (resources/android/evani-remote.json).
export interface AndroidAppInfo {
  versionCode: number
  versionName: string
  size: number
  sha256: string
}

export interface HostVersion {
  build: string // the phone page build the PC serves now
  https: boolean // asked over https (the relay): the page can be installed
  app: (AndroidAppInfo & { url: string; page: string }) | null // the Android app the PC offers
  needsApp: AppNeeds | null // the lowest Evani Remote apps the served page works in (none said: any)
}

const isInt = (v: unknown, max = 2_100_000_000): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= max

export function parseAndroidAppInfo(v: unknown): AndroidAppInfo | null {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  if (!isInt(o.versionCode) || typeof o.versionName !== 'string' || !/^[0-9A-Za-z._-]{1,32}$/.test(o.versionName)) return null
  if (!isInt(o.size, 200 * 1024 * 1024) || typeof o.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(o.sha256)) return null
  return { versionCode: o.versionCode, versionName: o.versionName, size: o.size, sha256: o.sha256 }
}

export function parseHostVersion(v: unknown): HostVersion | null {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  if (typeof o.build !== 'string' || !/^[0-9a-z]{1,32}$/.test(o.build)) return null
  const a = parseAndroidAppInfo(o.app)
  return { build: o.build, https: o.https === true, app: a ? { ...a, url: APK_PATH, page: ANDROID_PAGE_PATH } : null, needsApp: parseAppNeeds(o.needsApp) }
}

// The Android app's version from its user agent; null in a browser.
export function appShellVersion(ua: unknown): number | null {
  const m = typeof ua === 'string' ? new RegExp(`\\b${APP_UA_TAG}/(\\d{1,10})\\b`).exec(ua) : null
  const n = m ? Number(m[1]) : NaN
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

export const isAndroid = (ua: unknown): boolean => typeof ua === 'string' && /\bAndroid\b/.test(ua)

export interface UpdateOffer {
  reload: boolean // the PC serves a newer page than this one
  newApp: string | null // where to get the newer Android app (only inside an older app)
}

export function updateOffer(pageBuild: string | null, shell: number | null, host: HostVersion | null): UpdateOffer {
  if (!host) return { reload: false, newApp: null }
  const reload = !!pageBuild && host.build !== pageBuild
  const newApp = shell !== null && host.app && host.app.versionCode > shell ? host.app.url : null
  return { reload, newApp }
}

// "Open in the Evani Remote app": the page's address (with the pairing code, if
// any) handed to the app. Only that app can take it (the package is named); if
// it isn't installed the browser opens the PC's download page instead.
export function appHandoffLink(pageUrl: string, origin: string): string {
  const fallback = `${origin.replace(/\/+$/, '')}${ANDROID_PAGE_PATH}`
  return `intent://open?u=${encodeURIComponent(pageUrl)}#Intent;scheme=${APP_SCHEME};package=${APP_PACKAGE};S.browser_fallback_url=${encodeURIComponent(fallback)};end`
}

// When the page in a phone's browser offers the app before pairing: Android,
// not already inside the app, a pairing code in hand, and the PC has the app.
export function offerAppForPairing(ua: unknown, hasOffer: boolean, host: HostVersion | null): boolean {
  return hasOffer && isAndroid(ua) && appShellVersion(ua) === null && !!host?.app
}

// ---- Silent updates (owner, 2026-11-09: "if you update the Evani app, it updates the phone screen. It doesn't even
// ask.") ----
// A phone page whose server now holds a different build reloads by itself, with no prompt, at a safe point: when the
// connection to the PC comes back (the PC restarts when Evani.App updates), or once the phone has been left alone for a
// few seconds. Never while someone types, has words in a message box, has a sheet or card open, or a call is still on
// its way; the drafts are kept anyway (ChatPanel keeps them in localStorage). A page that needs a newer Evani Remote
// app than the one it would run in stays on the page it has (which works) and only logs it: nothing is shown.

// The phone page says which Evani Remote apps it works in (src/renderer/remote.html), and its server copies it into
// /version.json as `needsApp` (remoteServer.ts, relay/pack-page.mjs). A server without it: no limit.
export const NEEDS_APP_META = 'evani-needs-app'
export interface AppNeeds {
  android: number | null // the lowest Android versionCode the page works in
  ios: number | null // the lowest iPhone app build
}

const need = (v: unknown): number | null => (isInt(v) ? v : null)

// From the meta's "android:3 ios:2" or /version.json's { android, ios }; null when it names nothing.
export function parseAppNeeds(v: unknown): AppNeeds | null {
  let o: Record<string, unknown> = {}
  if (typeof v === 'string') {
    for (const m of v.matchAll(/\b(android|ios)\s*:\s*(\d{1,10})\b/g)) o[m[1]] = Number(m[2])
  } else if (v && typeof v === 'object' && !Array.isArray(v)) o = v as Record<string, unknown>
  const n = { android: need(o.android), ios: need(o.ios) }
  return n.android === null && n.ios === null ? null : n
}

export interface AppShell {
  platform: 'android' | 'ios'
  version: number
}

// Which Evani Remote app this page runs in, from its user agent (the iPhone app adds EvaniRemoteiOS/<build> as well,
// ios/remote RemoteWebView.swift); null in a plain browser.
export function appShell(ua: unknown): AppShell | null {
  const version = appShellVersion(ua)
  if (version === null) return null
  return { platform: typeof ua === 'string' && /\bEvaniRemoteiOS\//.test(ua) ? 'ios' : 'android', version }
}

// The new page needs a newer app than this one: a browser never does.
export function appTooOld(shell: AppShell | null, needs: AppNeeds | null | undefined): boolean {
  if (!shell || !needs) return false
  const min = needs[shell.platform]
  return min !== null && shell.version < min
}

// What the page does about the build its server holds now.
// - 'none': nothing to do (the same build, or the server can't be asked);
// - 'reload': load the new build, silently, at the next safe point;
// - 'hold': a different build, but stay: it needs a newer app ('needs-app'), or this page already reloaded for that
//   build and still came back as this one ('tried': a cache or a server between; try again after RETRY_MS).
export type ReloadPlan = { kind: 'none' } | { kind: 'reload'; to: string } | { kind: 'hold'; to: string; why: 'needs-app' | 'tried' }

export const RETRY_MS = 10 * 60_000
export const RELOAD_MARK_KEY = 'evani.remote.silentReload' // sessionStorage: the last reload, { from, to, at }

export interface ReloadMark {
  from: string
  to: string
  at: number
}

export function parseReloadMark(v: unknown): ReloadMark | null {
  let o: unknown = v
  if (typeof v === 'string') {
    try {
      o = JSON.parse(v)
    } catch {
      return null
    }
  }
  const r = (o && typeof o === 'object' ? o : {}) as Record<string, unknown>
  return typeof r.from === 'string' && typeof r.to === 'string' && typeof r.at === 'number' && Number.isFinite(r.at) ? { from: r.from, to: r.to, at: r.at } : null
}

export function reloadPlan(pageBuild: string | null, host: HostVersion | null, shell: AppShell | null, mark: ReloadMark | null, now: number): ReloadPlan {
  if (!pageBuild || !host || host.build === pageBuild) return { kind: 'none' }
  const to = host.build
  if (appTooOld(shell, host.needsApp)) return { kind: 'hold', to, why: 'needs-app' }
  const tried = !!mark && mark.from === pageBuild && mark.to === to && now - mark.at >= 0 && now - mark.at < RETRY_MS
  return tried ? { kind: 'hold', to, why: 'tried' } : { kind: 'reload', to }
}

// Is now a safe moment to reload? `reason`: 'reconnect' (the connection to the PC just came back) or 'idle' (a
// later look). Both need a short quiet spell with no touch or key (shorter after a reconnect), and never: a text field
// in use, words in a message box, a sheet or card open, a pairing link being read, or a call still on its way.
export const IDLE_MS = 4_000
export const RECONNECT_QUIET_MS = 1_500

export interface PageActivity {
  now: number
  lastInputAt: number // the last touch, key, typing or scroll (0: none yet)
  editing: boolean // a text field has the focus
  unsentText: boolean // a message box holds words
  dialogOpen: boolean // a sheet, card or menu is open
  callsInFlight: number // calls to the PC not yet answered
  pairing: boolean // the address holds a pairing code still to be read
}

export function safeToReload(a: PageActivity, reason: 'reconnect' | 'idle'): boolean {
  if (a.editing || a.unsentText || a.dialogOpen || a.pairing || a.callsInFlight > 0) return false
  const quiet = reason === 'reconnect' ? RECONNECT_QUIET_MS : IDLE_MS
  return a.lastInputAt <= 0 || a.now - a.lastInputAt >= quiet || a.now < a.lastInputAt // the clock went back: quiet
}

// The account windows' rules, with no Electron in them (tests/accountWebWindow.test.mjs; the window is
// main/accountWebWindow.ts).
//
// The owner (2026-11-12, relayed by the orchestrator): "you can't log into a usage account from the same
// browser, because then you have to log out of one to log into another. So make a small pop out browser
// specifically for the usage accounts ... ring-fenced so that the login doesn't have to log in and out
// every time." And: "We have a password manager vault, so ... we can keep people's passwords if they want
// us to, as long as it stays in the vault."
//
// So each AI account (the AI Capacity panel's ↗ button) opens its provider's own website (claude.ai for
// a Claude account, chatgpt.com for an OpenAI one) in an Evani.App window with a browser storage of its
// own: one persistent partition per account, kept in Evani.App's data folder (on Windows a WebView2
// profile per partition, rust-shell DECISIONS.md A10). Signing in to one never signs another out, and
// closing the window keeps the sign-in. A Claude account's partition is the same one its usage-reset
// window uses (usageResetWindowCore.ts resetPartition): one sign-in per account serves both.
//
// Safety:
//   - The owner signs in himself. Nothing here reads the page, its cookies or its storage.
//   - Only the provider's own sign-in and app pages open in it; any other site opens in a child window of it, in
//     the same account storage, never the normal browser (the owner, 2026-11-21: links that try to leave for the
//     normal browser are blocked, never opened outside; accountSignInCore.ts).
//   - The vault: after he submits a login there, the window's strip offers to save it (his click only);
//     on a sign-in page it offers "Fill as <username>" from the vault, only for a login saved for that
//     exact site (shared/passwords.ts fillDecision), only on his click. The password lives only in the
//     vault (and in the page he fills). Agents still get no fill (PASSWORD_FILL_ENABLED stays off), and
//     no AI tool can reach these windows.
//   - "Sign out and forget" clears that one account's storage, and removes the logins saved from its
//     window from the vault only when he ticks that.

import { fillDecision, originOf } from '../shared/passwords'
import { resetPartition } from './usageResetWindowCore'

export type WebProvider = 'claude' | 'openai'

// ---- One storage per account ----

/** The account's own persistent partition: Claude's is its usage-reset window's; OpenAI's its own. Unique per account, stable across reopen. */
export function accountWebPartition(provider: WebProvider, accountId: string): string {
  if (provider === 'claude') return resetPartition(accountId)
  const id = String(accountId ?? '')
  if (!id) throw new Error('An account window needs an account.')
  const safe = id.replace(/[^A-Za-z0-9_-]/g, (c) => `.${c.codePointAt(0)!.toString(16)}.`)
  return `persist:${provider}-web-${safe}`
}

// ---- Sign-ins that last (accountKeptCookies) ----
//
// The owner (2026-11-19): "normally i would expect the logins to persist for longer but they seem to log out after
// a while". Cause (rust-shell/scripts/account-signin-check.mjs, a headless test copy): a cookie a site sets with no
// expiry lasts only while the browser runs, and an account window's browser storage (a WebView2 profile) stops
// each time its last page closes. So closing the window, quitting Evani.App and every Restart & update dropped any
// part of a sign-in kept that way, while cookies with an expiry stayed. A normal browser left open, or one that
// "continues where you left off", keeps them. So the account's own storage keeps them too: while its window is
// open (every few minutes), when it closes and when Evani.App quits, each such cookie is set again, unchanged but
// for an expiry KEEP_SIGN_IN_DAYS ahead, inside the browser's own cookie store. The site can still replace or
// delete it at any time (signing out does); "Sign out and forget" clears the storage. The values never leave the
// browser's store: nothing here keeps, logs or shows them.

export const KEEP_SIGN_IN_DAYS = 30
/** How often an open account window's sign-in is kept (so a crash or an update loses at most this much). */
export const KEEP_SIGN_IN_EVERY_MS = 3 * 60_000

/** A cookie as the session's cookie store gives it (Electron's Cookie). */
export interface StoredCookie {
  name: string
  value: string
  domain?: string
  path?: string
  secure?: boolean
  httpOnly?: boolean
  session?: boolean
  expirationDate?: number
  sameSite?: string
}

/** Electron's cookies.set details. */
export interface CookieSet {
  url: string
  name: string
  value: string
  domain?: string
  path: string
  secure: boolean
  httpOnly: boolean
  expirationDate: number
  sameSite?: 'unspecified' | 'no_restriction' | 'lax' | 'strict'
}

const SAME_SITE: Record<string, CookieSet['sameSite']> = { lax: 'lax', strict: 'strict', none: 'no_restriction', no_restriction: 'no_restriction', unspecified: 'unspecified' }

/**
 * The cookies to set again so they outlast the browser: those that last only while it runs (no expiry), each
 * with the same name, value, site, path and flags and an expiry `days` from `nowSec`. A cookie with an expiry
 * of its own is left as the site set it.
 */
export function accountKeptCookies(cookies: readonly StoredCookie[], nowSec: number, days = KEEP_SIGN_IN_DAYS): CookieSet[] {
  const out: CookieSet[] = []
  for (const c of cookies) {
    const session = c.session === true || !(Number(c.expirationDate) > 0)
    if (!session || !c.name) continue
    const raw = String(c.domain ?? '').trim()
    const host = raw.replace(/^\./, '').toLowerCase()
    if (!host || /[\s/:]/.test(host)) continue
    const path = c.path && c.path.startsWith('/') ? c.path : '/'
    // __Host- and __Secure- cookies stay secure; a host-only cookie (no leading dot) stays host-only.
    const secure = c.secure === true || c.name.startsWith('__Host-') || c.name.startsWith('__Secure-')
    const sameSite = SAME_SITE[String(c.sameSite ?? '').toLowerCase()]
    out.push({
      url: `${secure ? 'https' : 'http'}://${host}${path}`,
      name: c.name,
      value: c.value,
      ...(raw.startsWith('.') && !c.name.startsWith('__Host-') ? { domain: raw } : {}),
      path: c.name.startsWith('__Host-') ? '/' : path,
      secure,
      httpOnly: c.httpOnly === true,
      expirationDate: Math.floor(nowSec + days * 24 * 3600),
      ...(sameSite && sameSite !== 'unspecified' ? { sameSite } : {})
    })
  }
  return out
}

// ---- Where each window may go ----

interface Site {
  name: string
  start: string
  own: string[]
  signIn: string[]
  /** Sign-in pages of the site itself ("/login", auth.openai.com). */
  loginPath: RegExp
  loginHosts: string[]
}

export const ACCOUNT_SITES: Record<WebProvider, Site> = {
  claude: {
    name: 'Claude',
    start: 'https://claude.ai/',
    own: ['claude.ai', 'anthropic.com', 'claude.com'],
    signIn: ['accounts.google.com', 'accounts.youtube.com', 'appleid.apple.com', 'idmsa.apple.com'],
    loginPath: /^\/(login|logout|signup|magic-link|verify)/i,
    loginHosts: []
  },
  openai: {
    name: 'ChatGPT',
    start: 'https://chatgpt.com/',
    own: ['chatgpt.com', 'openai.com'],
    // Microsoft's sign-in moves between these while it asks for a second step (an authenticator, a code).
    signIn: ['accounts.google.com', 'accounts.youtube.com', 'appleid.apple.com', 'idmsa.apple.com', 'login.microsoftonline.com', 'login.live.com', 'login.microsoft.com', 'account.live.com'],
    loginPath: /^\/(auth|log-?in|log-?out|sign-?up|u\/login)/i,
    loginHosts: ['auth.openai.com', 'auth0.openai.com']
  }
}

const hostIn = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`)

/** May the window load this address? `testOrigin`: a test copy's local stand-in only. */
export function accountWebNavAllowed(provider: WebProvider, url: string, testOrigin?: string): boolean {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (testOrigin && u.origin === testOrigin) return true
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false
  const site = ACCOUNT_SITES[provider]
  if (!site) return false
  const host = u.hostname.toLowerCase()
  return site.own.some((d) => hostIn(host, d)) || site.signIn.includes(host)
}

/**
 * A link or move the window didn't start: stay, open in a child window in the same account storage (any other
 * https page: never the normal browser, never another account's storage) or drop it.
 */
export function accountWebLinkAction(provider: WebProvider, url: string, testOrigin?: string): 'stay' | 'child' | 'drop' {
  if (accountWebNavAllowed(provider, url, testOrigin)) return 'stay'
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && !u.username && !u.password ? 'child' : 'drop'
  } catch {
    return 'drop'
  }
}

// ---- Sign-in pop-ups (window.open from the site or its sign-in pages) ----
//
// The owner (2026-11-19): "I do not think the 2FA is working on the logins for the accounts in the usage it seems
// to not pop out with the authentication". Cause: every window.open was refused; one to an allowed address was
// loaded over the page instead, so the page that asked (and waits for the answer through window.opener) was gone,
// and one opened blank first and then sent on (the usual way sign-in and security-key helpers open theirs) was
// dropped. Now such a pop-up opens as a real child window of the account window, in the same account storage
// (so the sign-in carries over), with window.opener kept; it closes with its opener. A pop-up opened from a pop-up
// is the same. The owner (2026-11-21): pop-ups only inside that account's window, nothing opened outside; so a
// pop-up to any other https site opens the same way (a child window in the account's own storage), and anything
// else (another scheme, a login in the address) is dropped.

/** At most this many sign-in pop-ups open at once per account window (a page opening windows in a loop gets no more). */
export const MAX_ACCOUNT_POPUPS = 4

/**
 * A pop-up's (or other-site child window's) page settings: isolated, sandboxed, no Node anywhere, no preload (so
 * no Evani.App bridge or IPC of any kind). Its storage is its opener's: the account's own (rust-shell
 * bridge/shim/views.cjs _newWindow sets the opener's session; a child window is given it by name).
 */
export const ACCOUNT_CHILD_PREFERENCES = Object.freeze({
  contextIsolation: true,
  nodeIntegration: false,
  nodeIntegrationInSubFrames: false,
  nodeIntegrationInWorker: false,
  sandbox: true,
  webSecurity: true,
  allowRunningInsecureContent: false,
  webviewTag: false,
  navigateOnDragDrop: false,
  spellcheck: false,
  safeDialogs: true
} as const)

/**
 * A pop-up's or child window's title, from the address it shows now (security review S1, 2026-11-21). Its page can't
 * set it (its own title changes are refused) and it has no address bar, so the title says where it is: "Sign in ·"
 * only on the provider's own site; any other site shows its own address first ("accounts.google.com · opened from
 * Claude · Ann · Evani.App"), so a look-alike login page on another site can't pose as Claude's or ChatGPT's.
 * `openerSite`: for a blank window, the site of the page that opened it (accountChildSite): "about:blank from
 * evil.example · opened from Claude · Ann · Evani.App".
 */
export function accountChildTitle(provider: WebProvider, who: string, url: string, testOrigin?: string, openerSite?: string | null): string {
  const from = accountWindowTitle(provider, who)
  let u: URL | null = null
  try {
    u = new URL(String(url ?? ''))
  } catch {
    u = null
  }
  // A blank window (review round 2, S2): the page that opened it may write anything into it (a blank page takes its
  // opener's origin), so it says whose it is, never a neutral "New window" and never "Sign in ·".
  if (!u || !u.host) return `${u && u.protocol !== 'about:' ? u.protocol : 'about:blank'} from ${openerSite || 'an unknown page'} · opened from ${from}`
  if (testOrigin && u.origin === testOrigin) return `Sign in · ${from}`
  const own = u.protocol === 'https:' && !u.username && !u.password && !u.port && (ACCOUNT_SITES[provider]?.own ?? []).some((d) => hostIn(u!.hostname.toLowerCase(), d))
  return own ? `Sign in · ${from}` : `${accountSiteLabel(url)} · opened from ${from}`
}

/**
 * The site an address shows, as a window title names it: its host in punycode form (a look-alike letter shows as
 * xn--…), with its scheme when it isn't https. Null for a blank page or an address with no host: such a page belongs
 * to whoever opened or wrote into it (accountChildSite).
 */
export function accountSiteLabel(url: string): string | null {
  let u: URL
  try {
    u = new URL(String(url ?? ''))
  } catch {
    return null
  }
  if (!u.host) return null
  return `${u.protocol === 'https:' ? '' : `${u.protocol}//`}${u.host.toLowerCase()}`
}

/**
 * A child window's site after it moves to `url`: that address's own site, or, for a blank page, the site it had
 * (the opener's at first, then its last real page's), so a blank window always names the site that can write into it.
 */
export function accountChildSite(previous: string | null | undefined, url: string): string | null {
  return accountSiteLabel(url) ?? previous ?? null
}

/** What to do with a window.open: open it as a pop-up in the account's own storage (opener kept), or drop it. Never the normal browser. */
export function accountPopupAction(provider: WebProvider, url: string, testOrigin?: string): 'popup' | 'drop' {
  const u = String(url ?? '').trim()
  // Opened blank and sent on by its opener: the address it is sent to is checked as it goes (will-navigate).
  if (u === '' || u === 'about:blank') return 'popup'
  const action = accountWebLinkAction(provider, u, testOrigin)
  return action === 'drop' ? 'drop' : 'popup'
}

/** Is this a sign-in page (from its address only)? */
export function accountWebLooksSignedOut(provider: WebProvider, url: string, testOrigin?: string): boolean {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (testOrigin && u.origin === testOrigin) return /^\/(login|logout|signin|sign-in|auth)/i.test(u.pathname)
  const site = ACCOUNT_SITES[provider]
  const host = u.hostname.toLowerCase()
  if (site.signIn.includes(host) || site.loginHosts.includes(host)) return true
  return site.own.some((d) => hostIn(host, d)) && site.loginPath.test(u.pathname)
}

// ---- The microphone (dictation on the provider's own site) ----
//
// The owner (2026-11-14, in chat, with a picture of claude.ai's "Microphone access is blocked"): "we need to
// allow microphone, when in the usage browsers". So in an account window the microphone alone is allowed, and
// only to the provider's own app site: the page shown must be one of MIC_SITES over https (no port, no login in
// the address), and the frame asking must be on the same site. Any other site in the window (a sign-in page, a
// link followed elsewhere, an embedded frame of another site) and every other permission stay refused. It is an
// entry in the permission register ("Things you've allowed", permissionRegisterCore.ts SITE_GRANT_DEFAULTS),
// on by default for these two sites; revoked there, the microphone is refused again, with no card.

/** The sites whose own pages may use the microphone in an account window (a host and its subdomains for a bare domain; exact hosts otherwise). */
export const MIC_SITES: Record<WebProvider, { domains: string[]; hosts: string[] }> = {
  claude: { domains: ['claude.ai'], hosts: [] },
  openai: { domains: ['chatgpt.com'], hosts: ['chat.openai.com'] }
}

function micSiteOf(provider: WebProvider, url: string, testOrigin?: string): boolean {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (testOrigin && u.origin === testOrigin) return true
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false
  const site = MIC_SITES[provider]
  if (!site) return false
  const host = u.hostname.toLowerCase().replace(/\.$/, '')
  return site.domains.some((d) => hostIn(host, d)) || site.hosts.includes(host)
}

export interface MicAsk {
  /** The permission's name as the session handler gets it ('media' for the microphone and the camera). */
  permission: string
  /** What a media request is for: ['audio'] for the microphone alone. */
  mediaTypes?: readonly string[]
  /** The page the window shows (its top-level address). */
  pageUrl: string
  /** The page or frame that asked. */
  requestingUrl?: string
  /** False: a frame asked (its address must then be known, and on the same site). */
  isMainFrame?: boolean
}

/**
 * Is this the microphone, asked for by the provider's own site in its account window? True only for a request
 * for audio alone (never the camera, never both), from a page and frame both on MIC_SITES. False: the window's
 * old rule decides (refused, as before).
 */
export function accountMicRequest(provider: WebProvider, ask: MicAsk, testOrigin?: string): boolean {
  if (ask.permission !== 'media') return false
  const types = ask.mediaTypes ?? []
  if (!types.length || types.some((t) => t !== 'audio')) return false
  if (!micSiteOf(provider, ask.pageUrl, testOrigin)) return false
  // A frame whose address isn't known is never taken for the page.
  if (ask.isMainFrame === false && !ask.requestingUrl) return false
  return micSiteOf(provider, ask.requestingUrl || ask.pageUrl, testOrigin)
}

/** Windows' own microphone switches (Settings › Privacy & security › Microphone): 'Allow', 'Deny' or unknown. */
export interface WindowsMicSwitches {
  device?: string | null // "Microphone access", for the whole computer
  user?: string | null // "Microphone access", for this user
  desktopApps?: string | null // "Let desktop apps access your microphone"
}

/** Does Windows itself stop desktop apps (Evani.App among them) from using the microphone? Unknown counts as not. */
export function windowsBlocksMic(s: WindowsMicSwitches): boolean {
  return [s.device, s.user, s.desktopApps].some((v) => String(v ?? '').trim().toLowerCase() === 'deny')
}

/** The registry keys behind those switches (read with `reg query <key> /v Value`). */
export const WINDOWS_MIC_KEYS: Record<keyof WindowsMicSwitches, string> = {
  device: 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone',
  user: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone',
  desktopApps: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone\\NonPackaged'
}

export const WINDOWS_MIC_BLOCKED =
  'Windows is blocking the microphone for apps, so dictation can’t hear you. Turn it on in Windows Settings › Privacy & security › Microphone.'

// ---- The vault ----

/** The user's click in the window is the approval for that one fill: allowed only on the login's exact site. */
export function accountWebMayFill(entryOrigin: string, pageUrl: string): boolean {
  const entry = originOf(entryOrigin)
  return !!entry && fillDecision({ enabled: true, entryOrigin: entry, pageUrl, approvedOrigins: [entry] }) === 'allow'
}

/** The logins to offer on a page: those saved for its exact site, the ones saved from this account's window first. At most 3. */
export function fillChoices<T extends { id: string; origin: string; username: string }>(entries: readonly T[], pageUrl: string, mine: readonly { origin: string; username: string }[]): T[] {
  const page = originOf(pageUrl)
  if (!page) return []
  const here = entries.filter((e) => originOf(e.origin) === page)
  const isMine = (e: T) => mine.some((m) => originOf(m.origin) === page && m.username === e.username)
  return [...here.filter(isMine), ...here.filter((e) => !isMine(e))].slice(0, 3)
}

/**
 * The script a fill runs in the page (its own isolated world): puts the username in the sign-in form's
 * username or email box and the password in its password box, as typing would (input and change events).
 * A first step that asks only for the email gets the username. Returns how many boxes it filled. Reads nothing back.
 */
export function fillScript(username: string, password: string): string {
  return `(() => {
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !el.disabled && !el.readOnly }
  const inputs = Array.from(document.querySelectorAll('input')).filter(visible)
  const set = (el, value) => {
    const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
    proto && proto.set ? proto.set.call(el, value) : (el.value = value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }
  const pass = inputs.find((i) => i.type === 'password')
  const before = pass ? inputs.slice(0, inputs.indexOf(pass)) : inputs
  const user = inputs.find((i) => /(^|\\s)(username|email)(\\s|$)/.test((i.getAttribute('autocomplete') || '').toLowerCase()))
    || before.reverse().find((i) => ['text', 'email', 'tel', ''].includes((i.getAttribute('type') || '').toLowerCase()))
  let n = 0
  if (user && ${JSON.stringify(username)}) { set(user, ${JSON.stringify(username)}); n++ }
  if (pass) { set(pass, ${JSON.stringify(password)}); n++ }
  return n
})()`
}

// ---- Remembered: which vault logins were saved from which account's window ----

export interface AccountWebRecord {
  /** account id -> the logins saved from its window (site and username only; never a password). */
  saved: Record<string, { origin: string; username: string }[]>
}

export const emptyAccountWebRecord = (): AccountWebRecord => ({ saved: {} })

export function noteSaved(record: AccountWebRecord, accountId: string, origin: string, username: string): AccountWebRecord {
  const list = (record.saved[accountId] ?? []).filter((s) => !(s.origin === origin && s.username === username))
  return { saved: { ...record.saved, [accountId]: [...list, { origin, username }] } }
}

export interface ForgetDeps {
  /** Clears one partition's storage (its sign-in, cookies, site data). */
  clearPartition(partition: string): Promise<void>
  closeWindow(accountId: string): void
  vaultEntries(): { id: string; origin: string; username: string }[]
  removeVaultEntry(id: string): void
}

/**
 * "Sign out and forget": closes the account's window and clears its storage only. With alsoVault, also
 * removes the logins saved from that account's window (never another account's, never others at the site).
 * Returns the new record.
 */
export async function forgetAccountWeb(deps: ForgetDeps, record: AccountWebRecord, provider: WebProvider, accountId: string, alsoVault: boolean): Promise<AccountWebRecord> {
  deps.closeWindow(accountId)
  await deps.clearPartition(accountWebPartition(provider, accountId))
  if (!alsoVault) return record
  const mine = record.saved[accountId] ?? []
  const others = Object.entries(record.saved).filter(([id]) => id !== accountId).flatMap(([, list]) => list)
  for (const e of deps.vaultEntries()) {
    const ours = mine.some((m) => originOf(m.origin) === originOf(e.origin) && m.username === e.username)
    const shared = others.some((m) => originOf(m.origin) === originOf(e.origin) && m.username === e.username)
    if (ours && !shared) deps.removeVaultEntry(e.id)
  }
  const saved = { ...record.saved }
  delete saved[accountId]
  return { saved }
}

// ---- The strip across the top ----

export const ACCOUNT_LINK = 'evani-acct:'
export type StripAction = { kind: 'fill'; index: number } | { kind: 'save' | 'not-now' | 'never' | 'retry' | 'signin' | 'cancel-signin' }
const STRIP_KINDS = new Set(['save', 'not-now', 'never', 'retry', 'signin', 'cancel-signin'])

export function stripAction(url: string): StripAction | null {
  if (!url.startsWith(ACCOUNT_LINK)) return null
  const rest = url.slice(ACCOUNT_LINK.length)
  const fill = /^fill-(\d)$/.exec(rest)
  if (fill) return { kind: 'fill', index: Number(fill[1]) }
  return STRIP_KINDS.has(rest) ? { kind: rest as Exclude<StripAction['kind'], 'fill'> } : null
}

// ---- A page that couldn't load ----

/** The page's failed load (Chromium's net error: a negative code and its name, as did-fail-load gives them). */
export interface LoadFailure {
  code: number
  description: string
}

const NO_CONNECTION = new Set([-7, -21, -100, -101, -102, -104, -105, -106, -109, -118, -137, -324])

/** Why the site didn't load, in plain words (shown in the window, where the page would be). */
export function loadFailureReason(provider: WebProvider, f: LoadFailure): string {
  const site = ACCOUNT_SITES[provider].name
  if (NO_CONNECTION.has(f.code)) return `This computer couldn’t reach ${site}. Check the internet connection.`
  if (f.code <= -200 && f.code > -300) return `The connection to ${site} wasn’t secure (its certificate wasn’t accepted), so Evani.App stopped.`
  if (f.code === -20 || f.code === -27) return `${site} refused to open inside Evani.App.`
  if (f.code === -310) return `${site} kept sending the window from page to page without ever opening one.`
  return `${site} didn’t answer properly. It may be busy or briefly down: try again in a moment.`
}

export interface AccountStrip {
  text: string
  links: { href: string; words: string; strong?: boolean }[]
  /** Shown below the banner, where the page would be, when it couldn't load: a reason and Try again. */
  problem?: { heading: string; reason: string; detail: string; retry: string }
}

export interface StripInput {
  provider: WebProvider
  who: string
  signedOut: boolean
  failure?: LoadFailure | null
  fills: string[] // usernames on offer
  offer?: { username: string; update: boolean }
  /** The page asked for the microphone, but Windows' own privacy setting stops desktop apps from using it. */
  micBlocked?: boolean
  /** Evani.App's own sign-in of this account (accountSignInCore.ts signInStrip): running here, or needed. */
  signIn?: { text: string; links: AccountStrip['links']; running: boolean } | null
}

export function accountStrip(s: StripInput): AccountStrip {
  const site = ACCOUNT_SITES[s.provider].name
  const links: AccountStrip['links'] = []
  let text: string
  const problem = s.failure
    ? {
        heading: `${site} couldn’t load`,
        reason: loadFailureReason(s.provider, s.failure),
        detail: `${s.failure.description || 'error'} (${s.failure.code})`,
        retry: `${ACCOUNT_LINK}retry`
      }
    : undefined
  if (s.offer) {
    text = `${s.offer.update ? 'Update the saved password' : 'Save this login'} for ${s.offer.username || 'this site'} in Evani.App’s password vault? Only you can use it.`
    links.push({ href: `${ACCOUNT_LINK}save`, words: s.offer.update ? 'Update' : 'Save', strong: true }, { href: `${ACCOUNT_LINK}not-now`, words: 'Not now' }, { href: `${ACCOUNT_LINK}never`, words: 'Never for this site' })
  } else if (s.signIn?.running) {
    text = s.signIn.text
    links.push(...s.signIn.links)
  } else if (s.micBlocked) {
    text = WINDOWS_MIC_BLOCKED
  } else if (s.signIn) {
    text = s.signIn.text
    links.push(...s.signIn.links)
  } else if (s.signedOut) {
    text = `Sign in to ${site} as ${s.who}. This window keeps its own sign-in, so your other accounts stay signed in.`
    s.fills.forEach((u, i) => links.push({ href: `${ACCOUNT_LINK}fill-${i}`, words: `Fill as ${u}`, strong: i === 0 }))
  } else {
    text = `${site} for ${s.who}. This window keeps its own sign-in.`
  }
  return problem ? { text, links, problem } : { text, links }
}

export const ACCOUNT_STRIP_HEIGHT = 46
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
const COLORS: Record<'dark' | 'light' | 'sticker', { bg: string; text: string; link: string; border: string; extra: string; panel: string; panelText: string; button: string; buttonText: string }> = {
  dark: { bg: '#151515', text: '#f2f2f2', link: '#b9a6ff', border: '#2e2e2e', extra: '', panel: '#0a0a0a', panelText: '#e8e8e8', button: '#7c5cff', buttonText: '#ffffff' },
  light: { bg: '#faf6ee', text: '#1d1b16', link: '#5b3fd0', border: '#e2dccd', extra: '', panel: '#ffffff', panelText: '#1d1b16', button: '#5b3fd0', buttonText: '#ffffff' },
  sticker: { bg: '#ffd43b', text: '#111111', link: '#4b1fb0', border: '#111111', extra: 'font-weight:700;box-shadow:inset 0 -3px 0 #111;', panel: '#fffdf5', panelText: '#111111', button: '#4b1fb0', buttonText: '#ffffff' }
}

/**
 * The strip's page: Evani.App's own, no scripts; its links only ask the window to act. It is the window's
 * own page, so it spans the whole window beneath the site's: the banner is its top band, and when the
 * site couldn't load (the site's pane is then hidden) the area below says why, with Try again.
 */
export function accountStripUrl(strip: AccountStrip, theme: 'dark' | 'light' | 'sticker'): string {
  const c = COLORS[theme] ?? COLORS.dark
  const p = strip.problem
  const html =
    `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">` +
    `<style>html{background:${p ? c.panel : c.bg};overflow:hidden;height:100%}body{margin:0;height:100%;overflow:hidden;display:flex;flex-direction:column;font:13px/1.35 'Segoe UI',system-ui,sans-serif;user-select:none}` +
    `.bar{flex:none;height:${ACCOUNT_STRIP_HEIGHT}px;overflow:hidden;box-sizing:border-box;display:flex;align-items:center;gap:12px;padding:0 14px;` +
    `background:${c.bg};color:${c.text};border-bottom:1px solid ${c.border};${c.extra}}` +
    `.t{flex:1;min-width:0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}` +
    `.bar a{flex:none;color:${c.link};font-size:12px;text-decoration:underline;white-space:nowrap;max-width:220px;overflow:hidden;text-overflow:ellipsis}.bar a.s{font-weight:700}` +
    `.p{flex:1;min-height:0;overflow:auto;box-sizing:border-box;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:24px;text-align:center;background:${c.panel};color:${c.panelText}}` +
    `.p h1{margin:0;font-size:20px;font-weight:700}.p p{margin:0;max-width:560px;font-size:14px;overflow-wrap:anywhere}.p .d{font-size:12px;opacity:.65}` +
    `.p a{margin-top:6px;padding:9px 22px;border-radius:8px;background:${c.button};color:${c.buttonText};font-size:14px;font-weight:700;text-decoration:none}</style></head>` +
    `<body><div class="bar"><span class="t" data-test="account-strip-text">${escapeHtml(strip.text)}</span>` +
    strip.links.map((l) => `<a href="${escapeHtml(l.href)}"${l.strong ? ' class="s"' : ''}>${escapeHtml(l.words)}</a>`).join('') +
    `</div>` +
    (p
      ? `<div class="p" data-test="account-load-problem"><h1>${escapeHtml(p.heading)}</h1><p>${escapeHtml(p.reason)}</p><p class="d">${escapeHtml(p.detail)}</p><a href="${escapeHtml(p.retry)}">Try again</a></div>`
      : '') +
    `</body></html>`
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
}

export const accountWindowTitle = (provider: WebProvider, who: string) => `${ACCOUNT_SITES[provider].name} · ${who} · Evani.App`

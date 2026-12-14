// The usage-reset window's rules, with no Electron in them (tests/usageResetWindow.test.mjs).
//
// "Use reset on <account>" opens claude.ai's usage page in an Evani.App window
// of its own, in a browser session that belongs to that one account. Your normal
// browser is signed in to whichever Claude account you used first, so opening
// the page there showed the wrong account. Here each account signs in once and
// the window remembers it, and accounts never share a sign-in.
//
// Never uses a reset: the window only shows the page; you click on it yourself.
// Nothing here talks to claude.ai except by showing its page.

import { RESET_PAGE_URL } from '../shared/usageReset'

// ---- One browser session per Claude account ----

// persist:claude-web-<account>. The account id (default, acct-1a2b3c4d) is
// kept as it is when it is plain; anything odd is spelled out so two different
// ids can never end up in the same session.
export function resetPartition(accountId: string): string {
  const id = String(accountId ?? '')
  if (!id) throw new Error('A usage-reset window needs an account.')
  const safe = id.replace(/[^A-Za-z0-9_-]/g, (c) => `.${c.codePointAt(0)!.toString(16)}.`)
  return `persist:claude-web-${safe}`
}

// ---- Where the window may go ----

// claude.ai and Anthropic's own sites, and the sign-in pages claude.ai sends you
// to for "Continue with Google" and "Continue with Apple".
const OWN_DOMAINS = ['claude.ai', 'anthropic.com', 'claude.com']
const SIGN_IN_HOSTS = ['accounts.google.com', 'accounts.youtube.com', 'appleid.apple.com', 'idmsa.apple.com']

const hostIn = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`)

// `testOrigin`: in a test copy only (headless, usageResetTestOrigin below), the
// local stand-in page.
export function resetNavAllowed(url: string, testOrigin?: string): boolean {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (testOrigin && u.origin === testOrigin) return true
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false
  const host = u.hostname.toLowerCase()
  return OWN_DOMAINS.some((d) => hostIn(host, d)) || SIGN_IN_HOSTS.includes(host)
}

// The local stand-in for claude.ai that a test copy may use (VIBEDECK_RESET_PAGE_URL).
// Only when headless, only plain http to this computer; otherwise ''.
export function usageResetTestOrigin(headless: boolean, value: string | undefined): string {
  if (!headless || !value) return ''
  try {
    const u = new URL(value)
    return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && u.port ? u.origin : ''
  } catch {
    return ''
  }
}

// What to do with a link or a move to `url` that the window didn't start itself:
// stay (it's allowed), go to the normal browser (any other web page) or drop it.
export function resetLinkAction(url: string, testOrigin?: string): 'stay' | 'browser' | 'drop' {
  if (resetNavAllowed(url, testOrigin)) return 'stay'
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && !u.username && !u.password ? 'browser' : 'drop'
  } catch {
    return 'drop'
  }
}

// ---- Which account the window is for, and whether it's signed in ----

export interface ResetWho {
  label: string
  email?: string
}

export const resetWho = (a: ResetWho) => a.email || a.label

export function resetWindowTitle(a: ResetWho): string {
  return `Usage reset for ${resetWho(a)} · Evani.App`
}

// claude.ai sends a window that isn't signed in to its login page (or a sign-in
// provider's). The address is all this looks at: it reads nothing from the page.
export function looksSignedOut(url: string, testOrigin?: string): boolean {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (testOrigin && u.origin === testOrigin) return /^\/(login|logout|signin|sign-in)/i.test(u.pathname)
  const host = u.hostname.toLowerCase()
  if (SIGN_IN_HOSTS.includes(host)) return true
  return OWN_DOMAINS.some((d) => hostIn(host, d)) && /^\/(login|logout|signup|magic-link|verify)/i.test(u.pathname)
}

export const BROWSER_LINK = 'evani-reset:browser'

export interface Strip {
  text: string
  link: string // the small link's words ('' for none)
}

export type StripState = 'signed-in' | 'signed-out' | 'failed'

export function stripFor(who: ResetWho, state: StripState): Strip {
  const w = resetWho(who)
  const text =
    state === 'signed-out'
      ? `Sign in as ${w} — this window remembers it for next time.`
      : state === 'failed'
        ? `The usage page didn't load. Check your connection, then close this window and try again.`
        : `This window is for ${w}. If the page shows another account, sign out here and sign in as ${w}.`
  return { text, link: 'Open in my browser instead' }
}

// ---- The strip across the top of the window ----

export type StripTheme = 'dark' | 'light' | 'sticker'
export const STRIP_HEIGHT = 46

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

const COLORS: Record<StripTheme, { bg: string; text: string; link: string; border: string; font: string; extra: string }> = {
  dark: { bg: '#151515', text: '#f2f2f2', link: '#9ab8ff', border: '#2e2e2e', font: "'Segoe UI', system-ui, sans-serif", extra: '' },
  light: { bg: '#f2f2f3', text: '#0d0d0d', link: '#1f4fc4', border: '#d0d0d5', font: "'Segoe UI', system-ui, sans-serif", extra: '' },
  sticker: {
    bg: '#ffd43b',
    text: '#111111',
    link: '#4b1fb0',
    border: '#111111',
    font: "'Arial Black', 'Segoe UI Black', 'Segoe UI', system-ui, sans-serif",
    extra: 'font-weight:700;box-shadow:inset 0 -3px 0 #111;'
  }
}

// The strip's page: the account's words and the small link. A page of Evani.App's
// own (no scripts); the link only asks the window to open your browser.
export function stripHtml(strip: Strip, theme: StripTheme): string {
  const c = COLORS[theme] ?? COLORS.dark
  return (
    `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">` +
    `<style>html{background:${c.bg};overflow:hidden}body{margin:0;height:${STRIP_HEIGHT}px;overflow:hidden;box-sizing:border-box;display:flex;align-items:center;gap:14px;padding:0 14px;` +
    `background:${c.bg};color:${c.text};font:13px/1.35 ${c.font};border-bottom:1px solid ${c.border};${c.extra}user-select:none}` +
    `.t{flex:1;min-width:0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}` +
    `a{flex:none;color:${c.link};font-size:12px;text-decoration:underline;white-space:nowrap}</style></head>` +
    `<body><span class="t" data-test="reset-strip-text">${escapeHtml(strip.text)}</span>` +
    (strip.link ? `<a href="${BROWSER_LINK}" data-test="reset-strip-browser">${escapeHtml(strip.link)}</a>` : '') +
    `</body></html>`
  )
}

export const stripUrl = (strip: Strip, theme: StripTheme) => `data:text/html;charset=utf-8,${encodeURIComponent(stripHtml(strip, theme))}`

// The page the window opens: claude.ai's usage page, or in a test copy the stand-in.
export function resetStartUrl(testPage: string | undefined, testOrigin: string): string {
  return testOrigin && testPage && new URL(testPage).origin === testOrigin ? testPage : RESET_PAGE_URL
}

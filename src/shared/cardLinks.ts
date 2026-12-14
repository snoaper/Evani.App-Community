// Web addresses in "needs you" cards (ready to check, ask_user, App Studio
// cards): which ones to offer in Evani.App's own Browser tab, the button's
// label, the card text split into plain words and links, and which buttons a
// ready-to-check card shows. Pure, shared by the main process and the window
// (src/renderer/src/components/AskUser.tsx, StudioReviewCard.tsx); tests load
// it directly.

import { isLocalHost, isPrivateIp } from './browser'

// "http(s)://" up to whitespace or a character that can't end a bare address.
const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi
const TRAILING = /[.,;:!?*_~'"’”»…]$/
const PAIRS: Record<string, string> = { ')': '(', ']': '[', '}': '{', '>': '<' }

const count = (text: string, ch: string) => text.split(ch).length - 1

// A matched address without what belongs to the sentence around it: a full
// stop, a comma, markdown's ** or a closing bracket that has no opening one.
function trimUrl(raw: string): string {
  let url = raw
  for (;;) {
    const last = url.slice(-1)
    if (TRAILING.test(last)) url = url.slice(0, -1)
    else if (PAIRS[last] && count(url, last) > count(url, PAIRS[last])) url = url.slice(0, -1)
    else return url
  }
}

function parse(url: string): URL | null {
  try {
    const u = new URL(url)
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname ? u : null
  } catch {
    return null
  }
}

export interface UrlMatch {
  url: string // as written (trimmed)
  index: number // where it starts in the text
}

// Every http(s) address in the text, in order, as written.
export function findUrls(text: string): UrlMatch[] {
  const out: UrlMatch[] = []
  for (const m of String(text ?? '').matchAll(URL_RE)) {
    const url = trimUrl(m[0])
    if (parse(url)) out.push({ url, index: m.index! })
  }
  return out
}

// The distinct http(s) addresses in the text, in order ("http://localhost:5188"
// and "http://localhost:5188/" are the same one).
export function extractUrls(text: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const { url } of findUrls(text)) {
    const key = parse(url)!.href
    if (seen.has(key)) continue
    seen.add(key)
    out.push(url)
  }
  return out
}

// A dev server on this computer or the home network (localhost, 127.x, 192.168.x...).
export function isDevServerUrl(url: string): boolean {
  const u = parse(url)
  return !!u && (isLocalHost(u.hostname) || isPrivateIp(u.hostname))
}

export const MAX_BROWSER_URLS = 5

// What to offer in the Browser tab: every address in the card's own words,
// plus dev-server addresses from the agent's report (other links there, like
// docs, are left out). Dev servers first.
export function browserUrls(card: readonly (string | undefined)[], report: readonly (string | undefined)[] = []): string[] {
  const seen = new Set<string>()
  const local: string[] = []
  const other: string[] = []
  const add = (url: string, fromCard: boolean) => {
    const key = parse(url)!.href
    if (seen.has(key)) return
    const dev = isDevServerUrl(url)
    if (!dev && !fromCard) return
    seen.add(key)
    ;(dev ? local : other).push(url)
  }
  for (const t of card) for (const u of extractUrls(t ?? '')) add(u, true)
  for (const t of report) for (const u of extractUrls(t ?? '')) add(u, false)
  return [...local, ...other].slice(0, MAX_BROWSER_URLS)
}

// Short form for a button: "localhost:5188", "192.168.1.20:3000/admin".
export function shortUrl(url: string): string {
  const u = parse(url)
  if (!u) return url
  const path = u.pathname === '/' ? '' : u.pathname.replace(/\/$/, '')
  const short = `${u.host}${path}`
  return short.length > 40 ? `${short.slice(0, 39)}…` : short
}

// "Open localhost:5188 in Browser" for one address; "Open in Browser" for several.
export function browserButtonLabel(urls: readonly string[]): string {
  return urls.length === 1 ? `Open ${shortUrl(urls[0])} in Browser` : 'Open in Browser'
}

export type TextPart = { text: string } | { text: string; url: string }

// The text as plain words and links, for showing addresses as clickable.
export function linkParts(text: string): TextPart[] {
  const parts: TextPart[] = []
  let at = 0
  for (const { url, index } of findUrls(text)) {
    if (index > at) parts.push({ text: text.slice(at, index) })
    parts.push({ text: url, url })
    at = index + url.length
  }
  if (at < text.length) parts.push({ text: text.slice(at) })
  return parts
}

// The buttons a ready-to-check card shows before Open Git tab: the Browser tab
// first when there's an address to look at, then App Studio when the changes
// are in an app App Studio reviews for release.
export function readyCardButtons(r: ReadyLinkInput & { studioApp?: unknown }): ('browser' | 'studio')[] {
  const out: ('browser' | 'studio')[] = []
  if (readyBrowserUrls(r).length) out.push('browser')
  if (r.studioApp) out.push('studio')
  return out
}

type ReadyLinkInput = { question: string; original: { question?: string; context?: string }; plain?: { check?: string }; previewUrl?: string; cameBack?: unknown }

// The card's own words (its question, and its "What to check" line), then dev servers from the report.
// A card that came back after Restart & update (cameBack) drops the temporary addresses on this computer or the
// home network: the dev server they pointed at belonged to the run before the restart and doesn't answer now.
export function readyBrowserUrls(r: ReadyLinkInput): string[] {
  const urls = browserUrls([r.question, r.plain?.check, r.previewUrl], [r.original.context, r.original.question])
  return r.cameBack ? urls.filter((u) => !isDevServerUrl(u)) : urls
}

// Is the Browser tab's page one of the card's addresses? The same site (scheme,
// host and port) counts: an app's own links move around within it.
export function samePage(page: string, urls: readonly string[]): boolean {
  const p = parse(page)
  return !!p && urls.some((u) => parse(u)?.origin === p.origin)
}

// The plain-words rewrite says "in the Browser tab", Evani.App's own browser,
// where an address is mentioned ("Open http://localhost:5188/ in your browser").
const YOUR_BROWSER = /\b(?:in|using|with)\s+(?:your|a|the|any)\s+(?:web\s+)?browser\b(?!\s+tab)/gi
export function browserTabWording(text: string, force = false): string {
  if (!force && !extractUrls(text).length) return text
  return text.replace(YOUR_BROWSER, 'in the Browser tab')
}

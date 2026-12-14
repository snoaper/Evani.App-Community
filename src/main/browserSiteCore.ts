// Which websites helpers may read and control in the Browser tab (the browser_*
// tools, browserTool.ts). Pages on this computer (localhost, 127.0.0.1, [::1],
// *.localhost, which includes the pages Evani.App serves itself: htmlServeCore.ts
// listens on 127.0.0.1) need no OK. Any other site (its domain, ASK-28: docs.example.com
// asks for and allows example.com, its pages and subdomains; shared hosting such as
// someone.github.io stays its own site, src/shared/siteDomain.ts; an IP address is its
// origin) shows the user a plain card the first time a helper wants it in a project:
//
//   Allow this site  only the user's own click: helpers may read and control that
//                    site in this project's Browser tab until the user removes it
//                    (Settings > Computer & browser > Websites helpers may use).
//   Not now          refused; the helper is told to carry on without it. For a
//                    while no new card is raised for the same site (no nagging).
//   no answer        (in time, away, the work paused) refused for now; the card
//                    stays open, so a later Allow still counts.
//
// Every decision is logged with its project and origin (never page content or secrets).
// No Electron imports: tests/browserTools.test.mjs runs it in Node.

import type { RaiseInput } from './askUserCore'
import { domainCovers, domainOfHost, siteDomain, siteLabel } from '../shared/siteDomain'

export const BROWSER_SITE_OPTIONS = ['Allow this site', 'Not now'] as const
export const DECLINE_QUIET_MS = 30 * 60_000 // after Not now, no new card for the same site for this long

const KEY_PREFIX = 'browsersite:'
// The card's key: unique per ask, and it carries the origin (so an answer after a restart still knows it),
// plus the scope its OK is saved under when that isn't the project (one chat: browserAgentPolicyCore.ts).
export const browserSiteKey = (id: string, origin: string, scope?: string) =>
  `${KEY_PREFIX}${id}${scope ? `~${encodeURIComponent(scope)}` : ''}:${encodeURIComponent(origin)}`
export function scopeOfKey(key: string | undefined): string | null {
  if (!key?.startsWith(KEY_PREFIX)) return null
  const id = key.slice(KEY_PREFIX.length).split(':')[0]
  const at = id.indexOf('~')
  if (at < 0) return null
  try {
    return decodeURIComponent(id.slice(at + 1)) || null
  } catch {
    return null
  }
}
export function originOfKey(key: string | undefined): string | null {
  if (!key?.startsWith(KEY_PREFIX)) return null
  const rest = key.slice(KEY_PREFIX.length)
  const at = rest.indexOf(':')
  if (at <= 0 || at >= rest.length - 1) return null
  try {
    return siteOrigin(decodeURIComponent(rest.slice(at + 1)))
  } catch {
    return null
  }
}

// A page's site: "https://example.com", "http://example.com:8080". Null for anything
// that isn't an http(s) address (about:blank, file:, data: ...).
export function siteOrigin(url: unknown): string | null {
  if (typeof url !== 'string' || !url) return null
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  if (!u.hostname) return null
  return u.origin.toLowerCase()
}

// Pages on this computer: no OK needed (dev servers, Evani.App's own served pages).
export function isLocalOrigin(origin: string | null): boolean {
  if (!origin) return false
  let host: string
  try {
    host = new URL(origin).hostname.toLowerCase()
  } catch {
    return false
  }
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (host === '[::1]' || host === '::1' || host === '0.0.0.0') return true // 0.0.0.0: a dev server's "all addresses", this computer
  return /^127(?:\.\d{1,3}){3}$/.test(host)
}

const oneLine = (text: string) => String(text ?? '').replace(/`+/g, '').replace(/\s+/g, ' ').trim()
const clip = (text: string, max: number) => {
  const t = oneLine(text)
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`
}
const stripEnd = (text: string) => text.replace(/[.!?…]+$/, '')

// What an OK is kept under (ASK-28): the site's domain ("example.com"); an address with no domain (an IP address)
// keeps its origin, as before. A saved origin from before still counts for exactly that origin (siteCovered).
export function siteKeyOf(origin: string): string {
  return siteDomain(origin) ?? origin
}
const isDomainKey = (key: string) => !key.includes('://')

/** Whether a list of saved OKs (origins from before, domains now) covers this origin. */
export function siteCovered(saved: readonly string[], origin: string): boolean {
  if (saved.includes(origin)) return true
  let host: string
  try {
    host = new URL(origin).hostname.toLowerCase()
  } catch {
    return false
  }
  return saved.some((k) => isDomainKey(k) && domainCovers(k, host))
}

/** A saved key as sent back from Settings' Remove: a domain ("example.com") or an origin; null for anything else. */
export function siteKeyFrom(raw: unknown): string | null {
  const origin = siteOrigin(raw)
  if (origin) return origin
  if (typeof raw !== 'string') return null
  const d = raw.trim().toLowerCase()
  return d && domainOfHost(d) === d ? d : null
}

// The website as a card names it: its domain ("example.com", shortened with "…" when very long), else siteName.
export function siteWords(origin: string): string {
  const d = siteDomain(origin)
  return d ? siteLabel(d) : siteName(origin)
}

// The site as people say it: "example.com", "example.com:8080", "http://example.com" (not secure).
export function siteName(origin: string): string {
  try {
    const u = new URL(origin)
    return u.protocol === 'https:' ? u.host : `${u.host} (not secure)`
  } catch {
    return origin
  }
}

// The card, in plain words.
export function browserSiteItem(p: { key: string; projectId: string; agentId: string; origin: string; reason: string; forChat?: boolean }): RaiseInput {
  const who = p.agentId === 'orchestrator' ? 'The orchestrator' : 'A helper'
  const site = siteWords(p.origin)
  const whole = siteDomain(p.origin) ? ` It covers every page on ${site}.` : ''
  const why = stripEnd(clip(p.reason, 200))
  return {
    source: 'browsersite',
    key: p.key,
    projectId: p.projectId,
    agentId: p.agentId,
    thread: 'Browser tab',
    original: {
      question: `${who} wants to look at and use ${site} in this project's Browser tab${why ? ` to ${why.replace(/^to\s+/i, '')}` : ''}. Allow this site?`,
      reason: p.forChat
        ? `Helpers can read what is on the page and click and type in it. Passwords and sign-in details are never shown to them.${whole} This lasts for this chat only; you can remove it in Settings, Computer & browser.`
        : `Helpers can read what is on the page and click and type in it. Passwords and sign-in details are never shown to them.${whole} You can remove the site later in Settings, Computer & browser.`,
      impact: `Helpers can't read or use ${site} and carry on without it.`,
      options: [...BROWSER_SITE_OPTIONS]
    },
    choicesOnly: true
  }
}

export type SiteDecision = 'allowed' | 'declined' | 'no answer' | 'removed'

export interface BrowserSiteDeps {
  approved(projectId: string): readonly string[] // the project's allowed sites: domains (ASK-28), or origins saved before
  approve(projectId: string, site: string): void // save it (a domain, or an origin when the address has none)
  revoke(projectId: string, site: string): boolean // remove it (false: wasn't there)
  log(entry: { projectId: string; origin: string; decision: SiteDecision; by: 'user' | 'auto' }): void
  projectExists(projectId: string): boolean
  away(): boolean // "I'm away" is on: don't wait for an answer
  raise(item: RaiseInput): boolean // false when the card can't be shown
  close(key: string, why: string): void
  waitMs(): number
  later(ms: number, fn: () => void): () => void
  newId(): string
  now(): number
}

type Outcome = 'allowed' | 'declined' | 'waiting'

interface Card {
  key: string
  projectId: string
  scope: string // where its OK is saved: the project, or one chat
  origin: string
  site: string // what its OK is kept under (siteKeyOf): the domain
  waiters: { agentId: string; finish(o: Outcome): void }[]
}

export type SiteCheck = { ok: true; origin: string | null; local: boolean } | { ok: false; origin: string | null; text: string }

export function createBrowserSites(d: BrowserSiteDeps) {
  const cards = new Map<string, Card>()
  const declined = new Map<string, number>() // `${scope} ${site}` → when the user said Not now (by domain, ASK-28)

  const allowedNow = (projectId: string, origin: string) => siteCovered(d.approved(projectId), origin)

  function finishCard(card: Card, o: Outcome): void {
    cards.delete(card.key)
    for (const w of card.waiters.splice(0)) w.finish(o)
  }

  const refuse = (origin: string, o: Exclude<Outcome, 'allowed'> | 'quiet' | 'away' | 'nocard'): SiteCheck => {
    const site = siteWords(origin)
    const text =
      o === 'declined'
        ? `The user chose Not now for ${site}. Don't read or control that site, and don't work around it; carry on without it.`
        : o === 'quiet'
          ? `The user chose Not now for ${site} a short while ago. Don't ask again yet; carry on without it, or ask the user in chat if it really matters.`
          : o === 'away'
            ? `The user is away. A card asks them about ${site}; once they choose Allow this site, the browser tools work on it. Carry on without it for now.`
            : o === 'nocard'
              ? `Evani.App couldn't show the card for ${site} right now. Carry on without it.`
              : `No answer yet about ${site}. The card stays open; once the user chooses Allow this site, the browser tools work on it. Carry on without it for now.`
    return { ok: false, origin, text }
  }

  // May a helper read or control this address in this project? Local pages and pages
  // with no site (about:blank) always; an allowed site; otherwise the card, once.
  // `scope`: whose OK counts (default the project; one chat in Ask mode, browserAgentPolicyCore.ts).
  async function check(projectId: string, agentId: string, url: unknown, reasonIn: unknown, signal?: AbortSignal, scopeIn?: string): Promise<SiteCheck> {
    const scope = scopeIn || projectId
    const origin = siteOrigin(url)
    if (!origin) {
      if (typeof url === 'string' && url && url !== 'about:blank') return { ok: false, origin: null, text: 'Only http and https pages can be used.' }
      return { ok: true, origin: null, local: true }
    }
    if (isLocalOrigin(origin)) return { ok: true, origin, local: true }
    if (allowedNow(scope, origin)) return { ok: true, origin, local: false }
    if (!d.projectExists(projectId)) return { ok: false, origin, text: 'This project is no longer in Evani.App.' }

    const site = siteKeyOf(origin)
    const quietKey = `${scope} ${site}`
    const saidNo = declined.get(quietKey)
    if (saidNo !== undefined && d.now() - saidNo < DECLINE_QUIET_MS) return refuse(origin, 'quiet')

    // One card per website: another page of the same domain waits on the card already open.
    let card = [...cards.values()].find((c) => c.scope === scope && c.site === site)
    if (!card) {
      const forChat = scope !== projectId
      const key = browserSiteKey(d.newId(), origin, forChat ? scope : undefined)
      if (!d.raise(browserSiteItem({ key, projectId, agentId, origin, reason: oneLine(String(reasonIn ?? '')), forChat }))) return refuse(origin, 'nocard')
      card = { key, projectId, scope, origin, site, waiters: [] }
      cards.set(key, card)
    }
    if (d.away()) return refuse(origin, 'away')

    const c = card
    const outcome = await new Promise<Outcome>((resolve) => {
      let done = false
      let cancelTimer = () => {}
      let removeAbort = () => {}
      const waiter = {
        agentId,
        finish: (o: Outcome) => {
          if (done) return
          done = true
          cancelTimer()
          removeAbort()
          const i = c.waiters.indexOf(waiter)
          if (i >= 0) c.waiters.splice(i, 1)
          resolve(o)
        }
      }
      c.waiters.push(waiter)
      cancelTimer = d.later(d.waitMs(), () => waiter.finish('waiting'))
      if (signal) {
        const onAbort = () => waiter.finish('waiting')
        if (signal.aborted) return onAbort()
        signal.addEventListener('abort', onAbort, { once: true })
        removeAbort = () => signal.removeEventListener('abort', onAbort)
      }
    })
    if (outcome === 'allowed') return { ok: true, origin, local: false }
    return refuse(origin, outcome)
  }

  // The user's answer on the card (or a dismiss). Only the user's own click allows the site.
  // Works for a card from before a restart too (the origin is in its key). False: not one of these cards.
  function answered(key: string | undefined, projectId: string, allow: boolean, byUser: boolean): boolean {
    const origin = originOfKey(key)
    if (!origin) return false
    const scope = scopeOfKey(key) ?? projectId
    const site = siteKeyOf(origin)
    const ok = allow && byUser
    if (ok && d.projectExists(projectId)) d.approve(scope, site)
    if (ok) declined.delete(`${scope} ${site}`)
    else if (byUser) declined.set(`${scope} ${site}`, d.now())
    d.log({ projectId, origin, decision: ok ? 'allowed' : byUser ? 'declined' : 'no answer', by: byUser ? 'user' : 'auto' })
    const card = cards.get(key!)
    if (card) finishCard(card, ok ? 'allowed' : byUser ? 'declined' : 'waiting')
    return true
  }

  // The user removed a site (Settings): helpers need a new OK for it. `siteIn`: a domain, or an origin saved before.
  function revoke(projectId: string, siteIn: string): boolean {
    let site = siteKeyFrom(siteIn)
    if (!site) return false
    let gone = d.revoke(projectId, site)
    // An origin whose site was allowed by its domain: removing it removes that domain's OK (removing never widens).
    const domain = !gone && site.includes('://') ? siteDomain(site) : null
    if (domain && d.revoke(projectId, domain)) {
      gone = true
      site = domain
    }
    if (gone) d.log({ projectId, origin: site, decision: 'removed', by: 'user' })
    return gone
  }

  // Work paused or stopped: the waiting calls return now ("no answer yet"); the cards stay open.
  function release(projectIds?: string[], agentId?: string): number {
    let n = 0
    for (const card of cards.values()) {
      if (projectIds && !projectIds.includes(card.projectId)) continue
      for (const w of [...card.waiters]) {
        if (agentId && w.agentId !== agentId) continue
        w.finish('waiting')
        n++
      }
    }
    return n
  }

  return { check, answered, revoke, release, open: () => cards.size, waiting: () => [...cards.values()].reduce((n, c) => n + c.waiters.length, 0) }
}

export type BrowserSites = ReturnType<typeof createBrowserSites>

// ---- The saved list: { [projectId]: [{ origin, at, domain? }] } ----
// An OK given since ASK-28 carries `domain` (it covers that site's pages and subdomains); its `origin` is the https
// address of the domain, so an older Evani.App reading the file allows only that one origin (never more).

export interface SiteEntry {
  origin: string
  at: number // when it was allowed
  domain?: string
}
/** What an entry's OK is kept under: its domain, or its origin (saved before ASK-28). */
export const entryKey = (e: SiteEntry): string => e.domain ?? e.origin
export type SiteFile = Record<string, SiteEntry[]>

export function parseSiteFile(raw: unknown): SiteFile {
  const out: SiteFile = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [projectId, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(list) || projectId.length > 200) continue
    const seen = new Set<string>()
    const entries: SiteEntry[] = []
    for (const e of list.slice(0, 500)) {
      const origin = siteOrigin((e as SiteEntry)?.origin)
      if (!origin || isLocalOrigin(origin)) continue
      const rawDomain = (e as SiteEntry)?.domain
      const domain = typeof rawDomain === 'string' && domainOfHost(rawDomain) === rawDomain ? rawDomain : undefined
      const key = domain ?? origin
      if (seen.has(key)) continue
      seen.add(key)
      const at = Number((e as SiteEntry).at)
      entries.push({ origin, at: Number.isFinite(at) ? at : 0, ...(domain ? { domain } : {}) })
    }
    if (entries.length) out[projectId] = entries
  }
  return out
}

/** Saves an OK: `site` is a domain (kept with its https origin) or, for an address with no domain, an origin. */
export function withSite(file: SiteFile, projectId: string, site: string, at: number): SiteFile {
  const list = (file[projectId] ?? []).filter((e) => entryKey(e) !== site)
  const entry: SiteEntry = isDomainKey(site) ? { origin: `https://${site}`, at, domain: site } : { origin: site, at }
  return { ...file, [projectId]: [...list, entry] }
}

export function withoutSite(file: SiteFile, projectId: string, site: string): SiteFile {
  const list = (file[projectId] ?? []).filter((e) => entryKey(e) !== site)
  const next = { ...file }
  if (list.length) next[projectId] = list
  else delete next[projectId]
  return next
}

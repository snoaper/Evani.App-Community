// What the AI may do in Evani.App's own Browser tab (not your Chrome), set in Settings ›
// Computer & browser › Browser and saved in settings.browserAgent:
//   enabled   "Let agents use the browser". Off: every browser_* tool call is refused with
//             BROWSER_AGENT_OFF_TEXT (the tools stay listed, so the AI can tell you why).
//   mode      "ask": a site not yet allowed in this chat shows a card first (once per site,
//             for that chat). "blocklist": any site loads with no card, except blocked ones.
//   blocked   Sites the AI may never open or use, in either mode (a site and its subdomains).
// Only the AI's own navigation is checked (src/main/browserAgentPolicyCore.ts); your own
// clicks, typed addresses and Open in Browser links are never gated.
// New installs: on, in "ask" mode, nothing blocked. No Electron imports: tests load it in Node.

export type BrowserAgentMode = 'ask' | 'blocklist'

export interface BrowserAgentPolicy {
  enabled: boolean
  mode: BrowserAgentMode
  blocked: string[] // normalised hosts: "example.com"
}

export const DEFAULT_BROWSER_AGENT_POLICY: BrowserAgentPolicy = { enabled: true, mode: 'ask', blocked: [] }
export const MAX_BLOCKED_SITES = 500

export const BROWSER_AGENT_OFF_TEXT =
  'Browser access for the AI is turned off in Settings. Don’t try to reach websites another way; tell the user, who can turn on “Let agents use the browser” in Settings, Computer & browser.'

// A blocked-site entry as typed in Settings, as the host it matches: lower case, no
// scheme, no leading "www." (or "*."), no port, path, query or sign-in part.
export function normalizeSiteEntry(raw: unknown): { host: string } | { error: string } {
  const text = String(raw ?? '').trim()
  if (!text) return { error: 'Type a site, like example.com.' }
  if (/\s/.test(text)) return { error: 'A site can’t have spaces in it.' }
  let rest = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^\/\//, '')
  rest = rest.split(/[/?#]/)[0].replace(/^[^@]*@/, '')
  rest = rest.startsWith('[') ? rest.slice(0, rest.indexOf(']') + 1) : rest.replace(/:\d*$/, '')
  rest = rest.replace(/^\*\./, '').replace(/\.+$/, '')
  // A name with a dot (example.com, an IP address) or [an IPv6 address]; nothing the address
  // parser would turn into something else ("7" into 0.0.0.7).
  const bad = { error: 'That doesn’t look like a website. Try something like example.com.' }
  const isIPv6 = /^\[[0-9a-f:.]+\]$/i.test(rest)
  const isIPv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(rest)
  const isName = /^[\p{L}\p{N}-]+(\.[\p{L}\p{N}-]+)+$/u.test(rest) && !/^[\d.]+$/.test(rest)
  if (!isIPv6 && !isIPv4 && !isName) return bad
  let host: string
  try {
    host = new URL(`http://${rest}`).hostname
  } catch {
    return { error: 'That doesn’t look like a website. Try something like example.com.' }
  }
  host = stripWww(host.replace(/\.+$/, '').toLowerCase())
  if (!host || !(/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(host) || /^\[[0-9a-f:.]+\]$/.test(host)))
    return { error: 'That doesn’t look like a website. Try something like example.com.' }
  return { host }
}

const stripWww = (host: string) => (host.startsWith('www.') && host.length > 4 ? host.slice(4) : host)

// The host of a page address, for matching: null for anything that isn't http(s).
export function hostKey(url: unknown): string | null {
  if (typeof url !== 'string' || !url) return null
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  const host = stripWww(u.hostname.replace(/\.+$/, '').toLowerCase())
  return host || null
}

// The blocked entry that covers this host (the site itself or any subdomain of it), or null.
export function blockedBy(host: string | null, blocked: readonly string[]): string | null {
  if (!host) return null
  return blocked.find((b) => host === b || host.endsWith(`.${b}`)) ?? null
}

// The saved setting, made safe: anything missing or odd is the default.
export function browserAgentPolicyOf(settings: { browserAgent?: unknown } | null | undefined): BrowserAgentPolicy {
  const raw = settings?.browserAgent
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_BROWSER_AGENT_POLICY, blocked: [] }
  const r = raw as Record<string, unknown>
  const blocked: string[] = []
  if (Array.isArray(r.blocked))
    for (const entry of r.blocked) {
      if (blocked.length >= MAX_BLOCKED_SITES) break
      const n = normalizeSiteEntry(entry)
      if ('host' in n && !blocked.includes(n.host)) blocked.push(n.host)
    }
  return { enabled: r.enabled !== false, mode: r.mode === 'blocklist' ? 'blocklist' : 'ask', blocked }
}

// Ask mode: the one line under the mode picker when blocked sites are saved.
export const blockedStillApplyLine = (n: number): string =>
  `${n} blocked site${n === 1 ? '' : 's'} still appl${n === 1 ? 'ies' : 'y'}. Switch to Block list to edit ${n === 1 ? 'it' : 'them'}.`

// Website asks by domain (the Evani Bible's ASK-28: one ask, and one Allow, per website). Pure: no Electron, no network,
// no new library.
//
// A web address's site, as an Allow card names it and as the allowance is kept:
//   docs.example.com/page?x=1      → example.com  (one Allow covers example.com, www.example.com, docs.example.com ...)
//   news.bbc.co.uk                 → bbc.co.uk    (a country suffix is never widened to: co.uk is not a site)
//   someone.github.io/repo         → someone.github.io (shared hosting: each name under it is another owner)
//   bucket.s3.amazonaws.com        → the full host (a host whose owner level isn't known: never wider than itself)
//   localhost, 127.0.0.1, [::1], a bare name, file:, data: ... → null: their current handling stays as it is.
//
// No public-suffix library is installed, so this keeps a small, tested list of the common shared and country suffixes
// (SHARED_SUFFIXES); a ccTLD's generic second level (com.xx, co.xx, org.xx ...) counts as a suffix too. When unsure it
// keeps the full host (FULL_HOST_SUFFIXES), which only ever asks more, never less.
//
// Users: permissionRegisterCore.ts (web fetches), cardDeskCore.ts (one job asks once), plainPermission.ts and
// chrome.ts (the card's words), browserSiteCore.ts (the Browser tab). Tests: tests/siteDomain.test.mjs.

// Suffixes under which every next name is a different owner (shared hosting and multi-part country suffixes).
export const SHARED_SUFFIXES: ReadonlySet<string> = new Set([
  // Shared hosting, app platforms, user pages
  'github.io', 'githubusercontent.com', 'gitlab.io', 'bitbucket.io', 'codeberg.page', 'sourceforge.io', 'pages.dev', 'workers.dev',
  'vercel.app', 'now.sh', 'netlify.app', 'herokuapp.com', 'herokussl.com', 'web.app', 'firebaseapp.com', 'appspot.com',
  'cloudfront.net', 'azurewebsites.net', 'azureedge.net', 'cloudapp.net', 'blogspot.com', 'wordpress.com', 'wixsite.com',
  'myshopify.com', 'webflow.io', 'carrd.co', 'neocities.org', 'surge.sh', 'onrender.com', 'fly.dev', 'railway.app', 'up.railway.app',
  'glitch.me', 'repl.co', 'replit.app', 'replit.dev', 'ngrok.io', 'ngrok.app', 'ngrok-free.app', 'trycloudflare.com', 'deno.dev',
  'readthedocs.io', 'rtfd.io', 'hf.space', 'streamlit.app', 'itch.io', 'tumblr.com', 'substack.com', 'notion.site', 'framer.app',
  'framer.website', 'gitbook.io', 'pythonanywhere.com', 'ddns.net', 'duckdns.org', 'no-ip.org', 'dyndns.org', 'stackblitz.io',
  'csb.app', 'codesandbox.io', 'web.val.run', 'translate.goog', 'blogspot.co.uk', 'r2.dev', 'supabase.co', 'lovable.app', 'bolt.host',
  // Country suffixes (multi-part)
  'co.uk', 'org.uk', 'me.uk', 'ltd.uk', 'plc.uk', 'net.uk', 'ac.uk', 'gov.uk', 'sch.uk', 'nhs.uk', 'police.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'id.au', 'asn.au',
  'co.nz', 'net.nz', 'org.nz', 'ac.nz', 'govt.nz', 'school.nz', 'geek.nz',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp', 'ad.jp', 'ed.jp', 'gr.jp', 'lg.jp',
  'co.kr', 'or.kr', 'ne.kr', 'go.kr', 'ac.kr', 're.kr',
  'co.in', 'net.in', 'org.in', 'gov.in', 'ac.in', 'edu.in', 'firm.in', 'gen.in', 'ind.in',
  'co.za', 'org.za', 'gov.za', 'ac.za', 'net.za', 'web.za',
  'co.il', 'org.il', 'ac.il', 'gov.il', 'co.id', 'or.id', 'ac.id', 'go.id', 'web.id',
  'co.th', 'in.th', 'or.th', 'ac.th', 'go.th', 'co.ke', 'or.ke', 'co.tz', 'co.ug', 'co.zw', 'co.mz',
  'gob.mx', 'gob.ar', 'gob.es', 'nom.es', 'gouv.fr', 'asso.fr', 'presse.fr', 'gv.at', 'co.at', 'or.at', 'ac.at',
  'qc.ca', 'on.ca', 'bc.ca', 'ab.ca', 'gc.ca', 'kiev.ua', 'in.ua', 'spb.ru', 'msk.ru',
  'eu.org', 'us.org', 'uk.net', 'gb.net', 'us.com', 'eu.com', 'uk.com', 'co.com', 'za.com', 'de.com', 'cn.com', 'jpn.com', 'br.com', 'ru.com', 'sa.com'
])

// Suffixes whose owner level isn't one name below them (region and service names in between): a host under one of
// these is its own site, never widened.
export const FULL_HOST_SUFFIXES: ReadonlySet<string> = new Set([
  'amazonaws.com', 'googleusercontent.com', 'windows.net', 'azurestaticapps.net', 'azurecontainerapps.io', 'cloudapp.azure.com',
  'elasticbeanstalk.com', 'run.app', 'cloudfunctions.net', 'storage.googleapis.com', 'digitaloceanspaces.com', 'ondigitalocean.app',
  'oraclecloud.com', 'backblazeb2.com', 'scw.cloud', 'linodeobjects.com', 'akamaized.net', 'fastly.net', 'edgekey.net', 'b-cdn.net'
])

// A ccTLD's generic second levels (com.xx, co.xx ...): a suffix too, so example.com.br is a site, com.br isn't.
const GENERIC_SECOND_LEVEL = /^(com|co|net|org|gov|govt|edu|ac|or|ne|go|gob|gouv|mil|nic|sch|ltd|plc|nom|info|biz|int|web|firm|gen|ind|me|in)$/

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/
const LABEL = /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/

/** The lower-case host of an http(s) address, with no trailing dot; null for anything else. */
export function webHost(url: unknown): string | null {
  if (typeof url !== 'string' || !url.trim()) return null
  let u: URL
  try {
    u = new URL(url.trim())
  } catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  const host = u.hostname.toLowerCase().replace(/\.+$/, '')
  return host || null
}

/** An IP address (v4, or v6 in brackets or bare), localhost, *.localhost or a bare one-word name: never widened. */
export function isUnwidenedHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.+$/, '')
  if (!h) return true
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  if (IPV4.test(h) || h.includes(':') || h.startsWith('[')) return true
  return !h.includes('.')
}

/** The site (owner-level domain) of a host; null when the host is never widened (an IP address, localhost, one word). */
export function domainOfHost(hostIn: unknown): string | null {
  if (typeof hostIn !== 'string') return null
  const host = hostIn.toLowerCase().replace(/\.+$/, '')
  if (isUnwidenedHost(host)) return null
  const labels = host.split('.')
  if (labels.some((l) => !LABEL.test(l))) return host // odd names stay exactly themselves
  // Not sure where the owner level is: the full host.
  for (let i = 0; i < labels.length; i++) if (FULL_HOST_SUFFIXES.has(labels.slice(i).join('.'))) return host
  // The longest known suffix, else a ccTLD's generic second level, else the top-level name.
  let suffixLen = 1
  for (let i = 0; i < labels.length - 1; i++) {
    if (SHARED_SUFFIXES.has(labels.slice(i).join('.'))) {
      suffixLen = labels.length - i
      break
    }
  }
  if (suffixLen === 1 && labels.length >= 3) {
    const tld = labels[labels.length - 1]
    if (tld.length === 2 && GENERIC_SECOND_LEVEL.test(labels[labels.length - 2])) suffixLen = 2
  }
  // The host is the suffix itself (github.io, co.uk): that name alone, never wider.
  if (labels.length <= suffixLen) return host
  return labels.slice(labels.length - suffixLen - 1).join('.')
}

/** The site of an http(s) address (docs.example.com/x → example.com); null for local, IP, non-web addresses. */
export function siteDomain(url: unknown): string | null {
  const host = webHost(url)
  return host ? domainOfHost(host) : null
}

/** The same, for an address that may be typed without its scheme ("example.com/docs", as Chrome's navigate takes it). */
export function siteDomainOf(address: unknown): string | null {
  if (typeof address !== 'string' || !address.trim()) return null
  const raw = address.trim()
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || /^(about|data|javascript|blob|mailto|view-source|chrome|file):/i.test(raw)
  return siteDomain(scheme ? raw : `https://${raw}`)
}

/** Whether an allowance for `domain` covers this host: the domain itself or a name under it. */
export function domainCovers(domain: string, hostIn: string | null | undefined): boolean {
  if (!domain || !hostIn) return false
  const d = domain.toLowerCase().replace(/\.+$/, '')
  const host = hostIn.toLowerCase().replace(/\.+$/, '')
  if (!d) return false
  // Never across owners: the host's own site must be exactly this one (a.github.io never covers b.github.io, and a
  // full-host allowance covers that host alone). A host that is never widened (an IP address, localhost) is itself.
  return (domainOfHost(host) ?? host) === d
}

/** The site as the card says it: the domain, shortened with "…" past `max` characters (the full name goes in a tooltip). */
export function siteLabel(domain: string, max = 60): string {
  return domain.length > max ? `…${domain.slice(domain.length - (max - 1))}` : domain
}

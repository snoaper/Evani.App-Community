// Published versions and the "live" pointer (one-click publish, docs/one-click-publish.md).
//
// Every finished version of an item keeps its own permanent page on the website,
// /items/<id>/v<n>, that always shows that version. One version is "live": the item
// page, Play, downloads and forks follow it. Publishing a new version moves live to
// it; the owner can point live back to any earlier finished version (and forward
// again) with POST /v1/harness/items/<id>/live {version} or on their account page.
// Items that never moved it have no stored pointer: live is their newest version.
//
// Shared by the server, Evani.App and (as a mirror, it can't import this) site/pages.js.

// The website path of one version's page.
export const versionPagePath = (itemId: string, n: number): string => `/items/${encodeURIComponent(itemId)}/v${n}`

// Its full address on a site (no trailing slash on siteUrl needed).
export const versionPageUrl = (siteUrl: string, itemId: string, n: number): string => `${siteUrl.replace(/\/+$/, '')}${versionPagePath(itemId, n)}`

// "/items/<id>/v<n>" -> { itemId, version }, or null.
export const VERSION_PAGE = /^\/items\/([^/]+)\/v([1-9][0-9]{0,6})\/?$/
export function parseVersionPage(path: string): { itemId: string; version: number } | null {
  const m = VERSION_PAGE.exec(path)
  if (!m) return null
  try {
    return { itemId: decodeURIComponent(m[1]), version: Number(m[2]) }
  } catch {
    return null
  }
}

// A version number as asked for ("5", "v5", 5): a positive whole number, or null.
export function readVersionNumber(v: unknown): number | null {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim().replace(/^v/i, '') : ''
  return /^[1-9][0-9]{0,6}$/.test(s) ? Number(s) : null
}

// One move of the live pointer by the owner (kept on the item, newest last; shown to the owner only).
export interface LiveMove {
  at: string // ISO
  from: number
  to: number
  via: 'app' | 'web'
}

// What POST /v1/harness/items/<id>/live answers (besides the owner's view of the item).
export interface LiveReply {
  live: number // the live version now
  latest: number // the newest finished version
  changed: boolean // false when that version was already live
  pageUrl: string // the version's own page
}

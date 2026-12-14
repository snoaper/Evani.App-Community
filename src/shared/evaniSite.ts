// The Website tab (every project, right after Mail): the Evani website in one
// shared page, with the harness doing Download, Fork and Save to library.
// What the window and the main process (src/main/evaniSite.ts) say to each
// other, and where the site and its server are.
//
// Where the site is: the one place. The default is the live site, evani.app,
// and its production API (launched 2026-10-11; docs/release.md). Developers can
// pick the online test site or the local one with EVANI_SITE_TARGET=test or dev.
// To point Evani.App somewhere else without changing code, either
//   - <user data>/evani-platform/config.json: { "target": "test" } (with
//     "targets": { "test": { "site": "https://…", "api": "https://…" } } while
//     the defaults below are still empty), or "siteUrl" / "serverUrl" directly;
//   - or EVANI_SITE_URL / EVANI_PLATFORM_URL / EVANI_SITE_TARGET.
// Settings › Evani library's server address still wins for the API.

import { kindTitleOf, readKind } from '../../platform/protocol/catalog'

export const EVANI_SITE_TARGETS = {
  dev: { label: 'Local test site', site: 'http://127.0.0.1:8788', api: 'http://127.0.0.1:8787' },
  test: { label: 'Test site', site: 'https://site.test.invalid', api: 'https://api.test.invalid' },
  live: { label: 'Evani.app', site: 'https://evani.app', api: 'https://ytuxp3jeac.execute-api.eu-west-2.amazonaws.com' }
} as const

export type EvaniSiteTarget = keyof typeof EVANI_SITE_TARGETS
export const DEFAULT_SITE_TARGET: EvaniSiteTarget = 'live'

const TARGETS = Object.keys(EVANI_SITE_TARGETS) as EvaniSiteTarget[]
const isLoopback = (h: string) => h === '127.0.0.1' || h === 'localhost'

// A site address Evani.App will show: https, or http on this computer. Its origin, or null.
export function siteOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const u = new URL(raw.trim())
    if (u.username || u.password) return null
    if (u.protocol === 'https:' || (u.protocol === 'http:' && isLoopback(u.hostname))) return u.origin
  } catch {
    // not a web address
  }
  return null
}

export interface SiteConfigFile {
  target?: unknown
  siteUrl?: unknown
  serverUrl?: unknown
  targets?: unknown // { test: { site, api } } and the like: fills in a target's addresses
}

export interface SiteAddresses {
  target: EvaniSiteTarget
  label: string
  site: string // an origin
  api: string // an origin
  local: boolean // both on this computer: "Start the local test site" can run them
}

// The site and API addresses: env, then the saved config, then the target's defaults.
// A target whose addresses aren't filled in yet falls back to the local test site.
export function resolveSiteAddresses(env: Record<string, string | undefined>, saved: SiteConfigFile = {}): SiteAddresses {
  const wanted = [env.EVANI_SITE_TARGET, saved.target].find((t) => TARGETS.includes(t as EvaniSiteTarget)) as EvaniSiteTarget | undefined
  let target = wanted ?? DEFAULT_SITE_TARGET
  const filled = (t: EvaniSiteTarget) => {
    const extra = saved.targets && typeof saved.targets === 'object' ? (saved.targets as Record<string, any>)[t] : undefined
    return { site: siteOrigin(extra?.site) ?? siteOrigin(EVANI_SITE_TARGETS[t].site), api: siteOrigin(extra?.api) ?? siteOrigin(EVANI_SITE_TARGETS[t].api) }
  }
  let base = filled(target)
  if (!base.site || !base.api) {
    target = 'dev'
    base = filled('dev')
  }
  const site = siteOrigin(env.EVANI_SITE_URL) ?? siteOrigin(saved.siteUrl) ?? base.site!
  const api = siteOrigin(env.EVANI_PLATFORM_URL) ?? siteOrigin(saved.serverUrl) ?? base.api!
  const host = (o: string) => new URL(o).hostname
  return { target, label: EVANI_SITE_TARGETS[target].label, site, api, local: isLoopback(host(site)) && isLoopback(host(api)) }
}

// ---- The tab's state, as the window sees it (plain fields only) ----

export type SiteState = 'idle' | 'checking' | 'down' | 'starting' | 'up'
export type SiteAction = 'download' | 'fork' | 'save'

export interface SiteConfirm {
  id: string
  action: SiteAction
  itemId: string
  title: string
  kind: string // playground or asset (an older 'engine' or 'package' reads as an asset of that sort)
  assetType?: string // an asset's sort: engine, codepack, model, texture, sound or image
  form?: string // a playground's form: 'scene' reads as a Scene, anything else as a Playground
  creator: string // @handle
  licence: string
  projectId: string
  projectName: string
}

export interface EvaniSiteView {
  target: EvaniSiteTarget
  label: string
  site: string // the site's address (read-only in the strip)
  url: string // the page that's showing ('' before it loads)
  title: string
  state: SiteState
  canStartLocal: boolean // the local test site can be started from here
  startError?: string
  canGoBack: boolean
  canGoForward: boolean
  loading: boolean
  projectId: string | null // the project downloads go into (the tab on screen)
  confirm: SiteConfirm | null // waiting for your yes or no
  note: { text: string; bad?: boolean; at: number } | null // what the last action did
  uploadAsked: number // the page's Upload button was pressed (a counter, so each press opens How to upload)
}

export const SITE_UPDATE = 'evaniSite:update'
// The page's one channel (its preload, src/preload/evaniSiteGuest.ts); answered only for the site's own page.
export const SITE_BRIDGE = 'evaniSite:bridge'
// The window tells the page its theme (dark or light), unless the page's own toggle chose one.
export const SITE_THEME = 'evaniSite:theme'

export const ACTION_VERB: Record<SiteAction, string> = { download: 'Download', fork: 'Fork', save: 'Save' }

// "Download “Glass Dunes” into Frontier?"
export function confirmQuestion(c: Pick<SiteConfirm, 'action' | 'title' | 'projectName'>): string {
  if (c.action === 'download') return `Download “${c.title}” into ${c.projectName}?`
  if (c.action === 'fork') return `Fork “${c.title}” and put the copy into ${c.projectName}?`
  return `Save “${c.title}” to your Evani library?`
}

export function confirmDetail(c: SiteConfirm): string {
  const by = c.creator ? ` by ${c.creator}` : ''
  const lic = c.licence ? ` · ${c.licence} licence` : ''
  const title = kindTitleOf(c.kind, c.assetType, c.form) // "Biome", "Asset · Engine"
  const folder = `evani/${readKind(c.kind)?.kind ?? 'asset'}s` // evani/biomes or evani/assets
  if (c.action === 'download') return `${title}${by}${lic}. It goes into this project’s ${folder} folder; nothing is overwritten.`
  if (c.action === 'fork') return `${title}${by}${lic}. A private copy in your library that credits the creator, then installed into this project’s ${folder} folder.`
  return `${title}${by}${lic}. A private copy in your library that credits the creator. Nothing is put into the project.`
}

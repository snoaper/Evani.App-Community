// The Website tab's harness side, Electron-free (tests/evani-site.test.mjs
// drives it against the real platform server in-process). Electron wiring:
// evaniSite.ts.
//
//   - The site's page asks through its bridge (window.evaniHarness: download,
//     fork, save, upload, status). Every request is checked here: a known
//     action, an item id of the right shape, signed in, one at a time, and only
//     while the tab is on screen.
//   - Nothing happens until you say yes in Evani.App ("Download “Glass Dunes”
//     into Frontier?"), drawn by Evani.App's own window, which the page can't
//     reach. Then the Evani library client (evaniPlatformCore.ts) downloads or
//     forks into the project the tab is showing in: <project>/evani/<kind>s/<name>.
//   - The page only ever gets plain words back ({ ok, text }) and, from status,
//     whether you're signed in and as which @handle: never a token, key,
//     signature or signed link (scrubText on everything).

import path from 'node:path'
import { PlatformError, scrubText, type EvaniPlatformClient } from './evaniPlatformCore'
import type { EvaniSiteView, SiteAction, SiteConfirm } from '../shared/evaniSite'
import { publicName } from '../../platform/protocol/publicName'

export type BridgeReply = { ok: boolean; text: string }
export type BridgeStatus = { ok: true; inHarness: true; signedIn: boolean; handle?: string; project?: string }

type Client = Pick<EvaniPlatformClient, 'status' | 'publicItem' | 'download' | 'fork'>

export interface SiteProject {
  id: string
  name: string
  path: string
}

export interface SiteDeskDeps {
  client: () => Client
  project: () => SiteProject | null // the project the tab is on screen in (downloads go there)
  visible: () => boolean // the tab is on screen
  newId: () => string
  changed: () => void // the confirm or the note changed: tell the window
  log?: (line: string) => void
  confirmTimeoutMs?: number
}

const ITEM_ID = /^[A-Za-z0-9_-]{1,64}$/
const ACTIONS: SiteAction[] = ['download', 'fork', 'save']
const SIGNED_OUT = new Set(['not-signed-in', 'expired-session', 'revoked-session', 'bad-session', 'device-mismatch', 'refresh-reuse'])
export const SIGN_IN_FIRST = 'Sign in to the Evani library first: press “Sign in” at the top of the Website tab in Evani.App.'
const NOT_ON_SCREEN = 'Open the Website tab in Evani.App to do that.'

const reply = (ok: boolean, text: string): BridgeReply => ({ ok, text: scrubText(text).slice(0, 400) })
const why = (e: unknown) => (e instanceof PlatformError ? e.message : e instanceof Error ? `Something went wrong: ${e.message}` : 'Something went wrong.')
const signedOut = (e: unknown) => e instanceof PlatformError && !!e.code && SIGNED_OUT.has(e.code)
const files = (n: number) => `${n} file${n === 1 ? '' : 's'}`

// A request from the page: { action, itemId }, or null when it isn't one.
export function parseBridgeRequest(raw: unknown): { action: SiteAction; itemId: string } | null {
  if (!raw || typeof raw !== 'object') return null
  const { action, itemId } = raw as Record<string, unknown>
  if (!ACTIONS.includes(action as SiteAction) || typeof itemId !== 'string' || !ITEM_ID.test(itemId)) return null
  return { action: action as SiteAction, itemId }
}

export function createSiteDesk(d: SiteDeskDeps) {
  let confirm: SiteConfirm | null = null
  let decide: ((yes: boolean) => void) | null = null
  let note: EvaniSiteView['note'] = null
  let busy = false
  const timeoutMs = d.confirmTimeoutMs ?? 5 * 60_000

  const setNote = (text: string, bad = false) => {
    note = { text: scrubText(text).slice(0, 400), ...(bad ? { bad: true } : {}), at: Date.now() }
    d.changed()
  }

  async function status(): Promise<BridgeStatus> {
    const p = d.project()
    try {
      const s = await d.client().status()
      return { ok: true, inHarness: true, signedIn: !!s.signedIn, ...(s.signedIn && s.handle ? { handle: String(s.handle).slice(0, 40) } : {}), ...(p ? { project: p.name.slice(0, 80) } : {}) }
    } catch {
      return { ok: true, inHarness: true, signedIn: false, ...(p ? { project: p.name.slice(0, 80) } : {}) }
    }
  }

  // Waits for your yes or no in Evani.App (or the timeout, or the tab moving to another project).
  function ask(c: SiteConfirm): Promise<boolean> {
    return new Promise((resolve) => {
      confirm = c
      const timer = setTimeout(() => finish(false), timeoutMs)
      timer.unref?.()
      const finish = (yes: boolean) => {
        if (decide !== finish) return
        clearTimeout(timer)
        decide = null
        confirm = null
        d.changed()
        resolve(yes)
      }
      decide = finish
      d.changed()
    })
  }

  async function request(raw: unknown): Promise<BridgeReply> {
    const r = parseBridgeRequest(raw)
    if (!r) return reply(false, 'Evani.App didn’t understand that request.')
    if (!d.visible()) return reply(false, NOT_ON_SCREEN)
    if (busy || confirm) return reply(false, 'Evani.App is still busy with the last one. Finish it first.')
    const project = d.project()
    if (!project) return reply(false, 'Open a project in Evani.App first.')
    busy = true
    try {
      const s = await d.client().status()
      if (!s.signedIn) {
        setNote(SIGN_IN_FIRST, true)
        return reply(false, SIGN_IN_FIRST)
      }
      const { item, allowsFork } = await d.client().publicItem(r.itemId)
      if (r.action !== 'download' && !allowsFork) return reply(false, `“${item.title}”’s licence doesn’t allow forks, so it can’t be forked or saved. You can still download it.`)
      const c: SiteConfirm = {
        id: d.newId(),
        action: r.action,
        itemId: r.itemId,
        title: item.title || r.itemId,
        kind: item.kind,
        ...(item.assetType ? { assetType: item.assetType } : {}),
        ...(item.form ? { form: item.form } : {}),
        creator: item.creator.handle ? publicName(item.creator) : '',
        licence: item.licence.name || item.licence.id,
        projectId: project.id,
        projectName: project.name
      }
      if (!(await ask(c))) {
        setNote(`Nothing was ${r.action === 'download' ? 'downloaded' : r.action === 'fork' ? 'forked' : 'saved'}.`)
        return reply(false, 'Cancelled in Evani.App. Nothing changed.')
      }
      // The project the confirm named, as it is now (it must still be there).
      const now = d.project()
      if (!now || now.id !== c.projectId) return reply(false, 'The Website tab moved to another project, so nothing was done.')
      const out = await run(c, now)
      setNote(out.text, !out.ok)
      return out
    } catch (e) {
      const text = signedOut(e) ? SIGN_IN_FIRST : why(e)
      setNote(text, true)
      return reply(false, text)
    } finally {
      busy = false
    }
  }

  async function run(c: SiteConfirm, p: SiteProject): Promise<BridgeReply> {
    const dir = path.resolve(p.path)
    if (c.action === 'download') {
      const r = await d.client().download(c.itemId, dir)
      d.log?.(`[evani-site] downloaded ${c.itemId} into ${p.id}`)
      return reply(true, `Installed “${r.title}” into ${p.name} at ${r.folder} (${files(r.files)}).`)
    }
    const forked = await d.client().fork(c.itemId, { visibility: 'private' })
    if (c.action === 'save') return reply(true, `Saved “${c.title}” to your Evani library (private, credits ${c.creator || 'the creator'}).`)
    try {
      const r = await d.client().download(forked.id, dir)
      return reply(true, `Forked “${c.title}” into your library (private) and installed it into ${p.name} at ${r.folder} (${files(r.files)}).`)
    } catch (e) {
      return reply(false, `Forked “${c.title}” into your library, but it wasn’t installed: ${why(e)}`)
    }
  }

  return {
    request,
    status,
    // Your answer in Evani.App's window (only the confirm that's showing).
    answer(id: unknown, yes: unknown): boolean {
      if (!confirm || typeof id !== 'string' || id !== confirm.id || !decide) return false
      decide(yes === true)
      return true
    },
    // The tab went to another project or closed: a waiting confirm is a no.
    cancel(): void {
      decide?.(false)
    },
    note: (text: string, bad = false) => setNote(text, bad),
    view: () => ({ confirm, note })
  }
}

export type SiteDesk = ReturnType<typeof createSiteDesk>

// ---- The local test site (platform/server/src/local.ts) ----

// How to start it so it serves exactly the configured addresses: Evani.App's
// own Electron as Node (it runs .ts files), the ports from the addresses.
export function localServerLaunch(o: { site: string; api: string; script: string; execPath: string; dataDir: string }): { command: string; args: string[]; env: Record<string, string>; cwd: string } | null {
  let site: URL
  let api: URL
  try {
    site = new URL(o.site)
    api = new URL(o.api)
  } catch {
    return null
  }
  const local = (u: URL) => u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && !!u.port
  if (!local(site) || !local(api) || site.port === api.port) return null
  return {
    command: o.execPath,
    args: [o.script],
    env: { ELECTRON_RUN_AS_NODE: '1', EVANI_API_PORT: api.port, EVANI_SITE_PORT: site.port },
    cwd: o.dataDir
  }
}

// Polls until `probe` says yes or the time is up.
export async function waitUntil(probe: () => Promise<boolean>, ms: number, every = 400): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await probe().catch(() => false)) return true
    await new Promise((r) => setTimeout(r, every))
  }
  return false
}

// Where the page may go inside the tab: the site and the Evani server's own
// account and sign-in pages. Everything else opens in your normal browser.
export function sitePageMayOpen(url: string, site: string, api: string): boolean {
  try {
    const u = new URL(url)
    if (u.origin === site) return true
    return u.origin === api && (u.pathname === '/v1/account' || u.pathname.startsWith('/v1/account/') || u.pathname.startsWith('/v1/auth/'))
  } catch {
    return false
  }
}

// ---- Single sign-on into the tab (evaniSite.ts; the server: platform/server/src/webHandoff.ts) ----
// Signed in to Evani.App means the tab's page is signed in too. The main process asks the
// server for a one-time code and loads it (POST, never in an address) in the tab's own
// browser, bound by a secret cookie only that browser holds. Nothing reaches a window.

const sameOrigin = (url: string, origin: string): URL | null => {
  try {
    const u = new URL(url)
    return u.origin === origin ? u : null
  } catch {
    return null
  }
}

// The page asked for its account (GET /v1/account) and the server sent it on to the
// sign-in page: the tab's browser has no web session, so Evani.App hands its own over.
// A sign-in asked for by anything else (turning on two-step needs the password again)
// is left alone.
export function needsHandoff(navigationStart: string, redirectTo: string, api: string): boolean {
  return sameOrigin(navigationStart, api)?.pathname === '/v1/account' && sameOrigin(redirectTo, api)?.pathname === '/v1/auth/authorize'
}

// Where the page lands after a hand-off: the site page it is on, the account page, or the site's home.
export function handoffNext(current: string, site: string, api: string): string {
  const onSite = sameOrigin(current, site)
  if (onSite) return onSite.toString()
  if (sameOrigin(current, api)?.pathname.startsWith('/v1/account')) return `${api}/v1/account`
  return `${site}/`
}

// A finished form post on the account page in the tab that changes the app's sign-in:
// "Sign out" (the server signs this Evani.App out too) or "Disconnect" (maybe this one).
export function accountPostKind(url: string, method: string, status: number, api: string): 'signout' | 'disconnect' | null {
  if (method.toUpperCase() !== 'POST' || status < 200 || status >= 400) return null
  const p = sameOrigin(url, api)?.pathname
  if (p === '/v1/account/signout') return 'signout'
  if (p === '/v1/account/devices/disconnect') return 'disconnect'
  return null
}

// The form body for POST /v1/auth/handoff.
export const handoffBody = (code: string): string => new URLSearchParams({ code }).toString()

// At most one automatic hand-off in `windowMs`, so a server that keeps refusing never
// makes the tab loop: it shows the sign-in page instead.
export function handoffGuard(windowMs: number, now: () => number = Date.now) {
  let last = -Infinity
  return {
    allow(): boolean {
      if (now() - last < windowMs) return false
      last = now()
      return true
    },
    reset(): void {
      last = -Infinity
    }
  }
}

// Keys in the tab's page: Alt+Home the site's home, Alt+← back, Alt+→ forward (as in a browser).
export function tabKey(input: { type?: string; key?: string; alt?: boolean; control?: boolean; meta?: boolean; shift?: boolean }): 'home' | 'back' | 'forward' | null {
  if (input.type !== 'keyDown' || !input.alt || input.control || input.meta || input.shift) return null
  if (input.key === 'Home') return 'home'
  if (input.key === 'ArrowLeft') return 'back'
  if (input.key === 'ArrowRight') return 'forward'
  return null
}

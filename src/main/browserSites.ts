// The browser_* tools in the running app (browserTool.ts defines them, browserToolCore.ts
// shapes them): each call first goes through the AI's browser policy (Settings: on or off,
// Ask for permission or Block list, blocked sites; browserAgentPolicyCore.ts), whose Ask
// mode shows the site card once per site and chat (browserSiteCore.ts: only the user's own
// click allows it), then reaches the page through browser.ts (browserAgent.ts drives it).
// Where a step lands on another site (a redirect, a link it clicked) that site is checked
// too, and a refused one is left at once.
// Also the saved list of allowed sites (userData/browser-sites.json), its log
// (logs/browser-sites.jsonl: project, site, decision; never page content or secrets) and
// the Settings list's IPC (Computer & browser > Websites helpers may use). Registered
// from index.ts.

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { app, nativeImage } from 'electron'
import type { Project } from '../shared/types'
import { askMaxWaitMinutes } from '../shared/askUser'
import { awayOf } from '../shared/away'
import { byOwnerOrCeo } from '../shared/ceoMode'
import { blockedReason, normalizeAddress } from '../shared/browser'
import { viewportLabel } from '../shared/browserViewport'
import { getState } from './store'
import * as chat from './chat'
import { onAttentionAnswer, raiseAttention, settleAttention } from './askUserControl'
import { pickedIndex } from './attentionCore'
import { onReleaseAskWaits } from './askUserTool'
import { logAppError } from './health'
import { createBrowserSites, entryKey, parseSiteFile, siteCovered, siteName, withSite, withoutSite, type SiteFile } from './browserSiteCore'
import { browserAgentPolicyOf, BROWSER_AGENT_OFF_TEXT } from '../shared/browserAgentPolicy'
import { CHAT_SCOPE_PREFIX, chatScopeKey, createAgentPolicy, landedElsewhere, projectOfScope, pruneChatScopes, type AgentNavKind } from './browserAgentPolicyCore'
import { BROWSER_STEP_LIMIT_MS, EMULATION_PROBE, emulationApplied, LOAD_WAIT_MS, pageSeesText, parsePageSees, planCall, resolveUploads, STEP_CANCELLED_TEXT, stepTimedOutText, withStepLimit, type BrowserToolName, type PageSees } from './browserToolCore'
import type { BrowserViewport } from '../shared/browserViewport'
import { setBrowserToolRunner, type BrowserToolResult } from './browserTool'
import * as browser from './browser'

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

// ---- The saved list ----

const sitesFile = () => path.join(app.getPath('userData'), 'browser-sites.json')
let cache: SiteFile | null = null

function readSites(): SiteFile {
  if (cache) return cache
  try {
    cache = parseSiteFile(JSON.parse(fs.readFileSync(sitesFile(), 'utf8')))
  } catch {
    cache = {}
  }
  return cache
}

function writeSites(next: SiteFile): void {
  cache = next
  try {
    const file = sitesFile()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2))
    fs.renameSync(tmp, file)
  } catch (e) {
    logAppError('browserSites.save', (e as Error).message)
  }
}

// One line per decision: when, project, site, what and by whom. Nothing else.
function logDecision(entry: { projectId: string; origin: string; decision: string; by: string }): void {
  try {
    const file = path.join(app.getPath('userData'), 'logs', 'browser-sites.jsonl')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    if (fs.existsSync(file) && fs.statSync(file).size > 256 * 1024) fs.renameSync(file, file.replace(/\.jsonl$/, '.1.jsonl'))
    fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), projectId: entry.projectId, origin: entry.origin, decision: entry.decision, by: entry.by }) + '\n')
  } catch (e) {
    logAppError('browserSites.log', (e as Error).message)
  }
}

const projectExists = (projectId: string) => getState().projects.some((p) => p.id === projectId)

export const browserSites = createBrowserSites({
  approved: (projectId) => (readSites()[projectId] ?? []).map(entryKey),
  approve: (scope, site) => writeSites(pruneChatScopes(withSite(readSites(), scope, site, Date.now()))),
  revoke: (projectId, site) => {
    const before = readSites()
    if (!(before[projectId] ?? []).some((e) => entryKey(e) === site)) return false
    writeSites(withoutSite(before, projectId, site))
    return true
  },
  log: logDecision,
  projectExists,
  away: () => awayOf(getState().settings).on,
  raise: (item) => !!raiseAttention(item),
  close: (key, why) => void settleAttention((r) => r.key === key, why),
  waitMs: () => askMaxWaitMinutes(getState().settings) * 60_000,
  later: (ms, fn) => {
    const t = setTimeout(fn, ms)
    return () => clearTimeout(t)
  },
  newId: randomUUID,
  now: () => Date.now()
})

// Paused or stopped work: waiting browser calls return now ("no answer yet"); their cards stay open.
chat.onReleasePermissions((projectIds) => {
  browserSites.release(projectIds)
  return []
})
onReleaseAskWaits((projectIds) => browserSites.release(projectIds))

onAttentionAnswer('browsersite', (r) => {
  // Allowed only by the user's own click on "Allow this site" (or a CEO mode decision, OWN-13): never "I'm away", never EVANI AI.
  const byUser = r.state === 'answered' && byOwnerOrCeo(r)
  const allow = byUser && pickedIndex(r) === 0
  if (!browserSites.answered(r.key, r.projectId, allow, byUser)) throw new Error('It is no longer waiting for this.')
  return 'app'
})

// ---- The tools ----

const text = (t: string, isError = false): BrowserToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

// The page's own part of a step (reading, acting, a script, a picture), with its time limit:
// a frozen page ends the step with a clear error, and a stopped agent's step ends at once.
const onPage = (work: Promise<BrowserToolResult>, signal?: AbortSignal): Promise<BrowserToolResult> =>
  withStepLimit(work, { signal, timedOut: () => text(stepTimedOutText(BROWSER_STEP_LIMIT_MS), true), cancelled: () => text(STEP_CANCELLED_TEXT, true) })
const opText = (r: { text: string; isError?: boolean }): BrowserToolResult => text(r.text, !!r.isError)

// A helper's page opens at full speed while the Browser tab is hidden: its first call holds the page
// running from now (browserKeepRunningCore.ts), so it loads and answers as if it were showing.
// Like every page request, under the step's time limit (onPage); its answer is not needed.
function keepLoading(projectId: string, signal?: AbortSignal): Promise<unknown> {
  return onPage(browser.agentOp(projectId, { op: 'watch', on: true }).then(opText), signal).catch(() => null)
}

// What the page sees after browser_emulate, read until it matches (up to ~4 s; a change between desktop and phone or
// tablet reloads the page, and a page that still reports no touch points is reloaded once more, so it starts as a phone).
async function pageSees(projectId: string, v: BrowserViewport, signal?: AbortSignal): Promise<PageSees | null> {
  let seen: PageSees | null = null
  let reloaded = false
  for (let i = 0; i < 12 && !signal?.aborted; i++) {
    await sleep(i ? 350 : 250)
    if (browser.pageState(projectId).loading) continue
    const r = await onPage(browser.agentOp(projectId, { op: 'eval', code: EMULATION_PROBE }).then(opText), signal).catch(() => null)
    const t = r?.content?.[0]
    seen = t && t.type === 'text' && !r?.isError ? parsePageSees(t.text) : null
    if (!seen) continue
    const ok = emulationApplied(v, seen)
    if (ok.size && ok.touch) return seen
    if (ok.size && !ok.touch && !reloaded) {
      reloaded = true
      browser.go(projectId, 'reload')
      await settled(projectId, signal)
    }
  }
  return seen
}

// After go/back/forward/reload: until the page finished loading (or LOAD_WAIT_MS). With
// `before`: a move to a site the AI may never use (blocked, or access off) stops loading at once.
async function settled(projectId: string, signal?: AbortSignal, before?: string): Promise<void> {
  const until = Date.now() + LOAD_WAIT_MS
  await sleep(150)
  while (Date.now() < until && !signal?.aborted) {
    const page = browser.pageState(projectId)
    if (before !== undefined && landedElsewhere(before, page.url) && agentPolicy.checkAgentNavigation({ url: page.url, kind: 'redirect', projectId, chatId: chatScope(projectId) }).decision === 'refuse') {
      browser.go(projectId, 'stop')
      return
    }
    if (!page.loading) return
    await sleep(200)
  }
}

// ---- The AI's browser policy (Settings; browserAgentPolicyCore.ts) ----

// The chat whose site approvals count: the project's conversation now (a fresh chat asks again).
export const chatScope = (projectId: string): string => chatScopeKey(projectId, getState().projects.find((p) => p.id === projectId)?.sessionId)

export const agentPolicy = createAgentPolicy({
  policy: () => browserAgentPolicyOf(getState().settings),
  // A domain OK covers its pages and subdomains (ASK-28); an origin saved before covers that origin.
  approvedInChat: (chatId, origin) => siteCovered((readSites()[chatId] ?? []).map(entryKey), origin)
})

// The one gate for the AI reaching a page in the Browser tab: a browser_* step, an agent-opened
// tab or window, a redirect. Null: allowed; else the refusal as a tool answer. Ask mode shows the
// site card for this chat and waits. Never for the user's own browsing.
export async function agentNavigationGate(projectId: string, url: string, kind: AgentNavKind, why: string, signal?: AbortSignal): Promise<BrowserToolResult | null> {
  const r = await agentPolicy.gateAgentNavigation(
    { url, kind, projectId, chatId: chatScope(projectId) },
    { reason: why, signal, ask: (req, reason, agentId, sig) => browserSites.check(req.projectId, agentId, req.url, reason, sig, req.chatId) }
  )
  return r.ok ? null : text(r.text, true)
}

// The check for the page open now (or an address), as a tool answer when it's refused.
const siteOk = (projectId: string, url: string, why: string, signal?: AbortSignal, kind: AgentNavKind = 'use') => agentNavigationGate(projectId, url, kind, why, signal)

// A step landed on a site the AI may not use: leave it (back, else a blank page).
async function leave(projectId: string, signal?: AbortSignal): Promise<void> {
  browser.go(projectId, 'stop')
  if (browser.pageState(projectId).canGoBack) browser.go(projectId, 'back')
  else await browser.navigate(projectId, 'about:blank').catch(() => {})
  await settled(projectId, signal)
}

// After a step: did the page move to another site than `before`? Then that site is checked
// as `kind`, and left when refused. Null: nothing to refuse.
async function landing(projectId: string, before: string, kind: AgentNavKind, signal?: AbortSignal): Promise<BrowserToolResult | null> {
  const page = browser.pageState(projectId)
  if (!landedElsewhere(before, page.url)) return null
  const refused = await siteOk(projectId, page.url, 'carry on with the page it moved to', signal, kind)
  if (refused) await leave(projectId, signal)
  return refused
}

// AGENT POLICY: a window the page opened during an agent's step (a click on a target=_blank
// link, window.open) became a new tab. Its address is checked as a new window; refused, the
// tab is closed again and the agent gets the reason. Null: nothing refused.
async function popupsOk(projectId: string, before: string[], signal?: AbortSignal): Promise<BrowserToolResult | null> {
  const opened = browser.tabIds(projectId).filter((id) => !before.includes(id))
  for (const id of opened) {
    const url = browser.pageState(`${projectId}~${id}`).url
    if (!url) continue
    const refused = await siteOk(projectId, url, 'use the page it opened in a new tab', signal, 'newWindow')
    if (refused) {
      browser.closeTab(projectId, id)
      return refused
    }
  }
  return null
}

// What the page is now, once it's allowed (after a navigation it may be another site:
// with `before`, a move to another site is checked as `kind`, and left when refused).
async function pageInfo(projectId: string, signal?: AbortSignal, lead = '', before?: string, kind: AgentNavKind = 'redirect'): Promise<BrowserToolResult> {
  const page = browser.pageState(projectId)
  if (page.error && !page.loading) return text(`${lead}The page didn’t open: ${page.error}`, true)
  const refused = before !== undefined ? await landing(projectId, before, kind, signal) : await siteOk(projectId, page.url, 'carry on with the page it moved to', signal)
  if (refused) return refused
  return onPage(browser.agentOp(projectId, { op: 'info' }).then((r) => text(`${lead}${r.text}`, !!r.isError)), signal)
}

// A picture of the visible page, at most 1600 px wide (JPEG keeps it small).
async function screenshot(projectId: string): Promise<BrowserToolResult> {
  const cap = await browser.capture(projectId)
  if (!cap?.png) return text('Couldn’t take a picture of the page (is the Browser tab’s page open and drawn?).', true)
  let img = nativeImage.createFromBuffer(Buffer.from(cap.png, 'base64'))
  const size = img.getSize()
  if (size.width > 1600) img = img.resize({ width: 1600, quality: 'good' })
  const out = img.getSize()
  const data = img.toJPEG(80).toString('base64')
  const page = browser.pageState(projectId)
  return { content: [{ type: 'image', data, mimeType: 'image/jpeg' }, { type: 'text', text: `${out.width}×${out.height} picture of ${page.title ? `"${page.title.slice(0, 200)}"` : 'the page'}.` }] }
}

async function monitorCall(project: Project, on: boolean, deep: boolean, signal?: AbortSignal): Promise<BrowserToolResult> {
  browser.monitor(project.id, on, deep)
  const until = Date.now() + 10_000
  while (Date.now() < until && !signal?.aborted) {
    const s = browser.monitorStatus(project.id)
    if (on && s?.state === 'on') return text(`Monitor is on${deep ? ' with a Deep record' : ''}. Turn it off (on: false) to save the report into .vibedeck/monitor in the project.`)
    if (!on && !s) {
      const dir = path.join(project.path, '.vibedeck', 'monitor')
      let newest = ''
      try {
        newest = fs
          .readdirSync(dir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
          .sort()
          .pop() ?? ''
      } catch {
        // No folder yet.
      }
      return text(`Monitor stopped.${newest ? ` The report is in .vibedeck/monitor/${newest} in the project.` : ''}`)
    }
    await sleep(250)
  }
  const s = browser.monitorStatus(project.id)
  if (on && !s) return text('Monitor didn’t start. Open the page first, then try again.', true)
  return text(on ? `Monitor is ${s?.state ?? 'starting'}.` : 'Monitor is still saving its report.')
}

async function runTool(project: Project, name: BrowserToolName, args: unknown, signal?: AbortSignal): Promise<BrowserToolResult> {
  // Browser access for the AI turned off in Settings: every call says so (the tools stay listed).
  if (!browserAgentPolicyOf(getState().settings).enabled) return text(BROWSER_AGENT_OFF_TEXT, true)
  const plan = planCall(name, args)
  if ('error' in plan) return text(plan.error, true)
  const projectId = project.id

  // ---- Tabs (browser.ts). Listing, switching and closing need no page; the pages they leave
  // active are checked when they're used, like any other. ----
  if (plan.kind === 'tabs') return text(browser.listTabsText(projectId))
  if (plan.kind === 'switchTab') {
    const r = browser.agentSwitchTab(projectId, plan.tab)
    return text(r.text, !!r.isError)
  }
  if (plan.kind === 'closeTab') {
    const r = browser.agentCloseTab(projectId, plan.tab)
    return text(r.text, !!r.isError)
  }
  // AGENT POLICY: an agent opening a tab with an address. Checked like "go" (blocked sites, then
  // the AI's browser policy as a new tab: refused means no tab opens and the agent gets the reason).
  if (plan.kind === 'newTab') {
    if (!plan.url) {
      const r = browser.agentNewTab(projectId, null)
      return text(r.text, !!r.isError)
    }
    const n = normalizeAddress(plan.url)
    if ('error' in n) return text(n.error, true)
    const blocked = blockedReason(n.url)
    if (blocked) return text(blocked, true)
    const refused = await siteOk(projectId, n.url, 'open a page there in a new tab', signal, 'newTab')
    if (refused) return refused
    const r = browser.agentNewTab(projectId, n.url)
    if (r.isError) return text(r.text, true)
    void keepLoading(projectId)
    await settled(projectId, signal, n.url)
    return pageInfo(projectId, signal, `${r.text}\n`, n.url, 'redirect')
  }

  if (plan.kind === 'go') {
    const n = normalizeAddress(plan.url)
    if ('error' in n) return text(n.error, true)
    const blocked = blockedReason(n.url)
    if (blocked) return text(blocked, true)
    const refused = await siteOk(projectId, n.url, 'open a page there', signal, 'navigate')
    if (refused) return refused
    await browser.navigate(projectId, n.url)
    void keepLoading(projectId)
    await settled(projectId, signal, n.url)
    return pageInfo(projectId, signal, '', n.url, 'redirect')
  }

  // Everything else works on the page that's open now, once its site is allowed.
  const page = browser.pageState(projectId)
  if (!page.url || page.killed) return text('No page is open in this project’s Browser tab. Open one first (browser_act with action "go").', true)
  const refused = await siteOk(projectId, page.url, 'read and use the page open in the Browser tab', signal)
  if (refused) return refused

  switch (plan.kind) {
    case 'history': {
      const before = page.url
      // A hidden page reloads (or goes back) awake: a paused one can't let go of its document.
      void keepLoading(projectId)
      browser.go(projectId, plan.action)
      await settled(projectId, signal, before)
      return pageInfo(projectId, signal, '', before, 'navigate')
    }
    case 'screenshot':
      // Connected and held first: a hidden tab's page then draws its own picture (browserPages.ts capture).
      await keepLoading(projectId, signal)
      return onPage(screenshot(projectId), signal)
    case 'emulate': {
      // Held running first, so a hidden tab's page takes the size now, not at its next navigation.
      await keepLoading(projectId, signal)
      const v = browser.emulate(projectId, plan.viewport)
      const label = `Screen size: ${(v && viewportLabel(v)) ?? 'fit to the panel (desktop)'}.`
      if (!v) return text(label)
      const seen = await pageSees(projectId, v, signal)
      if (!seen) return text(`${label} A change between desktop and phone or tablet reloads the page. (Couldn’t read what the page sees; check with browser_eval.)`)
      const ok = emulationApplied(v, seen)
      if (ok.size && ok.touch) return text(`${label} ${pageSeesText(seen)}`)
      return text(`${label} ${pageSeesText(seen)} That isn’t the size asked for yet: reload the page (browser_act action "reload") and check again; if it stays, use html_preview action "measure" with device, which sets the phone’s viewport, pixel ratio and touch in its own browser.`, true)
    }
    case 'monitor':
      return monitorCall(project, plan.on, plan.deep, signal)
    case 'upload': {
      const files = resolveUploads(project.path, plan.files)
      if ('error' in files) return text(files.error, true)
      return onPage(browser.agentOp(projectId, { ...plan.op, files: files.files }).then(opText), signal)
    }
    case 'op': {
      // A click, key or form may take the page to another site: that site is checked too.
      const before = page.url
      const tabsBefore = browser.tabIds(projectId)
      const r = await onPage(browser.agentOp(projectId, plan.op).then(opText), signal)
      return (await popupsOk(projectId, tabsBefore, signal)) ?? (await landing(projectId, before, 'navigate', signal)) ?? r
    }
  }
  return text('Unknown request.', true)
}

setBrowserToolRunner(runTool)

// Test instances only: run a tool as an agent would (scripts/browser-tools-check.mjs).
if (process.env.VIBEDECK_HEADLESS === '1')
  (globalThis as Record<string, unknown>).__vibedeckBrowserTools = {
    run: (projectId: string, name: BrowserToolName, args: unknown) => {
      const project = getState().projects.find((p) => p.id === projectId)
      if (!project) throw new Error('No such project.')
      return runTool(project, name, args)
    },
    sites: () => readSites(),
    open: () => browserSites.open()
  }

// ---- Settings: the list, with Remove ----

export interface BrowserSiteRow {
  projectId: string
  project: string // its name
  origin: string
  site: string // as people say it
  at: number
}

// The sites allowed in a chat (Ask mode keeps each OK for its chat). Lists from before, per
// project, no longer let the AI in, so they aren't shown. A row's projectId is its chat's key
// (Remove sends it back).
export function listBrowserSites(): BrowserSiteRow[] {
  const names = new Map(getState().projects.map((p) => [p.id, p.name]))
  const rows: BrowserSiteRow[] = []
  for (const [scope, list] of Object.entries(readSites())) {
    if (!scope.startsWith(CHAT_SCOPE_PREFIX)) continue
    const projectId = projectOfScope(scope) ?? ''
    const which = scope === chatScope(projectId) ? 'this chat' : 'an earlier chat'
    for (const e of list) rows.push({ projectId: scope, project: `${names.get(projectId) ?? 'A removed project'}, ${which}`, origin: entryKey(e), site: e.domain ? `${e.domain} (all its pages)` : siteName(e.origin), at: e.at })
  }
  return rows.sort((a, b) => a.project.localeCompare(b.project) || a.site.localeCompare(b.site))
}

export function registerBrowserSites(handle: Handle): void {
  handle('browserSites:list', () => listBrowserSites())
  handle('browserSites:remove', (projectId: unknown, origin: unknown) => {
    if (typeof projectId !== 'string' || typeof origin !== 'string') return listBrowserSites()
    browserSites.revoke(projectId, origin)
    return listBrowserSites()
  })
}

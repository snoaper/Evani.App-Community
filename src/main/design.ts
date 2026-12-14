// The Design tab: the project's claude.ai/design design system and the local
// component library Claude Code's /design-sync keeps in sync with it.
//
//   - The link (a claude.ai/design project: name, id, URL) is kept with the
//     project in settings.json. "Open in claude.ai" opens it in your browser.
//   - The local design system is read from the folder (designScan.ts): preview
//     cards (`<!-- @dsCard group="…" -->`), /design-sync's config and bundle,
//     tokens and CSS variables. Cards are shown live in sandboxed frames, served
//     by designServe.ts on the Viewer's protocol under a per-project host.
//   - Past syncs come from the project's transcripts (designHistory.ts), with
//     what was read cached in the app-data folder (design-history.json).
//   - Components changed since the last sync: by file times and git status.
//   - Master design system (src/shared/designLink.ts): other projects follow one
//     master; Push (only when you press it) points them at its claude.ai/design
//     project through their .design-sync config (designLinkCore.ts).
//
// Evani.App never calls the DesignSync tool and never starts a sync by itself:
// /design-sync is Claude Code's own skill, which you start. The tab puts the
// command in the chat's message box or sends it after you click (queued if
// Claude is busy; the prompt engineer leaves slash commands alone).
// /design-login only runs in an interactive Claude Code terminal, so the tab
// can open one for it.

import { app, shell } from 'electron'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Project } from '../shared/types'
import { ASSET_SCHEME } from '../shared/viewer'
import {
  designProjectUrl,
  isClaudeUrl,
  lastSyncTime,
  parseDesignLink,
  type DesignCommands,
  type DesignHistory,
  type DesignLink,
  type DesignPushResult,
  type DesignSummary,
  type DesignView
} from '../shared/design'
import { breakLink, designRoleOf, followProject, linkProjects, makeMaster, markPushed, pushSource, shareView, subscribersOf, unsetMaster } from '../shared/designLink'
import { userProjects } from '../shared/assistant'
import { accountOf, knownAccounts, projectSlug, projectsDirFor } from './accountDirs'
import { listAccounts } from './accounts'
import { accountsDesignAccess, type AccountDesignAccess } from './designAccessCore'
import { setDesignAccessDesk } from './designAccessTool'
import { addAssetHostHandler } from './assetProtocol'
import { chatSlashCommands } from './chat'
import { claudeEnv, claudeProgram } from './claude'
import { emptyHistoryCache, listTranscriptFiles, scanDesignHistory, type HistoryCache } from './designHistory'
import { markChanged, scanDesignSystem, type DesignScan } from './designScan'
import { removeLinkNote, writePush } from './designLinkCore'
import { DESIGN_HOST_PREFIX, serveDesignRequest } from './designServe'
import { gitStatus } from './git'
import { findProject, getState, setProjectDesign, updateState } from './store'

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

const SCAN_FRESH_MS = 4000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// ---- Preview hosts: one per project, random per launch ----

const hostSecret = crypto.randomBytes(32)
const hostFor = (projectId: string) => DESIGN_HOST_PREFIX + crypto.createHmac('sha256', hostSecret).update(projectId).digest('hex').slice(0, 32)
const projectForHost = (host: string) => getState().projects.find((p) => hostFor(p.id) === host) ?? null

// ---- The local design system (rescanned when older than a few seconds) ----

const scans = new Map<string, { at: number; scan: Promise<DesignScan> }>()

function localScan(project: Project, fresh = true): Promise<DesignScan> {
  const cached = scans.get(project.id)
  if (cached && (!fresh || Date.now() - cached.at < SCAN_FRESH_MS)) return cached.scan
  const scan = scanDesignSystem(project.path)
  scans.set(project.id, { at: Date.now(), scan })
  scan.catch(() => scans.delete(project.id))
  return scan
}

// Previews are served from the folders the last scan found (a scan first if there's none).
addAssetHostHandler((request) => {
  let host = ''
  try {
    host = new URL(request.url).host
  } catch {
    return null
  }
  if (!host.startsWith(DESIGN_HOST_PREFIX)) return null
  return serveDesignRequest(request, {
    site: async (h) => {
      const project = projectForHost(h)
      if (!project) return null
      const scan = await localScan(project, false)
      return { root: project.path, libraries: scan.roots, files: scan.files }
    }
  })
})

// ---- Sync history (the transcripts) ----

let historyCache: HistoryCache | null = null
let saveTimer: NodeJS.Timeout | null = null
const historyFile = () => path.join(app.getPath('userData'), 'design-history.json')

function loadHistoryCache(): HistoryCache {
  if (!historyCache) {
    try {
      const saved = JSON.parse(fs.readFileSync(historyFile(), 'utf8'))
      historyCache = saved?.version === 1 && saved.files && typeof saved.files === 'object' ? saved : emptyHistoryCache()
    } catch {
      historyCache = emptyHistoryCache()
    }
  }
  return historyCache!
}

function saveHistoryCacheSoon(): void {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    try {
      fs.mkdirSync(path.dirname(historyFile()), { recursive: true })
      const temp = `${historyFile()}.tmp`
      fs.writeFileSync(temp, JSON.stringify(historyCache))
      fs.renameSync(temp, historyFile())
    } catch {
      // Next time.
    }
  }, 2000)
}

// The project's Claude Code project folder in each account (its own first).
function transcriptDirs(project: Project): string[] {
  const own = accountOf(project)
  return [own, ...knownAccounts().filter((a) => a !== own)].map((a) => path.join(projectsDirFor(a), projectSlug(project.path)))
}

const historyRuns = new Map<string, Promise<DesignHistory>>()

function projectHistory(project: Project): Promise<DesignHistory> {
  const running = historyRuns.get(project.id)
  if (running) return running
  const run = (async () => {
    const files = await listTranscriptFiles(transcriptDirs(project))
    const history = await scanDesignHistory(files, loadHistoryCache())
    saveHistoryCacheSoon()
    return history
  })().finally(() => historyRuns.delete(project.id))
  historyRuns.set(project.id, run)
  return run
}

// ---- Putting it together ----

// The claude.ai/design project each master's syncs go to, as far as known without
// a scan: what its config was pinned to when last looked at, else its link.
const pinnedSeen = new Map<string, string>()
function masterDesignIds(): Map<string, string> {
  const ids = new Map<string, string>()
  for (const p of userProjects(getState().projects)) {
    if (designRoleOf(p.designRole)?.kind !== 'master') continue
    const id = pinnedSeen.get(p.id) ?? p.design?.projectId?.toLowerCase()
    if (id) ids.set(p.id, id)
  }
  return ids
}

async function uncommittedPaths(project: Project): Promise<string[]> {
  try {
    const status = await gitStatus(project.path)
    if (!status.isRepo) return []
    const prefix = status.prefix ? `${status.prefix}/` : ''
    return status.files.map((f) => f.path).filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length))
  } catch {
    return []
  }
}

async function orchestratorCommands(projectId: string): Promise<DesignCommands> {
  const names = await chatSlashCommands(projectId).catch(() => null)
  if (!names) return { known: false, sync: false, consent: false, login: false }
  return {
    known: true,
    sync: names.includes('design-sync'),
    consent: names.includes('design') || names.includes('design-consent'),
    login: names.includes('design-login')
  }
}

export async function getDesignView(projectId: string): Promise<DesignView> {
  const project = findProject(projectId)
  const [scan, history, uncommitted, commands] = await Promise.all([
    localScan(project),
    projectHistory(project).catch((e): DesignHistory => ({ runs: [], files: 0, error: (e as Error).message })),
    uncommittedPaths(project),
    orchestratorCommands(project.id)
  ])
  const fromRuns = lastSyncTime(history.runs)
  const anchors = scan.local.libraries.flatMap((l) => (l.anchor ? [l.anchor.mtimeMs] : []))
  const lastSync = fromRuns ?? (anchors.length ? Math.max(...anchors) : undefined)
  const changed = await markChanged(project.path, scan, lastSync, uncommitted)
  const pinnedId = scan.local.config?.projectId
  if (pinnedId) pinnedSeen.set(project.id, pinnedId.toLowerCase())
  else pinnedSeen.delete(project.id)
  const share = shareView(userProjects(getState().projects), project.id, { pinnedId, ...(project.design ? { link: project.design } : {}), masterDesignIds: masterDesignIds() })
  return {
    ...(project.design ? { link: project.design } : {}),
    local: scan.local,
    history,
    ...(lastSync !== undefined ? { lastSync, lastSyncFrom: fromRuns !== undefined ? 'transcripts' : 'anchor' } : {}),
    changed,
    commands,
    previewBase: `${ASSET_SCHEME}://${hostFor(project.id)}`,
    loginTerminal: process.platform === 'win32',
    share
  }
}

// For the tab's badge: cheap when the project has no design system at all.
export async function getDesignSummary(projectId: string): Promise<DesignSummary> {
  const project = findProject(projectId)
  const scan = await localScan(project)
  if (!scan.local.cards.length && !scan.local.config && !project.design) return { cards: 0, changed: null, linked: false }
  const view = await getDesignView(projectId)
  return { cards: view.local.cards.length, changed: view.changed, ...(view.lastSync ? { lastSync: view.lastSync } : {}), linked: !!view.link }
}

export async function linkDesign(projectId: string, input: string, name?: string): Promise<DesignView> {
  findProject(projectId)
  const parsed = parseDesignLink(String(input ?? ''))
  if (!parsed) throw new Error('Paste a claude.ai/design link (https://claude.ai/design/p/…) or a project id.')
  const link: DesignLink = { ...parsed, linkedAt: Date.now() }
  const clean = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
  if (clean) link.name = clean
  setProjectDesign(projectId, link)
  return getDesignView(projectId)
}

export async function unlinkDesign(projectId: string): Promise<DesignView> {
  findProject(projectId)
  setProjectDesign(projectId, null)
  return getDesignView(projectId)
}

// ---- Master design system and its subscribers (src/shared/designLink.ts) ----

const roleOf = (projectId: string) => designRoleOf(findProject(projectId).designRole)

export async function makeDesignMaster(projectId: string): Promise<DesignView> {
  findProject(projectId)
  updateState((s) => makeMaster(userProjects(s.projects), projectId))
  return getDesignView(projectId)
}

export async function unsetDesignMaster(projectId: string): Promise<DesignView> {
  findProject(projectId)
  updateState((s) => unsetMaster(userProjects(s.projects), projectId))
  return getDesignView(projectId)
}

// Links the projects picked on the master's Design tab. Nothing is written into
// their folders until you press Push.
export async function linkDesignProjects(masterId: string, subIds: unknown): Promise<DesignView> {
  findProject(masterId)
  const ids = Array.isArray(subIds) ? subIds.filter((x): x is string => typeof x === 'string') : []
  updateState((s) => linkProjects(userProjects(s.projects), masterId, ids))
  return getDesignView(masterId)
}

// The "Link a design system…" dropdown: this project follows the picked one. The
// picked project becomes a master if it wasn't (the same roles as above); nothing is
// written into any folder until the master presses Push.
export async function followDesignProject(projectId: string, masterId: unknown): Promise<DesignView> {
  findProject(projectId)
  if (typeof masterId !== 'string' || !masterId) throw new Error('Pick a project to follow.')
  updateState((s) => followProject(userProjects(s.projects), projectId, masterId))
  return getDesignView(projectId)
}

// Push: points every linked project at the master's online design system. Only
// when you press the button; writes only their .design-sync config and link note.
export async function pushDesign(masterId: string): Promise<DesignPushResult> {
  const master = findProject(masterId)
  if (roleOf(masterId)?.kind !== 'master') throw new Error(`${master.name} isn't a master design system.`)
  const scan = await localScan(master)
  const source = pushSource(scan.local.config?.projectId, master.design)
  if ('error' in source) throw new Error(source.error)
  const subs = subscribersOf(userProjects(getState().projects), masterId)
  if (!subs.length) throw new Error('No projects are linked yet.')
  const results: DesignPushResult['results'] = []
  for (const { id } of subs) {
    const sub = findProject(id)
    try {
      const at = Date.now()
      const subScan = await localScan(sub)
      const written = writePush(sub.path, subScan.local.config?.path, { id: master.id, name: master.name }, source, at)
      const link: DesignLink = { projectId: source.projectId, name: source.name ?? `${master.name} design system`, url: designProjectUrl(source.projectId), linkedAt: at }
      updateState((s) => {
        markPushed(s.projects, id, source, at)
        const p = s.projects.find((x) => x.id === id)
        if (p) p.design = link
      })
      scans.delete(id)
      results.push({ id, name: sub.name, ok: true, created: written.created })
    } catch (e) {
      results.push({ id, name: sub.name, ok: false, error: (e as Error).message })
    }
  }
  return { view: await getDesignView(masterId), results }
}

// Break Design link: the subscriber is standalone again. Only the link note is
// removed; its config and design files stay. From the master's tab, `subId` names it.
export async function breakDesignLink(projectId: string, subId?: string): Promise<DesignView> {
  const target = findProject(subId || projectId)
  const role = designRoleOf(target.designRole)
  if (role?.kind !== 'subscriber') throw new Error(`${target.name} doesn't follow a master design system.`)
  if (subId && role.masterId !== projectId) throw new Error(`${target.name} doesn't follow this project.`)
  const scan = await localScan(target).catch(() => null)
  try {
    removeLinkNote(target.path, scan?.local.config?.path)
  } catch {
    // The folder is gone or locked: the link is broken all the same.
  }
  updateState((s) => breakLink(s.projects, target.id))
  scans.delete(target.id)
  return getDesignView(projectId)
}

// The linked project, or one from the history (by id), in your browser.
export async function openDesign(projectId: string, designProjectId?: string): Promise<void> {
  const project = findProject(projectId)
  let url: string | undefined
  if (designProjectId) {
    if (!UUID.test(designProjectId)) throw new Error('Not a project id.')
    url = designProjectUrl(designProjectId.toLowerCase())
  } else url = project.design?.url
  if (!url || !isClaudeUrl(url)) throw new Error('No claude.ai/design project is linked.')
  await shell.openExternal(url)
}

// /design-login is an interactive command (it opens your browser to authorise
// design-system access), so it can't run in the orchestrator's SDK session.
// This opens a Claude Code terminal in the project folder, as the project's
// account (or the account picked in the tab's account list), with /design-login
// typed in. Only when you click. The permission it saves is that account's own.
export function openLoginTerminal(projectId: string, accountId?: string): void {
  const project = findProject(projectId)
  if (accountId !== undefined && !knownAccounts().includes(accountId)) throw new Error('That account isn’t in Evani.App any more.')
  if (process.platform !== 'win32') throw new Error('Open a terminal in the project folder and run: claude /design-login')
  const claude = claudeProgram() || 'claude'
  const quote = (s: string) => `"${s.replace(/"/g, '')}"`
  // start "<title>" /D "<folder>" "<claude>" /design-login: a new console window (visible on purpose: sign-in).
  const line = `/d /c start ${quote('Claude Code: design login')} /D ${quote(project.path)} ${quote(claude)} /design-login`
  const child = spawn(process.env.ComSpec || 'cmd.exe', [line], {
    cwd: project.path,
    env: claudeEnv(accountId ?? accountOf(project)),
    detached: true,
    stdio: 'ignore',
    windowsVerbatimArguments: true
  })
  child.on('error', () => {})
  child.unref()
}

// Every Claude account's sign-in and Claude Design permission, status values only
// (designAccessCore.ts): for the tab's account list and the design_access_status tool.
export function designAccess(projectId?: string): AccountDesignAccess[] {
  const project = projectId ? getState().projects.find((p) => p.id === projectId) : undefined
  return accountsDesignAccess(
    listAccounts(false).map((a) => ({ id: a.id, label: a.label, isDefault: a.isDefault, status: a.status, configDir: a.configDir })),
    project ? { projectAccount: accountOf(project) } : {}
  )
}
setDesignAccessDesk({ list: designAccess })

export function registerDesign(handle: Handle): void {
  handle('design:access', (id?: string) => designAccess(id))
  handle('design:view', (id: string) => getDesignView(id))
  handle('design:summary', (id: string) => getDesignSummary(id))
  handle('design:link', (id: string, input: string, name?: string) => linkDesign(id, input, name))
  handle('design:unlink', (id: string) => unlinkDesign(id))
  handle('design:open', (id: string, designProjectId?: string) => openDesign(id, designProjectId))
  handle('design:login', (id: string, accountId?: string) => openLoginTerminal(id, typeof accountId === 'string' ? accountId : undefined))
  handle('design:makeMaster', (id: string) => makeDesignMaster(id))
  handle('design:unsetMaster', (id: string) => unsetDesignMaster(id))
  handle('design:linkProjects', (id: string, subIds: string[]) => linkDesignProjects(id, subIds))
  handle('design:follow', (id: string, masterId: string) => followDesignProject(id, masterId))
  handle('design:push', (id: string) => pushDesign(id))
  handle('design:breakLink', (id: string, subId?: string) => breakDesignLink(id, subId))
}

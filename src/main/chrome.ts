// Claude in Chrome in Evani.App: Claude Code's browser integration, started
// with `claude --chrome`. This keeps, per project:
//   - whether Chrome is on (the project's own choice, else Settings > Computer & browser > Chrome browser)
//     and whether the running chat was started that way (else it needs a restart);
//   - whether it's connected: the claude-in-chrome MCP server's status, and the
//     browsers with the extension that answer (Claude Code's get_chrome_browsers;
//     the server itself reports "connected" even with no browser attached);
// and, across projects, who is driving Chrome right now (see chromeTracker.ts),
// from the hooks every Chrome tool call goes through.

import { notePageReading } from './moneyGuard'
import type { Query } from '@anthropic-ai/claude-agent-sdk'
import type { WebContents } from 'electron'
import type { AppState, ChromeActivity, ChromeBrowser, ChromeStatus, Project } from '../shared/types'
import { CHROME_SERVER, NOT_CONNECTED, describeChromeResult, describeChromeTool, isChromeTool, resultText, siteNameOf, siteOf } from '../shared/chrome'
import { createChromeTracker } from './chromeTracker'
import { getActivity } from './activity'
import { getState, updateState } from './store'
import { DEFAULT_ACCOUNT, accountOf } from './accountDirs'
import { diagnoseChromeLink } from './chromeLink'
import { chromeNoteText } from '../shared/bible/safety' // words: the Evani Bible

const CHECK_TIMEOUT_MS = 8000
const RECHECK_MS = 60_000 // at most this often on each turn's init message
const FIRST_CHECK_MS = 3000 // after the chat starts
// Checked again by itself, so the status follows the browser without a click:
// soon while no browser answers (it connects as soon as you open the browser
// or sign the extension in), now and then once one does.
const POLL_DISCONNECTED_MS = 30_000
const POLL_CONNECTED_MS = 3 * 60_000

interface Live {
  query: Query
  chrome: boolean // started with --chrome
  server?: string
  browsers?: ChromeBrowser[]
  installed?: boolean
  urls?: ChromeStatus['urls']
  error?: string
  why?: ChromeStatus['why'] // why no browser answers (chromeLinkCore.ts)
  checkedAt?: number
  checking?: Promise<void>
  recheck?: NodeJS.Timeout
}

const live = new Map<string, Live>()
const tracker = createChromeTracker()
let ui: WebContents | null = null

export function setChromeUi(webContents: WebContents): void {
  ui = webContents
}

function send(channel: string, ...args: unknown[]): void {
  if (ui && !ui.isDestroyed()) ui.send(channel, ...args)
}

// ---- On or off ----

export function chromeEnabled(project: Project): boolean {
  return project.chrome ?? getState().settings.computerUse
}

export function getChromeStatus(projectId: string): ChromeStatus {
  const state = getState()
  const project = state.projects.find((p) => p.id === projectId)
  const enabled = project ? chromeEnabled(project) : state.settings.computerUse
  const l = live.get(projectId)
  return {
    enabled,
    override: project?.chrome,
    globalDefault: state.settings.computerUse,
    running: l?.chrome,
    restartNeeded: !!l && l.chrome !== enabled,
    server: l?.server,
    browsers: l?.browsers,
    extensionInstalled: l?.installed,
    error: l?.error,
    urls: l?.urls,
    why: l?.browsers && !l.browsers.length ? l.why : undefined,
    checkedAt: l?.checkedAt,
    checking: !!l?.checking
  }
}

function emitStatus(projectId: string): void {
  send('chrome:status', projectId, getChromeStatus(projectId))
}

// Settings > Computer & browser > Chrome browser changed: every project that follows it changes too.
export function emitAllChromeStatus(): void {
  for (const p of getState().projects) emitStatus(p.id)
}

// On, off, or (null) back to following Settings. Applies when the chat next starts.
export function setProjectChrome(projectId: string, value: boolean | null): AppState {
  const state = updateState((s) => {
    const p = s.projects.find((x) => x.id === projectId)
    if (!p) return
    if (value === null || value === undefined) delete p.chrome
    else p.chrome = !!value
  })
  emitStatus(projectId)
  return state
}

// ---- The running chat (called by chat.ts) ----

export function chromeChatStarted(projectId: string, query: Query, chrome: boolean): void {
  const prev = live.get(projectId)
  if (prev?.recheck) clearTimeout(prev.recheck)
  const l: Live = { query, chrome }
  live.set(projectId, l)
  emitStatus(projectId)
  // The server and browsers can be asked before the first message.
  if (chrome) l.recheck = setTimeout(() => void checkChrome(projectId), FIRST_CHECK_MS)
}

export function chromeChatStopped(projectId: string, query: Query): void {
  const l = live.get(projectId)
  if (l?.query !== query) return
  if (l.recheck) clearTimeout(l.recheck)
  live.delete(projectId)
  emitStatus(projectId)
}

// Each turn's init message lists the MCP servers and their status.
export function chromeInit(projectId: string, servers: { name: string; status: string }[] | undefined): void {
  const l = live.get(projectId)
  if (!l) return
  const server = servers?.find((s) => s.name === CHROME_SERVER)
  l.server = server?.status ?? (l.chrome ? 'missing' : undefined)
  emitStatus(projectId)
  if (l.chrome && !l.checking && (!l.checkedAt || Date.now() - l.checkedAt > RECHECK_MS)) void checkChrome(projectId)
}

function withTimeout<T>(promise: Promise<T>): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error('Claude in Chrome did not answer in time')), CHECK_TIMEOUT_MS))
  ])
}

const httpsOnly = (url: unknown) => (typeof url === 'string' && /^https:\/\//.test(url) ? url : undefined)

// Ask the running chat's Claude Code: the server's status, the browsers that
// answer, and whether the extension's native host is installed.
export async function checkChrome(projectId: string, force = false): Promise<ChromeStatus> {
  const l = live.get(projectId)
  if (!l || !l.chrome) return getChromeStatus(projectId)
  if (l.checking) {
    await l.checking
    return getChromeStatus(projectId)
  }
  // Two control requests Claude Code answers but the SDK's types don't list yet.
  const q = l.query as Query & { getChromeBrowsers?: () => Promise<any>; getChromeDialog?: () => Promise<any> }
  const run = (async () => {
    const [servers, browsers, dialog] = await Promise.allSettled([
      withTimeout(q.mcpServerStatus()),
      q.getChromeBrowsers ? withTimeout(q.getChromeBrowsers()) : Promise.reject(new Error("This Claude Code version can't list browsers")),
      q.getChromeDialog ? withTimeout(q.getChromeDialog()) : Promise.resolve(null)
    ])
    if (live.get(projectId) !== l) return
    l.error = undefined
    if (servers.status === 'fulfilled') {
      const server = servers.value.find((s) => s.name === CHROME_SERVER)
      l.server = server?.status ?? 'missing'
      if (server?.error) l.error = server.error
    }
    if (browsers.status === 'fulfilled') {
      const list: any[] = Array.isArray(browsers.value?.browsers) ? browsers.value.browsers : []
      l.browsers = list.map((b) => ({ name: String(b?.name || 'Browser'), current: !!b?.current, ...(b?.os_platform ? { os: String(b.os_platform) } : {}) }))
    } else {
      const message = (browsers.reason as Error)?.message || String(browsers.reason)
      if (NOT_CONNECTED.test(message)) l.browsers = []
      l.error ??= message
    }
    if (dialog.status === 'fulfilled' && dialog.value && typeof dialog.value === 'object') {
      const d = dialog.value
      if (typeof d.installed === 'boolean') l.installed = d.installed
      const urls = d.urls ?? {}
      l.urls = { install: httpsOnly(urls.install), reconnect: httpsOnly(urls.reconnect), permissions: httpsOnly(urls.permissions) }
    }
    if (l.browsers && !l.browsers.length) await explain(projectId, l, force)
    else l.why = undefined
    l.checkedAt = Date.now()
  })()
  l.checking = run
  emitStatus(projectId)
  try {
    await run
  } finally {
    l.checking = undefined
    emitStatus(projectId)
    schedulePoll(projectId, l)
  }
  return getChromeStatus(projectId)
}

// Check again later by itself (see POLL_*). One timer per running chat.
function schedulePoll(projectId: string, l: Live): void {
  if (live.get(projectId) !== l || !l.chrome) return
  if (l.recheck) clearTimeout(l.recheck)
  l.recheck = setTimeout(() => void checkChrome(projectId), l.browsers?.length ? POLL_CONNECTED_MS : POLL_DISCONNECTED_MS)
  l.recheck.unref?.()
}

// Why no browser answers this project's chat: the browsers on this computer,
// the extension in each, and the account it is signed in to (chromeLink.ts).
async function explain(projectId: string, l: Live, force = false): Promise<void> {
  const project = getState().projects.find((p) => p.id === projectId)
  try {
    const why = await diagnoseChromeLink(accountOf(project), accountName, force)
    if (live.get(projectId) === l) l.why = why
  } catch {
    // Keep the general hint.
  }
}

function accountName(id: string): string {
  const saved = getState().accounts?.find((a) => a.id === id)?.label
  return saved || (id === DEFAULT_ACCOUNT ? 'Account 1' : 'this account')
}

// A Chrome tool's result says something about the connection: "not connected"
// means no browser; anything else means one answered (check again if we
// thought none was there).
function noteResult(projectId: string, response: unknown, toolName = '', input?: unknown): void {
  // CEO mode's money block reads a click by ref as the words on that element (src/main/moneyGuard.ts, M4), and a page
  // reading's text per tab and the address it was read at (the fourth review's S4).
  notePageReading('chrome', resultText(response), { tool: toolName, tab: (input as { tabId?: unknown } | undefined)?.tabId, url: tracker.targetUrl(toolName, input) })
  const l = live.get(projectId)
  if (!l) return
  if (NOT_CONNECTED.test(resultText(response))) {
    const was = l.browsers?.length
    l.browsers = []
    l.error = 'The Claude in Chrome extension is not connected.'
    l.checkedAt = Date.now()
    emitStatus(projectId)
    // Find out why (and keep checking) unless a check is already doing that.
    if ((was || !l.why) && !l.checking) void checkChrome(projectId)
  } else if (!l.browsers?.length && !l.checking) {
    void checkChrome(projectId)
  }
}

// ---- Who is driving Chrome ----

function threadName(projectId: string, agentId: string): string {
  if (agentId === 'orchestrator') return 'Orchestrator'
  return getActivity(projectId).runs.find((r) => r.id === agentId)?.task || 'A worker'
}

let activityTimer: NodeJS.Timeout | null = null
function emitActivity(): void {
  if (activityTimer) return
  activityTimer = setTimeout(() => {
    activityTimer = null
    send('chrome:activity', tracker.snapshot())
  }, 150)
}

export function getChromeActivity(): ChromeActivity {
  return tracker.snapshot()
}

// The hooks for Chrome tools (PreToolUse, PostToolUse, PostToolUseFailure,
// PermissionDenied; see orchestrator.ts). They only watch; they never decide.
export function handleChromeHook(project: Project, input: any): object {
  if (!isChromeTool(input?.tool_name)) return {}
  const event: string = input.hook_event_name
  const phase = event === 'PreToolUse' ? 'pre' : event === 'PostToolUse' ? 'post' : 'fail'
  const agentId: string = input.agent_id || 'orchestrator'
  let label = describeChromeTool(input.tool_name, input.tool_input, tracker.tabUrl)
  if (phase === 'post') label = describeChromeResult(input.tool_name, input.tool_input, input.tool_response, label) ?? label
  tracker.record({
    phase,
    projectId: project.id,
    projectName: project.name,
    agentId,
    thread: threadName(project.id, agentId),
    toolName: input.tool_name,
    toolUseId: input.tool_use_id,
    input: input.tool_input,
    response: input.tool_response,
    label
  })
  emitActivity()
  if (phase === 'post') noteResult(project.id, input.tool_response, String(input.tool_name ?? ''), input.tool_input)
  return {}
}

// A tool call's line, using the addresses of tabs seen so far.
export function chromeToolLabel(toolName: string, input: unknown): string {
  return describeChromeTool(toolName, input, tracker.tabUrl)
}

// The page a call acts on (its URL, or the address of its tab), if known: burn mode lets local pages through (burnGate.ts).
export function chromeTargetUrl(toolName: string, input: unknown): string | undefined {
  return tracker.targetUrl(toolName, input)
}

// ---- Permission prompts ----

// What a Chrome permission prompt says: the action, the site it targets and
// who's asking (the orchestrator or which thread).
export function chromePermission(project: Project, toolName: string, input: unknown, agentId?: string): { label: string; site?: string; who: string } {
  const url = tracker.targetUrl(toolName, input)
  const action = describeChromeTool(toolName, input, tracker.tabUrl)
  return {
    // The website by its domain (ASK-28): "Allow Chrome on example.com: …", never the page's full address.
    label: `Allow Chrome${url ? ` on ${siteNameOf(url)}` : ''}: ${action}?`,
    site: url ? siteOf(url, 120) : undefined,
    who: `${project.name} › ${threadName(project.id, agentId || 'orchestrator')}`
  }
}

// ---- What Claude is told when Chrome is on ----

export function chromePromptNote(project: Project, role: 'orchestrator' | 'worker'): string {
  return chromeNoteText(project.name, role)
}

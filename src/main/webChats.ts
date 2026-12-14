// Web chats: plain Claude Code chats with Remote Control on, so each one is
// also at claude.ai/code and in the Claude phone app, and messages from there
// come back here (both ways, while Evani.App runs). A project's orchestrator is
// its local chat and never leaves Evani.App; a web chat sits under its project
// (and works in its folder). The old Lobby's (no project, in Evani.App's own lobby folder) are
// moved into Chats once at start (quickChatsCore.ts). chat.ts runs them next to the orchestrators;
// this file keeps the list (settings.json) and says how each one starts.

import { app, type WebContents } from 'electron'
import { pauseGate } from './pauseGateCore'
import { webSearchDenial, webSearchDisallowed } from '../shared/webSearch'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { CanUseTool, Options } from '@anthropic-ai/claude-agent-sdk'
import type { AppState, Project, WebChat } from '../shared/types'
import { MODEL } from '../shared/workers'
import { webChatChoice } from './modelCatalog'
import { claudeEnv } from './claude'
import { withCacheTtl } from './cacheTtl'
import { accountOf, prepareAccount } from './accountDirs'
import { deniedMcpSettings, sharedMcpChatOptions } from './mcpShared'
import { startingMode, transcriptExists } from './orchestrator'
import { getState, updateState } from './store'
import { FULL_ACCESS_NOTE, fullAccessOn } from '../shared/fullAccess'
import { dataGuardHook } from './dataGuard'
import { cmdStartHook } from './cmdStartGuard'
import { appKillHook } from './appKillGuard'
import { browserLaunchHook } from './browserLaunchGuard'
import { keyGuardHookAsync } from './keyFolderGate'
import { publishGuard } from './publishGate'
import { realInputGuard } from './realInputGate'
import { APP_NAME_NOTE } from '../shared/appName'
import { SLASH_TAG_NOTE } from '../shared/slashPicker'

export const NEW_TITLE = 'New web chat'

let ui: WebContents | null = null
export function setWebChatsUi(webContents: WebContents): void {
  ui = webContents
}

// The window reads the saved state again (e.g. a chat got its title from its first message).
function stateChanged(): void {
  if (ui && !ui.isDestroyed()) ui.send('state:changed')
}

// Where the old Lobby's chats worked: Evani.App's app-data folder. Kept as it is (never deleted)
// after they move into Chats; quickChatsCore.ts copies from it.
export const lobbyDir = () => path.join(app.getPath('userData'), 'lobby')

export function webChats(): WebChat[] {
  return getState().webChats ?? []
}

export function findWebChat(id: string): WebChat {
  const web = webChats().find((w) => w.id === id)
  if (!web) throw new Error('Unknown web chat')
  return web
}

// The project a web chat runs as in chat.ts: its own id and title, the
// folder and Claude account of its project (the Lobby: lobbyDir, Account 1).
export function chatProject(web: WebChat): Project {
  const parent = web.projectId ? getState().projects.find((p) => p.id === web.projectId) : undefined
  return {
    id: web.id,
    name: web.title,
    path: parent?.path ?? lobbyDir(),
    ...(parent?.accountId ? { accountId: parent.accountId } : {}),
    ...(parent?.permissionMode ? { permissionMode: parent.permissionMode } : {}),
    ...(web.sessionId ? { sessionId: web.sessionId } : {})
  }
}

// ---- The list ----

export function createWebChat(projectId: string | null): AppState {
  // Chats not about one project are Chats now (quickChats.ts): a web chat always has its project.
  if (!projectId) throw new Error('Start a chat from Chats in the side menu instead.')
  if (!getState().projects.some((p) => p.id === projectId)) throw new Error('Unknown project')
  return updateState((s) => {
    const web: WebChat = { id: `web-${randomUUID()}`, title: NEW_TITLE, projectId, createdAt: Date.now() }
    ;(s.webChats ??= []).push(web)
    s.selectedWebChatId = web.id
    if (projectId) s.selectedProjectId = projectId
  })
}

// null: back to the selected project's orchestrator.
export function selectWebChat(id: string | null): AppState {
  const web = id ? findWebChat(id) : null
  return updateState((s) => {
    s.selectedWebChatId = web?.id ?? null
    if (web?.projectId) s.selectedProjectId = web.projectId
  })
}

export function renameWebChat(id: string, title: string): AppState {
  const clean = title.replace(/\s+/g, ' ').trim().slice(0, 80)
  const state = updateState((s) => {
    const web = s.webChats?.find((w) => w.id === id)
    if (web && clean) web.title = clean
  })
  stateChanged()
  return state
}

// Off the list (chat.ts stops it first). Its conversation stays in Claude Code's history.
export function removeWebChats(ids: string[]): AppState {
  return updateState((s) => {
    s.webChats = (s.webChats ?? []).filter((w) => !ids.includes(w.id))
    if (s.selectedWebChatId && ids.includes(s.selectedWebChatId)) s.selectedWebChatId = null
  })
}

export function setWebChatSession(id: string, sessionId: string): void {
  if (findWebChat(id).sessionId === sessionId) return
  updateState((s) => {
    const web = s.webChats?.find((w) => w.id === id)
    if (web) web.sessionId = sessionId
  })
}

export function setWebChatRemote(id: string, remote: WebChat['remote']): void {
  updateState((s) => {
    const web = s.webChats?.find((w) => w.id === id)
    if (web) web.remote = remote
  })
}

// A title from the first message: its first line, cut at a word, at most ~48 characters.
export function titleFrom(text: string): string {
  const line = text.split('\n').find((l) => l.trim())?.replace(/\s+/g, ' ').trim() ?? ''
  if (line.length <= 48) return line
  const cut = line.slice(0, 48)
  return `${cut.slice(0, cut.lastIndexOf(' ') > 20 ? cut.lastIndexOf(' ') : 48)}…`
}

// ---- How a web chat starts ----

function prompt(web: WebChat, project: Project): string {
  const full = fullAccessOn(getState().settings)
  const where = web.projectId
    ? `It belongs to the Evani.App project in ${project.path}. ` + (full ? FULL_ACCESS_NOTE : 'Only create or modify files inside that folder unless the user explicitly asks for another location.')
    : `It's not about one project. Its working folder is ${project.path}. ` + (full ? FULL_ACCESS_NOTE : 'Keep any files you make there unless the user asks for another location.')
  return `# You are a web chat in Evani.App

This is a plain conversation the user can continue from Evani.App on their PC, from claude.ai/code or from the Claude phone app; their messages may come from any of them. ${where}
Answer directly and do small tasks yourself. There are no worker agents here: the project's orchestrator (in Evani.App) handles larger work.
${APP_NAME_NOTE}
${SLASH_TAG_NOTE}`
}

export function webChatOptions(web: WebChat, project: Project, canUseTool: CanUseTool): Options {
  const settings = getState().settings
  const account = accountOf(project)
  prepareAccount(account)
  fs.mkdirSync(project.path, { recursive: true }) // the Lobby's folder, the first time
  // Every start continues the same conversation (made under its own id the first time).
  let conversation: Partial<Options>
  if (web.sessionId && transcriptExists(web.sessionId, account)) conversation = { resume: web.sessionId }
  else {
    const id = web.sessionId ?? randomUUID()
    if (!web.sessionId) setWebChatSession(web.id, id)
    web.sessionId = id
    conversation = { sessionId: id }
  }
  // Opus 5.5 at the saved effort, unless either is switched off in Settings > Models (then the nearest that's on).
  const choice = webChatChoice(settings.orchestratorEffort)
  return {
    cwd: project.path,
    model: choice.model,
    ...(choice.effort ? { effort: choice.effort } : {}),
    systemPrompt: { type: 'preset', preset: 'claude_code', append: prompt(web, project) },
    // idleCompaction: false: Claude Code never compacts this long-lived conversation on its own while idle.
    // switchModelsOnFlag: false: no silent switch to another model (maybe one turned off) after a safety-check stop.
    // deniedMcpServers: MCP servers this project doesn't use don't start (mcpSharedCore.ts startsHere), as in project chats.
    settings: { availableModels: choice.model === MODEL ? ['opus'] : ['opus', choice.model], idleCompaction: false, switchModelsOnFlag: false, ...deniedMcpSettings(sharedMcpChatOptions(project).deniedMcpServers) },
    // Questions come as plain replies (Evani.App has no form for them).
    disallowedTools: ['AskUserQuestion', ...webSearchDisallowed(settings)],
    canUseTool,
    // Evani.App's private data (saved sign-ins, keys, approvals) is out of reach here too (dataGuardCore.ts).
    hooks: { PreToolUse: [{ hooks: [async () => pauseGate.preTool(web.projectId) as any] }, { matcher: 'Bash', hooks: [async (input) => cmdStartHook(input) as any] }, { matcher: 'Bash|PowerShell|Monitor', hooks: [async (input) => appKillHook(input) as any] },{ matcher: 'Bash|PowerShell|Monitor', hooks: [async (input) => browserLaunchHook(input) as any] }, { hooks: [async (input) => webSearchDenial(getState().settings, input) as any] }, { hooks: [async (input) => dataGuardHook(web.projectId ?? undefined, input, project.path) as any] }, { hooks: [async (input) => (await keyGuardHookAsync(project.id, input, project.path)) as any] }, publishGuard(web.projectId ?? null), realInputGuard(web.projectId ?? null)] },
    // Reachable from claude.ai and the phone, so with Full computer access on it still asks
    // before each step (approve here or there; the mode picker can switch it to Bypass).
    permissionMode: fullAccessOn(getState().settings) ? 'default' : startingMode(project),
    allowDangerouslySkipPermissions: true,
    includePartialMessages: true,
    env: withCacheTtl(claudeEnv(account), account), // billed per use: the 1-hour prompt cache (cacheTtl.ts)
    extraArgs: { 'no-chrome': null },
    ...(settings.claudePath.trim() ? { pathToClaudeCodeExecutable: settings.claudePath.trim() } : {}),
    ...conversation
  }
}

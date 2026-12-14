// MCP servers installed once for every project (mcpSharedCore.ts has the logic): the
// MCP part of the MCP & plugins tab, the per-project switch (userData/mcp-shared.json),
// removing a server for every project, what each project's chat is given, and the
// "used here" marks (userData/tool-usage.json). Both files are Evani.App's own data,
// out of agents' reach (dataGuardCore.ts: agents may only write their own Claude
// folders in Evani.App's data). Servers' settings and keys stay in Claude Code's config.

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { Project } from '../shared/types'
import type { SharedMcpEntry, SharedMcpView } from '../shared/mcpShared'
import { accountOf, configDirFor, defaultGlobalConfigFile, DEFAULT_ACCOUNT } from './accountDirs'
import { findProject, getState } from './store'
import { removeMcp } from './mcp'
import { lastLoadout } from './plugins'
import {
  buildLibrary,
  claudeMcpReadConfig,
  forgetServer,
  keepHere,
  mcpChatOptionsFor,
  mcpEntriesFor,
  noteUsage,
  projectFileServers,
  projectMcpServers,
  readProjectInstructions,
  readSharedFile,
  readUsage,
  remoteServerConfigOf,
  remoteServersOf,
  setOnHere,
  uninstallPlan,
  usageKeysOf,
  type CheckedServer,
  type ProjectRef,
  type UsageStore
} from './mcpSharedCore'

const sharedFile = () => path.join(app.getPath('userData'), 'mcp-shared.json')
const usageFile = () => path.join(app.getPath('userData'), 'tool-usage.json')

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.tmp`
  fs.writeFileSync(temp, JSON.stringify(value, null, 2))
  fs.renameSync(temp, file)
}

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''))
  } catch {
    return undefined
  }
}

// The account's Claude Code config with its MCP servers (Account 1: ~/.claude.json,
// or the one in CLAUDE_CONFIG_DIR; an added account keeps its own, kept in step by accountDirs.ts).
const globalJsonFor = (project: Project, account = accountOf(project)): string => {
  return account === DEFAULT_ACCOUNT ? defaultGlobalConfigFile() : path.join(configDirFor(account), '.claude.json')
}

const refs = (): ProjectRef[] => getState().projects.map((p) => ({ id: p.id, name: p.name, path: p.path }))
const libraryFor = (project: Project, account?: string) => buildLibrary(readJson(globalJsonFor(project, account)), refs(), readSharedFile(sharedFile()).here)

// ---- "Used here" ----

let usage: UsageStore | null = null
let usageTimer: NodeJS.Timeout | null = null
const allUsage = (): UsageStore => (usage ??= readUsage(usageFile()))

// chat.ts calls this with every SDK message (workers' included): MCP tools and
// plugin skills or agents it used mark them "used here". No model calls.
export function noteToolUse(projectId: string, m: unknown): void {
  const keys = usageKeysOf(m)
  if (!keys.length) return
  usage = noteUsage(allUsage(), projectId, keys, Date.now())
  usageTimer ??= setTimeout(() => {
    usageTimer = null
    try {
      writeJson(usageFile(), { version: 1, projects: usage })
    } catch {
      // Kept in memory; written with the next mark.
    }
  }, 2000)
}

export const usageFor = (projectId: string): Record<string, number> => allUsage()[projectId] ?? {}

// ---- What a chat gets ----

// Shared servers from other projects' folders that start here, the servers that don't start here
// (Claude Code's deniedMcpServers, passed at launch), and deny rules for the ones switched off here
// (orchestrator.ts adds them to every session it builds: the orchestrator, workers, helpers; webChats.ts
// too). Never throws: a problem here must not stop a chat from starting (then every server starts, as before).
function projectMcpInputs(project: Project, account?: string): Parameters<typeof projectMcpServers>[0] {
  return {
    projectId: project.id,
    library: libraryFor(project, account),
    projectFile: projectFileServers(project.path),
    file: readSharedFile(sharedFile()),
    usage: usageFor(project.id),
    instructions: readProjectInstructions(project.path)
  }
}

export function sharedMcpChatOptions(project: Project): { mcpServers: Record<string, any>; disallowedTools: string[]; deniedMcpServers: string[] } {
  try {
    return mcpChatOptionsFor(projectMcpInputs(project))
  } catch {
    return { mcpServers: {}, disallowedTools: [], deniedMcpServers: [] }
  }
}

export const sharedProjectMcp = (project: Project): ReturnType<typeof projectMcpServers> => projectMcpServers(projectMcpInputs(project))

export function claudeChimpVibeConnection(project: Project, account: string) {
  return claudeMcpReadConfig(projectMcpInputs(project, account), 'chimpvibe')
}

export { deniedMcpSettings } from './mcpSharedCore'

// ---- The tab ----

const checks = new Map<string, CheckedServer[]>() // project id -> the last `claude mcp list` there

// index.ts's mcp:list hands over each check (secrets already out), for the statuses.
export function noteMcpCheck(projectId: string, servers: CheckedServer[]): void {
  checks.set(projectId, servers)
}

// The servers this project's sessions reach by address (they can sign in through the browser, per account:
// TOOL-37, mcpSignIn.ts). Never throws: none on a problem.
export function remoteServersHere(project: Project): string[] {
  try {
    return remoteServersOf({
      projectId: project.id,
      library: libraryFor(project),
      projectFile: projectFileServers(project.path),
      file: readSharedFile(sharedFile()),
      usage: usageFor(project.id),
      instructions: readProjectInstructions(project.path)
    })
  } catch {
    return []
  }
}

export function remoteServerConfigHere(project: Project, name: string): Record<string, any> | undefined {
  try {
    return remoteServerConfigOf({ projectId: project.id, library: libraryFor(project), projectFile: projectFileServers(project.path) }, name)
  } catch {
    return undefined
  }
}

// mcpSignIn.ts adds where each remote server is signed in, per usage account (kept out of this file: it reads accounts).
type Annotate = (project: Project, entries: SharedMcpEntry[]) => { entries: SharedMcpEntry[]; accountCount?: number }
let annotate: Annotate | null = null
export function setMcpViewAnnotator(fn: Annotate | null): void {
  annotate = fn
}

export function mcpSharedView(projectId: string): SharedMcpView {
  const project = findProject(projectId)
  const base = mcpSharedViewPlain(project)
  if (!annotate) return base
  try {
    const remote = new Set(remoteServersHere(project))
    const marked = base.entries.map((e) => (remote.has(e.name) ? e : { ...e, accounts: undefined }))
    const a = annotate(project, marked.filter((e) => remote.has(e.name)))
    const byName = new Map(a.entries.map((e) => [e.name, e]))
    return { ...base, entries: marked.map((e) => byName.get(e.name) ?? e), ...(a.accountCount !== undefined ? { accountCount: a.accountCount } : {}) }
  } catch {
    return base
  }
}

function mcpSharedViewPlain(project: Project): SharedMcpView {
  const entries = mcpEntriesFor({
    project: { id: project.id, name: project.name, path: project.path },
    projects: refs(),
    library: libraryFor(project),
    projectFile: projectFileServers(project.path),
    file: readSharedFile(sharedFile()),
    usage: usageFor(project.id),
    checked: checks.get(project.id) ?? null,
    lastChat: lastLoadout(project.id)?.mcpServers ?? null,
    instructions: readProjectInstructions(project.path)
  })
  return { projectId: project.id, entries }
}

export function setMcpOnHere(projectId: string, name: string, on: boolean): SharedMcpView {
  const project = findProject(projectId)
  const view = mcpSharedView(project.id)
  const entry = view.entries.find((e) => e.name === name)
  if (!entry) throw new Error('That server is no longer here.')
  if (!entry.canSwitch) throw new Error('That one is always on.')
  writeJson(sharedFile(), setOnHere(readSharedFile(sharedFile()), name, project.id, on))
  return mcpSharedView(project.id)
}

// Remove a server: from every project (Claude Code's user config, or each folder that
// holds a shared one), or from this project only when it's kept with this project.
export async function uninstallMcp(projectId: string, name: string): Promise<SharedMcpView> {
  const project = findProject(projectId)
  const plan = uninstallPlan({ name, projectId: project.id, library: libraryFor(project), projectFile: projectFileServers(project.path), projects: refs() })
  if (!plan.length) throw new Error('Evani.App can’t remove that one.')
  for (const step of plan) await removeMcp(step.cwd, name, step.scope)
  const remaining = mcpSharedView(project.id).entries.some((e) => e.name === name)
  if (!remaining) writeJson(sharedFile(), forgetServer(readSharedFile(sharedFile()), name))
  checks.delete(project.id)
  return mcpSharedView(project.id)
}

// mcp_add (mcpAdd.ts): whether a server of this name is already here (added in this folder, or one that
// would load here anyway), and the mark that keeps a newly added one with this project only.
export function mcpNameHere(projectId: string, name: string): 'here' | 'everywhere' | null {
  const project = findProject(projectId)
  const local = libraryFor(project).find((i) => i.origin === 'local' && i.name === name && i.homes.includes(project.id))
  if (local) return 'here'
  return mcpSharedView(project.id).entries.some((e) => e.name === name) ? 'everywhere' : null
}

export function markMcpHere(projectId: string, name: string): void {
  writeJson(sharedFile(), keepHere(readSharedFile(sharedFile()), name, findProject(projectId).id))
  checks.delete(projectId)
}

export function registerMcpSharedIpc(handle: (channel: string, fn: (...args: any[]) => unknown) => void): void {
  handle('mcpShared:view', (projectId: string) => mcpSharedView(projectId))
  handle('mcpShared:setOn', (projectId: string, name: string, on: boolean) => setMcpOnHere(projectId, String(name ?? ''), on === true))
  handle('mcpShared:uninstall', (projectId: string, name: string) => uninstallMcp(projectId, String(name ?? '')))
}

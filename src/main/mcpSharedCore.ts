// MCP servers installed once for all of Evani.App (see src/shared/mcpShared.ts): which
// servers each project sees, the per-project switch, what a project's chat is given,
// what removing one does, and the "used here" marks from tool calls. No Electron
// here, so tests run it in Node (tests/mcpShared.test.mjs); mcpShared.ts wires it up.
//
// Claude Code's own config stays the only place a server's settings (and keys) live.
// Evani.App reads it when a chat starts and:
//   - passes a server added in another project's folder (Claude Code's "local" scope)
//     to this project's chat (the SDK's mcpServers option), so it's shared;
//   - keeps a server from starting in a project where it's off (switched off, or one that
//     runs a program and the project doesn't use: startsHere) with Claude Code's own
//     deniedMcpServers setting, passed at launch; a server switched off there also gets a
//     deny rule (disallowedTools "mcp__<name>": none of its tools can be used there).
// A local server whose settings hold a key, or point at files in its own project,
// isn't passed anywhere else: it stays "Only for this project".

import fs from 'node:fs'
import path from 'node:path'
import { ADDED_FOR_HERE, BUILT_IN_MCP, mcpToolName, RECENT_USE_DAYS, START_NAMED, START_UNUSED, START_USED, type McpOrigin, type McpSharedFile, type SharedMcpEntry } from '../shared/mcpShared'
import { redactMcpText } from './mcpFixCore'
import { isAssistant } from '../shared/assistant'

export interface ProjectRef {
  id: string
  name: string
  path: string
}

export interface McpLibraryItem {
  name: string
  origin: 'user' | 'local'
  config: Record<string, any> // Claude Code's settings for it (main process only)
  homes: string[] // the projects whose folder holds it (local servers)
  shared: boolean // every project can use it
  onlyReason?: string
}

export interface CheckedServer {
  name: string
  target: string
  status: string
  scope?: string
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''))
  } catch {
    return undefined
  }
}

const pathKey = (p: string): string => {
  const r = path.resolve(p).replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? r.toLowerCase() : r
}

// One spelling for comparing two servers' settings (key order ignored).
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  if (isObj(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`
  return JSON.stringify(v ?? null)
}

const SECRET_NAME = /key|token|secret|passw|pwd|auth|credential|signature|session|bearer|cookie/i

// Why a server's settings tie it to its own project (undefined: it can be shared).
// A key or password anywhere in it (environment, headers, address, arguments), or a
// path inside that project's folder (or a relative one, which means that folder).
export function projectSpecificReason(config: unknown, folder: string): string | undefined {
  if (!isObj(config)) return 'Its settings couldn’t be read'
  const env = isObj(config.env) ? config.env : {}
  const headers = isObj(config.headers) ? config.headers : {}
  const args = Array.isArray(config.args) ? config.args.map(String) : []
  const hides = (t: string) => !!t && redactMcpText(t) !== t
  const secret =
    Object.entries(env).some(([k, v]) => String(v ?? '') !== '' && (SECRET_NAME.test(k) || hides(String(v)))) ||
    Object.entries(headers).some(([k, v]) => String(v ?? '') !== '' && (SECRET_NAME.test(k) || /^(authorization|x-[\w-]*(key|token))$/i.test(k) || hides(String(v)))) ||
    hides(String(config.url ?? '')) ||
    hides(args.join(' ')) ||
    isObj(config.oauth)
  if (secret) return 'Its settings hold a key or sign-in, so it stays with this project'
  const root = pathKey(folder)
  const strings = [String(config.command ?? ''), String(config.cwd ?? ''), String(config.url ?? ''), ...args, ...Object.values(env).map(String)]
  const local = strings.some((s) => {
    const t = s.trim()
    if (!t) return false
    if (/^\.{1,2}([\\/]|$)/.test(t)) return true // ./server.js: relative to the project
    const lower = (process.platform === 'win32' ? t.toLowerCase() : t).replace(/\//g, path.sep)
    return lower.includes(root + path.sep) || lower === root || lower.endsWith(root)
  })
  if (local) return 'It points at files in this project, so it stays with this project'
  return undefined
}

// Claude Code's "local" servers, per folder: { folderKey: { name: config } }.
function localServers(global: any): Map<string, Record<string, any>> {
  const out = new Map<string, Record<string, any>>()
  if (!isObj(global?.projects)) return out
  for (const [folder, p] of Object.entries<any>(global.projects)) {
    if (isObj(p?.mcpServers) && Object.keys(p.mcpServers).length) {
      const key = pathKey(folder)
      out.set(key, { ...(out.get(key) ?? {}), ...p.mcpServers })
    }
  }
  return out
}

// Every MCP server installed for Evani.App: Claude Code's user servers, and the local
// servers of every Evani.App project (shared, or kept with their project and why).
// This is also the migration: a server added in one project's folder becomes shared,
// on in every project, without anything being moved or copied.
// `here`: servers added for one project only (McpSharedFile.here): kept with that project, never shared.
export function buildLibrary(global: any, projects: ProjectRef[], here: Record<string, string[]> = {}): McpLibraryItem[] {
  const items: McpLibraryItem[] = []
  const user = isObj(global?.mcpServers) ? global.mcpServers : {}
  for (const [name, config] of Object.entries<any>(user)) if (isObj(config)) items.push({ name, origin: 'user', config, homes: [], shared: true })
  const locals = localServers(global)
  const byName = new Map<string, { project: ProjectRef; config: Record<string, any>; reason?: string }[]>()
  for (const project of projects) {
    const servers = locals.get(pathKey(project.path))
    if (!servers) continue
    for (const [name, config] of Object.entries<any>(servers)) {
      if (!isObj(config)) continue
      const list = byName.get(name) ?? []
      list.push({ project, config, reason: projectSpecificReason(config, project.path) ?? ((here[name] ?? []).includes(project.id) ? ADDED_FOR_HERE : undefined) })
      byName.set(name, list)
    }
  }
  for (const [name, list] of byName) {
    const sameEverywhere = list.every((c) => stable(c.config) === stable(list[0].config))
    const shareable = !(name in user) && sameEverywhere && list.every((c) => !c.reason)
    if (shareable) {
      items.push({ name, origin: 'local', config: list[0].config, homes: list.map((c) => c.project.id), shared: true })
      continue
    }
    for (const c of list) {
      const onlyReason =
        c.reason ?? (name in user ? 'It replaces the shared server of the same name in this project' : 'Another project has a different server with this name, so each keeps its own')
      items.push({ name, origin: 'local', config: c.config, homes: [c.project.id], shared: false, onlyReason })
    }
  }
  return items
}

// The servers in a project's own .mcp.json (Claude Code's "project" scope).
export function projectFileServers(folder: string): Record<string, Record<string, any>> {
  const v = readJson(path.join(folder, '.mcp.json'))
  const servers = isObj(v?.mcpServers) ? v.mcpServers : {}
  return Object.fromEntries(Object.entries<any>(servers).filter(([, c]) => isObj(c)))
}

// ---- Evani.App's record: which projects switched a server off ----

function idLists(v: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  if (isObj(v)) for (const [k, ids] of Object.entries(v)) if (Array.isArray(ids)) out[k] = [...new Set(ids.filter((x): x is string => typeof x === 'string'))]
  return out
}

export function readSharedFile(file: string): McpSharedFile {
  const v = readJson(file)
  const on = idLists(v?.on)
  const here = idLists(v?.here)
  return { version: 1, off: idLists(v?.off), ...(Object.keys(on).length ? { on } : {}), ...(Object.keys(here).length ? { here } : {}) }
}

// A server added for this project only (mcp_add): marked so it's never shared with other projects.
export function keepHere(file: McpSharedFile, name: string, projectId: string): McpSharedFile {
  return { ...file, here: withId(file.here ?? {}, name, projectId, true) }
}

export const isOffIn = (file: McpSharedFile, name: string, projectId: string): boolean => (file.off[name] ?? []).includes(projectId)
export const isOnIn = (file: McpSharedFile, name: string, projectId: string): boolean => (file.on?.[name] ?? []).includes(projectId)

function withId(lists: Record<string, string[]>, name: string, projectId: string, keep: boolean): Record<string, string[]> {
  const ids = new Set(lists[name] ?? [])
  if (keep) ids.add(projectId)
  else ids.delete(projectId)
  const out = { ...lists }
  if (ids.size) out[name] = [...ids]
  else delete out[name]
  return out
}

// Switch a server on or off in one project (both are remembered: a project's own choice beats the
// default, startsHere); the other projects keep theirs.
export function setOnHere(file: McpSharedFile, name: string, projectId: string, on: boolean): McpSharedFile {
  if (BUILT_IN_MCP.includes(name)) throw new Error('Built into Evani.App; always on.')
  const off = withId(file.off, name, projectId, !on)
  const onList = withId(file.on ?? {}, name, projectId, on)
  const { on: _old, ...rest } = file
  return { ...rest, off, ...(Object.keys(onList).length ? { on: onList } : {}) }
}

// After a server is removed for every project: forget its switches.
export function forgetServer(file: McpSharedFile, name: string): McpSharedFile {
  const off = { ...file.off }
  delete off[name]
  const on = { ...(file.on ?? {}) }
  delete on[name]
  const here = { ...(file.here ?? {}) }
  delete here[name]
  const { on: _old, here: _oldHere, ...rest } = file
  return { ...rest, off, ...(Object.keys(on).length ? { on } : {}), ...(Object.keys(here).length ? { here } : {}) }
}

// ---- Which servers a project's sessions start ----

// A server that runs a program on this PC (Claude Code's stdio type), not one it only connects to.
export const runsProgram = (config: unknown): boolean => isObj(config) && !config.url && (typeof config.type !== 'string' || config.type === 'stdio')

// The project's own instructions name the server (as a whole word, or in a tool name mcp__<name>__).
export function namedIn(text: string, name: string): boolean {
  if (!text || !name) return false
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[^a-z0-9_-])${esc(name)}($|[^a-z0-9_-])`, 'i').test(text) || text.includes(`mcp__${mcpToolName(name)}__`)
}

const INSTRUCTION_FILES = ['CLAUDE.md', 'AGENTS.md', 'CLAUDE.local.md', path.join('.claude', 'CLAUDE.md')]
const INSTRUCTION_CAP = 256 * 1024

// The project's own instructions for its agents, and the names in its top folder (a `blender` folder),
// for namedIn (missing files are empty).
export function readProjectInstructions(folder: string): string {
  const parts: string[] = []
  try {
    parts.push(fs.readdirSync(folder).slice(0, 500).join('\n'))
  } catch {
    // No folder yet.
  }
  for (const f of INSTRUCTION_FILES) {
    try {
      const fd = fs.openSync(path.join(folder, f), 'r')
      try {
        const buf = Buffer.alloc(INSTRUCTION_CAP)
        const n = fs.readSync(fd, buf, 0, INSTRUCTION_CAP, 0)
        parts.push(buf.subarray(0, n).toString('utf8'))
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      // Not there: nothing to read.
    }
  }
  return parts.join('\n')
}

export type StartWhy = 'built-in' | 'switched-on' | 'switched-off' | 'own' | 'remote' | 'used' | 'named' | 'unused'

export interface StartInputs {
  projectId: string
  file: McpSharedFile
  usage?: Record<string, number> // this project's "used here" marks (mcp:<tool name>)
  instructions?: string // readProjectInstructions of its folder
  now?: number
}

// Whether a server starts in this project's sessions (and its tools can be used there), and why.
// `own`: the project's .mcp.json or a server added in its own folder.
export function startsHere(name: string, config: unknown, own: boolean, o: StartInputs): { on: boolean; why: StartWhy } {
  if (BUILT_IN_MCP.includes(name)) return { on: true, why: 'built-in' }
  if (isOffIn(o.file, name, o.projectId)) return { on: false, why: 'switched-off' }
  if (isOnIn(o.file, name, o.projectId)) return { on: true, why: 'switched-on' }
  if (own) return { on: true, why: 'own' }
  if (!runsProgram(config)) return { on: true, why: 'remote' }
  const used = o.usage?.[`mcp:${mcpToolName(name)}`]
  if (typeof used === 'number' && (o.now ?? Date.now()) - used <= RECENT_USE_DAYS * 86_400_000) return { on: true, why: 'used' }
  if (namedIn(o.instructions ?? '', name)) return { on: true, why: 'named' }
  return { on: false, why: 'unused' }
}

const START_NOTES: Partial<Record<StartWhy, string>> = { used: START_USED, named: START_NAMED, unused: START_UNUSED }

// The servers a session in this project would load, by name, in Claude Code's order (this folder's local
// servers, its .mcp.json, user servers, then shared ones from other projects' folders); a name loads once.
function serversOf(projectId: string, library: McpLibraryItem[], projectFile: Record<string, unknown>): { name: string; config: unknown; own: boolean; passed: boolean; manifest: boolean }[] {
  const out = new Map<string, { name: string; config: unknown; own: boolean; passed: boolean; manifest: boolean }>()
  const add = (name: string, config: unknown, own: boolean, passed = false, manifest = false) => {
    if (!out.has(name)) out.set(name, { name, config, own, passed, manifest })
  }
  for (const i of library) if (i.origin === 'local' && i.homes.includes(projectId)) add(i.name, i.config, true)
  for (const [name, config] of Object.entries(projectFile)) add(name, config, true, false, true)
  for (const i of library) if (i.origin === 'user') add(i.name, i.config, false)
  for (const i of library) if (i.origin === 'local' && i.shared && !i.homes.includes(projectId)) add(i.name, i.config, false, true)
  return [...out.values()]
}

// The servers a session in this project starts that it reaches by address (not a program on this PC): the
// ones that can sign in through the browser, per usage account (TOOL-37, mcpSignInCore.ts). Built-ins aside.
export function remoteServersOf(o: { projectId: string; library: McpLibraryItem[]; projectFile: Record<string, unknown>; file: McpSharedFile; usage?: Record<string, number>; instructions?: string; now?: number }): string[] {
  return serversOf(o.projectId, o.library, o.projectFile)
    .filter((s) => !BUILT_IN_MCP.includes(s.name) && !runsProgram(s.config) && startsHere(s.name, s.config, s.own, o).on)
    .map((s) => s.name)
}

// One of those servers' settings exactly as this project's sessions load it (type, address, headers): the sign-in
// session is given only this one (TOOL-37), and Claude Code keys a stored sign-in by name, type, address and headers,
// so it is the same sign-in every session here uses. Undefined: not a server reached by address here.
export function remoteServerConfigOf(o: { projectId: string; library: McpLibraryItem[]; projectFile: Record<string, unknown> }, name: string): Record<string, any> | undefined {
  const s = serversOf(o.projectId, o.library, o.projectFile).find((x) => x.name === name)
  if (!s || BUILT_IN_MCP.includes(name) || !isObj(s.config) || runsProgram(s.config)) return undefined
  return { ...s.config }
}

export function claudeMcpReadConfig(o: ProjectMcpInputs, name: string) {
  const server = serversOf(o.projectId, o.library, o.projectFile).find(s => s.name === name)
  if (!server || !isObj(server.config) || !startsHere(name, server.config, server.own, o).on) return undefined
  const source = server.passed ? 'dynamic' : server.manifest ? 'project' : server.own ? 'local' : 'user'
  return { source, config: sdkConfig(server.config) }
}

// ---- What a project's chat gets ----

// The SDK's form of a server's settings (Claude Code's stored form is the same shape).
function sdkConfig(config: Record<string, any>): Record<string, any> {
  const type = typeof config.type === 'string' ? config.type : config.url ? 'http' : 'stdio'
  if (type === 'stdio') return { type: 'stdio', command: String(config.command ?? ''), ...(Array.isArray(config.args) ? { args: config.args.map(String) } : {}), ...(isObj(config.env) ? { env: config.env } : {}) }
  return { type, url: String(config.url ?? ''), ...(isObj(config.headers) ? { headers: config.headers } : {}) }
}

// What a session in this project is given (orchestrator.ts orchestratorOptions: the orchestrator, every
// worker and helper built from it, on the helper host too; webChats.ts):
//   mcpServers       shared servers from other projects' folders that start here (Claude Code already
//                    loads its user servers, this folder's local ones and its .mcp.json);
//   deniedMcpServers the servers Claude Code would load that don't start here (its settings'
//                    deniedMcpServers, passed at launch: the server's program never runs, and
//                    ~/.claude.json is never edited);
//   disallowedTools  deny rules for the ones switched off here (also claude.ai connectors, which
//                    aren't in the library).
type ProjectMcpInputs = {
  projectId: string
  library: McpLibraryItem[]
  projectFile: Record<string, unknown>
  file: McpSharedFile
  usage?: Record<string, number>
  instructions?: string
  now?: number
}

export function mcpChatOptionsFor(o: ProjectMcpInputs): { mcpServers: Record<string, Record<string, any>>; disallowedTools: string[]; deniedMcpServers: string[] } {
  const mcpServers: Record<string, Record<string, any>> = {}
  const deniedMcpServers: string[] = []
  for (const s of serversOf(o.projectId, o.library, o.projectFile)) {
    if (BUILT_IN_MCP.includes(s.name)) continue
    if (!startsHere(s.name, s.config, s.own, o).on) deniedMcpServers.push(s.name)
    else if (s.passed && isObj(s.config)) mcpServers[s.name] = sdkConfig(s.config)
  }
  const disallowedTools = Object.keys(o.file.off)
    .filter((name) => isOffIn(o.file, name, o.projectId) && !BUILT_IN_MCP.includes(name))
    .map((name) => `mcp__${mcpToolName(name)}`)
  return { mcpServers, disallowedTools, deniedMcpServers }
}

/** Use the same project selection for runtimes that do not load Claude's config themselves. */
export function projectMcpServers(o: ProjectMcpInputs): { enabled: Record<string, Record<string, any>>; disabled: string[]; explicitlyOn?: string[] } {
  const enabled: Record<string, Record<string, any>> = Object.create(null)
  const disabled = new Set(Object.keys(o.file.off).filter((name) => isOffIn(o.file, name, o.projectId)))
  for (const { name, config, own, manifest } of serversOf(o.projectId, o.library, o.projectFile)) {
    if (BUILT_IN_MCP.includes(name)) continue
    // A checked-in manifest can change independently of the user's installed servers.
    // Run its connector on another runtime only when the owner enabled it for this project.
    if (!startsHere(name, config, own, o).on || (manifest && !isOnIn(o.file, name, o.projectId))) disabled.add(name)
    else if (isObj(config)) enabled[name] = sdkConfig(config)
  }
  return { enabled, disabled: [...disabled].filter((name) => !BUILT_IN_MCP.includes(name)), explicitlyOn: Object.keys(enabled).filter((name) => isOnIn(o.file, name, o.projectId)) }
}

// Claude Code's settings form of the servers that don't start: the SDK's `settings` option (its --settings
// flag), which Claude Code merges with its own settings files; nothing is written to disk.
export const deniedMcpSettings = (names: readonly string[]): { deniedMcpServers?: { serverName: string }[] } =>
  names.length ? { deniedMcpServers: names.map((serverName) => ({ serverName })) } : {}

// ---- The tab's list ----

const LAST_CHAT_STATUS: Record<string, string> = {
  connected: '✓ Connected',
  failed: '✗ Failed to connect',
  'needs-auth': '⚠ Needs sign-in',
  pending: '… Still connecting',
  disabled: 'Turned off in Claude Code'
}

function targetOf(config: Record<string, any> | undefined): string {
  if (!config) return ''
  const t = config.url ? String(config.url) : [config.command, ...(Array.isArray(config.args) ? config.args : [])].filter(Boolean).map(String).join(' ')
  return redactMcpText(t)
}

export function mcpEntriesFor(o: {
  project: ProjectRef
  projects: ProjectRef[]
  library: McpLibraryItem[]
  projectFile: Record<string, Record<string, any>>
  file: McpSharedFile
  usage: Record<string, number>
  checked: CheckedServer[] | null // `claude mcp list` in this folder, when it ran
  lastChat: { name: string; status?: string }[] | null // the last chat's init message
  instructions?: string // the project's own instructions (readProjectInstructions), for startsHere
  now?: number
}): SharedMcpEntry[] {
  const id = o.project.id
  const start = { projectId: id, file: o.file, usage: o.usage, instructions: o.instructions, now: o.now }
  const nameOf = (pid: string) => o.projects.find((p) => p.id === pid)?.name ?? 'another project'
  const out: SharedMcpEntry[] = []
  const seen = new Set<string>()
  const status = (name: string): Pick<SharedMcpEntry, 'status' | 'statusFrom'> => {
    const c = o.checked?.find((s) => s.name === name)
    if (c?.status) return { status: redactMcpText(c.status), statusFrom: 'check' }
    const l = o.lastChat?.find((s) => s.name === name)
    if (l?.status) return { status: LAST_CHAT_STATUS[l.status] ?? l.status, statusFrom: 'last-chat' }
    return {}
  }
  const add = (e: Omit<SharedMcpEntry, 'usedAt' | 'onHere' | 'status' | 'statusFrom'> & { onHere?: boolean }, server?: { config: unknown; own: boolean }) => {
    if (seen.has(e.name)) return
    seen.add(e.name)
    const s = server ? startsHere(e.name, server.config, server.own, start) : { on: !isOffIn(o.file, e.name, id), why: undefined }
    const startNote = s.why ? START_NOTES[s.why] : undefined
    out.push({ ...e, onHere: e.onHere ?? s.on, ...(startNote ? { startNote } : {}), usedAt: o.usage[`mcp:${mcpToolName(e.name)}`] ?? null, ...status(e.name) })
  }
  // In Claude Code's order: this folder's local servers, its .mcp.json, then user ones.
  for (const i of o.library.filter((i) => i.origin === 'local' && i.homes.includes(id))) {
    const own = { config: i.config, own: true }
    if (i.shared)
      add({ name: i.name, origin: 'local', source: 'Added in this project; shared with every project', target: targetOf(i.config), canSwitch: true, onlyHere: false, uninstall: 'all' }, own)
    else add({ name: i.name, origin: 'local', source: 'Added in this project', target: targetOf(i.config), canSwitch: true, onlyHere: true, onlyReason: i.onlyReason, uninstall: 'here' }, own)
  }
  for (const [name, config] of Object.entries(o.projectFile))
    add({ name, origin: 'project', source: 'In this project’s .mcp.json', target: targetOf(config), canSwitch: true, onlyHere: true, onlyReason: 'It’s in this project’s .mcp.json, which travels with its files', uninstall: 'here' }, { config, own: true })
  for (const i of o.library.filter((i) => i.origin === 'user'))
    add({ name: i.name, origin: 'user', source: 'Installed for every project', target: targetOf(i.config), canSwitch: true, onlyHere: false, uninstall: 'all' }, { config: i.config, own: false })
  for (const i of o.library.filter((i) => i.origin === 'local' && i.shared && !i.homes.includes(id)))
    add({ name: i.name, origin: 'local', source: `Added in ${nameOf(i.homes[0])}; shared with every project`, target: targetOf(i.config), canSwitch: true, onlyHere: false, uninstall: 'all' }, { config: i.config, own: false })
  // claude.ai connectors: from the check (scope "claude.ai") or the last chat's list.
  const connectors = new Set<string>([
    ...(o.checked ?? []).filter((s) => s.scope === 'claude.ai' || s.name.startsWith('claude.ai ')).map((s) => s.name),
    ...(o.lastChat ?? []).map((s) => s.name).filter((n) => n.startsWith('claude.ai '))
  ])
  for (const name of connectors)
    add({ name, origin: 'claude.ai', source: 'A claude.ai connector, on your whole Claude account', target: redactMcpText(o.checked?.find((s) => s.name === name)?.target ?? ''), canSwitch: true, onlyHere: false, uninstallNote: 'Connected and removed in your claude.ai settings.' })
  const builtIns = BUILT_IN_MCP.filter(n => n === 'tess' ? isAssistant(id) : n !== 'desktop' || o.lastChat?.some(s => s.name === n))
  for (const name of builtIns)
    add({ name, origin: 'built-in', source: 'Built into Evani.App', target: '', canSwitch: false, onlyHere: false, onHere: true, uninstallNote: 'Part of Evani.App; always on.' })
  return out
}

// What removing a server runs: `claude mcp remove <name> --scope <scope>` in each folder.
// A shared local server is removed from every project folder that holds it.
export function uninstallPlan(o: { name: string; projectId: string; library: McpLibraryItem[]; projectFile: Record<string, unknown>; projects: ProjectRef[] }): { scope: 'user' | 'local' | 'project'; cwd: string }[] {
  const here = o.projects.find((p) => p.id === o.projectId)
  if (!here) return []
  const local = o.library.find((i) => i.origin === 'local' && i.name === o.name && i.homes.includes(o.projectId))
  if (local && !local.shared) return [{ scope: 'local', cwd: here.path }]
  if (o.name in o.projectFile) return [{ scope: 'project', cwd: here.path }]
  if (local?.shared || o.library.some((i) => i.origin === 'local' && i.shared && i.name === o.name)) {
    const item = local ?? o.library.find((i) => i.origin === 'local' && i.shared && i.name === o.name)!
    return item.homes.map((h) => o.projects.find((p) => p.id === h)).filter((p): p is ProjectRef => !!p).map((p) => ({ scope: 'local' as const, cwd: p.path }))
  }
  if (o.library.some((i) => i.origin === 'user' && i.name === o.name)) return [{ scope: 'user', cwd: here.path }]
  return []
}

// ---- "Used here": from the tool calls a project's chat and workers make ----

export type UsageStore = Record<string, Record<string, number>> // project id -> key -> last used

// The marks one SDK message carries: mcp:<server> for an MCP tool, plugin:<name> for a
// plugin's skill or agent. Worker messages count too (they're this project's work).
export function usageKeysOf(m: any): string[] {
  if (!m || m.type !== 'assistant' || !Array.isArray(m.message?.content)) return []
  const keys = new Set<string>()
  for (const b of m.message.content) {
    if (!b || b.type !== 'tool_use' || typeof b.name !== 'string') continue
    const mcp = /^mcp__(.+?)__/.exec(b.name)
    if (mcp) keys.add(`mcp:${mcp[1]}`)
    const skill = b.name === 'Skill' ? b.input?.skill ?? b.input?.command : null
    const agent = b.name === 'Agent' || b.name === 'Task' ? b.input?.subagent_type : null
    for (const v of [skill, agent]) if (typeof v === 'string' && v.includes(':')) keys.add(`plugin:${v.split(':')[0].replace(/^\//, '')}`)
  }
  return [...keys]
}

const MAX_KEYS = 300

export function noteUsage(store: UsageStore, projectId: string, keys: string[], now: number): UsageStore {
  if (!keys.length) return store
  const mine = { ...(store[projectId] ?? {}) }
  for (const k of keys) mine[k] = now
  const trimmed = Object.entries(mine)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_KEYS)
  return { ...store, [projectId]: Object.fromEntries(trimmed) }
}

// When this project last used a plugin: its skills or agents, or its own MCP servers
// (Claude Code names them plugin_<plugin>_<server>).
export function pluginUsedAt(usage: Record<string, number>, pluginName: string): number | null {
  let best = usage[`plugin:${pluginName}`] ?? 0
  const prefix = `mcp:plugin_${mcpToolName(pluginName)}_`
  for (const [k, t] of Object.entries(usage)) if (k.startsWith(prefix) && t > best) best = t
  return best || null
}

export function readUsage(file: string): UsageStore {
  const v = readJson(file)
  const out: UsageStore = {}
  if (isObj(v?.projects))
    for (const [pid, keys] of Object.entries<any>(v.projects))
      if (isObj(keys)) out[pid] = Object.fromEntries(Object.entries(keys).filter(([, t]) => typeof t === 'number' && Number.isFinite(t))) as Record<string, number>
  return out
}

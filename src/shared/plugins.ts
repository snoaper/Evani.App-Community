// Claude Code plugins in Evani.App (docs/claude-plugins-and-artifacts.md): what the
// MCP & plugins tab shows, and the plain words it uses. Pure data and helpers; the
// window, the main process and the tests load it directly.
//
// Plugins are installed once for all of Evani.App and every project can use them; each
// project can switch one off for itself (src/shared/mcpShared.ts has the same for MCP
// servers). Three kinds of plugin show up:
//   - turned on in Claude Code (its settings' enabledPlugins): Evani.App's chats already
//     load these, because they read Claude Code's settings. Switched off in one project
//     by telling that project's chat enabledPlugins: false for it.
//   - on this computer but not installed: in a marketplace Claude Code has added, or a
//     folder you added. "Install for every project" passes the folder to every project's
//     chat (the SDK's `plugins` option) and pins it: if its files change, it stops
//     loading until you look again.
//   - synced from claude.ai into Claude Code's plugins folder (shown when found).

export type PluginOrigin = 'claude-code' | 'marketplace' | 'synced' | 'folder'

// What a plugin contains, by kind (names only).
export interface PluginInventory {
  skills: string[]
  commands: string[]
  agents: string[]
  hooks: string[] // hook events, e.g. PreToolUse
  mcpServers: string[]
  lspServers: string[]
  bin: string[] // programs it puts on the command path
  outputStyles: string[]
  monitors: boolean
  settings: boolean // a settings.json that can change Claude's defaults
  skillCommands: string[] // skills that run a command when they're used (!`…` lines)
}

// Where Evani.App turns it on: nowhere, this project only (plus others listed), or every project.
export type PluginScope = 'off' | 'project' | 'all'

export interface PluginPin {
  hash: string // of the folder's files when you turned it on
  gitCommit?: string // the commit of the folder's git checkout then, when it has one
  files: number
}

// A plugin you installed in Evani.App (userData/plugins.json). allProjects: every project
// can use it (since the shared list, always, unless it's kept with its project);
// otherwise only the projects listed ("Only for this project").
export interface ApprovedPlugin {
  key: string
  name: string
  path: string
  pin: PluginPin
  approvedAt: number
  allProjects: boolean
  projects: string[]
}

export interface PluginsFile {
  version: 1
  approved: ApprovedPlugin[]
  folders: string[] // plugin folders you added
  off?: Record<string, string[]> // plugin key -> the projects it's switched off in
  sharedAt?: number // when the per-project approvals became the shared list (the migration)
}

// What a chat in the project actually loaded, from the SDK's init message.
export interface SessionLoadout {
  at: number
  plugins: { name: string; path: string; version?: string }[]
  errors: { plugin: string; type: string; message: string; path?: string }[]
  skills: string[]
  agents: string[]
  slashCommands: number
  outputStyle?: string
  passed: string[] // the folders Evani.App passed to that chat
  mcpServers?: { name: string; status?: string }[] // the MCP servers it listed, and whether they connected
}

export type PluginStatusState = 'loaded' | 'error' | 'not-loaded' | 'changed' | 'missing' | 'waiting' | 'none'

export interface PluginStatus {
  state: PluginStatusState
  text: string
  skills?: number
}

export interface PluginEntry {
  key: string // name@marketplace, synced:<name>, or folder:<path>
  name: string
  description?: string
  version?: string
  author?: string
  license?: string
  homepage?: string
  path: string
  origin: PluginOrigin
  source: string // plain words: where it comes from
  inventory: PluginInventory
  runsPrograms: boolean
  riskReasons: string[]
  contextNames: number // names and descriptions it adds to every message
  claudeCodeOn: boolean // turned on in Claude Code: Evani.App's chats already load it
  canEnable: boolean // Evani.App can turn it on (a self-contained folder)
  cannotEnableReason?: string
  problem?: string // its manifest couldn't be read
  scope: PluginScope // installed in Evani.App: for this project only, every project, or not ('off')
  installed: boolean // installed (in Evani.App or Claude Code) and available to this project
  onHere: boolean // on in this project
  canSwitch: boolean // the per-project switch works for it
  onlyHere: boolean // "Only for this project"
  onlyReason?: string
  usedAt: number | null // when this project last used its skills, agents or MCP servers
  canUninstall: boolean // Evani.App can remove it (for every project)
  uninstallNote?: string // else where it's removed
  changed: boolean // its files changed since you turned it on
  gitCommit?: string
  status: PluginStatus
}

export interface PluginsView {
  projectId: string
  entries: PluginEntry[]
  loadout: SessionLoadout | null
}

export const EMPTY_INVENTORY: PluginInventory = {
  skills: [],
  commands: [],
  agents: [],
  hooks: [],
  mcpServers: [],
  lspServers: [],
  bin: [],
  outputStyles: [],
  monitors: false,
  settings: false,
  skillCommands: []
}

const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`

// The inventory as a short list of plain phrases ("3 skills", "2 hooks (run programs)").
export function inventoryLines(inv: PluginInventory): { text: string; risky: boolean }[] {
  const out: { text: string; risky: boolean }[] = []
  if (inv.skills.length) out.push({ text: plural(inv.skills.length, 'skill'), risky: false })
  if (inv.commands.length) out.push({ text: plural(inv.commands.length, 'command'), risky: false })
  if (inv.agents.length) out.push({ text: plural(inv.agents.length, 'agent'), risky: false })
  if (inv.outputStyles.length) out.push({ text: plural(inv.outputStyles.length, 'reply style'), risky: false })
  if (inv.hooks.length) out.push({ text: `hooks on ${inv.hooks.join(', ')}`, risky: true })
  if (inv.mcpServers.length) out.push({ text: plural(inv.mcpServers.length, 'MCP server'), risky: true })
  if (inv.lspServers.length) out.push({ text: plural(inv.lspServers.length, 'code-language server'), risky: true })
  if (inv.bin.length) out.push({ text: plural(inv.bin.length, 'program') + ' for the command line', risky: true })
  if (inv.monitors) out.push({ text: 'background monitors', risky: true })
  if (inv.skillCommands.length) out.push({ text: plural(inv.skillCommands.length, 'skill') + ' that run a command', risky: true })
  if (inv.settings) out.push({ text: 'default settings for Claude', risky: false })
  return out
}

// Why a plugin "runs programs on your computer", in plain words (empty: it doesn't).
export function riskReasonsOf(inv: PluginInventory): string[] {
  const r: string[] = []
  if (inv.hooks.length) r.push('its hooks run programs whenever the agent uses a tool or a chat starts or stops')
  if (inv.mcpServers.length) r.push(`it starts ${plural(inv.mcpServers.length, 'MCP server')} (${inv.mcpServers.join(', ')})`)
  if (inv.lspServers.length) r.push('it starts code-language servers')
  if (inv.bin.length) r.push(`it adds programs the agent can run (${inv.bin.slice(0, 4).join(', ')}${inv.bin.length > 4 ? '…' : ''})`)
  if (inv.monitors) r.push('it runs background monitors')
  if (inv.skillCommands.length) r.push(`some skills run a command when used (${inv.skillCommands.slice(0, 3).join(', ')})`)
  return r
}

// How many names (and descriptions) it adds to every message Claude gets: a usage cost.
export const contextNamesOf = (inv: PluginInventory): number => inv.skills.length + inv.commands.length + inv.agents.length

export const RUNS_PROGRAMS_WARNING =
  'Runs programs on your computer. They run as you, with your files and sign-ins, outside any safety check. Only turn it on if you trust where it came from.'

export const SCOPE_LABEL: Record<PluginScope, string> = {
  off: 'Off',
  project: 'On in this project',
  all: 'On in every project'
}

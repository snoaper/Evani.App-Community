// Claude Code plugins in Evani.App: the MCP & plugins tab's list, the plugins installed
// for every project (userData/plugins.json, out of agents' reach: dataGuardCore.ts lets
// them write only their own Claude folders in Evani.App's data) with each project's
// on/off switch, the plugins each project's chat gets, and what that chat says it
// loaded (userData/plugin-loadouts.json, so it survives a restart). The logic is in
// pluginsCore.ts.

import { BrowserWindow, app, dialog } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { Project } from '../shared/types'
import type { PluginScope, PluginsFile, PluginsView, SessionLoadout } from '../shared/plugins'
import {
  buildPluginTags,
  enabledPluginKeys,
  claudeSettingsFiles,
  folderHash,
  installPlugin,
  installedPlugins,
  loadoutFromInit,
  looksLikePlugin,
  migratePluginsFile,
  pinOf,
  pluginOptionsFor,
  pluginSettingsFor,
  readPluginsFile,
  samePathKey,
  setPluginOnHere,
  setScope,
  uninstallPlugin
} from './pluginsCore'
import { accountOf, configDirFor } from './accountDirs'
import { evaniSkillPlugins, evaniSkillsFolder } from './evaniSkillsCore'
import { hiddenTabsFor } from '../shared/projectTabs'
import { findProject, getState } from './store'
import { headless } from './health'
import { usageFor } from './toolUsage'
import { createPluginScanner, pluginChangeQueue } from './pluginsScanCore'

const pluginsFile = () => path.join(app.getPath('userData'), 'plugins.json')
const loadoutsFile = () => path.join(app.getPath('userData'), 'plugin-loadouts.json')

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.tmp`
  fs.writeFileSync(temp, JSON.stringify(value, null, 2))
  fs.renameSync(temp, file)
}

// The approvals, made into the shared list once (pluginsCore.ts migratePluginsFile).
function readFile(): PluginsFile {
  const file = readPluginsFile(pluginsFile())
  if (file.sharedAt || !file.approved.length) return file
  const { file: next, changed } = migratePluginsFile(file, getState().projects, Date.now())
  if (changed) {
    try {
      writeJson(pluginsFile(), next)
    } catch {
      // Shared in memory now; written next time.
    }
  }
  return next
}

// ---- What each project's chat loaded ----

let loadouts: Record<string, SessionLoadout> | null = null
const passedTo = new Map<string, string[]>() // project id -> the folders its latest chat was given

function allLoadouts(): Record<string, SessionLoadout> {
  if (!loadouts) {
    try {
      const v = JSON.parse(fs.readFileSync(loadoutsFile(), 'utf8'))
      loadouts = v && typeof v === 'object' && !Array.isArray(v) ? v : {}
    } catch {
      loadouts = {}
    }
  }
  return loadouts!
}

export const lastLoadout = (projectId: string): SessionLoadout | null => allLoadouts()[projectId] ?? null

// chat.ts calls this with every orchestrator init message.
export function notePluginInit(projectId: string, m: unknown): void {
  const l = loadoutFromInit(m, passedTo.get(projectId) ?? [], Date.now())
  if (!l) return
  const all = allLoadouts()
  all[projectId] = l
  try {
    writeJson(loadoutsFile(), all)
  } catch {
    // Kept in memory; the file catches up next time.
  }
}

// ---- What a chat gets ----

const hashOf = (dir: string) => folderHash(dir)?.hash ?? null

// The plugins installed for Evani.App that are on in this project, still matching their
// pin, and Claude Code's own plugins switched off here (orchestrator.ts adds both to the
// chat's options; workers share the orchestrator's session). Never throws: a problem
// here must not stop a chat from starting.
export function pluginsForChat(project: Project): { plugins: { type: 'local'; path: string }[]; enabledPlugins?: Record<string, false> } {
  try {
    const file = readFile()
    const configDir = configDirFor(accountOf(project))
    const on = enabledPluginKeys(claudeSettingsFiles(configDir, project.path))
    const settings = pluginSettingsFor(file, project.id, on)
    if (!file.approved.length) {
      passedTo.set(project.id, [])
      return { plugins: [], ...settings }
    }
    const offHere = (key: string) => (file.off?.[key] ?? []).includes(project.id)
    const claudeCodeNames = new Set(
      installedPlugins(path.join(configDir, 'plugins'))
        .filter((p) => on.has(p.key) && !offHere(p.key))
        .map((p) => p.key.split('@')[0])
    )
    const { plugins } = pluginOptionsFor(file.approved, project.id, { claudeCodeNames, hashOf, off: file.off })
    passedTo.set(project.id, plugins.map((p) => p.path))
    return { plugins, ...settings }
  } catch {
    return { plugins: [] }
  }
}

// The options a project's chat adds: { plugins } when any are on (Claude Code's own
// settings sources stay unset, so they still load everything they did), and the
// enabledPlugins settings that switch Claude Code's own plugins off in this project.
// Plus Evani.App's own optional skills for Evani.dev (evaniSkillsCore.ts), while the project's
// Evani.dev tab is shown: offered to the AI, never required.
export function pluginChatOptions(project: Project): { plugins?: { type: 'local'; path: string }[]; enabledPlugins?: Record<string, false> } {
  const r = pluginsForChat(project)
  const plugins = [...r.plugins]
  for (const p of bundledSkillPlugins(project)) if (!plugins.some((q) => samePathKey(q.path) === samePathKey(p.path))) plugins.push(p)
  return { ...(plugins.length ? { plugins } : {}), ...(r.enabledPlugins ? { enabledPlugins: r.enabledPlugins } : {}) }
}

// Never throws: a problem here must not stop a chat from starting.
function bundledSkillPlugins(project: Project): { type: 'local'; path: string }[] {
  try {
    const folder = evaniSkillsFolder([app.getAppPath(), path.join(__dirname, '..', '..')])
    return evaniSkillPlugins({ folder, hiddenTabs: hiddenTabsFor(project, getState().settings) })
  } catch {
    return []
  }
}

// ---- The tab ----

let scanner: ReturnType<typeof createPluginScanner> | null = null
const changePlugins = pluginChangeQueue()

export async function pluginsView(projectId: string): Promise<PluginsView> {
  const project = findProject(projectId)
  const loadout = allLoadouts()[project.id] ?? null
  scanner ??= createPluginScanner(path.join(__dirname, 'pluginsScanWorker.js'))
  const entries = await scanner.scan({ configDir: configDirFor(accountOf(project)), projectPath: project.path, projectId: project.id, file: readFile(), loadout, usage: usageFor(project.id) })
  return { projectId: project.id, entries, loadout }
}

// Message construction is synchronous. Only names and current switches are
// needed here, never a scan of contents, licences or pins.
export function pluginTags(projectId: string): import('../shared/slashPicker').SlashRegistry['plugins'] {
  const project = findProject(projectId)
  return buildPluginTags({ configDir: configDirFor(accountOf(project)), projectPath: project.path, projectId: project.id, file: readFile() })
}

// The older switch (off / this project / every project); the tab now uses install, the
// per-project switch and uninstall below.
export async function setPluginScope(projectId: string, key: string, scope: PluginScope): Promise<PluginsView> {
  const project = findProject(projectId)
  if (!['off', 'project', 'all'].includes(scope)) throw new Error('Unknown choice')
  const view = await pluginsView(project.id)
  const file = readFile()
  const entry = view.entries.find((e) => e.key === key)
  const approved = file.approved.find((a) => a.key === key)
  if (!entry && !approved) throw new Error('That plugin is no longer here.')
  if (scope !== 'off' && (!entry || !entry.canEnable)) throw new Error(entry?.cannotEnableReason ?? 'That plugin can’t be turned on here.')
  const p = entry?.path ?? approved!.path
  const next = setScope(file, { key, name: entry?.name ?? approved!.name, path: p, projectId: project.id, scope, pin: scope === 'off' ? null : pinOf(p), now: Date.now() })
  writeJson(pluginsFile(), next)
  return pluginsView(project.id)
}

// Install a plugin for every project (pinned to its files now); again on one that
// changed: a fresh pin after you looked. Only plugins the list offers (found on this
// computer by Evani.App, not a path from the window) can be installed.
export async function installPluginForAll(projectId: string, key: string): Promise<PluginsView> {
  const project = findProject(projectId)
  const entry = (await pluginsView(project.id)).entries.find((e) => e.key === key)
  if (!entry) throw new Error('That plugin is no longer here.')
  if (!entry.canEnable) throw new Error(entry.cannotEnableReason ?? 'That plugin can’t be installed here.')
  writeJson(pluginsFile(), installPlugin(readFile(), { key, name: entry.name, path: entry.path, pin: pinOf(entry.path), now: Date.now() }))
  return pluginsView(project.id)
}

// On or off in this project only.
export async function setPluginOn(projectId: string, key: string, on: boolean): Promise<PluginsView> {
  const project = findProject(projectId)
  const entry = (await pluginsView(project.id)).entries.find((e) => e.key === key)
  if (!entry || !entry.canSwitch) throw new Error('That plugin can’t be switched here.')
  writeJson(pluginsFile(), setPluginOnHere(readFile(), key, project.id, on))
  return pluginsView(project.id)
}

// Uninstall from Evani.App: gone from every project (a folder you added is forgotten; it stays on disk).
export async function uninstallPluginForAll(projectId: string, key: string): Promise<PluginsView> {
  const project = findProject(projectId)
  const file = readFile()
  if (!file.approved.some((a) => a.key === key) && !file.folders.some((f) => `folder:${samePathKey(f)}` === key)) throw new Error('Evani.App didn’t install that plugin.')
  writeJson(pluginsFile(), uninstallPlugin(file, key))
  return pluginsView(project.id)
}

export async function addPluginFolder(projectId: string): Promise<PluginsView> {
  const project = findProject(projectId)
  if (headless) throw new Error('Not available in a test instance.')
  const w = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  const options = { title: 'Add a plugin folder', properties: ['openDirectory' as const] }
  const result = w ? await dialog.showOpenDialog(w, options) : await dialog.showOpenDialog(options)
  const chosen = result.canceled ? null : result.filePaths[0]
  if (!chosen) return pluginsView(project.id)
  return changePlugins(async () => {
    if (!looksLikePlugin(chosen)) throw new Error('That folder doesn’t look like a Claude Code plugin (no .claude-plugin/plugin.json, skills, commands, agents or hooks).')
    const file = readFile()
    if (!file.folders.some((f) => samePathKey(f) === samePathKey(chosen))) writeJson(pluginsFile(), { ...file, folders: [...file.folders, chosen] })
    return pluginsView(project.id)
  })
}

// Forget a folder you added (and turn it off everywhere).
export async function removePluginFolder(projectId: string, key: string): Promise<PluginsView> {
  const project = findProject(projectId)
  writeJson(pluginsFile(), uninstallPlugin(readFile(), key))
  return pluginsView(project.id)
}

export function registerPluginsIpc(handle: (channel: string, fn: (...args: any[]) => unknown) => void): void {
  handle('plugins:view', (projectId: string) => pluginsView(projectId))
  handle('plugins:setScope', (projectId: string, key: string, scope: PluginScope) => changePlugins(() => setPluginScope(projectId, String(key ?? ''), scope)))
  handle('plugins:addFolder', (projectId: string) => addPluginFolder(projectId))
  handle('plugins:removeFolder', (projectId: string, key: string) => changePlugins(() => removePluginFolder(projectId, String(key ?? ''))))
  handle('plugins:install', (projectId: string, key: string) => changePlugins(() => installPluginForAll(projectId, String(key ?? ''))))
  handle('plugins:setOn', (projectId: string, key: string, on: boolean) => changePlugins(() => setPluginOn(projectId, String(key ?? ''), on === true)))
  handle('plugins:uninstall', (projectId: string, key: string) => changePlugins(() => uninstallPluginForAll(projectId, String(key ?? ''))))
}

// Claude Code plugins: finding them, reading what they contain, pinning them, the
// options a chat gets, and what a chat's init message says loaded. No Electron here,
// so tests run it in Node (tests/plugins.test.mjs); plugins.ts wires it to the app.
//
// Only the Agent SDK's public options are used (`plugins: [{ type: 'local', path }]`,
// the init message's plugins / plugin_errors / skills); nothing is copied from it.
// See docs/claude-plugins-and-artifacts.md.

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  EMPTY_INVENTORY,
  contextNamesOf,
  riskReasonsOf,
  type ApprovedPlugin,
  type PluginEntry,
  type PluginInventory,
  type PluginOrigin,
  type PluginPin,
  type PluginScope,
  type PluginStatus,
  type PluginsFile,
  type SessionLoadout
} from '../shared/plugins'
import { pluginUsedAt } from './mcpSharedCore'

// ---- Small file helpers ----

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''))
  } catch {
    return undefined
  }
}

const isDir = (p: string): boolean => {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}
const isFile = (p: string): boolean => {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}
const list = (dir: string): fs.Dirent[] => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

// One spelling per folder, for comparing paths (Windows ignores case).
export function samePathKey(p: string): string {
  const r = path.resolve(p).replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? r.toLowerCase() : r
}

const asList = (v: unknown): string[] => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
const inside = (root: string, rel: string): string | null => {
  const full = path.resolve(root, rel)
  return samePathKey(full).startsWith(samePathKey(root)) ? full : null
}
const authorOf = (a: unknown): string | undefined => (typeof a === 'string' ? a : a && typeof (a as any).name === 'string' ? (a as any).name : undefined)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

// ---- The manifest ----

export interface ManifestRead {
  manifest: Record<string, any> | null
  problem?: string
}

// .claude-plugin/plugin.json is optional: without it, parts are found from the folder layout.
export function readManifest(dir: string): ManifestRead {
  const file = path.join(dir, '.claude-plugin', 'plugin.json')
  if (!fs.existsSync(file)) return { manifest: null }
  const m = readJson(file)
  if (!m || typeof m !== 'object' || Array.isArray(m)) return { manifest: null, problem: 'Its plugin.json is not valid JSON.' }
  return { manifest: m }
}

// Does the folder look like a plugin at all?
export function looksLikePlugin(dir: string): boolean {
  if (!isDir(dir)) return false
  return ['.claude-plugin/plugin.json', 'skills', 'commands', 'agents', 'hooks/hooks.json', '.mcp.json'].some((p) => fs.existsSync(path.join(dir, p)))
}

// ---- What it contains ----

function mdNames(dir: string, prefix = ''): string[] {
  const out: string[] = []
  for (const e of list(dir)) {
    if (e.isDirectory()) out.push(...mdNames(path.join(dir, e.name), `${prefix}${e.name}:`))
    else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) out.push(prefix + e.name.slice(0, -3))
  }
  return out
}

function skillDirs(dir: string): { name: string; file: string }[] {
  const out: { name: string; file: string }[] = []
  if (isFile(path.join(dir, 'SKILL.md'))) return [{ name: path.basename(dir), file: path.join(dir, 'SKILL.md') }]
  for (const e of list(dir)) {
    const file = path.join(dir, e.name, 'SKILL.md')
    if (e.isDirectory() && isFile(file)) out.push({ name: e.name, file })
  }
  return out
}

// A skill line like !`git status` runs that command when the skill is used.
const RUNS_COMMAND = /(^|\s)!`[^`\n]+`/m

function hookEvents(obj: unknown): string[] {
  if (!obj || typeof obj !== 'object') return []
  const inner = (obj as any).hooks && typeof (obj as any).hooks === 'object' && !Array.isArray((obj as any).hooks) ? (obj as any).hooks : obj
  return Object.keys(inner).filter((k) => /^[A-Z][A-Za-z]+$/.test(k) && Array.isArray(inner[k]) && inner[k].length > 0)
}

function serverNames(obj: unknown): string[] {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return []
  const inner = (obj as any).mcpServers && typeof (obj as any).mcpServers === 'object' ? (obj as any).mcpServers : obj
  return Object.keys(inner).filter((k) => inner[k] && typeof inner[k] === 'object')
}

// From a manifest field that's a path (or paths) to JSON files, or the object itself.
function fromField(root: string, v: unknown, read: (o: unknown) => string[]): string[] {
  if (v && typeof v === 'object' && !Array.isArray(v)) return read(v)
  const out: string[] = []
  for (const rel of asList(v)) {
    const full = inside(root, rel)
    if (full && isFile(full)) out.push(...read(readJson(full)))
  }
  if (Array.isArray(v)) for (const o of v) if (o && typeof o === 'object') out.push(...read(o))
  return out
}

const uniq = (a: string[]): string[] => [...new Set(a)]

// Everything a plugin folder holds, from its standard folders plus any extra paths its
// manifest (or its marketplace entry) names.
export function inventoryOf(root: string, manifest: Record<string, any> | null, extra?: Record<string, any> | null): PluginInventory {
  const m = { ...(extra ?? {}), ...(manifest ?? {}) }
  const skills: { name: string; file: string }[] = [...skillDirs(path.join(root, 'skills'))]
  for (const rel of asList(m.skills)) {
    const full = inside(root, rel)
    if (full) skills.push(...skillDirs(full))
  }
  const commands = [...mdNames(path.join(root, 'commands'))]
  for (const rel of asList(m.commands)) {
    const full = inside(root, rel)
    if (full && isDir(full)) commands.push(...mdNames(full))
    else if (full && isFile(full) && full.toLowerCase().endsWith('.md')) commands.push(path.basename(full, '.md'))
  }
  const agents = [...mdNames(path.join(root, 'agents'))]
  for (const rel of asList(m.agents)) {
    const full = inside(root, rel)
    if (full && isDir(full)) agents.push(...mdNames(full))
    else if (full && isFile(full)) agents.push(path.basename(full, '.md'))
  }
  const hooks = [...hookEvents(readJson(path.join(root, 'hooks', 'hooks.json'))), ...fromField(root, m.hooks, hookEvents)]
  const mcpServers = [...serverNames(readJson(path.join(root, '.mcp.json'))), ...fromField(root, m.mcpServers, serverNames)]
  const lspServers = [...serverNames(readJson(path.join(root, '.lsp.json'))), ...fromField(root, m.lspServers, serverNames)]
  const bin = list(path.join(root, 'bin'))
    .filter((e) => e.isFile())
    .map((e) => e.name)
  const outputStyles = [...mdNames(path.join(root, 'output-styles'))]
  for (const rel of asList(m.outputStyles)) {
    const full = inside(root, rel)
    if (full && isDir(full)) outputStyles.push(...mdNames(full))
  }
  const monitors = isDir(path.join(root, 'monitors')) || isFile(path.join(root, 'monitors.json')) || m.monitors != null
  const skillCommands = skills
    .filter((s) => {
      try {
        return RUNS_COMMAND.test(fs.readFileSync(s.file, 'utf8').slice(0, 200_000))
      } catch {
        return false
      }
    })
    .map((s) => s.name)
  return {
    ...EMPTY_INVENTORY,
    skills: uniq(skills.map((s) => s.name)),
    commands: uniq(commands),
    agents: uniq(agents),
    hooks: uniq(hooks),
    mcpServers: uniq(mcpServers),
    lspServers: uniq(lspServers),
    bin: uniq(bin),
    outputStyles: uniq(outputStyles),
    monitors,
    settings: isFile(path.join(root, 'settings.json')),
    skillCommands: uniq(skillCommands)
  }
}

// The licence: the manifest's field, else the first line of a LICENSE file.
export function licenseOf(root: string, manifest: Record<string, any> | null, extra?: Record<string, any> | null): string | undefined {
  const declared = str(manifest?.license) ?? str(extra?.license)
  if (declared) return declared
  for (const name of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'LICENCE', 'license']) {
    try {
      const first = fs
        .readFileSync(path.join(root, name), 'utf8')
        .split(/\r?\n/)
        .map((l) => l.replace(/^#+\s*/, '').trim())
        .find(Boolean)
      if (first) return first.length > 60 ? first.slice(0, 57) + '…' : first
    } catch {
      // No such file.
    }
  }
  return undefined
}

export interface Described
  extends Omit<PluginEntry, 'scope' | 'changed' | 'status' | 'claudeCodeOn' | 'installed' | 'onHere' | 'canSwitch' | 'onlyHere' | 'onlyReason' | 'usedAt' | 'canUninstall' | 'uninstallNote'> {}

// One plugin folder, read for showing.
export function describePlugin(
  root: string,
  o: { key: string; origin: PluginOrigin; source: string; nameHint?: string; marketplaceEntry?: Record<string, any> | null },
  contents = true
): Described {
  const { manifest, problem } = readManifest(root)
  const entry = o.marketplaceEntry ?? null
  const inventory = contents ? inventoryOf(root, manifest, entry?.strict === false ? entry : null) : EMPTY_INVENTORY
  const reasons = riskReasonsOf(inventory)
  const name = str(manifest?.name) ?? str(entry?.name) ?? o.nameHint ?? path.basename(root)
  // A marketplace entry with strict: false describes the plugin's parts itself; the folder
  // alone isn't the whole plugin, so only Claude Code's own install can load it.
  const partial = entry?.strict === false
  return {
    key: o.key,
    name,
    description: str(manifest?.description) ?? str(entry?.description),
    version: str(manifest?.version) ?? str(entry?.version),
    author: authorOf(manifest?.author) ?? authorOf(entry?.author),
    license: contents ? licenseOf(root, manifest, entry) : undefined,
    homepage: str(manifest?.homepage) ?? str(entry?.homepage),
    path: root,
    origin: o.origin,
    source: o.source,
    inventory,
    runsPrograms: reasons.length > 0,
    riskReasons: reasons,
    contextNames: contextNamesOf(inventory),
    canEnable: !problem && !partial && o.origin !== 'claude-code' && o.origin !== 'synced',
    cannotEnableReason: problem
      ? 'Its plugin.json is broken.'
      : partial
        ? 'Its marketplace lists its parts, so install it with Claude Code (/plugin install) instead.'
        : o.origin === 'claude-code'
          ? 'Turned on and off in Claude Code.'
          : o.origin === 'synced'
            ? 'Managed by Claude Code (synced from claude.ai).'
            : undefined,
    problem
  }
}

// ---- What Claude Code has ----

// Plugins turned on in Claude Code's settings files (user, then the project's shared and
// local ones; a later file wins). Keys are name@marketplace.
export function enabledPluginKeys(settingsFiles: string[]): Set<string> {
  const on = new Map<string, boolean>()
  for (const file of settingsFiles) {
    const v = readJson(file)?.enabledPlugins
    if (Array.isArray(v)) for (const k of v) typeof k === 'string' && on.set(k, true)
    else if (v && typeof v === 'object') for (const [k, b] of Object.entries(v)) on.set(k, b === true || (Array.isArray(b) && b.length > 0))
  }
  return new Set([...on].filter(([, b]) => b).map(([k]) => k))
}

export const claudeSettingsFiles = (configDir: string, projectPath: string): string[] => [
  path.join(configDir, 'settings.json'),
  path.join(projectPath, '.claude', 'settings.json'),
  path.join(projectPath, '.claude', 'settings.local.json')
]

export interface InstalledPlugin {
  key: string
  path: string
  scope?: string
  projectPath?: string
  gitCommit?: string
}

// installed_plugins.json (Claude Code's install record): version 2 keeps a list per key, version 1 one record.
export function installedPlugins(pluginsDir: string): InstalledPlugin[] {
  const file = readJson(path.join(pluginsDir, 'installed_plugins.json'))
  const plugins = file?.plugins && typeof file.plugins === 'object' ? file.plugins : {}
  const out: InstalledPlugin[] = []
  for (const [key, v] of Object.entries<any>(plugins)) {
    for (const rec of Array.isArray(v) ? v : [v]) {
      const p = str(rec?.installPath)
      if (p) out.push({ key, path: p, scope: str(rec.scope), projectPath: str(rec.projectPath), gitCommit: str(rec.gitCommitSha) })
    }
  }
  return out
}

// Plugins sitting in the marketplaces Claude Code has cloned (known_marketplaces.json),
// with a folder of their own on disk. Ones that live elsewhere (a git URL) aren't here:
// downloading them is for later.
export function marketplacePlugins(pluginsDir: string): { key: string; path: string; marketplace: string; entry: Record<string, any> }[] {
  const known = readJson(path.join(pluginsDir, 'known_marketplaces.json'))
  const out: { key: string; path: string; marketplace: string; entry: Record<string, any> }[] = []
  const roots = new Map<string, string>()
  if (known && typeof known === 'object') for (const [name, v] of Object.entries<any>(known)) if (str(v?.installLocation)) roots.set(name, v.installLocation)
  for (const e of list(path.join(pluginsDir, 'marketplaces'))) if (e.isDirectory() && !roots.has(e.name)) roots.set(e.name, path.join(pluginsDir, 'marketplaces', e.name))
  for (const [name, root] of roots) {
    const m = readJson(path.join(root, '.claude-plugin', 'marketplace.json'))
    const marketplace = str(m?.name) ?? name
    for (const entry of Array.isArray(m?.plugins) ? m.plugins : []) {
      if (!entry || typeof entry.source !== 'string' || !str(entry.name)) continue
      const base = str(m?.metadata?.pluginRoot) && !entry.source.startsWith('./') ? path.resolve(root, m.metadata.pluginRoot) : root
      const dir = inside(root, path.relative(root, path.resolve(base, entry.source)))
      if (dir && isDir(dir)) out.push({ key: `${entry.name}@${marketplace}`, path: dir, marketplace, entry })
    }
  }
  return out
}

// claude.ai-synced plugins: any plugin folder (two levels down) in plugins/synced.
export function syncedPlugins(pluginsDir: string): string[] {
  const out: string[] = []
  const walk = (dir: string, depth: number) => {
    for (const e of list(dir)) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue
      const full = path.join(dir, e.name)
      if (looksLikePlugin(full)) out.push(full)
      else if (depth > 0) walk(full, depth - 1)
    }
  }
  walk(path.join(pluginsDir, 'synced'), 2)
  return out
}

// ---- Pinning ----

const MAX_FILES = 20_000
const MAX_CONTENT_BYTES = 64 * 1024 * 1024

// A fingerprint of a plugin folder's files: names and contents (git's own folder left
// out; node_modules by name, size and date, so a big one stays quick).
export function folderHash(root: string): { hash: string; files: number } | null {
  if (!isDir(root)) return null
  const h = createHash('sha256')
  let files = 0
  let bytes = 0
  const walk = (dir: string, rel: string, light: boolean) => {
    const entries = list(dir).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const e of entries) {
      if (files >= MAX_FILES) return
      const full = path.join(dir, e.name)
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (e.name === '.git') continue
        walk(full, r, light || e.name === 'node_modules')
      } else if (e.isFile()) {
        files++
        let st: fs.Stats
        try {
          st = fs.statSync(full)
        } catch {
          continue
        }
        h.update(`${r}\0${st.size}\0`)
        if (light || bytes + st.size > MAX_CONTENT_BYTES) h.update(`${Math.floor(st.mtimeMs)}\0`)
        else {
          try {
            h.update(fs.readFileSync(full))
            bytes += st.size
          } catch {
            h.update('unreadable\0')
          }
        }
      }
    }
  }
  walk(root, '', false)
  return { hash: h.digest('hex'), files }
}

// The commit a folder's git checkout is on (it may be a subfolder of the checkout).
export function gitCommitOf(dir: string): string | undefined {
  let d = path.resolve(dir)
  for (let i = 0; i < 12; i++) {
    const git = path.join(d, '.git')
    if (isDir(git)) {
      try {
        const head = fs.readFileSync(path.join(git, 'HEAD'), 'utf8').trim()
        const ref = /^ref:\s*(.+)$/.exec(head)?.[1]
        if (!ref) return /^[0-9a-f]{40}$/.test(head) ? head : undefined
        const loose = path.join(git, ...ref.split('/'))
        if (isFile(loose)) return fs.readFileSync(loose, 'utf8').trim()
        const packed = fs.readFileSync(path.join(git, 'packed-refs'), 'utf8')
        return packed.split(/\r?\n/).find((l) => l.endsWith(' ' + ref))?.split(' ')[0]
      } catch {
        return undefined
      }
    }
    const up = path.dirname(d)
    if (up === d) break
    d = up
  }
  return undefined
}

export function pinOf(root: string): PluginPin | null {
  const h = folderHash(root)
  if (!h) return null
  const gitCommit = gitCommitOf(root)
  return { hash: h.hash, files: h.files, ...(gitCommit ? { gitCommit } : {}) }
}

// ---- Your approvals (userData/plugins.json) ----

export function readPluginsFile(file: string): PluginsFile {
  const v = readJson(file)
  const approved = Array.isArray(v?.approved)
    ? v.approved.filter((a: any) => a && typeof a.key === 'string' && typeof a.path === 'string' && a.pin && typeof a.pin.hash === 'string')
    : []
  const folders = Array.isArray(v?.folders) ? v.folders.filter((f: unknown) => typeof f === 'string') : []
  const off: Record<string, string[]> = {}
  if (v?.off && typeof v.off === 'object' && !Array.isArray(v.off))
    for (const [k, ids] of Object.entries<any>(v.off)) if (Array.isArray(ids)) off[k] = [...new Set<string>(ids.filter((x: unknown): x is string => typeof x === 'string'))]
  return {
    version: 1,
    approved: approved.map((a: any) => ({ ...a, allProjects: a.allProjects === true, projects: Array.isArray(a.projects) ? a.projects.filter((p: unknown) => typeof p === 'string') : [] })),
    folders,
    off,
    ...(typeof v?.sharedAt === 'number' ? { sharedAt: v.sharedAt } : {})
  }
}

// ---- The shared list ----

// Once, when the per-project approvals become the shared list: a plugin turned on in
// some projects becomes installed for every project (on in all of them, the ones that
// had it included), unless its folder is inside one of those projects; then it stays
// with them ("Only for this project"). Nothing else changes.
export function migratePluginsFile(file: PluginsFile, projects: { id: string; path: string }[], now: number): { file: PluginsFile; changed: boolean } {
  if (file.sharedAt) return { file, changed: false }
  const approved = file.approved.map((a) => {
    if (a.allProjects) return a
    const own = projects.filter((p) => a.projects.includes(p.id))
    const inside = own.some((p) => samePathKey(a.path) === samePathKey(p.path) || samePathKey(a.path).startsWith(samePathKey(p.path) + path.sep))
    return inside ? a : { ...a, allProjects: true, projects: [] }
  })
  return { file: { ...file, approved, off: file.off ?? {}, sharedAt: now }, changed: true }
}

export const isPluginOff = (file: PluginsFile, key: string, projectId: string): boolean => (file.off?.[key] ?? []).includes(projectId)

// Install a plugin for every project (or take a fresh pin of one already installed,
// keeping who has it and where it's switched off).
export function installPlugin(file: PluginsFile, o: { key: string; name: string; path: string; pin: PluginPin | null; now: number }): PluginsFile {
  if (!o.pin) throw new Error('That plugin folder is no longer there.')
  const old = file.approved.find((a) => a.key === o.key)
  const approved = file.approved.filter((a) => a.key !== o.key)
  approved.push({ key: o.key, name: o.name, path: o.path, pin: o.pin, approvedAt: o.now, allProjects: old ? old.allProjects : true, projects: old && !old.allProjects ? old.projects : [] })
  return { ...file, approved }
}

// Switch a plugin on or off in one project; other projects keep theirs.
export function setPluginOnHere(file: PluginsFile, key: string, projectId: string, on: boolean): PluginsFile {
  const ids = new Set(file.off?.[key] ?? [])
  if (on) ids.delete(projectId)
  else ids.add(projectId)
  const off = { ...(file.off ?? {}) }
  if (ids.size) off[key] = [...ids]
  else delete off[key]
  return { ...file, off }
}

// Uninstall: gone from every project (a folder you added is forgotten too; the folder stays on disk).
export function uninstallPlugin(file: PluginsFile, key: string): PluginsFile {
  const off = { ...(file.off ?? {}) }
  delete off[key]
  return { ...file, approved: file.approved.filter((a) => a.key !== key), folders: file.folders.filter((f) => `folder:${samePathKey(f)}` !== key), off }
}

// Claude Code's own plugins switched off in this project: the chat's settings say
// enabledPlugins: false for them (the SDK's settings option outranks the user's settings).
export function pluginSettingsFor(file: PluginsFile, projectId: string, claudeCodeOn: Set<string>): { enabledPlugins?: Record<string, false> } {
  const keys = [...claudeCodeOn].filter((k) => isPluginOff(file, k, projectId))
  return keys.length ? { enabledPlugins: Object.fromEntries(keys.map((k) => [k, false as const])) } : {}
}

export function scopeIn(a: ApprovedPlugin | undefined, projectId: string): PluginScope {
  if (!a) return 'off'
  if (a.allProjects) return 'all'
  return a.projects.includes(projectId) ? 'project' : 'off'
}

// Turn a plugin on or off for a project (or every project). `pin` is taken now when it's
// being turned on, so later changes to its files are caught. Returns the new file.
export function setScope(file: PluginsFile, o: { key: string; name: string; path: string; projectId: string; scope: PluginScope; pin: PluginPin | null; now: number }): PluginsFile {
  const approved = file.approved.filter((a) => a.key !== o.key)
  const old = file.approved.find((a) => a.key === o.key)
  if (o.scope === 'off') {
    // Off here: off for every project when it was on for all; otherwise just this one.
    const projects = old && !old.allProjects ? old.projects.filter((p) => p !== o.projectId) : []
    if (old && projects.length) approved.push({ ...old, allProjects: false, projects })
    return { ...file, approved }
  }
  if (!o.pin) throw new Error('That plugin folder is no longer there.')
  const projects = o.scope === 'project' ? [...new Set([...(old && !old.allProjects ? old.projects : []), o.projectId])] : old?.projects ?? []
  approved.push({ key: o.key, name: o.name, path: o.path, pin: o.pin, approvedAt: o.now, allProjects: o.scope === 'all', projects })
  return { ...file, approved }
}

// ---- What a chat gets ----

export interface PluginOptionsResult {
  plugins: { type: 'local'; path: string }[]
  skipped: { key: string; reason: 'changed' | 'missing' | 'duplicate' }[]
}

// The plugins Evani.App passes to a project's chat (its orchestrator; workers share its
// session): the ones you turned on for it, whose files still match their pin, and that
// Claude Code isn't already loading (same name: loading twice would clash).
export function pluginOptionsFor(
  approved: ApprovedPlugin[],
  projectId: string,
  ctx: { claudeCodeNames: Set<string>; hashOf: (dir: string) => string | null; off?: Record<string, string[]> }
): PluginOptionsResult {
  const plugins: { type: 'local'; path: string }[] = []
  const skipped: PluginOptionsResult['skipped'] = []
  const seen = new Set<string>()
  for (const a of approved) {
    if (scopeIn(a, projectId) === 'off' || (ctx.off?.[a.key] ?? []).includes(projectId)) continue
    if (ctx.claudeCodeNames.has(a.name) || seen.has(samePathKey(a.path))) {
      skipped.push({ key: a.key, reason: 'duplicate' })
      continue
    }
    const hash = ctx.hashOf(a.path)
    if (hash === null) skipped.push({ key: a.key, reason: 'missing' })
    else if (hash !== a.pin.hash) skipped.push({ key: a.key, reason: 'changed' })
    else {
      seen.add(samePathKey(a.path))
      plugins.push({ type: 'local', path: path.resolve(a.path) })
    }
  }
  return { plugins, skipped }
}

// Adds the plugins to a chat's SDK options. Leaves everything else alone; in particular
// settingSources stays as it was (unset loads user, project and local settings, which is
// how Claude Code's own plugins and skills reach Evani.App); if a caller did set it, user
// and project are kept so skills don't vanish.
export function withPlugins<T extends Record<string, any>>(options: T, plugins: { type: 'local'; path: string }[]): T {
  if (!plugins.length) return options
  const out: Record<string, any> = { ...options, plugins: [...(options.plugins ?? []), ...plugins] }
  if (Array.isArray(options.settingSources) && options.settingSources.length) out.settingSources = [...new Set([...options.settingSources, 'user', 'project'])]
  return out as T
}

// ---- What a chat loaded ----

export function loadoutFromInit(m: any, passed: string[], now: number): SessionLoadout | null {
  if (!m || m.type !== 'system' || m.subtype !== 'init') return null
  const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  return {
    at: now,
    plugins: (Array.isArray(m.plugins) ? m.plugins : [])
      .filter((p: any) => p && typeof p.name === 'string')
      .map((p: any) => ({ name: p.name, path: String(p.path ?? ''), ...(typeof p.version === 'string' ? { version: p.version } : {}) })),
    errors: (Array.isArray(m.plugin_errors) ? m.plugin_errors : [])
      .filter((e: any) => e && typeof e === 'object')
      .map((e: any) => ({ plugin: String(e.plugin ?? ''), type: String(e.type ?? 'generic-error'), message: String(e.message ?? ''), ...(typeof e.path === 'string' ? { path: e.path } : {}) })),
    skills: strs(m.skills),
    agents: strs(m.agents),
    slashCommands: strs(m.slash_commands).length,
    ...(typeof m.output_style === 'string' ? { outputStyle: m.output_style } : {}),
    passed,
    mcpServers: (Array.isArray(m.mcp_servers) ? m.mcp_servers : [])
      .filter((s: any) => s && typeof s.name === 'string')
      .map((s: any) => ({ name: s.name, ...(typeof s.status === 'string' ? { status: s.status } : {}) }))
  }
}

// Plain words for an error the SDK reported (its types are an open set).
export function plainPluginError(e: { type: string; message: string }): string {
  const lead: Record<string, string> = {
    'path-not-found': "Its folder wasn't found",
    'manifest-validation-error': 'Its plugin.json has a mistake',
    'dependency-unsatisfied': 'It needs another plugin that isn’t on',
    'hook-load-failed': 'Its hooks didn’t load'
  }
  const head = lead[e.type] ?? 'It didn’t load'
  return e.message ? `${head}: ${e.message}` : head
}

const nameOfKey = (k: string): string => k.split('@')[0]

// One plugin's line: loaded (with how many skills it added), its error, changed, or not loaded.
export function statusFor(
  entry: { key: string; name: string; path: string },
  o: { loadout: SessionLoadout | null; expected: boolean; changed: boolean; missing?: boolean }
): PluginStatus {
  if (o.missing) return { state: 'missing', text: 'Its folder is gone, so it isn’t loaded.' }
  if (o.changed) return { state: 'changed', text: 'Changed since you turned it on. Not loaded until you look and turn it on again.' }
  const l = o.loadout
  if (!l) return o.expected ? { state: 'waiting', text: 'Loads when a chat in this project starts.' } : { state: 'none', text: '' }
  const key = samePathKey(entry.path)
  const err = l.errors.find((e) => (e.path && samePathKey(e.path) === key) || e.plugin === entry.key || nameOfKey(e.plugin) === entry.name)
  const loaded = l.plugins.find((p) => (p.path && samePathKey(p.path) === key) || p.name === entry.name)
  const skills = loaded ? l.skills.filter((s) => s.startsWith(loaded.name + ':')).length : 0
  if (err && !loaded) return { state: 'error', text: plainPluginError(err) }
  if (loaded) return { state: 'loaded', text: err ? `Loaded, but ${plainPluginError(err).replace(/^It/, 'it')}` : 'Loaded', skills }
  // Turned on after that chat started: it loads with the next one.
  if (o.expected && !l.passed.some((p) => samePathKey(p) === key)) return { state: 'waiting', text: 'Loads when this project’s chat next starts.' }
  return o.expected ? { state: 'not-loaded', text: 'Didn’t load in the last chat.' } : { state: 'none', text: '' }
}

// Plugins the last chat loaded that Evani.App doesn't know of (e.g. one Claude Code added from elsewhere).
export function unknownLoaded(l: SessionLoadout | null, entries: { name: string; path: string }[]): { name: string; path: string; version?: string }[] {
  if (!l) return []
  return l.plugins.filter((p) => !entries.some((e) => e.name === p.name || (p.path && samePathKey(e.path) === samePathKey(p.path))))
}

// ---- The tab's list ----

const ORDER: Record<string, number> = { 'claude-code': 0, synced: 1, folder: 2, marketplace: 3 }

// Every plugin Evani.App can show for a project: Claude Code's installed ones (on or off
// there), claude.ai-synced ones, folders you added, and the rest of the marketplaces on
// disk. Each with its switch, pin state and what the last chat said about it.
export interface PluginEntriesInput {
  configDir: string // the project's Claude account folder (its plugins folder is inside)
  projectPath: string
  projectId: string
  file: PluginsFile
  loadout: SessionLoadout | null
  hashOf: (dir: string) => string | null
  usage?: Record<string, number> // this project's "used here" marks (mcpSharedCore.ts)
}

export function buildEntries(o: PluginEntriesInput): PluginEntry[] {
  return entriesFor(o, true)
}

// The slash picker and send shield only need identity and switches. In particular,
// neither inventory, licence nor the pin/status calculation affects installed/onHere.
// Keep discovery and switch rules shared with the full view, without returning a
// partial PluginEntry to callers that could show it as a safety-checked full view.
export function buildPluginTags(o: Pick<PluginEntriesInput, 'configDir' | 'projectPath' | 'projectId' | 'file'>): import('../shared/slashPicker').SlashRegistry['plugins'] {
  return entriesFor({ ...o, loadout: null, hashOf: () => null }, false)
    .map(({ name, description, source, installed, onHere }) => ({ name, description, source, installed, onHere }))
}

function entriesFor(o: PluginEntriesInput, contents: boolean): PluginEntry[] {
  const pluginsDir = path.join(o.configDir, 'plugins')
  const on = enabledPluginKeys(claudeSettingsFiles(o.configDir, o.projectPath))
  const found: Described[] = []
  const seenKeys = new Set<string>()
  const seenPaths = new Set<string>()
  const add = (d: Described) => {
    if (seenKeys.has(d.key) || seenPaths.has(samePathKey(d.path))) return
    seenKeys.add(d.key)
    seenPaths.add(samePathKey(d.path))
    found.push(d)
  }
  const market = marketplacePlugins(pluginsDir)
  const entryOf = (key: string) => market.find((m) => m.key === key)?.entry ?? null
  const alreadyFound = (key: string, dir: string) => seenKeys.has(key) || seenPaths.has(samePathKey(dir))
  const projectInstalls = new Set<string>()
  for (const p of installedPlugins(pluginsDir)) {
    // A project-scoped install belongs to that project only (Claude Code's own scoping).
    if (p.projectPath && samePathKey(p.projectPath) !== samePathKey(o.projectPath)) continue
    if (!isDir(p.path)) continue
    if (p.projectPath) projectInstalls.add(p.key)
    if (alreadyFound(p.key, p.path)) continue
    const d = describePlugin(p.path, { key: p.key, origin: 'claude-code', source: `Installed in Claude Code (${p.key.split('@')[1] ?? 'local'})`, nameHint: nameOfKey(p.key), marketplaceEntry: entryOf(p.key) }, contents)
    add({ ...d, gitCommit: p.gitCommit })
  }
  for (const dir of syncedPlugins(pluginsDir)) {
    const key = `synced:${path.basename(dir)}`
    if (alreadyFound(key, dir)) continue
    add(describePlugin(dir, { key, origin: 'synced', source: 'Synced from claude.ai by Claude Code' }, contents))
  }
  for (const dir of o.file.folders) {
    if (alreadyFound(`folder:${samePathKey(dir)}`, dir)) continue
    if (!isDir(dir)) continue
    add(describePlugin(dir, { key: `folder:${samePathKey(dir)}`, origin: 'folder', source: 'A folder you added' }, contents))
  }
  for (const m of market) {
    if (alreadyFound(m.key, m.path)) continue
    add(describePlugin(m.path, { key: m.key, origin: 'marketplace', source: `In the ${m.marketplace} marketplace (not installed in Claude Code)`, marketplaceEntry: m.entry }, contents))
  }
  // Approved plugins whose folder has gone still show, so you can turn them off.
  for (const a of o.file.approved) {
    if (seenKeys.has(a.key)) continue
    add({
      key: a.key,
      name: a.name,
      path: a.path,
      origin: a.key.startsWith('folder:') ? 'folder' : 'marketplace',
      source: 'Turned on earlier; its folder is gone',
      inventory: EMPTY_INVENTORY,
      runsPrograms: false,
      riskReasons: [],
      contextNames: 0,
      canEnable: false,
      cannotEnableReason: 'Its folder is gone.'
    })
  }
  const claudeCodeNames = new Set(found.filter((d) => d.origin === 'claude-code' && on.has(d.key)).map((d) => d.name))
  const usage = o.usage ?? {}
  const entries = found.map((d): PluginEntry => {
    const approval = o.file.approved.find((a) => a.key === d.key)
    const scope = scopeIn(approval, o.projectId)
    const claudeCodeOn = d.origin === 'claude-code' ? on.has(d.key) : false
    const offHere = isPluginOff(o.file, d.key, o.projectId)
    // Installed and available to this project: by Evani.App (shared, or kept with this
    // project), turned on in Claude Code, or synced from claude.ai.
    const installed = scope !== 'off' || claudeCodeOn || d.origin === 'synced'
    const canSwitch = scope !== 'off' || claudeCodeOn
    const onHere = installed && !(canSwitch && offHere)
    const active = scope !== 'off' && !offHere
    const hash = approval && active ? o.hashOf(approval.path) : null
    const missing = !!approval && active && hash === null
    const changed = !!approval && active && hash !== null && hash !== approval.pin.hash
    const duplicate = active && claudeCodeNames.has(d.name)
    const expected = (claudeCodeOn && !offHere) || d.origin === 'synced' || (active && !duplicate)
    let status = statusFor(d, { loadout: o.loadout, expected, changed, missing })
    if (duplicate && !claudeCodeOn) status = { state: 'none', text: 'Claude Code already loads a plugin with this name, so Evani.App doesn’t load it twice.' }
    // A synced plugin the chat didn't list just isn't on for this account: say nothing.
    if (d.origin === 'synced' && status.state === 'not-loaded') status = { state: 'none', text: '' }
    // Switched off here: what an earlier chat loaded no longer matters.
    if (installed && !onHere) status = { state: 'none', text: 'Off in this project from its next chat.' }
    const onlyHere = scope === 'project' || projectInstalls.has(d.key)
    const onlyReason = scope === 'project' ? 'Its folder is inside this project, so it stays with this project' : projectInstalls.has(d.key) ? 'Installed in Claude Code for this project only' : undefined
    const canUninstall = !!approval
    const uninstallNote = canUninstall ? undefined : d.origin === 'claude-code' ? 'Uninstalled with Claude Code (/plugin uninstall).' : d.origin === 'synced' ? 'Managed on claude.ai.' : undefined
    return {
      ...d,
      claudeCodeOn,
      scope,
      installed,
      onHere,
      canSwitch,
      onlyHere,
      ...(onlyReason ? { onlyReason } : {}),
      usedAt: pluginUsedAt(usage, d.name),
      canUninstall,
      ...(uninstallNote ? { uninstallNote } : {}),
      changed,
      gitCommit: d.gitCommit ?? approval?.pin.gitCommit,
      status
    }
  })
  const rank = (e: PluginEntry) => (e.installed || e.status.state === 'loaded' ? 0 : 1) * 10 + (ORDER[e.origin] ?? 9)
  return entries.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
}

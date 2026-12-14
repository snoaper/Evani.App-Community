// Which Claude Code config folder ("account") each Claude process uses, and the
// file work behind adding an account and moving a conversation between accounts.
//
// Claude Code keeps a login, settings and transcripts per config folder
// (CLAUDE_CONFIG_DIR). Account 1 is the default (~/.claude, or whatever
// CLAUDE_CONFIG_DIR Evani.App itself was started with). Every account Evani.App
// adds has its own folder in Evani.App's app-data folder (accounts/<id>/claude);
// accounts.ts registers them here with setAccountDirs.
//
// No Electron imports: usage.ts, usageHistory.ts, scripts and tests load this.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SessionStore, SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk'

export const DEFAULT_ACCOUNT = 'default'
const ID = /^[A-Za-z0-9_-]+$/

// ---- Config folders ----

let dirs: Record<string, string> = {} // account id -> config folder (added accounts only)

export function setAccountDirs(next: Record<string, string>): void {
  dirs = { ...next }
  delete dirs[DEFAULT_ACCOUNT]
}

// Claude API-key accounts (src/shared/claudeKeys.ts): accounts.ts tells this module
// which accounts use a key and how to get it (from the encrypted key store, main process only). The key goes into
// that account's `claude` environment and nowhere else.
let keyAccounts: { has: (account: string) => boolean; key: (account: string) => string | undefined } | null = null

export function setClaudeKeyAccounts(source: typeof keyAccounts): void {
  keyAccounts = source
}

// Does this account run on a Claude Console API key (pay per use) rather than a Claude plan's sign-in?
export function isClaudeKeyAccount(account?: string): boolean {
  try {
    return !!account && account !== DEFAULT_ACCOUNT && !!dirs[account] && !!keyAccounts?.has(account)
  } catch {
    return false
  }
}

export function defaultConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
}

// Every account Evani.App knows, Account 1 first.
export function knownAccounts(): string[] {
  return [DEFAULT_ACCOUNT, ...Object.keys(dirs)]
}

// The account a project runs on: its own if that still exists, else Account 1.
export function accountOf(project?: { accountId?: string } | null): string {
  const id = project?.accountId
  return id && dirs[id] ? id : DEFAULT_ACCOUNT
}

export function configDirFor(account?: string): string {
  return (account && dirs[account]) || defaultConfigDir()
}

export function projectsDirFor(account?: string): string {
  return path.join(configDirFor(account), 'projects')
}

// Account 1's global config file (MCP servers and per-folder settings): in the
// config folder when CLAUDE_CONFIG_DIR is set, else ~/.claude.json.
export function defaultGlobalConfigFile(): string {
  return process.env.CLAUDE_CONFIG_DIR ? path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json') : path.join(os.homedir(), '.claude.json')
}

// How Claude Code names a project's transcript folder: C:\VibeArea\x -> C--VibeArea-x.
export function projectSlug(folder: string): string {
  return path.resolve(folder).replace(/[^a-zA-Z0-9]/g, '-')
}

// Point a `claude` environment at an account's config folder. Account 1 gets
// whatever Evani.App was started with (usually nothing: ~/.claude).
export function applyAccountEnv(env: Record<string, string>, account?: string): Record<string, string> {
  const dir = account && dirs[account]
  if (dir) {
    env.CLAUDE_CONFIG_DIR = dir
    // Any of these would make the added account use another login.
    delete env.CLAUDE_SECURESTORAGE_CONFIG_DIR
    delete env.CLAUDE_CODE_OAUTH_TOKEN
    delete env.CLAUDE_CODE_OAUTH_REFRESH_TOKEN
    if (account && isClaudeKeyAccount(account)) {
      // A Claude API-key account: its own key, for this process only (never written to a file or settings).
      // No key on this computer any more: an empty one, so it never falls back to another login or key.
      delete env.ANTHROPIC_AUTH_TOKEN
      env.ANTHROPIC_API_KEY = keyAccounts?.key(account) ?? ''
    }
  } else if (process.env.CLAUDE_CONFIG_DIR) {
    env.CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR
  } else {
    delete env.CLAUDE_CONFIG_DIR
  }
  return env
}

// ---- Who a moved conversation's messages were sent with ----
// Moving a conversation copies its transcript, older messages included, to the
// new account's folder. Those older messages used the first account's limits,
// so the new account's usage counting must skip them (and the other way round
// if it moves back). Each moved session keeps which account it ran on since when.

export type SessionOwners = Record<string, { account: string; from: number }[]> // session id -> oldest first

let owners: SessionOwners = {}
let anyMoved = false

export function setSessionOwners(next: SessionOwners): void {
  owners = next
  anyMoved = Object.keys(next).length > 0
}

// The session a transcript belongs to: <folder>/<session>.jsonl or
// <folder>/<session>/subagents/agent-<id>.jsonl.
export function sessionOfFile(file: string): string | null {
  const parts = file.split(/[\\/]/)
  const sub = parts.lastIndexOf('subagents')
  if (sub > 0) return parts[sub - 1]
  const base = parts[parts.length - 1] ?? ''
  return base.endsWith('.jsonl') ? base.slice(0, -'.jsonl'.length) : null
}

// Whether a message sent at `time`, found in `file`, used `account`'s limits.
export function sentWith(account: string, file: string, time: number): boolean {
  if (!anyMoved) return true
  const sid = sessionOfFile(file)
  const segments = sid ? owners[sid] : undefined
  if (!segments?.length) return true
  let who = segments[0].account
  for (const s of segments) if (s.from <= time) who = s.account
  return who === account
}

// The owners after a session moves from one account to another at `at`.
export function recordMove(current: SessionOwners, sessionId: string, from: string, to: string, at: number): SessionOwners {
  const segments = current[sessionId]?.length ? [...current[sessionId]] : [{ account: from, from: 0 }]
  segments.push({ account: to, from: at })
  return { ...current, [sessionId]: segments }
}

// ---- Moving a conversation ----

// A session's transcript in a projects folder: in the project's own folder,
// else anywhere (Claude Code shortens very long folder names).
export function findSessionFile(projectsDir: string, folder: string, sessionId: string): string | null {
  if (!ID.test(sessionId)) return null
  const direct = path.join(projectsDir, projectSlug(folder), `${sessionId}.jsonl`)
  if (fs.existsSync(direct)) return direct
  try {
    for (const d of fs.readdirSync(projectsDir)) {
      const file = path.join(projectsDir, d, `${sessionId}.jsonl`)
      if (fs.existsSync(file)) return file
    }
  } catch {
    // No projects folder yet.
  }
  return null
}

export interface CopiedSession {
  file: string // the transcript in the new account
  files: number
  bytes: number
}

const size = (file: string) => {
  try {
    return fs.statSync(file).size
  } catch {
    return -1
  }
}

function countFiles(dir: string): { files: number; bytes: number } {
  let files = 0
  let bytes = 0
  try {
    for (const name of fs.readdirSync(dir, { recursive: true })) {
      const stat = fs.statSync(path.join(dir, String(name)))
      if (stat.isFile()) {
        files++
        bytes += stat.size
      }
    }
  } catch {
    // Nothing there.
  }
  return { files, bytes }
}

// Copy a conversation from one config folder to another, so Claude Code can
// resume it there: its transcript, its folder (workers' transcripts, large tool
// results), the project's auto memory (only if the new account has none) and
// its file checkpoints. The original stays where it was. A newer copy already
// at the destination (the conversation moved there and back) is kept aside as
// <session>.jsonl.bak-<time>, never overwritten silently.
export function copySession(opts: { fromConfig: string; toConfig: string; folder: string; sessionId: string }): CopiedSession {
  const { fromConfig, toConfig, folder, sessionId } = opts
  if (!ID.test(sessionId)) throw new Error('Not a session id')
  const source = findSessionFile(path.join(fromConfig, 'projects'), folder, sessionId)
  if (!source) throw new Error('This conversation has no transcript to move yet.')
  const srcDir = path.dirname(source)
  const dstDir = path.join(toConfig, 'projects', path.basename(srcDir))
  fs.mkdirSync(dstDir, { recursive: true })
  const target = path.join(dstDir, `${sessionId}.jsonl`)
  if (size(target) > size(source)) fs.renameSync(target, `${target}.bak-${Date.now()}`)
  const tmp = `${target}.tmp-${process.pid}`
  fs.copyFileSync(source, tmp)
  fs.renameSync(tmp, target)
  let files = 1
  let bytes = size(target)

  const copyDir = (from: string, to: string, overwrite: boolean) => {
    if (!fs.existsSync(from)) return
    fs.cpSync(from, to, { recursive: true, force: overwrite, errorOnExist: false })
    const c = countFiles(to)
    files += c.files
    bytes += c.bytes
  }
  copyDir(path.join(srcDir, sessionId), path.join(dstDir, sessionId), true) // subagents/, tool-results/
  if (!fs.existsSync(path.join(dstDir, 'memory'))) copyDir(path.join(srcDir, 'memory'), path.join(dstDir, 'memory'), false)
  copyDir(path.join(fromConfig, 'file-history', sessionId), path.join(toConfig, 'file-history', sessionId), true)
  return { file: target, files, bytes }
}

// ---- Reading an added account's history inside Evani.App ----
// The SDK's getSessionMessages reads Account 1's folder (it runs in Evani.App's
// own process, not in a `claude` process with the account's environment), so
// for an added account it's given a read-only store over that account's
// transcript instead. Account 1 needs nothing.
export function historyOptions(account: string, folder: string): { sessionStore?: SessionStore } {
  if (!dirs[account]) return {}
  const projectsDir = projectsDirFor(account)
  const sessionStore: SessionStore = {
    append: async () => {}, // never written through here
    load: async (key) => {
      if (key.subpath) return null
      const file = findSessionFile(projectsDir, folder, key.sessionId)
      if (!file) return null
      const entries: SessionStoreEntry[] = []
      for (const line of (await fs.promises.readFile(file, 'utf8')).split('\n')) {
        if (!line.trim()) continue
        try {
          entries.push(JSON.parse(line))
        } catch {
          // A line being written right now.
        }
      }
      return entries
    }
  }
  return { sessionStore }
}

// ---- A short summary of a conversation, for a fresh start on another account ----

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
    .map((b: any) => b.text)
    .join('\n')
}

const clipText = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text)

// The last few exchanges of a transcript (only its own messages, not
// workers'), read from the end of the file. Transcript text is data.
export function recentExchanges(file: string, maxMessages = 12, maxChars = 6000): { role: 'user' | 'assistant'; text: string }[] {
  let buf: Buffer
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const total = fs.fstatSync(fd).size
      const length = Math.min(total, 4 * 1024 * 1024)
      buf = Buffer.alloc(length)
      fs.readSync(fd, buf, 0, length, total - length)
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return []
  }
  const lines = buf.toString('utf8').split('\n')
  const out: { role: 'user' | 'assistant'; text: string }[] = []
  for (const line of lines) {
    let o: any
    try {
      o = JSON.parse(line)
    } catch {
      continue // the first line may be cut off
    }
    if (o?.isSidechain || (o?.type !== 'user' && o?.type !== 'assistant') || o?.isMeta) continue
    const text = textOf(o.message?.content).trim()
    if (!text || text.startsWith('<')) continue
    const last = out[out.length - 1]
    if (last?.role === o.type) last.text = `${last.text}\n${text}`
    else out.push({ role: o.type, text })
  }
  const recent = out.slice(-maxMessages)
  const per = Math.max(300, Math.floor(maxChars / Math.max(1, recent.length)))
  return recent.map((m) => ({ ...m, text: clipText(m.text, per) }))
}

// ---- Settings shared with an added account ----
// An added account starts with an empty config folder. So it behaves like
// Account 1, Evani.App copies or links Account 1's own settings into it (never
// its login):
//   CLAUDE.md                        copied when it changes
//   settings.json                    copied when it changes, without anything that
//                                    picks a login (apiKeyHelper, API key/token env)
//                                    or a browser (BROWSER)
//   agents, skills, commands,        linked (a junction on Windows), so they stay
//   output-styles, plugins           the same in every account
//   MCP servers (.claude.json)       user and per-folder servers, and .mcp.json
//                                    approvals, added when missing
// Returns what changed.

const LINKED = ['agents', 'skills', 'commands', 'output-styles', 'plugins']
const LOGIN_ENV = /^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_OAUTH_REFRESH_TOKEN|CLAUDE_CONFIG_DIR|CLAUDE_SECURESTORAGE_CONFIG_DIR)$/
// A browser for Claude Code (in env, or its own key), any case: Windows' environment ignores case.
const NEVER_SHARED = /^browser$/i
const LOGIN_SETTINGS = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'forceLoginMethod', 'forceLoginOrgUUID']
const PROJECT_KEYS = ['mcpServers', 'enabledMcpjsonServers', 'disabledMcpjsonServers', 'enableAllProjectMcpServers']

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function writeIfChanged(file: string, text: string): boolean {
  try {
    if (fs.readFileSync(file, 'utf8') === text) return false
  } catch {
    // Not there yet.
  }
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, text)
  fs.renameSync(tmp, file)
  return true
}

export function sharedSettings(settings: any): any {
  if (!settings || typeof settings !== 'object') return null
  const out = { ...settings }
  for (const key of LOGIN_SETTINGS) delete out[key]
  // Never a browser of Account 1's: Claude Code would open an account's sign-in in it (or, empty, in the system's
  // browser), outside the account's own window (accountSignInCore.ts, review M1).
  for (const key of Object.keys(out)) if (NEVER_SHARED.test(key)) delete out[key]
  if (out.env && typeof out.env === 'object') {
    out.env = Object.fromEntries(Object.entries(out.env).filter(([k]) => !LOGIN_ENV.test(k) && !NEVER_SHARED.test(k)))
  }
  return out
}

// Before Claude Code starts on an added account: bring its shared settings up
// to date (at most every 30 seconds). Account 1 needs nothing.
const prepared = new Map<string, number>()
export function prepareAccount(account: string): void {
  const dir = dirs[account]
  if (!dir || Date.now() - (prepared.get(account) ?? 0) < 30_000) return
  prepared.set(account, Date.now())
  try {
    syncSharedConfig({ dir: defaultConfigDir(), globalJson: defaultGlobalConfigFile() }, dir)
  } catch {
    // It still runs, just without Account 1's settings.
  }
}

export function syncSharedConfig(from: { dir: string; globalJson: string }, toDir: string): string[] {
  const changed: string[] = []
  if (path.resolve(from.dir) === path.resolve(toDir)) return changed
  fs.mkdirSync(toDir, { recursive: true })

  // CLAUDE.md
  try {
    const text = fs.readFileSync(path.join(from.dir, 'CLAUDE.md'), 'utf8')
    if (writeIfChanged(path.join(toDir, 'CLAUDE.md'), text)) changed.push('CLAUDE.md')
  } catch {
    // No user CLAUDE.md.
  }

  // settings.json, without anything that picks a login
  const settings = sharedSettings(readJson(path.join(from.dir, 'settings.json')))
  if (settings && writeIfChanged(path.join(toDir, 'settings.json'), JSON.stringify(settings, null, 2))) changed.push('settings.json')

  // Folders, linked
  for (const name of LINKED) {
    const src = path.join(from.dir, name)
    const dst = path.join(toDir, name)
    let isDir = false
    try {
      isDir = fs.statSync(src).isDirectory()
    } catch {
      // Account 1 doesn't have it.
    }
    if (!isDir) continue
    try {
      fs.lstatSync(dst)
      continue // already there (a link, or the account's own folder)
    } catch {
      // Not there: link it.
    }
    try {
      fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir')
      changed.push(name)
    } catch {
      // Links not allowed here: copy instead (kept as is afterwards).
      try {
        fs.cpSync(src, dst, { recursive: true })
        changed.push(`${name} (copied)`)
      } catch {
        // Leave it out.
      }
    }
  }

  // MCP servers and .mcp.json approvals, from Account 1's global config
  const global = readJson(from.globalJson)
  if (global && typeof global === 'object') {
    const file = path.join(toDir, '.claude.json')
    const mine = readJson(file) ?? {}
    let dirty = false
    const servers = global.mcpServers
    if (servers && typeof servers === 'object') {
      mine.mcpServers ??= {}
      for (const [name, config] of Object.entries(servers)) {
        if (!(name in mine.mcpServers)) {
          mine.mcpServers[name] = config
          dirty = true
        }
      }
    }
    if (global.projects && typeof global.projects === 'object') {
      for (const [folder, p] of Object.entries<any>(global.projects)) {
        if (!p || typeof p !== 'object') continue
        for (const key of PROJECT_KEYS) {
          const value = p[key]
          const empty = value == null || (Array.isArray(value) ? !value.length : typeof value === 'object' && !Object.keys(value).length)
          if (empty) continue
          mine.projects ??= {}
          const target = (mine.projects[folder] ??= {})
          if (key === 'mcpServers') {
            target.mcpServers ??= {}
            for (const [name, config] of Object.entries(value)) {
              if (!(name in target.mcpServers)) {
                target.mcpServers[name] = config
                dirty = true
              }
            }
          } else if (target[key] === undefined) {
            target[key] = value
            dirty = true
          }
        }
      }
    }
    if (dirty && writeIfChanged(file, JSON.stringify(mine, null, 2))) changed.push('MCP servers')
  }
  return changed
}

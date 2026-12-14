// A remote MCP server signed in on an OpenAI usage account (TOOL-37). Each ChatGPT sign-in account has its own Codex
// folder (its CODEX_HOME; codexAccountFolders.ts gives the folder and nothing else of the account), so an MCP server's
// browser (OAuth) sign-in is per account, as it is per Claude account. Evani.App:
//
//   - registers the server in that folder's config.toml, switched off ([mcp_servers.<name>] url = …, enabled = false),
//     and lists it in the folder's evani-mcp-servers.json as one of its own; Codex sessions in a project switch it on
//     only where that project's servers start (codexProjectMcp.ts, REPO-18), so it never starts anywhere else;
//   - runs Codex's own sign-in (`codex mcp login <name>`) in that folder on the owner's click: Codex opens the sign-in
//     page in his browser, listens for the answer itself and keeps the sign-in in that folder's own file
//     (mcp_oauth_credentials_store="file", as cli_auth_credentials_store: never the Windows keyring, which every Codex
//     folder on this PC would share);
//   - reads where it is signed in from `codex mcp list --json` (its auth_status), never from the stored sign-in.
// No token is read, copied, printed or moved between folders or accounts; Codex runs with no key or token of Evani.App's
// in its environment (codexRunOptions), and an address that carries a key is never written into a folder.
//
// Pure (no Electron): tests/codexMcpProfile.test.mjs. mcpSignIn.ts wires it to the accounts, the card and the tab.

import fs from 'node:fs'
import path from 'node:path'
import type { McpSignInState } from '../shared/mcpShared'
import { codexWorkerEnv } from './codexGuardCore'
import { redactMcpText } from './mcpFixCore'

export const CODEX_MCP_REGISTRY = 'evani-mcp-servers.json'
// Codex keeps an MCP server's OAuth sign-in in its own folder's file, not the Windows keyring every folder shares.
export const CODEX_MCP_FILE_STORE = 'mcp_oauth_credentials_store="file"'
export const CODEX_MCP_LOGIN_WAIT_MS = 5 * 60_000

const NAME = /^[A-Za-z0-9_-]{1,48}$/
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)

export type ManagedServers = Record<string, { url: string; at: number }>

// The servers Evani.App registered in this Codex folder: name -> address and when. Missing or unreadable: none.
export function readManagedMcp(home: string): ManagedServers {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(home, CODEX_MCP_REGISTRY), 'utf8').replace(/^﻿/, ''))
    const out: ManagedServers = {}
    if (isObj(v?.servers))
      for (const [name, s] of Object.entries<any>(v.servers))
        if (NAME.test(name) && isObj(s) && typeof s.url === 'string') out[name] = { url: s.url, at: typeof s.at === 'number' ? s.at : 0 }
    return out
  } catch {
    return {}
  }
}

// The server settings a Codex folder can take for a browser sign-in: an http(s) address with no headers (a server that
// signs in with a key gets its key from the project at each start instead, codexProjectMcp.ts). Else a plain reason.
export function codexRemoteServer(name: string, config: Record<string, any> | undefined): { url: string } | { error: string } {
  if (!NAME.test(name)) return { error: `“${name}” isn’t a name Codex takes for a server` }
  if (!config || typeof config.url !== 'string') return { error: `“${name}” isn’t a server this project reaches by address` }
  const type = typeof config.type === 'string' ? config.type : 'http'
  if (type !== 'http') return { error: `“${name}” is an ${type.toUpperCase()} server, and Codex only reaches servers over HTTP` }
  if (isObj(config.headers) && Object.keys(config.headers).length) return { error: `“${name}” signs in with a key, not in the browser, so there is nothing to sign in on an OpenAI account` }
  let url: URL
  try {
    url = new URL(config.url)
  } catch {
    return { error: `“${name}” has no usable address` }
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /["\\\r\n]/.test(config.url)) return { error: `“${name}” has no usable address` }
  // A key in the address (?api_key=…, a token-like value) would be copied into every account's Codex folder: refused, as
  // Codex sessions refuse it for a project's own servers (codexProjectMcp.ts plainArg).
  if (redactMcpText(config.url) !== config.url) return { error: `“${name}” has a key in its address, so it signs in with that key, not in the browser; Evani.App won’t copy it into an OpenAI account` }
  return { url: config.url }
}

// The same server address, written with or without a trailing slash or in another case.
export function sameCodexAddress(a: string, b: string): boolean {
  const norm = (u: string) => String(u ?? '').replace(/\/+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

// ---- config.toml ----

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// A table header line for this server or one of its sub-tables ([mcp_servers.x], [mcp_servers."x"], [mcp_servers.x.env]).
const headerRe = (name: string) => new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*(?:${esc(name)}|"${esc(name)}"|'${esc(name)}')\\s*(?:\\.[^\\]]*)?\\]\\s*(?:#.*)?$`)
const anyHeader = /^\s*\[/
const MARK = '# Added by Evani.App (TOOL-37): switched on only in the projects that use it.'

export type RegisterOutcome = 'added' | 'updated' | 'same' | 'owner' | 'owner-other-address'

// Adds (or, when it is Evani.App's own, updates) the server in a Codex folder's config.toml text. A server of that name the
// owner set up himself (not in Evani.App's list) is left exactly as it is: 'owner' when it has the same address (it is
// signed in as it stands), 'owner-other-address' otherwise. Another way of writing it that this can't read safely
// (a dotted key, an inline table under [mcp_servers]) counts as the owner's.
export function registerInCodexConfig(text: string, name: string, url: string, managed: boolean): { text: string; outcome: RegisterOutcome } {
  const lines = String(text ?? '').replace(/^﻿/, '').split(/\r?\n/)
  const head = headerRe(name)
  const starts = lines.map((l, i) => (head.test(l) ? i : -1)).filter((i) => i >= 0)
  const dotted = new RegExp(`(^|[\\s.\\[])mcp_servers\\s*\\.\\s*(?:${esc(name)}|"${esc(name)}")\\s*[.=]`)
  const inline = (() => {
    let inServers = false
    for (const l of lines) {
      if (anyHeader.test(l)) inServers = /^\s*\[\s*mcp_servers\s*\]/.test(l)
      else if (inServers && new RegExp(`^\\s*(?:${esc(name)}|"${esc(name)}")\\s*=`).test(l)) return true
    }
    return false
  })()
  const block = [MARK, `[mcp_servers.${name}]`, `url = ${JSON.stringify(url)}`, 'enabled = false']
  if (!starts.length) {
    if (inline || lines.some((l) => !anyHeader.test(l) && dotted.test(l))) return { text, outcome: sameAddressIn(lines.join('\n'), url) ? 'owner' : 'owner-other-address' }
    const body = lines.join('\n').replace(/\s+$/, '')
    return { text: `${body ? `${body}\n\n` : ''}${block.join('\n')}\n`, outcome: 'added' }
  }
  // Its lines: from the first header to the next header that isn't one of its own sub-tables.
  const ranges: [number, number][] = starts.map((s) => {
    let e = s + 1
    while (e < lines.length && !anyHeader.test(lines[e])) e++
    return [s, e]
  })
  const ownText = ranges.map(([s, e]) => lines.slice(s, e).join('\n')).join('\n')
  if (!managed) return { text, outcome: sameAddressIn(ownText, url) ? 'owner' : 'owner-other-address' }
  const urlLine = /^\s*url\s*=\s*"([^"]*)"/m.exec(ownText)?.[1]
  const enabledLine = /^\s*enabled\s*=\s*(true|false)/m.exec(ownText)?.[1]
  if (ranges.length === 1 && urlLine === url && enabledLine === 'false' && lines[ranges[0][0] - 1]?.trim() === MARK) return { text, outcome: 'same' }
  const drop = new Set<number>()
  for (const [s, e] of ranges) for (let i = s; i < e; i++) drop.add(i)
  for (const [s] of ranges) if (lines[s - 1]?.trim() === MARK) drop.add(s - 1)
  const at = Math.min(...[...drop])
  const kept = lines.filter((_, i) => !drop.has(i))
  kept.splice(at, 0, ...block, '')
  return { text: `${kept.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '')}\n`, outcome: 'updated' }
}

function sameAddressIn(text: string, url: string): boolean {
  return [...text.matchAll(/url\s*=\s*"([^"]*)"/g)].some((m) => sameCodexAddress(m[1], url))
}

// Registers the server in this Codex folder (its config.toml and Evani.App's list there). Writes only Evani.App's own
// lines; the folder's sign-ins are never opened. Throws a plain reason when the owner already has another server of that
// name there.
export function registerCodexMcp(home: string, name: string, url: string, now: number, baseConfig: string): RegisterOutcome {
  fs.mkdirSync(home, { recursive: true })
  const file = path.join(home, 'config.toml')
  let text = baseConfig
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    // A new folder: Evani.App's usual config first.
  }
  const managed = readManagedMcp(home)
  const r = registerInCodexConfig(text, name, url, !!managed[name])
  if (r.outcome === 'owner-other-address') throw new Error(`this account’s Codex already has its own “${name}” server with another address, so Evani.App left it alone`)
  if (r.outcome === 'added' || r.outcome === 'updated') atomicWrite(file, r.text)
  if (r.outcome !== 'owner') atomicWrite(path.join(home, CODEX_MCP_REGISTRY), JSON.stringify({ version: 1, servers: { ...managed, [name]: { url, at: managed[name]?.url === url ? managed[name].at : now } } }, null, 2))
  return r.outcome
}

function atomicWrite(file: string, text: string): void {
  const tmp = `${file}.evani-tmp`
  fs.writeFileSync(tmp, text)
  fs.renameSync(tmp, file)
}

// ---- Status ----

// Every server's sign-in state in a Codex folder, from `codex mcp list --json`: name and auth_status only. The rest of
// Codex's answer (addresses, headers, env of the owner's own servers) is dropped here, so nothing else is kept.
export function codexMcpStatesOf(listJson: string): Record<string, McpSignInState> {
  const out: Record<string, McpSignInState> = {}
  try {
    const rows: unknown = JSON.parse(listJson)
    if (!Array.isArray(rows)) return out
    for (const row of rows) {
      if (!isObj(row) || typeof row.name !== 'string' || !NAME.test(row.name) || row.name in out) continue
      const s = String(row.auth_status ?? '')
      if (s === 'o_auth' || s === 'bearer_token') out[row.name] = 'signed-in'
      else if (s === 'not_logged_in') out[row.name] = 'needs-sign-in'
    }
  } catch {
    // Not Codex's list: nothing known.
  }
  return out
}

// One server's sign-in state in a Codex folder (codexMcpStatesOf). Undefined: not there, or Codex says nothing that
// means signed in or out.
export function codexMcpStateOf(listJson: string, name: string): McpSignInState | undefined {
  const states = codexMcpStatesOf(listJson)
  return Object.prototype.hasOwnProperty.call(states, name) ? states[name] : undefined
}

// ---- The sign-in ----

// Codex's own commands, run in the account's Codex folder (CODEX_HOME), from that folder (no project's settings).
export const codexMcpLoginArgs = (name: string): string[] => ['mcp', 'login', name, '-c', CODEX_MCP_FILE_STORE]
export const codexMcpListArgs = (): string[] => ['mcp', 'list', '--json', '-c', CODEX_MCP_FILE_STORE]

export type CodexRun = (args: string[], o: { timeoutMs: number; signal?: AbortSignal }) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut?: boolean }>

// How Codex's own commands run for one account: in its own folder, from that folder (no project's settings), hidden,
// with only the plain names a Codex worker's environment keeps (codexWorkerEnv: never a key, token or sign-in of
// Evani.App's, a project's or another account's) and CODEX_HOME set to this account's folder alone.
export function codexRunOptions(home: string, from: NodeJS.ProcessEnv, o: { timeoutMs: number; signal?: AbortSignal }) {
  return {
    cwd: home,
    env: codexWorkerEnv(from, { CODEX_HOME: home }),
    timeout: o.timeoutMs,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
    ...(o.signal ? { signal: o.signal } : {})
  }
}

export type CodexSignInOutcome = { account: string; ok: true; already?: boolean } | { account: string; ok: false; why: string }

// Codex's words can carry the sign-in page's address (its state and challenge) or a token; none of it is shown. The
// reason goes to the chat and the MCP & plugins tab.
const plainCodexError = (s: string): string => {
  const line = String(s ?? '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^Error:\s*/i, '').trim())
    .find((l) => l && !/^caused by/i.test(l) && !/https?:\/\//i.test(l))
  return redactMcpText(line ?? '').replace(/(access_token|refresh_token|code|token|secret|state|code_challenge)=[^&\s]+/gi, '$1=…').slice(0, 200) || 'Codex didn’t say why'
}

// One OpenAI account: register the server in its Codex folder, run Codex's own sign-in there (the owner signs in in the
// browser Codex opens), then read back that it is signed in. Never throws.
export async function signInCodexAccount(o: {
  account: string
  home: string
  server: string
  config: Record<string, any> | undefined
  run: CodexRun
  baseConfig: string
  now?: () => number
  waitMs?: number
  signal?: AbortSignal
}): Promise<CodexSignInOutcome> {
  const fit = codexRemoteServer(o.server, o.config)
  if ('error' in fit) return { account: o.account, ok: false, why: fit.error }
  try {
    registerCodexMcp(o.home, o.server, fit.url, (o.now ?? Date.now)(), o.baseConfig)
  } catch (e) {
    return { account: o.account, ok: false, why: plainCodexError((e as Error).message) }
  }
  const before = await o.run(codexMcpListArgs(), { timeoutMs: 20_000, ...(o.signal ? { signal: o.signal } : {}) }).catch(() => null)
  if (before && before.code === 0 && codexMcpStateOf(before.stdout, o.server) === 'signed-in') return { account: o.account, ok: true, already: true }
  if (o.signal?.aborted) return { account: o.account, ok: false, why: 'it was stopped' }
  let r: Awaited<ReturnType<CodexRun>>
  try {
    // A new sign-in can select a different ChimpVibe account in the same
    // Codex folder. Retire the previous binding before starting that login.
    if (o.server === 'chimpvibe') {
      const managed = readManagedMcp(o.home)
      const entry = managed[o.server]
      if (entry?.url === fit.url) {
        entry.at = Math.max(entry.at + 1, (o.now ?? Date.now)())
        atomicWrite(path.join(o.home, CODEX_MCP_REGISTRY), JSON.stringify({ version: 1, servers: managed }, null, 2))
      }
    }
    r = await o.run(codexMcpLoginArgs(o.server), { timeoutMs: o.waitMs ?? CODEX_MCP_LOGIN_WAIT_MS, ...(o.signal ? { signal: o.signal } : {}) })
  } catch (e) {
    return { account: o.account, ok: false, why: plainCodexError((e as Error).message) }
  }
  if (r.timedOut) return { account: o.account, ok: false, why: 'the sign-in wasn’t finished in the browser in time' }
  if (r.code !== 0) return { account: o.account, ok: false, why: `Codex couldn’t sign it in (${plainCodexError(r.stderr || r.stdout)})` }
  const after = await o.run(codexMcpListArgs(), { timeoutMs: 20_000 }).catch(() => null)
  const state = after && after.code === 0 ? codexMcpStateOf(after.stdout, o.server) : undefined
  if (state === 'needs-sign-in') return { account: o.account, ok: false, why: 'Codex finished, but says it still isn’t signed in' }
  return { account: o.account, ok: true }
}

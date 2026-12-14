// Signing an MCP server in on each usage account (the rule: TOOL-37 in the Evani Bible).
//
// Every usage account has its own Claude Code config folder (accountDirs.ts), so an MCP server's
// browser (OAuth) sign-in is per account: signed in on Account 1 says nothing about Account 3. A
// session on an account where it isn't signed in can't use its tools, and a non-interactive helper
// can't run the sign-in itself ("This session is non-interactive, so Claude cannot run the OAuth flow
// here"). So Evani.App runs Claude Code's own sign-in for it, the same one /mcp's Authenticate runs:
//
//   - a short Claude Code session on that account (its CLAUDE_CONFIG_DIR) that never sends a prompt
//     (no model turn, no tokens), in the project's folder with the servers a session there gets;
//   - the Agent SDK's mcpAuthenticate(server): Claude Code starts the server's normal OAuth flow, with
//     its own callback listener on this PC, and hands back the sign-in page's address;
//   - Evani.App opens that page in the owner's browser; he signs in; the browser comes back to Claude
//     Code's listener, and Claude Code stores the sign-in in that account's folder itself;
//   - Evani.App waits until the server reports "connected" there (or gives up after a while), then
//     closes the session.
// Evani.App never reads, copies, prints or moves a token. What it reads to know where a server still
// needs signing in is Claude Code's mcp-needs-auth-cache.json in each account's folder: server names and
// times only. What it keeps itself (mcp-signins.json) is when a sign-in it ran finished: names and times.
//
// Pure (no Electron): tests/mcpSignIn.test.mjs. mcpSignIn.ts wires it to the SDK, the browser, the
// chat's card, the MCP & plugins tab and placement.

import fs from 'node:fs'
import path from 'node:path'
import { mcpToolName } from '../shared/mcpShared'
import type { McpAccountSignIn, McpSignInState } from '../shared/mcpShared'

export const NEEDS_AUTH_FILE = 'mcp-needs-auth-cache.json'

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)

// Claude Code's "needs sign-in" marks in one account's folder: server name -> when it was marked.
// Only this one file is read; a missing or unreadable file is no marks.
export function readNeedsAuth(configDir: string): Record<string, number> {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(configDir, NEEDS_AUTH_FILE), 'utf8').replace(/^﻿/, ''))
    const out: Record<string, number> = {}
    if (isObj(v)) for (const [name, mark] of Object.entries(v)) if (isObj(mark) && typeof mark.timestamp === 'number' && Number.isFinite(mark.timestamp)) out[name] = mark.timestamp
    return out
  } catch {
    return {}
  }
}

// Evani.App's own record of the sign-ins it ran that finished: account -> server -> when. Names and times only.
export type SignInRecord = Record<string, Record<string, number>>

export function readSignInRecord(file: string): SignInRecord {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'))
    const out: SignInRecord = {}
    if (isObj(v?.accounts))
      for (const [account, servers] of Object.entries<any>(v.accounts))
        if (isObj(servers)) out[account] = Object.fromEntries(Object.entries(servers).filter(([, t]) => typeof t === 'number' && Number.isFinite(t))) as Record<string, number>
    return out
  } catch {
    return {}
  }
}

export function noteSignedIn(record: SignInRecord, account: string, server: string, at: number): SignInRecord {
  return { ...record, [account]: { ...(record[account] ?? {}), [server]: at } }
}

// One account's state for one server: a "needs sign-in" mark newer than Evani.App's last finished sign-in
// there means it needs signing in; a finished sign-in with no newer mark means signed in; neither, not tried.
export function accountStateFor(mark: number | undefined, signedAt: number | undefined): McpSignInState {
  if (mark !== undefined && (signedAt === undefined || mark > signedAt)) return 'needs-sign-in'
  if (signedAt !== undefined) return 'signed-in'
  return 'not-tried'
}

export interface AccountDir {
  id: string
  label: string
  dir: string // its CLAUDE_CONFIG_DIR
}

export function mcpAccountStates(server: string, accounts: readonly AccountDir[], record: SignInRecord, read: (dir: string) => Record<string, number> = readNeedsAuth): McpAccountSignIn[] {
  return accounts.map((a) => {
    const mark = read(a.dir)[server]
    const signedAt = record[a.id]?.[server]
    const state = accountStateFor(mark, signedAt)
    const since = state === 'needs-sign-in' ? mark : state === 'signed-in' ? signedAt : undefined
    return { id: a.id, label: a.label, state, ...(since !== undefined ? { since } : {}) }
  })
}

const listWords = (labels: readonly string[]): string => (labels.length <= 1 ? labels.join('') : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`)

// The tab's line: "Needs sign-in on Account 2 and Account 3" (empty when none needs it).
export function needsSignInWords(states: readonly McpAccountSignIn[]): string {
  const need = states.filter((s) => s.state === 'needs-sign-in').map((s) => s.label)
  return need.length ? `Needs sign-in on ${listWords(need)}` : ''
}

// The accounts "Sign in on all accounts" walks through, in order: those that need it, then those not tried
// yet (a sign-in there is harmless and saves the next job a failed start). Signed-in ones are left alone.
// `openai`: OpenAI accounts (their Codex folders, codexMcpProfileCore.ts) join only where the server was set up and
// needs signing in again; a fresh one is signed in only when it is named.
export function accountsToSignIn(states: readonly McpAccountSignIn[], openai: ReadonlySet<string> = new Set()): string[] {
  const claude = states.filter((s) => !openai.has(s.id))
  return [...states.filter((s) => s.state === 'needs-sign-in'), ...claude.filter((s) => s.state === 'not-tried')].map((s) => s.id)
}

// An OpenAI account's state for one server: set up in its Codex folder or not, what Codex last said there
// (`codex mcp list`, codexMcpStateOf), and when a sign-in Evani.App ran there finished.
export function codexAccountState(o: { registered: boolean; listed?: McpSignInState; signedAt?: number }): McpSignInState {
  if (!o.registered) return 'not-tried'
  if (o.listed) return o.listed
  return o.signedAt !== undefined ? 'signed-in' : 'not-tried'
}

// A newer sign-in request for the same server in the same project: the card still up is withdrawn and a new one raised
// when it names other accounts ("on #3 OpenAI" after a card for two Claude accounts); the same accounts keep the card.
export function signInCardChange(up: readonly string[] | undefined, wanted: readonly string[]): 'new' | 'keep' | 'replace' {
  if (!up) return 'new'
  const a = new Set(up)
  return a.size === new Set(wanted).size && wanted.every((x) => a.has(x)) ? 'keep' : 'replace'
}

// ---- Which servers a job needs ----

// The project's remote servers a worker's brief names (as a word, or in a tool name mcp__<name>__), or the
// "require authentication" line a helper hit for it. Only these decide placement; nothing else is guessed.
// A path or a file name is not the server (see TOOL-37): Holy Hell, 2026-11-20,
// "their JavaScript copy under game\chimpvibe\" kept two briefs that never use the ChimpVibe server off every account
// but the one signed in to it, and that one was at 100% (serverMentionIsPath).
export function serversNeededBy(prompt: string | null | undefined, remoteServers: readonly string[]): string[] {
  const text = String(prompt ?? '')
  if (!text) return []
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return remoteServers.filter((name) => {
    if (!name) return false
    if (text.includes(`mcp__${mcpToolName(name)}__`)) return true
    for (const m of text.matchAll(new RegExp(`(^|[^a-z0-9_-])(${esc(name)})(?=$|[^a-z0-9_-])`, 'gi'))) {
      const at = (m.index ?? 0) + m[1].length
      if (!serverMentionIsPath(text, at, at + m[2].length)) return true
    }
    return false
  })
}
// Is the name at text[start, end) a path or a file name rather than the server? Right next to a path separator
// ("game\chimpvibe\", "src/chimpvibe"), part of a dotted name ("chimpvibe.js", "pkg.chimpvibe"), or called a folder,
// directory or file ("the chimpvibe folder").
const PATH_SEP = /[\\/]/
export function serverMentionIsPath(text: string, start: number, end: number): boolean {
  const before = text[start - 1] ?? ''
  const after = text[end] ?? ''
  if (PATH_SEP.test(before) || PATH_SEP.test(after)) return true
  if (before === '.' && /[A-Za-z0-9_-]/.test(text[start - 2] ?? '')) return true
  if (after === '.' && /^\.[A-Za-z][A-Za-z0-9]{0,5}\b/.test(text.slice(end))) return true
  if (/^\s+(?:folder|directory|dir|subfolder|path|file|files|repo|repository|package)\b/i.test(text.slice(end))) return true
  return false
}

// Placement (claudePlacement.ts placeClaude): the accounts to keep a job off, in two tries. First, when some
// account is known signed in for every server the job needs, only those (every other is avoided); then, if
// that holds the job, every account except those where a needed server is marked "needs sign-in".
// `allNeed`: every account needs a sign-in for one of them, so the job can't use it anywhere: the sign-in card.
export function mcpPlacementAvoid(
  needed: readonly string[],
  statesOf: (server: string) => readonly McpAccountSignIn[],
  accounts: readonly string[]
): { strict: string[]; loose: string[]; allNeed: string[] } {
  if (!needed.length || !accounts.length) return { strict: [], loose: [], allNeed: [] }
  const need = new Set<string>()
  const signed = new Set<string>(accounts)
  const allNeed: string[] = []
  for (const server of needed) {
    const states = statesOf(server)
    const byId = new Map(states.map((s) => [s.id, s.state]))
    for (const a of accounts) {
      const s = byId.get(a) ?? 'not-tried'
      if (s === 'needs-sign-in') need.add(a)
      if (s !== 'signed-in') signed.delete(a)
    }
    if (accounts.every((a) => byId.get(a) === 'needs-sign-in')) allNeed.push(server)
  }
  const loose = accounts.filter((a) => need.has(a))
  const strict = signed.size ? accounts.filter((a) => !signed.has(a)) : loose
  return { strict, loose, allNeed }
}

// The plain hold when a job's MCP server needs signing in on every account (placement starts nothing then).
export const MCP_SIGN_IN_HOLD_PREFIX = 'Needs an MCP sign-in first'
export const mcpSignInHold = (servers: readonly string[]): string =>
  `${MCP_SIGN_IN_HOLD_PREFIX}: ${listWords(servers.map((s) => `"${s}"`))} ${servers.length > 1 ? 'need' : 'needs'} signing in on every account in your Claude bundle, so a session started now couldn't use ${servers.length > 1 ? 'them' : 'it'}. ` +
  'Nothing was started. A sign-in card is in the chat for the owner; start this worker again once one account is signed in (Evani.App then starts it there).'

// ---- The card ----

export const SIGN_IN_ALL = 'Sign in on all accounts'
export const SIGN_IN_NOT_NOW = 'Not now'

export interface SignInCard {
  label: string
  detail: string
  raw: string
  allowLabel: string
  declineLabel: string
}

// The card the owner sees (the orchestrator's mcp_add on a server already here, or placement finding it needs
// signing in everywhere). One button walks through the accounts one by one.
export function signInCardOf(server: string, labels: readonly string[], projectName: string, askerName: string, o: { openai?: readonly string[] } = {}): SignInCard {
  const where = listWords(labels)
  const one = labels.length === 1
  // `openai`: the labels that are OpenAI accounts (Codex's own sign-in in that account's Codex folder).
  const openai = (o.openai ?? []).filter((l) => labels.includes(l))
  const how =
    openai.length === labels.length
      ? 'How: Codex’s own sign-in (codex mcp login) in each OpenAI account’s own Codex folder'
      : openai.length
        ? `How: Claude Code’s own sign-in (as /mcp Authenticate) in each Claude account’s own folder; Codex’s own sign-in (codex mcp login) in ${listWords(openai)}’s own Codex folder`
        : 'How: Claude Code’s own sign-in (as /mcp Authenticate), in each account’s own folder'
  return {
    label: `Sign “${server}” in on ${where}?`,
    detail:
      `${askerName || 'A helper'} can’t use “${server}” in ${projectName || 'this project'} because it isn’t signed in on ${one ? 'that account' : 'those accounts'}. ` +
      `${one ? 'Your browser opens its sign-in page' : 'Your browser opens its sign-in page once per account, one after the other'}: sign in there each time. ` +
      `Nothing else changes. “${SIGN_IN_NOT_NOW}” leaves it signed out.`,
    raw: [`Server: ${server}`, `Accounts: ${where}`, `Project: ${projectName || 'this project'}`, how].join('\n'),
    allowLabel: one ? `Sign in on ${labels[0]}` : SIGN_IN_ALL,
    declineLabel: SIGN_IN_NOT_NOW
  }
}

// ---- The sign-in itself ----

// The Agent SDK options of the short sign-in session (mcpSignIn.ts; scripts/mcp-signin-fake-oauth-check.mjs runs the
// same against a fake OAuth server): that account's folder (env's CLAUDE_CONFIG_DIR), no settings files (no hooks,
// plugins or other servers), no transcript, and only this one server, with its settings exactly as this project's
// sessions load them: Claude Code keys a stored sign-in by name, type, address and headers, whatever the scope.
export function signInSessionOptions(o: { cwd: string; env: Record<string, string>; server: string; config: Record<string, unknown>; claudePath?: string }): Record<string, unknown> {
  return {
    cwd: o.cwd,
    env: o.env,
    persistSession: false,
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: { [o.server]: { ...o.config } },
    ...(o.claudePath ? { pathToClaudeCodeExecutable: o.claudePath } : {})
  }
}

// The SDK query's sign-in calls as a SignInSession (mcpAuthenticate is Claude Code's mcp_authenticate control request).
export function sessionOf(q: any, close: () => void, timeoutMs = 30_000): SignInSession {
  const withTimeout = <T>(p: Promise<T>, what: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    return Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Claude Code took too long to ${what}`)), timeoutMs)
      })
    ]).finally(() => clearTimeout(timer))
  }
  return {
    async authenticate(name) {
      if (typeof q?.mcpAuthenticate !== 'function') throw new Error('this Claude Code version can’t sign MCP servers in for Evani.App')
      const r = await withTimeout(q.mcpAuthenticate(name) as Promise<any>, 'open the sign-in')
      return { authUrl: typeof r?.authUrl === 'string' ? r.authUrl : undefined, requiresUserAction: typeof r?.requiresUserAction === 'boolean' ? r.requiresUserAction : undefined }
    },
    async status(name) {
      const list = (await withTimeout(q.mcpServerStatus() as Promise<any[]>, 'say whether it connects')) ?? []
      return list.find((s: any) => s?.name === name)?.status
    },
    close
  }
}

// What Claude Code's mcp_authenticate answers (SDK Query.mcpAuthenticate).
export interface AuthenticateAnswer {
  authUrl?: string
  requiresUserAction?: boolean
}

// A short Claude Code session on one account (mcpSignIn.ts starts it with the SDK; tests use a fake).
export interface SignInSession {
  authenticate(server: string): Promise<AuthenticateAnswer>
  status(server: string): Promise<string | undefined> // 'connected' | 'needs-auth' | 'pending' | 'failed' | ...
  close(): void
}

export type SignInOutcome = { account: string; ok: true; already?: boolean } | { account: string; ok: false; why: string }

export const SIGN_IN_WAIT_MS = 5 * 60_000
const POLL_MS = 1500

// Only a web page is ever opened (never a file or another program).
export function safeAuthUrl(url: unknown): string | null {
  if (typeof url !== 'string' || url.length > 8000) return null
  try {
    const u = new URL(url)
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null
  } catch {
    return null
  }
}

// Claude Code's errors can name the server's address; nothing else from them is shown.
const plainError = (e: unknown): string => {
  const m = String((e as Error)?.message ?? e ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/(access_token|refresh_token|code|token|secret)=[^&\s]+/gi, '$1=…')
    .slice(0, 200)
  return m || 'Claude Code didn’t say why'
}

// Run one account's sign-in: start the session, ask Claude Code for the sign-in page, open it, and wait until
// the server is connected there. Never throws; always closes the session.
export async function runSignIn(o: {
  server: string
  account: string
  start: (account: string) => Promise<SignInSession>
  openUrl: (url: string) => Promise<void> | void
  waitMs?: number
  pollMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  signal?: AbortSignal
}): Promise<SignInOutcome> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const now = o.now ?? Date.now
  let session: SignInSession | undefined
  try {
    session = await o.start(o.account)
    let answer: AuthenticateAnswer
    try {
      answer = await session.authenticate(o.server)
    } catch (e) {
      return { account: o.account, ok: false, why: `Claude Code couldn’t start the sign-in (${plainError(e)})` }
    }
    if (answer?.requiresUserAction === false || !answer?.authUrl) {
      // Nothing for the owner to do: already signed in (Claude Code connects it with the sign-in it has).
      const s = await session.status(o.server).catch(() => undefined)
      if (s === 'connected' || answer?.requiresUserAction === false) return { account: o.account, ok: true, already: true }
      return { account: o.account, ok: false, why: 'Claude Code gave no sign-in page for it' }
    }
    const url = safeAuthUrl(answer.authUrl)
    if (!url) return { account: o.account, ok: false, why: 'the sign-in page’s address wasn’t a web address, so it wasn’t opened' }
    await o.openUrl(url)
    const until = now() + (o.waitMs ?? SIGN_IN_WAIT_MS)
    while (now() < until) {
      if (o.signal?.aborted) return { account: o.account, ok: false, why: 'it was stopped' }
      await sleep(o.pollMs ?? POLL_MS)
      const s = await session.status(o.server).catch(() => undefined)
      if (s === 'connected') return { account: o.account, ok: true }
    }
    return { account: o.account, ok: false, why: 'the sign-in wasn’t finished in the browser in time' }
  } catch (e) {
    return { account: o.account, ok: false, why: plainError(e) }
  } finally {
    try {
      session?.close()
    } catch {
      // Already closed.
    }
  }
}

// Several accounts, one after the other (each opens the browser once). `onEach` hears each result as it comes.
export async function runSignIns(
  accounts: readonly string[],
  each: (account: string) => Promise<SignInOutcome>,
  onEach?: (r: SignInOutcome) => void
): Promise<SignInOutcome[]> {
  const out: SignInOutcome[] = []
  for (const account of accounts) {
    const r = await each(account)
    out.push(r)
    onEach?.(r)
  }
  return out
}

// The chat's line after a walk-through.
export function signInSummary(server: string, results: readonly SignInOutcome[], labelOf: (id: string) => string): string {
  const ok = results.filter((r) => r.ok).map((r) => labelOf(r.account))
  const bad = results.filter((r): r is Extract<SignInOutcome, { ok: false }> => !r.ok)
  const parts: string[] = []
  if (ok.length) parts.push(`“${server}” is signed in on ${listWords(ok)}; new sessions there can use it.`)
  for (const r of bad) parts.push(`On ${labelOf(r.account)} it isn’t signed in: ${r.why}. Try again from the MCP & plugins tab.`)
  return parts.join(' ') || `Nothing to sign in for “${server}”.`
}

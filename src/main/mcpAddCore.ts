// mcp_add: a worker adds an MCP server to this project from an instruction the user pasted (a provider such
// as ChimpVibe gives its users a ready-made "Add the … MCP server to Evani.App" instruction; the template is
// docs/add-an-mcp-to-evani.md). The rule: TOOL-27 in the Evani Bible.
//
//   - ONE card to the owner names the server, its address and how it signs in; only the owner's own click
//     adds it ("Add it" / "Not now").
//   - Sign-in by browser: the server is added with no key; Claude Code signs in through the browser the first
//     time it connects (the server's authenticate tool gives the user a sign-in link).
//   - Sign-in by key: the key is named (key_name, as key_list shows it), never passed. It must already be in
//     the user's key vault (Settings › Keys, Evani.App's own screen for entering keys); the same card gives it
//     to this project, and its value goes straight from the vault into Claude Code's settings, never the chat.
//   - Switched on for this project only: added in this project's folder (Claude Code's "local" scope) and
//     marked as kept here (mcp-shared.json `here`), so Evani.App doesn't share it with other projects.
//
// Pure (no Electron, no disk): tests/mcpAdd.test.mjs. mcpAdd.ts wires it to the chat's card, the key vault,
// `claude mcp add` and Evani.App's MCP record.

import type { VaultKeyInfo } from './keyVaultAgentCore'
import { findVaultKey } from './keyVaultAgentCore'
import { matchAccountName, type WorkerAccountOption } from '../shared/workerAccount'

export type SignIn = 'browser' | 'key'

export interface McpAddArgs {
  name: string
  url: string
  sign_in: SignIn
  key_name?: string
  header?: string
  key_prefix?: string
  provider?: string
}

export interface McpAddPlan {
  name: string
  url: string
  host: string
  transport: 'http' | 'sse'
  signIn: SignIn
  key?: VaultKeyInfo
  header: string
  prefix: string
  provider: string
}

export const MCP_ADD_ALLOW = 'Add it'
export const MCP_ADD_NOT_NOW = 'Not now'

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/
const HEADER = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/
const RESERVED = new Set(['vibedeck', 'x-share', 'desktop', 'evani', 'claude-in-chrome'])

const clean = (v: unknown, max: number): string =>
  String(v ?? '')
    .replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)

// mcp_add on a server this project already has, with sign_in "browser" and its address left out or the same:
// a request to sign it in on the usage accounts (TOOL-37), never a re-add (a re-add signs nothing in). Returns the
// server's name and the accounts asked for (names as the caller wrote them), or null: an ordinary add.
export function signInRequestOf(raw: unknown, existingUrl: string | undefined): { name: string; accounts: string[] } | null {
  const a = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  if (a.sign_in !== 'browser' || !existingUrl) return null
  const name = clean(a.name, 60)
  if (!NAME.test(name)) return null
  const url = clean(a.url, 500)
  if (url && !sameAddress(url, existingUrl)) return null
  return { name, accounts: accountsArg(raw) }
}

// mcp_add's `accounts` as the caller wrote them (a list, or one comma-separated line), cleaned.
export function accountsArg(raw: unknown): string[] {
  const a = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return (Array.isArray(a.accounts) ? a.accounts : typeof a.accounts === 'string' ? a.accounts.split(',') : []).map((x) => clean(x, 80)).filter(Boolean).slice(0, 10)
}

// The usage accounts those names mean, Claude and OpenAI alike, by the names the rest of Evani.App takes (matchAccountName:
// the label "#3 OpenAI", "OpenAI 3", the badge, the id). `keyOnly`: an OpenAI account that signs in with a key, which has
// no Codex folder of its own to sign a server in.
export function signInAccountsOf(
  names: readonly string[],
  accounts: readonly (WorkerAccountOption & { keyOnly?: boolean })[]
): { ids: string[] } | { error: string } {
  const ids = names.map((n) => matchAccountName(n, accounts))
  const unknown = names.filter((_, i) => !ids[i])
  if (unknown.length) {
    const sample = accounts.map((a) => a.label).filter(Boolean).slice(0, 6).map((l) => `"${l}"`).join(', ')
    return { error: `No usage account is named ${unknown.map((n) => `"${n}"`).join(', ')}. Name them as Settings › Accounts does${sample ? ` (${sample})` : ''}, or leave accounts out for every Claude account that needs it.` }
  }
  const keyOnly = accounts.filter((a) => a.keyOnly && ids.includes(a.id)).map((a) => a.label || a.id)
  if (keyOnly.length) return { error: `${keyOnly.map((l) => `"${l}"`).join(', ')} ${keyOnly.length > 1 ? 'sign' : 'signs'} in to OpenAI with a key, so there is no Codex sign-in to add a server to. Name an OpenAI account signed in with ChatGPT, or a Claude account.` }
  return { ids: ids.filter((x, i, all): x is string => !!x && all.indexOf(x) === i) }
}

function sameAddress(a: string, b: string): boolean {
  try {
    const x = new URL(a)
    const y = new URL(b)
    return x.host.toLowerCase() === y.host.toLowerCase() && x.pathname.replace(/\/+$/, '') === y.pathname.replace(/\/+$/, '') && x.protocol === y.protocol
  } catch {
    return false
  }
}

// Checks the worker's arguments (taken from the user's pasted instruction) and the key it names.
// Returns the plan, or a plain reason it can't be added (no card is shown then).
export function planMcpAdd(raw: unknown, keys: readonly VaultKeyInfo[]): { plan: McpAddPlan } | { error: string } {
  const a = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const name = clean(a.name, 60)
  if (!NAME.test(name)) return { error: 'The server name must be 1–48 letters, digits, - or _ (e.g. "chimpvibe"), starting with a letter or digit.' }
  if (RESERVED.has(name.toLowerCase())) return { error: `"${name}" is the name of one of Evani.App's own servers; pick another name.` }
  let url: URL
  try {
    url = new URL(clean(a.url, 500))
  } catch {
    return { error: 'The server address isn’t a web address. It should look like https://example.com/mcp.' }
  }
  const local = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return { error: 'The server address must start with https:// (plain http:// only for a server on this PC, such as http://localhost:3000/mcp).' }
  if (url.username || url.password) return { error: 'The address holds a sign-in. Give the address without it; the key goes through the key vault.' }
  for (const [k] of url.searchParams) if (/key|token|secret|auth|pass|sig/i.test(k)) return { error: 'The address carries a key or token in it. Give the plain address; a key goes through the key vault (sign_in "key").' }
  const signIn = a.sign_in === 'key' ? 'key' : a.sign_in === 'browser' ? 'browser' : null
  if (!signIn) return { error: 'sign_in must be "browser" (the user signs in to the service in their browser) or "key" (a key from the user’s key vault).' }
  const header = clean(a.header, 64) || 'Authorization'
  if (!HEADER.test(header)) return { error: 'The header name may only hold letters, digits and - (e.g. Authorization or X-API-Key).' }
  const prefixRaw = a.key_prefix === undefined ? (header.toLowerCase() === 'authorization' ? 'Bearer ' : '') : String(a.key_prefix)
  const prefix = prefixRaw.replace(/[\r\n]/g, '').slice(0, 20)
  const transport = /\/sse\/?$/i.test(url.pathname) ? 'sse' : 'http'
  const plan: McpAddPlan = { name, url: url.toString(), host: url.host, transport, signIn, header, prefix, provider: clean(a.provider, 60) }
  if (signIn === 'browser') return { plan }
  const keyName = clean(a.key_name, 100)
  if (!keyName) return { error: 'sign_in "key" needs key_name: the key’s name in the user’s key vault, as key_list shows it. Never the key itself.' }
  const found = findVaultKey(keys, keyName)
  if ('matches' in found) {
    if (found.matches.length) return { error: `"${keyName}" matches more than one key in the user’s key vault (${found.matches.map((k) => `“${k.name}”`).join(', ')}). Call mcp_add again with the exact name.` }
    return { error: missingKey(keyName, name) }
  }
  if (found.key.kind !== 'text') return { error: `“${found.key.name}” is a file key; an MCP server needs a text key.` }
  return { plan: { ...plan, key: found.key } }
}

// What the worker tells the user when the key isn't in the vault yet: where to enter it (never the chat).
export const missingKey = (keyName: string, server: string): string =>
  `There is no key named "${keyName}" in the user’s key vault yet, so nothing was added. Ask the user (ask_user) to add their ${server} key in Evani.App under Settings › Keys with the name "${keyName}" ` +
  '(that screen is where keys are entered; never paste a key into the chat), then call mcp_add again.'

export interface McpAddCard {
  label: string
  detail: string
  raw: string
  allowLabel: string
  declineLabel: string
}

// The card the owner sees: the server, its address, how it signs in, and that it is for this project only.
export function mcpAddCardOf(plan: McpAddPlan, projectName: string, askerName: string, o: { replaces?: 'here' | 'everywhere' } = {}): McpAddCard {
  const who = projectName || 'this project'
  const from = plan.provider ? ` from ${plan.provider}` : ''
  const signIn =
    plan.signIn === 'browser'
      ? 'You sign in to it in your browser the first time it’s used.'
      : `It signs in with your key “${plan.key!.name}” from your key vault${plan.key!.given ? '' : `, which “${MCP_ADD_ALLOW}” also lets ${who} use`}. The key never goes into the chat.${plan.key!.money ? ' Careful: this key can spend money or change admin settings.' : ''}`
  const replaces =
    o.replaces === 'here' ? ` It replaces the “${plan.name}” server already added in ${who}.` : o.replaces === 'everywhere' ? ` In ${who} it takes the place of your other “${plan.name}” server; other projects keep that one.` : ''
  return {
    label: `Add the “${plan.name}” MCP server${from} to ${who}?`,
    detail:
      `${askerName || 'A helper'} wants to connect ${who} to ${plan.host}, from the instruction you pasted. ${signIn} ` +
      `It’s switched on for ${who} only.${replaces} Only add servers from sites you trust. “${MCP_ADD_NOT_NOW}” changes nothing.`,
    raw: [
      `Server: ${plan.name}`,
      `Address: ${plan.url}`,
      `Kind: ${plan.transport === 'sse' ? 'SSE' : 'HTTP'}`,
      `Sign-in: ${plan.signIn === 'browser' ? 'browser' : `key “${plan.key!.name}” (key vault), sent as ${plan.header}${plan.prefix ? `: ${plan.prefix.trim()} …` : ''}`}`,
      `Project: ${who} only`,
      `Asked by: ${askerName || 'a helper'}`
    ].join('\n'),
    allowLabel: MCP_ADD_ALLOW,
    declineLabel: MCP_ADD_NOT_NOW
  }
}

// `claude mcp add` for the plan, in this project's folder (Claude Code's "local" scope). The key's value is
// passed only here, in the main process; nothing logs these arguments.
export function claudeAddArgs(plan: McpAddPlan, keyValue?: string): string[] {
  // The same order as the MCP tab's own form (mcp.ts addMcp): the name, any header (-H takes several), then
  // "--" and the address.
  const args = ['mcp', 'add', '--scope', 'local', '--transport', plan.transport, plan.name]
  if (plan.signIn === 'key') {
    if (!keyValue) throw new Error('The key couldn’t be read from the key vault.')
    args.push('-H', `${plan.header}: ${plan.prefix}${keyValue}`)
  }
  args.push('--', plan.url)
  return args
}

// Never let a key back out in an error message.
export function scrubKey(message: string, keyValue?: string): string {
  return keyValue && keyValue.length >= 4 ? message.split(keyValue).join('••••••••') : message
}

export const MCP_ADD_DECLINED = 'The user chose "Not now", so the MCP server was not added. Carry on without it.'
export const MCP_ADD_NOT_BY_USER = 'Only the user’s own click can add an MCP server, and this answer was made for them, so nothing was added.'
export const MCP_ADD_TIMED_OUT = 'The user didn’t answer the card in time, so the MCP server was not added. Ask again later if they still want it.'
export const MCP_ADD_NO_CARD = 'Evani.App can’t show the user a card right now, so the MCP server wasn’t added. Try again later.'

// The worker's reply once it's added.
export function addedReply(plan: McpAddPlan, projectName: string): string {
  const who = projectName || 'this project'
  const tools = `mcp__${plan.name.replace(/[^a-zA-Z0-9_-]/g, '_')}__`
  const next =
    plan.signIn === 'browser'
      ? `It signs in through the browser: it shows as "Needs sign-in" until then. Its tools reach new sessions in ${who} (a new worker, or the chat after its next start). ` +
        `When a session has it, call its ${tools}authenticate tool and give the user the sign-in link it returns to open in their browser.`
      : `It signs in with the key from the user's key vault. Its tools (${tools}…) reach new sessions in ${who}: a new worker, or the chat after its next start.`
  return `Added the "${plan.name}" MCP server (${plan.url}) to ${who} only. ${next} The user can switch it off or remove it in the MCP & plugins tab.`
}

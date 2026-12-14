// Signing an MCP server in on each usage account, wired up (the logic: mcpSignInCore.ts; the rule: TOOL-37).
// Loaded at start-up from index.ts. Three ways in, one sign-in:
//   - the MCP & plugins tab: "Sign in" per account, and "Sign in on all accounts" (mcpShared:signIn);
//   - the orchestrator's mcp_add on a server already here, with sign_in "browser" (mcpAdd.ts): the sign-in card;
//   - placement (claudePlacement.ts): a job that needs a server signed in nowhere raises the same card.
// The sign-in is Claude Code's own (the Agent SDK's mcpAuthenticate, as /mcp Authenticate): Evani.App only opens
// the page it gives in the owner's browser and waits for "connected". No token is read, copied, logged or moved.

import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { app, shell } from 'electron'
import { query, type Options } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import type { McpAccountSignIn, McpSignInResult, McpSignInState, SharedMcpEntry } from '../shared/mcpShared'
import { claudeEnv } from './claude'
import { listAccounts } from './accounts'
import { prepareAccount } from './accountDirs'
import { accountName, ownSession } from './procOwner'
import { getState } from './store'
import * as chat from './chat'
import { mcpSharedView, remoteServerConfigHere, remoteServersHere, setMcpViewAnnotator } from './mcpShared'
import { setMcpPlacement, setMcpSignInDesk } from './mcpSignInHook'
// OpenAI accounts only through codexAccountFolders.ts: ids, names and Codex folders, never a key or a sign-in.
import { CODEX_FOLDER_BASE_CONFIG, codexAccountFolders, codexProgramPath, type CodexAccountFolder } from './codexAccountFolders'
import { codexMcpListArgs, codexMcpStatesOf, codexRunOptions, readManagedMcp, signInCodexAccount, type CodexRun } from './codexMcpProfileCore'
import {
  accountsToSignIn,
  codexAccountState,
  signInCardChange,
  mcpAccountStates,
  mcpPlacementAvoid,
  needsSignInWords,
  noteSignedIn,
  readSignInRecord,
  runSignIn,
  runSignIns,
  serversNeededBy,
  sessionOf,
  signInCardOf,
  signInSessionOptions,
  signInSummary,
  type AccountDir,
  type SignInOutcome,
  type SignInRecord,
  type SignInSession
} from './mcpSignInCore'

const recordFile = () => path.join(app.getPath('userData'), 'mcp-signins.json')
const START_TIMEOUT_MS = 30_000
const CARD_AGAIN_MS = 10 * 60_000

function readRecord(): SignInRecord {
  return readSignInRecord(recordFile())
}

function saveSignedIn(account: string, server: string): void {
  try {
    const next = noteSignedIn(readRecord(), account, server, Date.now())
    fs.mkdirSync(path.dirname(recordFile()), { recursive: true })
    const tmp = `${recordFile()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, accounts: next }, null, 2))
    fs.renameSync(tmp, recordFile())
  } catch {
    // Only the "signed in" mark is lost; Claude Code keeps the sign-in itself.
  }
}

// The usage accounts with a Claude Code folder of their own (Claude plan sign-ins and key accounts alike).
function accountDirs(): AccountDir[] {
  try {
    return listAccounts(false).map((a) => ({ id: a.id, label: a.label || (a.isDefault ? 'Account 1' : a.id), dir: a.configDir }))
  } catch {
    return []
  }
}

// The OpenAI usage accounts signed in with ChatGPT: each has its own Codex folder (CODEX_HOME), where an MCP server's
// browser sign-in is kept (codexMcpProfileCore.ts). An OpenAI key account has no Codex folder: nothing to sign in there.
type CodexAccount = CodexAccountFolder
const codexAccounts = (): CodexAccount[] => codexAccountFolders()

const labelOf = (id: string): string => accountDirs().find((a) => a.id === id)?.label ?? codexAccounts().find((a) => a.id === id)?.label ?? accountName(id)

// Codex's own commands in one account's Codex folder, run from that folder (no project's settings), hidden, with no
// key or token in their environment (codexMcpProfileCore.ts codexRunOptions).
function codexRun(exe: string, home: string): CodexRun {
  return (args, o) =>
    new Promise((resolve) => {
      execFile(
        exe,
        args,
        { ...codexRunOptions(home, process.env, o), windowsHide: true },
        (error, stdout, stderr) => {
          const e = error as (Error & { code?: unknown; killed?: boolean }) | null
          resolve({
            code: e ? (typeof e.code === 'number' ? e.code : null) : 0,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            ...(e?.killed && !o.signal?.aborted ? { timedOut: true } : {})
          })
        }
      )
    })
}

// What Codex last said about each OpenAI account's servers (only accounts where Evani.App set one up), read in the
// background at most once a minute: the tab and the card read it from here, never waiting on Codex. Only each server's
// signed-in-or-not is kept (codexMcpStatesOf), never the rest of Codex's answer.
const codexLists = new Map<string, { at: number; states: Record<string, McpSignInState> }>()
const codexReading = new Set<string>()
const CODEX_LIST_FRESH_MS = 60_000
function refreshCodexLists(accounts: readonly CodexAccount[]): void {
  const exe = codexProgramPath()
  if (!exe) return
  for (const a of accounts) {
    if (codexReading.has(a.id) || Date.now() - (codexLists.get(a.id)?.at ?? 0) < CODEX_LIST_FRESH_MS) continue
    if (!Object.keys(readManagedMcp(a.home)).length) continue
    codexReading.add(a.id)
    void codexRun(exe, a.home)(codexMcpListArgs(), { timeoutMs: 20_000 })
      .then((r) => {
        if (r.code === 0) codexLists.set(a.id, { at: Date.now(), states: codexMcpStatesOf(r.stdout) })
      })
      .catch(() => {})
      .finally(() => codexReading.delete(a.id))
  }
}

function codexStates(server: string, accounts: readonly CodexAccount[], record: SignInRecord): McpAccountSignIn[] {
  refreshCodexLists(accounts)
  return accounts.map((a) => {
    const registered = !!readManagedMcp(a.home)[server]
    const states = codexLists.get(a.id)?.states
    const listed = registered && states && Object.prototype.hasOwnProperty.call(states, server) ? states[server] : undefined
    const signedAt = record[a.id]?.[server]
    const state = codexAccountState({ registered, ...(listed ? { listed } : {}), ...(signedAt !== undefined ? { signedAt } : {}) })
    return { id: a.id, label: a.label, state, ...(state === 'signed-in' && signedAt !== undefined ? { since: signedAt } : {}) }
  })
}

// Sign-ins running now: `${project}|${server}` -> the account it is on.
const running = new Map<string, string>()
const runKey = (projectId: string, server: string) => `${projectId}|${server}`

// `withOpenAi`: the OpenAI accounts too (the tab and the card); placement places Claude work, so it reads Claude's only.
function statesFor(projectId: string, server: string, withOpenAi = false): McpAccountSignIn[] {
  const now = running.get(runKey(projectId, server))
  const record = readRecord()
  const states = [...mcpAccountStates(server, accountDirs(), record), ...(withOpenAi ? codexStates(server, codexAccounts(), record) : [])]
  return states.map((s) => (s.id === now ? { ...s, signingIn: true } : s))
}

const openAiIds = (): Set<string> => new Set(codexAccounts().map((a) => a.id))

setMcpViewAnnotator((project: Project, entries: SharedMcpEntry[]) => {
  const dirs = accountDirs()
  const codex = codexAccounts()
  const record = readRecord()
  const now = (server: string) => running.get(runKey(project.id, server))
  return {
    accountCount: dirs.length + codex.length,
    entries: entries.map((e) => {
      const accounts = [...mcpAccountStates(e.name, dirs, record), ...codexStates(e.name, codex, record)].map((s) => (s.id === now(e.name) ? { ...s, signingIn: true } : s))
      const words = needsSignInWords(accounts)
      return { ...e, accounts, ...(words ? { needsSignIn: words } : {}) }
    })
  }
})

// ---- The short session on one account ----

// A Claude Code session on that account that never sends a prompt (no model turn, no tokens), given only this
// server, exactly as this project's sessions load it, and no settings files (no hooks, plugins or other servers).
async function startSession(project: Project, server: string, config: Record<string, any>, account: string): Promise<SignInSession> {
  prepareAccount(account)
  const claudePath = getState().settings.claudePath.trim()
  const prompt = (async function* () {
    await new Promise(() => {})
  })() as AsyncIterable<never>
  const options = signInSessionOptions({ cwd: project.path, env: claudeEnv(account), server, config, claudePath }) as Options
  // Not asked of the pause gate (pauseGateCore.ts) on purpose, as the model list isn't (promptEngineerModels.ts):
  // it sends no prompt, so no model turn and no tokens, and it ends by itself within START_TIMEOUT_MS.
  const owned = ownSession(options, { name: `Sign in to ${server}`, account: accountName(account), project: project.path, projectId: project.id, kind: 'mcp-sign-in' }, { belowNormal: true })
  owned.waitingWhen(() => true)
  const q = query({ prompt, options })
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    owned.end()
    q.close()
  }
  owned.onStop(close)
  return sessionOf(q, close, START_TIMEOUT_MS)
}

// Sign `server` in on these accounts, one after the other (the browser opens once per account). One walk per
// project and server at a time. Never throws.
export async function signInAccounts(projectId: string, server: string, accounts?: readonly string[], onEach?: (r: SignInOutcome) => void): Promise<SignInOutcome[]> {
  const project = getState().projects.find((p) => p.id === projectId)
  if (!project) return []
  const config = remoteServerConfigHere(project, server)
  const codex = codexAccounts()
  const known = [...accountDirs().map((a) => a.id), ...codex.map((a) => a.id)]
  const list = (accounts?.length ? accounts.filter((a) => known.includes(a)) : accountsToSignIn(statesFor(project.id, server, true), openAiIds())).filter((a, i, all) => all.indexOf(a) === i)
  if (!config) return list.map((account) => ({ account, ok: false as const, why: `“${server}” isn’t a server this project reaches by address` }))
  const key = runKey(project.id, server)
  if (running.has(key)) return list.map((account) => ({ account, ok: false as const, why: `a sign-in for “${server}” is already open; finish that one in the browser first` }))
  try {
    return await runSignIns(
      list,
      async (account) => {
        running.set(key, account)
        const cx = codex.find((a) => a.id === account)
        const r = cx
          ? await signInOnCodex(cx, server, config)
          : await runSignIn({
              server,
              account,
              start: (a) => startSession(project, server, config, a),
              openUrl: (url) => shell.openExternal(url)
            })
        if (r.ok) saveSignedIn(account, server)
        return r
      },
      onEach
    )
  } finally {
    running.delete(key)
  }
}

// One OpenAI account: Codex's own sign-in in its Codex folder (codexMcpProfileCore.ts signInCodexAccount). Codex opens
// the sign-in page in the owner's browser itself and keeps the sign-in in that folder.
async function signInOnCodex(a: CodexAccount, server: string, config: Record<string, any>): Promise<SignInOutcome> {
  const exe = codexProgramPath()
  if (!exe) return { account: a.id, ok: false, why: 'Codex isn’t installed on this computer' }
  const r = await signInCodexAccount({ account: a.id, home: a.home, server, config, run: codexRun(exe, a.home), baseConfig: CODEX_FOLDER_BASE_CONFIG })
  codexLists.delete(a.id)
  return r
}

// ---- The card (the orchestrator's route, and placement) ----

// `${project}|${server}` -> its card in the chat: when it went up, the accounts it names, and how to withdraw it.
const cardsUp = new Map<string, { at: number; ids: string[]; stop: AbortController }>()

// Raise the sign-in card for `server` in this project's chat. Returns at once with what happened; the owner's
// click runs the walk-through and the chat gets one line with the result. `accounts`: ids; default: those that
// need it, then those not tried yet.
export function raiseSignInCard(projectId: string, server: string, o: { accounts?: readonly string[]; asker?: string; agentId?: string } = {}): { ok: boolean; text: string } {
  const project = getState().projects.find((p) => p.id === projectId)
  if (!project) return { ok: false, text: 'That project isn’t open in Evani.App.' }
  if (!remoteServerConfigHere(project, server)) return { ok: false, text: `“${server}” isn’t a server this project reaches by address, so there is nothing to sign in. Check its name in the MCP & plugins tab.` }
  const states = statesFor(project.id, server, true)
  const openai = openAiIds()
  const named = o.accounts?.length ? o.accounts.filter((a) => states.some((s) => s.id === a)) : null
  // Named OpenAI accounts Codex says are signed in need nothing (a Claude account's mark can be stale: asked as before).
  const ids = named ? named.filter((a) => !openai.has(a) || states.find((s) => s.id === a)?.state !== 'signed-in') : accountsToSignIn(states, openai)
  if (!ids.length) {
    const where = (named ?? states.map((s) => s.id)).map((id) => states.find((s) => s.id === id)?.label ?? id)
    return { ok: true, text: `“${server}” is already signed in on ${where.join(', ')}. Start a new worker to use it.` }
  }
  const key = runKey(project.id, server)
  if (running.has(key)) return { ok: true, text: `A sign-in for “${server}” is running now. Wait for the chat to say it is signed in, then start the worker again.` }
  const up = cardsUp.get(key)
  const change = up && Date.now() - up.at < CARD_AGAIN_MS ? signInCardChange(up.ids, ids) : up ? 'replace' : 'new'
  if (change === 'keep') return { ok: true, text: `A sign-in card for “${server}” is already in the chat for the owner. Wait for it; start the worker again once it says it is signed in.` }
  // A newer request naming other accounts (or an old card): the card still up is withdrawn first (answered for nobody).
  if (up) {
    cardsUp.delete(key)
    up.stop.abort()
  }
  const stop = new AbortController()
  const mine = { at: Date.now(), ids, stop }
  cardsUp.set(key, mine)
  const forget = () => {
    if (cardsUp.get(key) === mine) cardsUp.delete(key)
  }
  const labels = ids.map((id) => states.find((s) => s.id === id)?.label ?? labelOf(id))
  const card = signInCardOf(server, labels, project.name, o.asker ?? 'A helper', { openai: ids.filter((id) => openai.has(id)).map((id) => states.find((s) => s.id === id)?.label ?? id) })
  void chat
    .askChoiceInChat(project.id, {
      agentId: o.agentId || 'orchestrator',
      label: card.label,
      detail: card.detail,
      raw: card.raw,
      step: { tool: 'mcp__vibedeck__mcp_add', category: 'outside', why: 'it opens a service’s sign-in page in your browser for each account' },
      allowLabel: card.allowLabel,
      declineLabel: card.declineLabel,
      userOnly: true,
      ownerWaits: true,
      suggest: { pick: 'allow', why: 'The helper can’t use this service until it is signed in on the account it runs on.' }
    }, stop.signal)
    .then(async (answer) => {
      if (answer.choice === 'no' || answer.by !== 'user') {
        forget()
        return
      }
      chat.postNotice(project.id, `Signing “${server}” in on ${labels.join(', ')}: your browser opens its sign-in page${labels.length > 1 ? ' once per account, one after the other' : ''}.`)
      const results = await signInAccounts(project.id, server, ids)
      forget()
      chat.postNotice(project.id, signInSummary(server, results, labelOf), results.every((r) => r.ok) ? 'info' : 'error')
    })
    .catch(forget)
  return {
    ok: true,
    text:
      `${up ? `The earlier sign-in card for “${server}” was withdrawn. ` : ''}The owner has a card in the chat to sign “${server}” in on ${labels.join(', ')}. Nothing more to do now: don't start a worker that needs it until the chat says it is signed in. ` +
      'After that, a fresh worker gets it, placed by Evani.App on an account where it is signed in (see TOOL-37).'
  }
}

// ---- Placement ----

// The servers a worker's brief needs, and which accounts to keep it off (mcpSignInCore.ts mcpPlacementAvoid).
setMcpPlacement({
  needed(projectId, prompt) {
    const project = getState().projects.find((p) => p.id === projectId)
    return project ? serversNeededBy(prompt, remoteServersHere(project)) : []
  },
  avoid(projectId, servers) {
    return mcpPlacementAvoid(servers, (server) => statesFor(projectId, server), accountDirs().map((a) => a.id))
  }
})
setMcpSignInDesk({ raise: raiseSignInCard })

// ---- The tab ----

export function registerMcpSignInIpc(handle: (channel: string, fn: (...args: any[]) => unknown) => void): void {
  handle('mcpShared:signIn', async (projectId: string, name: string, accounts?: unknown): Promise<McpSignInResult> => {
    const list = Array.isArray(accounts) ? accounts.filter((a): a is string => typeof a === 'string') : undefined
    const results = await signInAccounts(String(projectId), String(name ?? ''), list)
    return { results: results.map((r) => ({ account: r.account, label: labelOf(r.account), ok: r.ok, ...(!r.ok ? { why: r.why } : {}) })), view: mcpSharedView(String(projectId)) }
  })
}

// Claude accounts in Evani.App.
//
// Account 1 is your normal Claude Code login (~/.claude). "Add account" signs
// another Claude account in to a config folder of its own, in Evani.App's
// app-data folder (accounts/<id>/claude), with `claude auth login`, which opens
// your browser. Claude Code keeps logins, settings and transcripts per config
// folder (CLAUDE_CONFIG_DIR), so nothing is shared between the logins.
//
// A Claude account can instead use an API key from the Claude Console ("API key" in Add account): the same kind of
// account with a folder of its own, but no sign-in. Its key is checked with Anthropic, saved encrypted with the OpenAI
// keys (claudeKeys.ts) and handed to its sessions as ANTHROPIC_API_KEY only (accountDirs.ts applyAccountEnv).
// It costs money per use, so nothing moves work onto it by itself (AccountReading.paidKey, shared/accountPolicy.ts).
//
// Each project runs on one account (Project.accountId; unset is Account 1).
// Everything Claude Code does for it gets that account's CLAUDE_CONFIG_DIR:
//   - the orchestrator and its workers (orchestrator.ts: claudeEnv(accountOf(project)))
//   - `claude -p` helpers and `claude mcp` (claude.ts runClaude: the account of
//     the project whose folder it runs in)
//   - reading transcripts and usage (transcript.ts, agentUsage.ts,
//     usageHistory.ts, usage.ts: each account's own folder and login)
// The paths and environment are in accountDirs.ts (no Electron there).
//
// Switching a project's account:
//   move     the conversation's transcript (and its workers' transcripts) is
//            copied into the new account's folder and resumed there. Tested:
//            Claude Code resumes a copied session in another config folder with
//            its full context (see the report in tests/accounts.test.mjs).
//   handoff  a new conversation starts on the new account with a summary of
//            the old one (the fallback, e.g. if a move ever fails).
//
// Failover (Settings > Accounts, off by default): when a project's account
// passes a share of its week (Claude has no 5-hour session limit any more), or is refused for hitting a limit,
// Evani.App suggests moving the project to another signed-in account (a notice
// in the chat), or moves it by itself once the project is idle. That's Manual
// accounts; with Automatic accounts (accountAuto.ts) the one policy in
// src/shared/accountPolicy.ts does this and more, so failover stands aside.
// Pinned projects ("Keep this project on …") are moved too: inside the Claude bundle a pin is
// where a project starts, never a lock (src/shared/claudeBundle.ts); the move carries the pin along.

import { app, type WebContents } from 'electron'
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { killTree as killTreeAsync } from './killTree'
import { projectBuildEnv } from './buildStorageCore'
import { writeFileAtomicSync } from './atomicWriteCore'
import { randomUUID } from 'node:crypto'
import { noteClaudeAccountMoved } from './sentMessageBridge'
import fs from 'node:fs'
import os from 'node:os'
import { migrateChatOrchestrator, orchestratorKey } from '../shared/accountOrchestrator'
import path from 'node:path'
import type { Account, AccountInfo, AccountLogin, AccountSuggestion, AccountSwitchMode, AccountUsage, AppState, FailoverSettings, Project, UsageLimit } from '../shared/types'
import {
  DEFAULT_ACCOUNT,
  accountOf,
  configDirFor,
  copySession,
  defaultConfigDir,
  defaultGlobalConfigFile,
  findSessionFile,
  knownAccounts,
  projectsDirFor,
  recentExchanges,
  recordMove,
  setAccountDirs,
  setClaudeKeyAccounts,
  setSessionOwners,
  syncSharedConfig,
  type SessionOwners
} from './accountDirs'
import { claudeCommand, claudeEnv } from './claude'
import { findProject, getState, updateState } from './store'
import * as chat from './chat'
import { getActivity } from './activity'
import { ownSessionWorkers } from './ownSessionWorkers'
import { LOST_CONVERSATION, conversationState, freshStartNote, lostMoveAction } from './lostConversationCore'
import { getUsage, lastResetStatus, lastUsage, loginProblem, noteLoginReconnected, onLoginProblemChange, onRateLimited, onUsage, readResetStatus, setLoginRenewer, usageView, usageForEligibility } from './usage'
import { claudeSignIn, signInKey, type SignInProblem } from '../shared/signInAlert'
import { noteSignInProblems } from './signInNotice'
import { headless } from './health'
import { projectKeyEnv } from './keyVault'
import { accountModeOf, failoverTarget } from '../shared/accountPolicy'
import { usedUpWeek } from '../shared/effectiveUsage'
import { forgetResetSession, openResetWindow, setResetWindowLeftHandler } from './usageResetWindow'
import './usageResetWindowTest'
import { loginSpawnFlags } from './browserOpenCore'
import { browserSettingFound, browserSettingRefusal, claudeAuthorizeUrl, claudeNoBrowser, claudeNoBrowserSettings, claudeSettingsFiles, claudeSignInArgs, claudeSignInEnv, claudeSignInNote, CLAUDE_POLICY_KEYS, policyRegistryText, type BrowserSettingSource } from './accountSignInCore'
import { openSignInPage, type SignInPageHandle } from './accountSignInRoute'
import { CLAUDE_AUTH_RECONNECT } from './launcherCore'
import { checkClaudeKey, claudeKeyOf, claudeKeyTwin, forgetClaudeKey, recheckClaudeKey, saveClaudeKey } from './claudeKeys'
import { CLAUDE_KEY_USAGE_NOTE, claudeKeyHint, isClaudeKeyAccount } from '../shared/claudeKeys'

const STATUS_FRESH_MS = 5 * 60_000
const LOGIN_TIMEOUT_MS = 15 * 60_000
const DEFAULT_FAILOVER: FailoverSettings = { mode: 'off', sessionPercent: 90 }

let ui: WebContents | null = null

export function setAccountsUi(webContents: WebContents): void {
  ui = webContents
}

function send(channel: string, ...args: unknown[]): void {
  if (ui && !ui.isDestroyed()) ui.send(channel, ...args)
  if (channel === 'accounts:changed') watchSignIns(args[0] as AccountInfo[])
}

// ---- The accounts and their folders ----

// Where an added account's Claude Code config folder is.
function accountDir(id: string): string {
  return path.join(app.getPath('userData'), 'accounts', id, 'claude')
}

function savedAccounts(): Account[] {
  return getState().accounts ?? []
}

// Every account, Account 1 first.
function accounts(): Account[] {
  const saved = savedAccounts()
  const first = saved.find((a) => a.id === DEFAULT_ACCOUNT)
  return [{ ...first, id: DEFAULT_ACCOUNT, label: first?.label || 'Account 1' }, ...saved.filter((a) => a.id !== DEFAULT_ACCOUNT)]
}

export function accountLabel(id: string): string {
  return accounts().find((a) => a.id === id)?.label ?? 'Account 1'
}

export function accountEmail(id: string): string | undefined {
  return accounts().find((a) => a.id === id)?.email
}

// Open the usage-reset page for an account, in a window signed in as that
// account (usageResetWindow.ts). Only shows the page; never uses a reset.
export function openAccountReset(id: string): void {
  if (!accounts().some((a) => a.id === id)) throw new Error('That account isn’t in Evani.App any more.')
  openResetWindow(id, { label: accountLabel(id), email: accountEmail(id) })
}

// After the usage page window is left or closed, read the account's reset
// status again (a reset may just have been used there) and tell the open
// Settings page, which then asks for the new status. A forced read still
// waits its minute and any "too many requests" pause (usage.ts).
setResetWindowLeftHandler((id) => {
  const before = JSON.stringify(lastResetStatus(id))
  void readResetStatus(id, false, true)
    .then((status) => {
      if (JSON.stringify(status) !== before) send('accounts:changed', listAccounts(false))
    })
    .catch(() => {})
})

// Tell accountDirs.ts where each added account's folder is.
function registerDirs(): void {
  setAccountDirs(Object.fromEntries(savedAccounts().filter((a) => a.id !== DEFAULT_ACCOUNT).map((a) => [a.id, accountDir(a.id)])))
}

// For other parts of Evani.App: an account's CLAUDE_CONFIG_DIR, and the
// environment for a `claude` process working on a project.
export function claudeConfigDir(accountId?: string): string {
  return configDirFor(accountId)
}


export function projectClaudeEnv(project: Project | string): Record<string, string> {
  const p = typeof project === 'string' ? findProject(project) : project
  // With the keys the project was given in Settings > Keys (keyVault.ts).
  const env = { ...claudeEnv(accountOf(p)), ...projectKeyEnv(p.id) }
  return { ...env, ...projectBuildEnv(p, env) }
}

// ---- Which account each moved conversation ran on (userData/account-sessions.json) ----

let owners: SessionOwners = {}
const ownersFile = () => path.join(app.getPath('userData'), 'account-sessions.json')

function loadOwners(): void {
  try {
    owners = JSON.parse(fs.readFileSync(ownersFile(), 'utf8')) ?? {}
  } catch {
    owners = {}
  }
  setSessionOwners(owners)
}

function saveOwners(): void {
  setSessionOwners(owners)
  try {
    writeFileAtomicSync(ownersFile(), JSON.stringify(owners)) // never cut short by a crash (code audit 2026-10-22)
  } catch {
    // Kept in memory; written with the next move.
  }
}

registerDirs()
loadOwners()

// Which accounts use a Claude API key, and their keys (main process only), for their sessions' environment.
const keyAccount = (id: string): Account | undefined => savedAccounts().find((a) => a.id === id && isClaudeKeyAccount(a))
setClaudeKeyAccounts({ has: (id) => !!keyAccount(id), key: (id) => claudeKeyOf(id) })
export const isKeyAccount = (id: string): boolean => !!keyAccount(id)

// ---- Status: `claude auth status` per account (email, plan; never the login itself) ----

interface Status {
  status: AccountInfo['status']
  authMethod?: string
  error?: string
  at: number
}

const statuses = new Map<string, Status>()
const checking = new Map<string, Promise<void>>()
const statusGenerations = new Map<string, number>()
const authFailures = new Set<string>()
function invalidateStatus(id: string): void {
  statusGenerations.set(id, (statusGenerations.get(id) ?? 0) + 1)
  checking.delete(id)
}
// Told when an account's sign-in check answers with a different state (the first answer after start-up,
// say): work the Claude bundle held while it was still being checked looks again (claudePlacement.ts).
const statusListeners = new Set<(id: string) => void>()
export function onAccountStatus(listener: (id: string) => void): void {
  statusListeners.add(listener)
}
function statusChanged(id: string, before: string | undefined): void {
  if (statuses.get(id)?.status === before) return
  for (const listener of statusListeners) {
    try {
      listener(id)
    } catch {
      // A listener's problem isn't the account check's.
    }
  }
}

// An API rejection is stronger evidence than auth status merely finding a
// saved credential. Recheck metadata once; never replay a model/tool request.
export function noteAccountAuthFailure(id: string): void {
  if (!accounts().some(a => a.id === id) || authFailures.has(id)) return
  authFailures.add(id)
  authFailureAt.set(id, Date.now())
  invalidateStatus(id)
  statuses.set(id, { status: 'signed-out', error: CLAUDE_AUTH_RECONNECT, at: Date.now() })
  send('accounts:changed', listAccounts(false))
  if (!headless) void readStatus(id).catch(() => {})
}
export function noteAccountAuthenticated(id: string): void {
  if (!accounts().some(a => a.id === id) || !authFailures.delete(id)) return
  authFailureAt.delete(id)
  noteLoginReconnected(id)
  invalidateStatus(id)
  const before = statuses.get(id)?.status
  statuses.set(id, { status: 'signed-in', at: Date.now() })
  send('accounts:changed', listAccounts(false))
  statusChanged(id, before)
}
export const accountNeedsReconnect = (id: string): boolean => authFailures.has(id)

// ---- Sign-in expired: one truth for the cards, the bar and the bundle (shared/signInAlert.ts) ----
// A refused request (authFailures), the usage meter's login problem (usage.ts loginProblem: refused
// twice, or an out-of-date login whose renewal was refused) and `claude auth status` finding no login
// for an account that was signed in before. A network blip or a busy usage endpoint is none of these.
const authFailureAt = new Map<string, number>()
let lastSignInKey = '' // the last sign-in picture the window was sent
export function accountSignIn(id: string): SignInProblem | null {
  const s = statuses.get(id)
  return claudeSignIn({
    rejected: authFailures.has(id),
    rejectedAt: authFailureAt.get(id),
    usage: loginProblem(id),
    signedOut: s?.status === 'signed-out' && !signingIn(id),
    everSignedIn: !!accounts().find((a) => a.id === id)?.email
  })
}

// Told once per account each time it loses its sign-in (signInNotice.ts); called with every list sent.
function watchSignIns(list: AccountInfo[] | undefined): void {
  if (!Array.isArray(list)) return
  lastSignInKey = signInKey(list)
  noteSignInProblems('claude',list.flatMap((a) => (a.signIn?.confirmed ? [{ id: a.id, label: a.label, kind: a.signIn.kind }] : [])))
}

// The usage poll, or a renewal that just finished, may have changed a verdict: the window hears of it
// once, when it changes (not on every poll).
function pushSignIns(): void {
  const list = listAccounts(false)
  const key = signInKey(list)
  if (key === lastSignInKey) return
  lastSignInKey = key
  send('accounts:changed', list)
}
onLoginProblemChange(() => pushSignIns())
// Outside headless runs, an out-of-date login gets one renewal by Claude Code before it counts as expired.
if (!headless) {
  setLoginRenewer({
    renew: (account) => import('./loginRenewal').then((m) => m.renewLogin(account)),
    reachable: () => import('./loginRenewal').then((m) => m.signInServerReachable())
  })
}

function readStatus(id: string): Promise<void> {
  if (!accounts().some(a => a.id === id)) return Promise.resolve()
  const running = checking.get(id)
  if (running) return running
  if (keyAccount(id)) return readKeyStatus(id)
  const generation = statusGenerations.get(id) ?? 0
  const before = statuses.get(id)?.status
  const run = new Promise<void>((resolve) => {
    const cmd = claudeCommand(['auth', 'status', '--json'])
    execFile(cmd.file, cmd.args, { env: claudeEnv(id), timeout: 30_000, windowsHide: true, cwd: app.getPath('userData') }, (error, stdout) => {
      if ((statusGenerations.get(id) ?? 0) !== generation || !accounts().some(a => a.id === id)) { resolve(); return }
      let info: any = null
      try {
        info = JSON.parse(String(stdout))
      } catch {
        // Not JSON: an older claude, or it failed to start.
      }
      if (info && typeof info.loggedIn === 'boolean') {
        statuses.set(id, { status: info.loggedIn && !authFailures.has(id) ? 'signed-in' : 'signed-out', authMethod: info.authMethod, ...(authFailures.has(id) ? {error:CLAUDE_AUTH_RECONNECT} : {}), at: Date.now() })
        if (info.loggedIn) {
          const details = { email: str(info.email), plan: str(info.subscriptionType), planTier: str(info.planTier), org: str(info.orgName) }
          const current = accounts().find((a) => a.id === id)
          if (current && (current.email !== details.email || current.plan !== details.plan || current.planTier !== details.planTier || current.org !== details.org)) saveAccount(id, details)
        }
      } else {
        statuses.set(id, { status: authFailures.has(id) ? 'signed-out' : 'unknown', error: authFailures.has(id) ? CLAUDE_AUTH_RECONNECT : error ? 'Couldn’t run claude auth status' : 'Unexpected answer from claude auth status', at: Date.now() })
      }
      resolve()
    })
  }).finally(() => {
    if (checking.get(id) !== run) return
    checking.delete(id)
    send('accounts:changed', listAccounts(false))
    statusChanged(id, before)
  })
  checking.set(id, run)
  return run
}

const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined)

// A Claude API-key account's status: from its key's last check with Anthropic, never `claude auth status` (it has no
// sign-in). Asked again over the network only when Claude refused a request on it (authFailures) or on Check again.
function keyStatusOf(a: Account): Status {
  if (!claudeKeyOf(a.id)) return { status: 'signed-out', authMethod: 'api-key', error: 'No saved key on this computer. Replace the key.', at: Date.now() }
  if (a.keyState === 'bad-key') return { status: 'signed-out', authMethod: 'api-key', error: a.keyError || 'Anthropic didn’t accept this key. Replace it.', at: Date.now() }
  // A key that couldn't be checked (no connection) is still the key: work tries it, and Claude answers.
  return { status: 'signed-in', authMethod: 'api-key', ...(a.keyState === 'unreachable' && a.keyError ? { error: a.keyError } : {}), at: Date.now() }
}

function readKeyStatus(id: string, network = authFailures.has(id)): Promise<void> {
  const before = statuses.get(id)?.status
  const generation = statusGenerations.get(id) ?? 0
  const run: Promise<void> = (async () => {
    if (network && claudeKeyOf(id)) {
      const check = await recheckClaudeKey(id).catch(() => ({ state: 'unreachable' as const, message: 'Couldn’t reach Anthropic. Check the internet connection and try again.' }))
      if ((statusGenerations.get(id) ?? 0) !== generation || !keyAccount(id)) return
      saveAccount(id, { keyState: check.state, keyCheckedAt: Date.now(), keyError: check.state === 'connected' ? undefined : check.message })
      if (check.state === 'connected') {
        authFailures.delete(id)
        authFailureAt.delete(id)
      }
    }
    const a = keyAccount(id)
    if (a) statuses.set(id, keyStatusOf(a))
  })().finally(() => {
    if (checking.get(id) !== run) return
    checking.delete(id)
    send('accounts:changed', listAccounts(false))
    statusChanged(id, before)
  })
  checking.set(id, run)
  return run
}

// ---- Claude API-key accounts: add, replace the key, check again ----

const KEY_NAME = 'Claude API key'

// Add a Claude account that uses an API key: checked with Anthropic first, then the key is saved encrypted, and only
// then is the account added (if the key can't be saved, nothing is). Its folder gets Account 1's shared settings.
export async function addClaudeKeyAccount(label: string | undefined, rawKey: string): Promise<AccountInfo[]> {
  const check = await checkClaudeKey(String(rawKey ?? ''))
  const twin = claudeKeyTwin(check.key, savedAccounts().filter((a) => isClaudeKeyAccount(a)).map((a) => a.id))
  if (twin) throw new Error(`That key is already added (${accountLabel(twin)}).`)
  if (check.state !== 'connected') throw new Error(check.message)
  const id = `acct-${randomUUID().slice(0, 8)}`
  saveClaudeKey(id, check.key)
  const taken = new Set(accounts().map((a) => a.label))
  let n = 1
  while (taken.has(n === 1 ? KEY_NAME : `${KEY_NAME} ${n}`)) n++
  const name = label?.trim().slice(0, 40) || (n === 1 ? KEY_NAME : `${KEY_NAME} ${n}`)
  try {
    fs.mkdirSync(accountDir(id), { recursive: true })
    updateState((s) => {
      ;(s.accounts ??= []).push({ id, label: name, addedAt: Date.now(), method: 'api-key', keyHint: claudeKeyHint(check.key), keyState: 'connected', keyCheckedAt: Date.now() })
    })
  } catch (e) {
    forgetClaudeKey(id)
    throw e
  }
  registerDirs()
  try {
    syncSharedConfig({ dir: defaultConfigDir(), globalJson: defaultGlobalConfigFile() }, accountDir(id))
  } catch {
    // It still works, just without Account 1's settings.
  }
  statuses.set(id, keyStatusOf(keyAccount(id)!))
  const list = listAccounts(false)
  send('accounts:changed', list)
  return list
}

export async function replaceClaudeKey(id: string, rawKey: string): Promise<AccountInfo[]> {
  if (!keyAccount(id)) throw new Error('That account signs in with a Claude plan instead of using a key.')
  const check = await checkClaudeKey(String(rawKey ?? ''))
  const twin = claudeKeyTwin(check.key, savedAccounts().filter((a) => isClaudeKeyAccount(a) && a.id !== id).map((a) => a.id))
  if (twin) throw new Error(`That key is already added (${accountLabel(twin)}).`)
  if (check.state !== 'connected') throw new Error(check.message)
  saveClaudeKey(id, check.key)
  saveAccount(id, { keyHint: claudeKeyHint(check.key), keyState: 'connected', keyCheckedAt: Date.now(), keyError: undefined })
  authFailures.delete(id)
  authFailureAt.delete(id)
  invalidateStatus(id)
  const before = statuses.get(id)?.status
  statuses.set(id, keyStatusOf(keyAccount(id)!))
  const list = listAccounts(false)
  send('accounts:changed', list)
  statusChanged(id, before)
  return list
}

// Check again: a key account's key with Anthropic (one free read of its model list); a signed-in one with Claude Code.
export async function recheckAccount(id: string): Promise<AccountInfo[]> {
  if (keyAccount(id)) {
    invalidateStatus(id)
    await readKeyStatus(id, true)
  } else if (!headless) {
    invalidateStatus(id)
    await readStatus(id)
  }
  return listAccounts(false)
}

function saveAccount(id: string, changes: Partial<Account>): void {
  updateState((s) => {
    const list = (s.accounts ??= [])
    let entry = list.find((a) => a.id === id)
    if (!entry) {
      entry = { id, label: id === DEFAULT_ACCOUNT ? 'Account 1' : `Account ${list.length + 1}` }
      list.push(entry)
    }
    Object.assign(entry, changes)
  })
}

// Every account, with its status (checked again in the background when stale).
// The default account also needs a check after launch; unknown is not signed out.
export function listAccounts(refresh = true): AccountInfo[] {
  const projects = getState().projects
  const list = accounts()
  return list.map((a) => {
    const s = statuses.get(a.id)
    if (refresh && !headless && (!s || Date.now() - s.at > STATUS_FRESH_MS) && !signingIn(a.id)) readStatus(a.id).catch(() => {})
    const signIn = accountSignIn(a.id)
    return {
      ...a,
      isDefault: a.id === DEFAULT_ACCOUNT,
      configDir: configDirFor(a.id),
      status: signingIn(a.id) ? 'signing-in' : s ? s.status : checking.has(a.id) ? 'checking' : 'unknown',
      authMethod: s?.authMethod,
      error: s?.error,
      ...(signIn ? { signIn } : {}),
      projects: projects.filter((p) => accountOf(p) === a.id).length
    }
  })
}

export async function refreshAccounts(): Promise<AccountInfo[]> {
  if (!headless) await Promise.all(accounts().map((a) => readStatus(a.id)))
  return listAccounts(false)
}

// First-time setup (firstRun.ts): is any Claude account signed in here, and as whom?
// Asks Claude Code itself (`claude auth status`), so it needs Claude Code installed.
export async function claudeSignedIn(): Promise<{ signedIn: boolean; as?: string }> {
  if (headless) return { signedIn: false }
  await Promise.all(accounts().map((a) => readStatus(a.id)))
  const a = listAccounts(false).find((x) => x.status === 'signed-in')
  return a ? { signedIn: true, as: a.email || a.label } : { signedIn: false }
}

// ---- Adding an account and signing it in ----

interface LoginRun {
  child: ChildProcess
  state: AccountLogin
  timer: NodeJS.Timeout
  /** Its sign-in page, open in the account's own window (accountSignInRoute.ts). */
  page?: SignInPageHandle
}

const logins = new Map<string, LoginRun>()

function signingIn(id: string): boolean {
  const phase = logins.get(id)?.state.phase
  return phase === 'starting' || phase === 'waiting'
}

function loginState(state: AccountLogin): void {
  send('accounts:login', state)
  send('accounts:changed', listAccounts(false))
}

// A new account: its own config folder with Account 1's shared settings
// (accountDirs.ts syncSharedConfig), then sign-in in your browser.
export function addAccount(label?: string): AccountLogin {
  if (headless) throw new Error('Adding accounts is off in headless mode.')
  const id = `acct-${randomUUID().slice(0, 8)}`
  const taken = new Set(accounts().map((a) => a.label))
  let n = accounts().length + 1
  while (taken.has(`Account ${n}`)) n++
  const name = label?.trim().slice(0, 40) || `Account ${n}`
  updateState((s) => {
    ;(s.accounts ??= []).push({ id, label: name, addedAt: Date.now() })
  })
  fs.mkdirSync(accountDir(id), { recursive: true })
  registerDirs()
  try {
    syncSharedConfig({ dir: defaultConfigDir(), globalJson: defaultGlobalConfigFile() }, accountDir(id))
  } catch {
    // It still works, just without Account 1's settings.
  }
  return startLogin(id)
}

// Strip terminal escapes (colours, hyperlinks) from Claude Code's output.
const plain = (text: string) =>
  text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\r/g, '')

// Every settings source Claude Code reads that could name a browser for this sign-in (accountSignInCore.ts
// claudeSettingsFiles, CLAUDE_POLICY_KEYS): read only, nothing changed.
function claudeBrowserSettingSources(configDir: string, cwd: string, env: Record<string, string>): BrowserSettingSource[] {
  const read = (file: string): string | null => {
    try {
      return fs.readFileSync(file, 'utf8')
    } catch {
      return null
    }
  }
  const out: BrowserSettingSource[] = []
  for (const s of claudeSettingsFiles(configDir, cwd, env, os.homedir())) {
    if (s.file) out.push({ where: s.where, text: read(s.file) })
    if (s.dir) {
      let names: string[] = []
      try {
        names = fs.readdirSync(s.dir).filter((n) => /\.json$/i.test(n))
      } catch {
        // No drop-in folder.
      }
      for (const n of names) out.push({ where: s.where, text: read(path.join(s.dir, n)) })
    }
  }
  if (process.platform === 'win32') {
    for (const key of CLAUDE_POLICY_KEYS) {
      let text: string | null = null
      try {
        text = policyRegistryText(String(execFileSync('reg', ['query', key, '/v', 'Settings'], { windowsHide: true, timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })))
      } catch {
        // No policy key (reg exits 1).
      }
      out.push({ where: 'this computer’s Claude Code policy', text })
    }
  }
  return out
}

// `claude auth login` with the account's config folder. It is given a BROWSER that
// never opens (accountSignInCore.ts claudeNoBrowser), so the normal browser is never
// used: its printed sign-in page opens in this account's own window
// (accountWebWindow.ts, its own storage only), and the code the page ends on goes
// straight back to it from there (or the user pastes it, as before).
// `firstRun`: first-time setup (firstRun.ts) signs in Account 1 itself, on a computer
// where Claude Code has just been installed and nobody is signed in yet.
export function startLogin(id: string, _opts: { firstRun?: boolean } = {}): AccountLogin {
  if (headless) throw new Error('Signing in is off in headless mode.')
  const first = id === DEFAULT_ACCOUNT
  if (!first && !savedAccounts().some((a) => a.id === id)) throw new Error('Unknown account')
  if (keyAccount(id)) throw new Error('This account uses an API key, so it has no sign-in. Replace its key instead.')
  if (signingIn(id)) return logins.get(id)!.state
  cancelLogin(id, false)
  invalidateStatus(id)
  const cwd = first ? app.getPath('userData') : accountDir(id)
  fs.mkdirSync(cwd, { recursive: true })
  // Its browser never opens (claudeNoBrowser): the sign-in page goes to the account's own window instead. Its
  // environment loses the variables that would move its policy settings (accountSignInCore.ts claudeSignInEnv, review round 2 S3).
  const env = claudeSignInEnv(claudeEnv(id), claudeNoBrowser(cwd))
  // A BROWSER in any settings Claude Code reads (its global config file too, review round 2 S1) would win over ours and
  // open the sign-in outside the account's window (an empty one: the system's browser). Refused before anything starts.
  const found = browserSettingFound(claudeBrowserSettingSources(claudeConfigDir(id), cwd, env))
  if (found) throw new Error(browserSettingRefusal(found))
  // And the never-opening browser is given as a command-line setting too, which wins over every settings file but
  // policy's. One file for every account, in Evani.App's data folder (never in an account's config folder).
  const override = claudeNoBrowserSettings(app.getPath('userData'))
  fs.mkdirSync(path.dirname(override.file), { recursive: true })
  fs.writeFileSync(override.file, override.text)
  const cmd = claudeCommand(claudeSignInArgs(override.file))
  // Started as before (visible on purpose: sign-in, browserOpenCore.ts loginSpawnFlags: a native claude.exe runs detached, no console).
  const child = spawn(cmd.file, cmd.args, { env, cwd, ...loginSpawnFlags(process.platform, cmd.file), stdio: ['pipe', 'pipe', 'pipe'] })
  const run: LoginRun = {
    child,
    state: { accountId: id, phase: 'starting', message: 'Starting sign-in…' },
    timer: setTimeout(() => finish('failed', 'Sign-in timed out. Try again.'), LOGIN_TIMEOUT_MS)
  }
  logins.set(id, run)
  let out = ''
  const finish = (phase: AccountLogin['phase'], message: string) => {
    if (logins.get(id) !== run || run.state.phase === 'done' || run.state.phase === 'failed' || run.state.phase === 'cancelled') return
    clearTimeout(run.timer)
    run.state = { ...run.state, phase, message }
    if (phase !== 'done') killTree(child)
    run.page?.end(phase === 'done', phase === 'done' ? undefined : `${message} ${accountLabel(id)} isn’t signed in for Evani.App.`)
    loginState(run.state)
  }
  child.stdout?.on('data', (d: Buffer) => {
    out = (out + plain(d.toString('utf8'))).slice(-16000)
    const url = claudeAuthorizeUrl(out) // the whole link (it ends its line); Claude's own sign-in page only
    if (url && run.state.phase === 'starting' && logins.get(id) === run) {
      // In this account's own window only; never handed to the window's renderer or the normal browser.
      try {
        run.page = openSignInPage({
          provider: 'claude',
          accountId: id,
          url,
          note: claudeSignInNote(accountLabel(id)),
          onCode: (code) => {
            if (logins.get(id) === run && run.state.phase === 'waiting') run.child.stdin?.write(`${code}\n`)
          },
          onClosed: () => {
            if (logins.get(id) === run && signingIn(id)) cancelLogin(id)
          }
        })
      } catch (e) {
        finish('failed', e instanceof Error ? e.message : 'Couldn’t open this account’s own sign-in window.')
        return
      }
      run.state = {
        ...run.state,
        phase: 'waiting',
        message: `Sign in to ${accountLabel(id)} in its own window (it opened). Choose the same Claude account to reconnect it.`
      }
      loginState(run.state)
    }
  })
  child.stderr?.on('data', () => { /* Drain diagnostics; never expose raw auth output. */ })
  child.on('error', () => finish('failed', 'Couldn’t start Claude sign-in. Check the Claude Code installation and try again.'))
  child.stdin?.on('error', () => { /* it closed first: a broken pipe is no crash */ })
  child.on('exit', (code) => {
    if (logins.get(id) !== run || !['starting', 'waiting'].includes(run.state.phase)) return // cancelled/superseded
    if (code === 0) {
      clearTimeout(run.timer)
      authFailures.delete(id)
      authFailureAt.delete(id)
      noteLoginReconnected(id) // the usage meter's "sign-in expired" note goes too, so the Claude bundle uses this account again
      invalidateStatus(id)
      readStatus(id)
        .then(() => {
          if (logins.get(id) !== run) return
          if (statuses.get(id)?.status !== 'signed-in') { finish('failed', 'Claude did not confirm the sign-in. Try again.'); return }
          run.state = { ...run.state, phase: 'done', message: 'Signed in.' }
          run.page?.end(true)
          // The same Claude account twice gives no extra limits: say so.
          const me = accounts().find((a) => a.id === id)
          const twin = me?.email && accounts().find((a) => a.id !== id && a.email && a.email.toLowerCase() === me.email!.toLowerCase())
          if (twin) run.state = { ...run.state, message: `Signed in, but as ${me!.email}: the same Claude account as ${twin.label}. To add a different one, sign out of claude.ai in this account’s own window (↗) and sign in again.` }
          else if (me?.email) run.state = { ...run.state, message: `Signed in as ${me.email}${me.plan ? ` (${me.plan})` : ''}.` }
        })
        .catch(() => { if (logins.get(id) === run) finish('failed', 'Couldn’t verify the sign-in. Try again.') })
        .finally(() => { if (logins.get(id) === run) loginState(run.state) })
    } else {
      finish('failed', 'Sign-in didn’t finish. Try again.')
    }
  })
  loginState(run.state)
  return run.state
}

// The code the sign-in page shows when you used the link (instead of the browser window that opened).
export function submitLoginCode(id: string, code: string): void {
  const run = logins.get(id)
  if (!run || run.state.phase !== 'waiting') throw new Error('No sign-in is waiting for a code.')
  const clean = code.trim()
  if (!clean.includes('#')) throw new Error('Paste the whole code from the sign-in page (it contains a #).')
  run.child.stdin?.write(`${clean}\n`)
}

function killTree(child: ChildProcess): void {
  if (child.exitCode !== null || !child.pid) return
  if (process.platform === 'win32') {
    // A claude.cmd runs under cmd.exe: stop the whole tree (taskkill with a time limit, killTree.ts).
    void killTreeAsync(child.pid)
  } else child.kill()
}

export function cancelLogin(id: string, notify = true): void {
  const run = logins.get(id)
  if (!run) return
  clearTimeout(run.timer)
  killTree(run.child)
  if (run.state.phase === 'starting' || run.state.phase === 'waiting') run.state = { ...run.state, phase: 'cancelled', message: 'Sign-in cancelled.' }
  run.page?.end(false, `Sign-in cancelled: ${accountLabel(id)} isn’t signed in for Evani.App.`)
  logins.delete(id)
  invalidateStatus(id)
  if (notify) loginState(run.state)
}

export function getLoginState(id: string): AccountLogin | null {
  return logins.get(id)?.state ?? null
}

export function renameAccount(id: string, label: string): AccountInfo[] {
  const clean = label.trim().slice(0, 40)
  if (!clean) throw new Error('Give the account a name.')
  saveAccount(id, { label: clean })
  return listAccounts(false)
}

// Remove an added account from Evani.App. Its folder (login and transcripts)
// stays on disk; nothing is deleted.
export function removeAccount(id: string): { accounts: AccountInfo[]; folder: string } {
  if (id === DEFAULT_ACCOUNT) throw new Error('Account 1 is your normal Claude Code login and can’t be removed.')
  const using = getState().projects.filter((p) => accountOf(p) === id)
  if (using.length) throw new Error(`Move ${using.map((p) => p.name).join(', ')} to another account first.`)
  cancelLogin(id, false)
  void forgetResetSession(id)
  // Its saved key is deleted from this computer (the folder stays, as for any account).
  if (keyAccount(id)) forgetClaudeKey(id)
  updateState((s) => {
    s.accounts = (s.accounts ?? []).filter((a) => a.id !== id)
  })
  registerDirs()
  statuses.delete(id)
  authFailures.delete(id)
  authFailureAt.delete(id)
  invalidateStatus(id)
  send('accounts:changed', listAccounts(false))
  return { accounts: listAccounts(false), folder: accountDir(id) }
}

// ---- Usage per account ----

// Each account's usage as the meter shows it: asks for a reading if one is due
// (the gate in usage.ts decides), then the last reading plus an estimate of this
// computer's use since, marked when it isn't fresh (usageView).
// fresh: the owner asked (Settings just opened, or the AI Capacity window's Refresh), so a new usage reading and
// the usage reset status are asked for now, not only when the regular interval is due (still not twice in a
// minute, and within the hourly budget; usage.ts getUsage, readResetStatus). Without it a reset used on
// claude.ai stayed hidden behind the last reading for up to 15 minutes (2026-11-20, Account 3 at 98%).
export async function accountsUsage(fresh = false): Promise<AccountUsage[]> {
  const list = await Promise.all(
    accounts().map(async (a): Promise<AccountUsage> => {
      // Pay per use: no plan limits to read, so no bars (shared/claudeKeys.ts CLAUDE_KEY_USAGE_NOTE).
      if (isClaudeKeyAccount(a)) return { accountId: a.id, label: a.label, limits: null, paidKey: true, note: CLAUDE_KEY_USAGE_NOTE, reset: null }
      let error: string | undefined
      try {
        await getUsage(a.id, fresh)
      } catch (e) {
        error = (e as Error).message
      }
      // Re-checked on the usage interval (a no-op until it is due), or now when Settings opens.
      await readResetStatus(a.id, false, fresh).catch(() => null)
      const view = usageView(a.id, a.label)
      return { accountId: a.id, label: a.label, ...view, claudeUsage: usageForEligibility(a.id), ...(error ? { error } : {}), reset: lastResetStatus(a.id) }
    })
  )
  pushSignIns() // a login problem found by this poll reaches the cards and the bar now, once
  return list
}

// How much of its week an account has used (100 while the week is used up, so failover never picks it). Claude has
// no 5-hour session limit any more (shared/claudeUsage.ts): failover watches the week alone.
const accountWeek = (limits: readonly UsageLimit[] | null | undefined) => (limits ?? []).find((l) => l.label === 'Week' && !l.model)
const weekPercent = (account: string): number | undefined => {
  const l = lastUsage(account)?.limits
  if (usedUpWeek(l)) return 100
  const w = accountWeek(l)
  return w && Number.isFinite(Number(w.percent)) ? Number(w.percent) : undefined
}

// ---- Moving a project to another account ----

function handoffText(project: Project, from: string, to: string, oldSession: string | undefined): { text: string; shown: string } {
  const file = oldSession ? findSessionFile(projectsDirFor(from), project.path, oldSession) : null
  const exchanges = file ? recentExchanges(file) : []
  const open = getActivity(project.id).runs.filter((r) => !r.resolved).slice(0, 8)
  const lines = [
    `[Evani.App: this project moved from ${accountLabel(from)} to ${accountLabel(to)}, so this is a new conversation.]`,
    file ? `The previous conversation's full transcript is ${file} (read it if you need more detail; don't write there).` : '',
    exchanges.length ? '\nWhere the previous conversation left off (oldest first):' : 'The previous conversation had no messages to carry over.',
    ...exchanges.map((m) => `\n${m.role === 'user' ? 'User' : 'You (orchestrator)'}: ${m.text}`),
    open.length ? `\nRecent threads (workers): ${open.map((r) => `${r.task} (${r.endedAt ? 'finished' : 'was running'}, agent ${r.id})`).join('; ')}.` : '',
    `\nPick up from here. In one or two sentences, tell the user you've taken over after the account switch and what you understand the current state to be.`
  ]
  return {
    text: lines.filter(Boolean).join('\n'),
    shown: `Handoff from ${accountLabel(from)}: a summary of the previous conversation (${exchanges.length} message${exchanges.length === 1 ? '' : 's'})`
  }
}

const switching = new Set<string>()
const movedAt = new Map<string, number>() // project -> its last move (any kind), this run of Evani.App

// When a project last changed account (Automatic waits a while before moving it again for more room).
export function lastMovedAt(projectId: string): number | undefined {
  return movedAt.get(projectId)
}

export function isSwitching(projectId: string): boolean {
  return switching.has(projectId)
}

// The usage pause's part in a move (usagePauseControl.ts sets it; a hook so
// this file doesn't import it). `message`: the handoff, if the project has to
// wait for the new account's reset before it can start.
export type AccountMoveHook = (
  projectId: string,
  from: string,
  to: string,
  message?: string
) => { paused: boolean; carryOn: (() => Promise<void>) | null }
// usagePauseControl can register through an import cycle before this module
// evaluates. Hoist storage without an initializer that would erase that hook.
var moveHook: AccountMoveHook | undefined
export function setAccountMoveHook(hook: AccountMoveHook): void {
  moveHook = hook
}

// Move a project to another account. `move` copies its conversation there and
// continues it; `handoff` starts a new one there with a summary. Work in
// progress (a turn, running agents) is stopped only with `force`.
// `opts.note`: the one line to post in its chat instead of the usual one (an automatic move's reason).
// `opts.ownSessionKept`: workers in a session of their own don't hold it up (they keep running on
// their account; only workers inside the orchestrator's session would stop with it). "Move as soon
// as it's free" (pendingSwitch.ts) moves this way.
// `opts.freshIfLost`: the move is for the owner's own message, so a conversation whose saved file is gone starts
// fresh (once, seeded with the chat's history) instead of refusing (lostConversationCore.ts).
export async function switchProjectAccount(projectId: string, to: string, mode: AccountSwitchMode, force = false, why?: string, opts: { note?: string; ownSessionKept?: boolean; preserveModel?: string; ownerPick?: boolean; freshIfLost?: boolean } = {}): Promise<AppState> {
  const project = findProject(projectId)
  const from = accountOf(project)
  if (!knownAccounts().includes(to)) throw new Error('That account isn’t set up in Evani.App.')
  if (from === to) return getState()
  // A Claude API-key account costs money per use: only the owner's own move puts a project there, never failover,
  // Automatic, burn mode or the bundle (ORCH-12, OWN-08). The owner's paths say so (ownerPick).
  if (isKeyAccount(to) && !opts.ownerPick) throw new Error(`${accountLabel(to)} uses a paid API key, so Evani.App doesn’t move work there by itself. Only you can, in Settings › Accounts or Threads.`)
  if (switching.has(projectId)) throw new Error('This project is already switching accounts.')
  const status = chat.chatStatus(projectId)
  const own = new Set(opts.ownSessionKept ? ownSessionWorkers(projectId) : [])
  const working = getActivity(projectId).runs.filter((r) => !r.endedAt && !(opts.ownSessionKept && (own.has(r.id) || r.workerSessionId || r.codexThreadId))).length
  if (!force && (status.busy || working)) {
    const what = [status.busy && 'the orchestrator is working', working && `${working} agent${working > 1 ? 's are' : ' is'} running`].filter(Boolean).join(' and ')
    throw new Error(`Not switched: ${what}. Wait until it's done, or switch anyway (that stops the work).`)
  }
  switching.add(projectId)
  try {
    const carryBindings = opts.preserveModel ? (await import('./promptEngineer')).prepareClaudeAccountMove(projectId, from, to) : undefined
    if (!force && (chat.chatStatus(projectId).busy || getActivity(projectId).runs.some(r => !r.endedAt && !(opts.ownSessionKept && (r.workerSessionId || r.codexThreadId))))) throw Error('Not switched: work started while preparing the checkpoint. The request is still pending.')
    // Its conversation can't be found in this account (lostConversationCore.ts): one that never started just moves;
    // a lost one starts fresh only for the owner's own message, anything automatic refuses.
    const state = conversationState({ sessionId: project.sessionId, transcript: !!project.sessionId && !!findSessionFile(projectsDirFor(from), project.path, project.sessionId), replies: chat.recentReplies(projectId, 1).length })
    const lost = opts.preserveModel ? lostMoveAction(state, !!opts.freshIfLost) : 'move'
    if (lost === 'refuse') throw Error(LOST_CONVERSATION)
    const seed = lost === 'fresh' ? freshStartNote(chat.recentTurns(projectId, 60), accountLabel(to)) : undefined
    const wasOpen = status.open
    if (opts.preserveModel) {
      if (!(await chat.closeChatAndWait(projectId, 15_000))) throw Error('The old Claude process did not acknowledge closing. No account continuation was started.')
    } else chat.stopChat(projectId)
    const sessionId = project.sessionId
    const hasTranscript = !!sessionId && !!findSessionFile(projectsDirFor(from), project.path, sessionId)
    let note = `This project now runs on ${accountLabel(to)}.`
    let handoff: { text: string; shown: string } | null = null
    let newSession: string | undefined
    if (hasTranscript && mode === 'move') {
      let copied: ReturnType<typeof copySession>
      try {
        copied = copySession({ fromConfig: configDirFor(from), toConfig: configDirFor(to), folder: project.path, sessionId: sessionId! })
      } catch (e) {
        // Nothing changed: carry on where it was.
        carryBindings?.(false)
        if (wasOpen) await chat.openChat(project).catch(() => {})
        throw new Error(`Couldn't copy the conversation to ${accountLabel(to)}: ${(e as Error).message} The project stays on ${accountLabel(from)}.`)
      }
      owners = recordMove(owners, sessionId!, from, to, Date.now())
      saveOwners()
      note = `Moved this conversation from ${accountLabel(from)} to ${accountLabel(to)} (${copied.files} file${copied.files === 1 ? '' : 's'}). It continues here; new work counts against ${accountLabel(to)}'s limits. The copy in ${accountLabel(from)} is kept.`
    } else if (hasTranscript && mode === 'handoff') {
      handoff = handoffText(project, from, to, sessionId)
      newSession = randomUUID()
      note = `Started a new conversation on ${accountLabel(to)}, with a summary of the one on ${accountLabel(from)} (still in Transcript).`
    } else if (seed) {
      newSession = randomUUID()
      note = `The saved conversation couldn't be found, so your message starts a new one on ${accountLabel(to)}, with the chat's recent history as background. Your earlier messages stay here.`
    }
    updateState((s) => {
      const p = s.projects.find((x) => x.id === projectId)
      if (!p) return
      migrateChatOrchestrator(p)
      if (to === DEFAULT_ACCOUNT) delete p.accountId
      else p.accountId = to
      // Only you (or a run you started) move a pinned project: the pin goes with it.
      if (p.accountPin) p.accountPin = to
      if (newSession) p.sessionId = newSession
      if (opts.preserveModel) {
        p.chatOrchestrators![orchestratorKey('claude', to)] = { ...p.chatOrchestrators![orchestratorKey('claude', from)], model: opts.preserveModel }
        p.chatModel = opts.preserveModel
      }
    })
    carryBindings?.()
    if (opts.preserveModel) noteClaudeAccountMoved(projectId, from, to)
    movedAt.set(projectId, Date.now())
    clearSuggestion(projectId)
    // The chat reloads from the new account's folder.
    chat.forgetChat(projectId)
    if (seed) chat.setStartNote(projectId, seed)
    // A usage pause (usagePause.ts) only covers its own account's projects: this
    // one leaves the old account's pause, or waits for the new account's reset
    // if that's paused too (the handoff goes then).
    const pause = moveHook?.(projectId, from, to, handoff?.text) ?? { paused: false, carryOn: null }
    let posted = false
    if (!pause.paused && (wasOpen || handoff)) {
      const current = findProject(projectId)
      await chat.openChat(current)
      chat.postNotice(projectId, opts.note ?? (why ? `${why} ${note}` : note))
      posted = true
      if (handoff) chat.sendMessage(current, handoff.text, [], { shown: handoff.shown, auto: true, continueWorkerModelJob: true })
    }
    // Its paused work carries on here, as it would have at the old account's reset.
    if (pause.carryOn) await pause.carryOn().catch((e) => console.log(`[accounts] couldn't carry on ${projectId}: ${(e as Error).message}`))
    // Moved out of a usage pause (its chat opens as it carries on): the note still goes in.
    if (opts.note && !posted) chat.postNotice(projectId, opts.note)
    send('accounts:changed', listAccounts(false))
    return getState()
  } finally {
    switching.delete(projectId)
  }
}

// ---- Failover ----

const suggestions = new Map<string, AccountSuggestion>()
const suggestionWindow = new Map<string, string>() // project -> the session window it was made in
const handled = new Set<string>() // project + account + session window: suggested or moved once
const pendingAuto = new Map<string, { to: string; reason: string }>()

function failover(): FailoverSettings {
  return { ...DEFAULT_FAILOVER, ...getState().settings.failover }
}

function clearSuggestion(projectId: string): void {
  if (suggestions.delete(projectId)) send('accounts:suggestion', projectId, null)
  pendingAuto.delete(projectId)
}

export function dismissSuggestion(projectId: string): void {
  clearSuggestion(projectId)
}

export function listSuggestions(): AccountSuggestion[] {
  return [...suggestions.values()]
}

// The best other account to move to: signed in, below the threshold, lowest
// weekly use first (the account policy's failoverTarget).
function otherAccount(from: string, threshold: number): string | null {
  const readings = accounts().map((a) => ({ id: a.id, label: a.label, status: statuses.get(a.id)?.status ?? 'unknown', weeklyPercent: weekPercent(a.id), ...(isClaudeKeyAccount(a) ? { paidKey: true } : {}) }))
  return failoverTarget(readings, from, threshold)
}

function idle(projectId: string): boolean {
  return !chat.chatStatus(projectId).busy && !getActivity(projectId).runs.some((r) => !r.endedAt)
}

function check(account: string, percent: number, limited: boolean, resetsAt?: string): void {
  const f = failover()
  if (f.mode === 'off' || headless) return
  // Automatic accounts (accountAuto.ts) cover running low and running out.
  if (accountModeOf(getState().settings) === 'automatic') return
  // Once per project and weekly window (reset times from different sources differ by seconds).
  const window = resetsAt ? String(Math.round(Date.parse(resetsAt) / 600_000)) : ''
  if (!limited && percent < f.sessionPercent) {
    // A new window below the line: earlier suggestions are stale.
    for (const s of [...suggestions.values()]) if (s.from === account && suggestionWindow.get(s.projectId) !== window) clearSuggestion(s.projectId)
    return
  }
  const to = otherAccount(account, f.sessionPercent)
  if (!to) return
  const reason = limited
    ? `${accountLabel(account)} has hit a usage limit.`
    : `${accountLabel(account)} is at ${Math.round(percent)}% of its weekly limit.`
  for (const project of getState().projects) {
    // A pin is where a Claude project starts, never a lock inside the bundle: it is suggested or moved too.
    if (accountOf(project) !== account || !chat.chatStatus(project.id).open) continue
    // On a model of the user's own: its chat doesn't use this Claude account, so it isn't moved.
    if (project.chatProvider || project.chatAccount) continue
    const key = `${project.id}:${account}:${limited ? 'limit' : 'usage'}:${window}`
    if (handled.has(key)) continue
    handled.add(key)
    if (f.mode === 'suggest') {
      const s: AccountSuggestion = { projectId: project.id, from: account, to, toLabel: accountLabel(to), reason, at: Date.now() }
      suggestions.set(project.id, s)
      suggestionWindow.set(project.id, window)
      send('accounts:suggestion', project.id, s)
      chat.postNotice(project.id, `${reason} Move this project to ${accountLabel(to)} for new work? Use "Move to ${accountLabel(to)}" above the chat.`)
    } else {
      pendingAuto.set(project.id, { to, reason })
      chat.postNotice(project.id, `${reason} Evani.App will move this project to ${accountLabel(to)} as soon as it's idle (failover is on in Settings > Accounts).`)
      runPendingAuto()
    }
  }
}

function runPendingAuto(): void {
  // Switched to Automatic meanwhile: the one policy (accountAuto.ts) decides now.
  if (accountModeOf(getState().settings) === 'automatic') pendingAuto.clear()
  for (const [projectId, { to, reason }] of [...pendingAuto]) {
    if (!idle(projectId)) continue
    pendingAuto.delete(projectId)
    switchProjectAccount(projectId, to, 'move', false, `${reason} Failover moved it automatically.`).catch((e) =>
      chat.postNotice(projectId, `Couldn't move this project to ${accountLabel(to)}: ${(e as Error).message}`, 'error')
    )
  }
}

let failoverStarted = false
function startFailover(): void {
  if (headless || failoverStarted) return
  failoverStarted = true
  onUsage((limits, _at, _share, _source, account) => {
    // The week, never the old 5-hour session (shared/claudeUsage.ts).
    const week = accountWeek(limits)
    if (week) check(account, Number(week.percent) || 0, false, week.resetsAt)
  }, { allAccounts: true })
  onRateLimited((account, info: any) =>
    check(account, 100, true, typeof info?.resetsAt === 'number' ? new Date(info.resetsAt * 1000).toISOString() : undefined)
  )
  chat.onChatReady(() => runPendingAuto())
  setInterval(() => pendingAuto.size && runPendingAuto(), 30_000).unref()
  // Failover needs to know which accounts are signed in.
  setTimeout(() => refreshAccounts().catch(() => {}), 1000).unref()
}

// ---- Requests from the window ----

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

// A new limit reading for any account (a running job's rate-limit event, the regular read) reaches the
// usage window at once, so a row like Fable's own 5-hour limit changes without waiting for the window's
// 2-minute re-read. Only a nudge: the window then asks for the figures it shows (accounts:usage), which
// reads Anthropic only when its interval is due. At most one nudge every few seconds; no model tokens.
const USAGE_NUDGE_MS = 3_000
let usageNudge: NodeJS.Timeout | null = null
function nudgeUsageWindow(): void {
  if (usageNudge) return
  usageNudge = setTimeout(() => {
    usageNudge = null
    send('usage:changed')
  }, USAGE_NUDGE_MS)
  usageNudge.unref?.()
}

export function registerAccountHandlers(handle: Handle): void {
  // chat -> providerModelSettings -> accounts -> chat is an import cycle.
  // Register only after main has loaded every module, when chat's listener
  // storage exists. Smoke starts intentionally leave failover inactive.
  startFailover()
  onUsage(() => nudgeUsageWindow(), { allAccounts: true })
  handle('accounts:list', () => listAccounts())
  handle('accounts:refresh', () => refreshAccounts())
  handle('accounts:add', (label?: string) => addAccount(label))
  handle('accounts:addKey', (label: string | undefined, key: string) => addClaudeKeyAccount(label, String(key ?? '')))
  handle('accounts:replaceKey', (id: string, key: string) => replaceClaudeKey(String(id), String(key ?? '')))
  handle('accounts:check', (id: string) => recheckAccount(String(id)))
  handle('accounts:login', (id: string) => startLogin(id))
  handle('accounts:loginState', (id: string) => getLoginState(id))
  handle('accounts:loginCode', (id: string, code: string) => submitLoginCode(id, code))
  handle('accounts:cancelLogin', (id: string) => cancelLogin(id))
  handle('accounts:rename', (id: string, label: string) => renameAccount(id, label))
  handle('accounts:remove', (id: string) => removeAccount(id))
  handle('accounts:usage', (fresh?: boolean) => accountsUsage(fresh === true))
  handle('accounts:openReset', (id: string) => openAccountReset(String(id)))
  handle('accounts:setProject', (projectId: string, accountId: string, mode: AccountSwitchMode, force?: boolean) =>
    switchProjectAccount(projectId, accountId, mode, !!force, undefined, { ownerPick: true })
  )
  handle('accounts:suggestions', () => listSuggestions())
  handle('accounts:dismissSuggestion', (projectId: string) => dismissSuggestion(projectId))
}

// Stop sign-ins in progress (Evani.App is quitting).
export function stopAccountLogins(): void {
  for (const id of [...logins.keys()]) cancelLogin(id, false)
}

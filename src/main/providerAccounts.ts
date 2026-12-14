// OpenAI accounts in Settings › Accounts, next to the Claude
// ones (accounts.ts). The store, key checks and Codex helpers are in
// providerAccountsCore.ts (no Electron); this wires them to safeStorage, the
// window and the official Codex CLI.
//
//   API key       pasted into a password field in Settings › Accounts (never
//                 the chat), checked with one read-only call, then saved
//                 encrypted. The window only ever gets the key's last four.
//   ChatGPT       `codex login --device-auth` (OpenAI's own CLI) with this account's own
//                 CODEX_HOME; its device page opens in the account's own window
//                 (accountWebWindow.ts), never the normal browser (accountSignInCore.ts). Offered only when the
//                 Codex CLI is on this computer.
//
// For delegation: getProviderCredential(id) gives the main process a usable
// credential (a key, or the Codex folder). No request from the window or an
// agent tool returns it.
//
// None of this touches the Claude accounts or anything that uses them.

import { app, safeStorage, type WebContents } from 'electron'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { headless } from './health'
import { noteSignInProblems } from './signInNotice'
import { openAiSignInKind } from '../shared/signInAlert'
import { killTree as killTreeAsync } from './killTree'
import { appOwnedCommand, ownedSpawn } from './procOwner'
import { patternsFor, setRedactionSecrets } from './secretRedact'
import { loginSpawnFlags } from './browserOpenCore'
import { readCodexAccount } from './codexAppServerCore'
import { createCodexUsageCache } from './codexUsageCacheCore'
import { CODEX_LATEST_URL, codexBehind, codexOutdatedLine, codexUpdateOutcome, parseLatestCodex } from './codexModelsRefreshCore'
import { noteCreditReading, onCreditGuardChange, withCreditGuard } from './codexCreditGuard'
import { createCodexLogin, supportsDeviceLogin, type CodexLoginState } from './codexLoginCore'
import { codexSignInNote } from './accountSignInCore'
import { openSignInPage, type SignInPageHandle } from './accountSignInRoute'
import {
  CODEX_CONFIG,
  checkKey,
  createProviderStore,
  credentialFor,
  delegationAccounts,
  findCodex,
  codexCopies,
  codexCopyAt,
  parseCodexStatus,
  parseCodexVersion,
  type ProviderCredential,
  type ProviderStore
} from './providerAccountsCore'
import {
  cleanKey,
  codexAccountReading,
  isOtherProvider,
  keyProblem,
  type AccountProvider,
  type OtherProvider,
  type CodexAccountReading,
  type CodexModel,
  type CodexUsage,
  type ProviderAccountInfo,
  type ProviderLogin,
  type ProviderOptions
} from '../shared/providers'

// A headless test copy talks to a fake API (VIBEDECK_PROVIDER_TEST=1 and the bases below), never the real ones.
const testMode = headless && process.env.VIBEDECK_PROVIDER_TEST === '1'
const testBase = (p: AccountProvider): string | undefined =>
  testMode ? (p === 'claude' ? process.env.VIBEDECK_PROVIDER_TEST_ANTHROPIC : process.env.VIBEDECK_PROVIDER_TEST_OPENAI) || undefined : undefined

const CODEX_CACHE_MS = 60_000

let ui: WebContents | null = null
let store: ProviderStore | null = null

export function setProviderUi(webContents: WebContents): void {
  ui = webContents
}

function send(channel: string, ...args: unknown[]): void {
  if (ui && !ui.isDestroyed()) ui.send(channel, ...args)
}

function theStore(): ProviderStore {
  if (!store) {
    store = createProviderStore({
      dir: path.join(app.getPath('userData'), 'provider-accounts'),
      canEncrypt: () => safeStorage.isEncryptionAvailable(),
      encrypt: (t) => safeStorage.encryptString(t),
      decrypt: (b) => safeStorage.decryptString(b),
      newId: () => randomUUID(),
      now: Date.now
    })
    refreshMasks()
  }
  return store
}

// Every saved key is masked wherever Evani.App shows text (secretRedact.ts).
function refreshMasks(): void {
  try {
    setRedactionSecrets((store?.secretValues() ?? []).flatMap((v) => patternsFor(v)), 'providers')
  } catch (e) {
    console.error(`[providers] couldn't set the masks: ${(e as Error).message}`)
  }
}

// ---- The Codex CLI ----

let codex: { path: string | null; at: number } | null = null

// Each Codex program's version, read in the background (`codex --version` is a moment's check
// that runs nothing) once per file and modified time, so a lookup never waits for a program to
// start. Until the answers are in, findCodex keeps its order; each answer that arrives makes the
// next lookup choose again. A program that wouldn't say is asked again after ten minutes.
const codexVersions = new Map<string, { v: number[] | null; at: number }>()
const codexVersionsAsked = new Map<string, Promise<void>>()
const CODEX_VERSION_RETRY_MS = 10 * 60_000
// A newly downloaded Codex (400 MB) can take a while to start the first time (the virus scanner
// reads it first); one that ran out of time would count as unreadable, and lose, for ten minutes.
const CODEX_VERSION_TIMEOUT_MS = 20_000

// Known version, null (can't be read) or undefined (being read now).
function codexVersionOfFile(f: string): number[] | null | undefined {
  let key: string
  try {
    key = `${f}|${fs.statSync(f).mtimeMs}`
  } catch {
    return null
  }
  const had = codexVersions.get(key)
  if (had && (had.v || Date.now() - had.at < CODEX_VERSION_RETRY_MS)) return had.v
  if (!codexVersionsAsked.has(key)) {
    // No CODEX_HOME for this question, so it can't touch any account's folder.
    const env = { ...process.env }
    delete env.CODEX_HOME
    const how = appOwnedCommand(f, ['--version'], { belowNormal: true }) ?? { file: f, args: ['--version'] }
    let settle: () => void = () => {}
    codexVersionsAsked.set(key, new Promise<void>((resolve) => (settle = resolve)))
    const done = (v: number[] | null): void => {
      codexVersionsAsked.delete(key)
      codexVersions.set(key, { v, at: Date.now() })
      codex = null // choose again with this answer
      settle()
    }
    try {
      execFile(how.file, how.args, { env, timeout: CODEX_VERSION_TIMEOUT_MS, windowsHide: true, encoding: 'utf8' }, (err, stdout) => done(err ? null : parseCodexVersion(String(stdout))))
    } catch {
      done(null)
    }
  }
  return undefined
}

// Look for Codex afresh and wait for every copy's version before choosing (Refresh models: a
// lookup that doesn't wait keeps the old order while the versions are read, so it would pick the
// old copy and read the old model list). A copy that can't be read once is asked again.
async function settleCodexPath(): Promise<string | null> {
  if (testMode && process.env.VIBEDECK_PROVIDER_TEST_CODEX !== undefined) return codexPath()
  for (const [key, had] of codexVersions) if (!had.v) codexVersions.delete(key)
  codex = null
  codexPath() // asks each copy it finds
  for (let round = 0; round < 3 && codexVersionsAsked.size; round++) await Promise.all([...codexVersionsAsked.values()])
  codex = null
  return codexPath()
}

function codexPath(): string | null {
  if (testMode && process.env.VIBEDECK_PROVIDER_TEST_CODEX !== undefined) {
    const p = process.env.VIBEDECK_PROVIDER_TEST_CODEX
    return p && p !== 'none' ? p : null
  }
  if (codex && Date.now() - codex.at < CODEX_CACHE_MS) return codex.path
  let found: string | null = null
  try {
    found = findCodex({
      env: process.env,
      platform: process.platform,
      exists: (f) => fs.existsSync(f),
      readFile: (f) => fs.readFileSync(f, 'utf8'),
      realpath: (f) => fs.realpathSync(f),
      version: codexVersionOfFile
    })
  } catch {
    found = null
  }
  codex = { path: found, at: Date.now() }
  return found
}

// The Codex copy on this PC whose version is exactly `want` (OpenAI chat's checked version,
// codexChatRuntimeCore.ts CODEX_CHAT_CLI_VERSION), or null. Waits for each copy's version.
export async function codexProgramAt(want: string): Promise<string | null> {
  if (testMode && process.env.VIBEDECK_PROVIDER_TEST_CODEX !== undefined) return null
  let copies: string[] = []
  try {
    copies = codexCopies({ env: process.env, platform: process.platform, exists: (f) => fs.existsSync(f), readFile: (f) => fs.readFileSync(f, 'utf8'), realpath: (f) => fs.realpathSync(f), listDir: (dir) => fs.readdirSync(dir) }, want)
  } catch {
    return null
  }
  for (const f of copies) codexVersionOfFile(f)
  for (let round = 0; round < 3 && codexVersionsAsked.size; round++) await Promise.all([...codexVersionsAsked.values()])
  return codexCopyAt(copies, (f) => codexVersionOfFile(f) ?? null, want)
}

// Look for Codex afresh next time (first-time setup has just installed it).
export function forgetCodexPath(): void {
  codex = null
}

// Where Codex is on this computer (null: not installed).
export const codexProgram = (): string | null => codexPath()

function codexStatus(id: string, signal?: AbortSignal): Promise<{ signedIn: boolean; method?: string; error?: string }> {
  const exe = codexPath()
  if (!exe) return Promise.resolve({ signedIn: false, error: 'Codex isn’t installed on this computer.' })
  // A moment's check, not a session: inside Evani.App's app job when the
  // process owner runs (it can't outlive Evani.App), else started directly.
  const how = appOwnedCommand(exe, ['login', 'status']) ?? { file: exe, args: ['login', 'status'] }
  return new Promise((resolve) => {
    execFile(how.file, how.args, { env: { ...process.env, CODEX_HOME: theStore().codexHome(id) }, timeout: 30_000, windowsHide: true, signal }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as any).code === 'number' ? (error as any).code : 1) : 0
      // Only the kind of login is kept (the output can show part of a key).
      resolve(parseCodexStatus(`${stdout}\n${stderr}`, code))
    })
  })
}

// ---- Codex usage limits and models (ChatGPT sign-ins) ----
//
// One short `codex app-server` session in the account's own folder reads the
// plan's usage windows and the models Codex offers it (codexAppServerCore.ts).
// It runs no task, so no quota is used. Kept in memory; read again on Check
// again, after a sign-in, after a Codex worker ends, and when Settings ›
// Accounts asks and the last reading is over USAGE_FRESH_MS old.

const codexReads = createCodexUsageCache(Date.now)

function startAppServer(exe: string, home: string): ChildProcess {
  const args = ['app-server', '-c', 'cli_auth_credentials_store="file"']
  // Inside Evani.App's app job when the process owner runs (it can't outlive Evani.App).
  const how = appOwnedCommand(exe, args, { belowNormal: true }) ?? { file: exe, args }
  return spawn(how.file, how.args, { env: { ...process.env, CODEX_HOME: home }, cwd: home, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], shell: false })
}

export function readCodexUsage(id: string, force = false): Promise<void> {
  const a = theStore().get(id)
  if (!a || a.method !== 'subscription' || a.state === 'signed-out') return Promise.resolve()
  const earlier = codexReads.get(id)?.models.map((m) => m.id)
  return codexReads.read(id, force, async () => {
    const exe = codexPath()
    if (!exe) return { usage: { at: Date.now(), windows: [], stale: true, reason: 'Codex isn’t installed on this computer, so usage can’t be read.' }, models: [] }
    if (headless && !testMode) return { usage: { at: Date.now(), windows: [], stale: true, reason: 'Usage isn’t read in this test copy of Evani.App.' }, models: [] }
    const home = theStore().codexHome(id)
    return readCodexAccount({ start: () => startAppServer(exe, home), stop: (c) => killTree(c), now: Date.now, clientVersion: app.getVersion() })
  }).finally(() => {
    const usage = codexReads.get(id)?.usage
    noteCreditReading(id, usage) // credits spent today, for Evani.App's own guard (codexCreditGuard.ts)
    const read = codexReads.get(id)
    if (read?.modelsStatus === 'ready') for (const listener of codexModelListeners ?? []) {
      try {
        listener(id, read.models, earlier)
      } catch (e) {
        console.error(`[providers] a model-list listener failed: ${(e as Error).message}`)
      }
    }
    changed()
    if (usage) for (const listener of codexUsageListeners ?? []) listener(id, withCreditGuard(id, usage)!)
  })
}

// Settings › Accounts asks every couple of minutes: each ChatGPT sign-in is read when its reading is stale.
export async function refreshCodexUsage(): Promise<ProviderAccountInfo[]> {
  const ids = theStore()
    .list()
    .filter((a) => a.method === 'subscription' && a.state === 'connected')
    .map((a) => a.id)
  // Several accounts may need a process: bound resource use on the shared PC.
  for (const id of ids) await readCodexUsage(id)
  return listProviderAccounts()
}

// Every OpenAI account as the automatic account picker reads accounts (the same
// AccountReading shape as Claude's, plus the Codex models workers may use). No secrets.
export function codexAccountCandidates(): CodexAccountReading[] {
  const now = Date.now()
  return listProviderAccounts().map((a) => codexAccountReading(a, now))
}

// The Codex models a ChatGPT sign-in offers (empty until read).
export function codexModelsFor(id: string): CodexModel[] {
  return codexReads.get(id)?.models ?? []
}

// App-server notifications update the same account meter as workers. They
// are account totals: never add worker or thread usage to these percentages.
export function noteCodexChatUsage(id: string, usage: CodexUsage): void {
  const account = theStore().get(id)
  if (!account || account.method !== 'subscription' || account.state === 'signed-out') return
  codexReads.note(id, usage)
  noteCreditReading(id, codexReads.get(id)?.usage)
  changed()
  for (const listener of codexUsageListeners ?? []) listener(id, withCreditGuard(id, codexReads.get(id)!.usage)!)
}

// Each successful model list read for an account (earlier: the list this run had before, if any).
// Settings uses it to switch newly listed models off (providerModelSettings.ts, shared/modelDefaults.ts newModelsOff).
var codexModelListeners: ((id: string, models: CodexModel[], earlier?: string[]) => void)[]
export function onCodexModelsRead(listener: (id: string, models: CodexModel[], earlier?: string[]) => void): void {
  (codexModelListeners ??= []).push(listener)
}

// ---- Is Codex up to date? (Settings › Refresh models; codexModelsRefreshCore.ts) ----
//
// OpenAI only lists its newest models to a Codex new enough for them, so an out-of-date Codex
// hides them. The newest published version is read from the npm registry (a free, signed-out
// read), at most hourly unless Refresh models asks; the installed one with `codex --version`.

let codexLatest: { v: string | null; at: number } | null = null
let codexCheck: { installed: string | null; latest: string | null } | null = null
const CODEX_LATEST_MS = 60 * 60_000

async function latestCodexVersion(force: boolean): Promise<string | null> {
  if (testMode) return process.env.VIBEDECK_PROVIDER_TEST_CODEX_LATEST || null
  if (headless) return null
  if (!force && codexLatest && Date.now() - codexLatest.at < CODEX_LATEST_MS) return codexLatest.v
  let v: string | null = null
  try {
    const r = await fetch(CODEX_LATEST_URL, { signal: AbortSignal.timeout(8_000), headers: { accept: 'application/json' } })
    if (r.ok) v = parseLatestCodex(await r.json())
  } catch {
    v = null // offline: keep the last answer
  }
  codexLatest = { v: v ?? codexLatest?.v ?? null, at: Date.now() }
  return codexLatest.v
}

// The Codex Evani.App uses, as "0.163.0" (null: none, or it didn't answer).
function installedCodexVersion(): Promise<string | null> {
  const exe = codexPath()
  if (!exe) return Promise.resolve(null)
  // No CODEX_HOME for this question, so it can't touch any account's folder.
  const env = { ...process.env }
  delete env.CODEX_HOME
  const how = appOwnedCommand(exe, ['--version'], { belowNormal: true }) ?? { file: exe, args: ['--version'] }
  return new Promise((resolve) => {
    try {
      execFile(how.file, how.args, { env, timeout: 10_000, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
        const v = err ? null : parseCodexVersion(String(stdout))
        resolve(v ? v.join('.') : null)
      })
    } catch {
      resolve(null)
    }
  })
}

// The installed and newest Codex versions now (either null when unknown); the accounts' cards show a line while it's behind.
export async function checkCodexUpToDate(force = false): Promise<{ installed: string | null; latest: string | null }> {
  const [installed, latest] = await Promise.all([installedCodexVersion(), latestCodexVersion(force)])
  codexCheck = { installed, latest }
  changed()
  return codexCheck
}

// OpenAI's own installer, run again to update Codex (firstRun.ts updateCodex, handed in by index.ts
// so this module and Settings never load first-time setup themselves).
// `progress`: each plain line the installer prints, for the card while it runs.
type CodexUpdater = (progress?: (line: string) => void) => Promise<{ phase: string; error?: string }>
let codexUpdater: CodexUpdater | null = null
export function setCodexUpdater(update: CodexUpdater): void {
  codexUpdater = update
}

// What Refresh models is doing right now, shown under the account while it runs (null: nothing).
let codexRefreshStep: { id: string; line: string } | null = null

export interface CodexModelsRefresh {
  ready: boolean // the account's model list was read
  installed: string | null // Codex before any update
  latest: string | null
  updatedTo: string | null
  updateError?: string
  fresh: CodexModel[] // models this account lists for the first time
}

// Settings › Refresh models on an OpenAI account: the list this Codex sees first (so the account's
// models are remembered before any update and the ones an updated Codex adds count as new), then an
// out-of-date Codex is updated (OpenAI only lists its newest models to an up-to-date Codex), then the
// list is read again. Codex is looked for afresh, waiting for every copy's version, before and after
// the update: OpenAI's installer now keeps it in its own package folder and may fail to switch the
// older visible folder over (providerAccountsCore.ts codexStandaloneLocations), so what counts is
// the Codex Evani.App finds and uses afterwards, not the installer's exit code. The card shows each
// step while it runs (codexRefreshStep), and every step has a time limit.
export async function refreshCodexModels(id: string): Promise<CodexModelsRefresh> {
  const refreshStep = (line: string | null): void => {
    codexRefreshStep = line ? { id, line } : null
    changed()
  }
  try {
    refreshStep('Reading this account’s models…')
    const inUse = codexCheck?.installed ?? null // the Codex last seen in use, before this refresh
    await readCodexUsage(id)
    const earlier = new Set(codexModelsFor(id).map((m) => m.id))
    refreshStep('Checking whether Codex on this computer is up to date…')
    await settleCodexPath()
    const check = await checkCodexUpToDate(true)
    // A newer Codex already downloaded (by an earlier refresh whose installer didn't finish switching over) is used from now on.
    const switched = codexUpdateOutcome(inUse, check.installed, { phase: 'ready' })
    const installed = switched.updatedTo ? inUse : check.installed
    let updatedTo: string | null = switched.updatedTo ?? null
    let updateError: string | undefined
    if (codexBehind(check.installed, check.latest)) {
      refreshStep(`Updating Codex from ${check.installed} to ${check.latest} with OpenAI’s installer. This can take a few minutes…`)
      const s = codexUpdater ? await codexUpdater((line) => refreshStep(`Updating Codex: ${line}`)) : { phase: 'failed', error: 'Evani.App can’t update Codex here.' }
      refreshStep('Checking the updated Codex…')
      await settleCodexPath()
      const now = await checkCodexUpToDate()
      const o = codexUpdateOutcome(check.installed, now.installed, s)
      if (o.updatedTo) updatedTo = o.updatedTo
      else updateError = o.updateError
      console.log(`[providers] Codex update: ${check.installed} -> ${now.installed ?? 'unknown'} (installer ${s.phase}${s.error ? `: ${s.error}` : ''}); using ${codexPath() ?? 'none'}`)
    }
    refreshStep('Reading this account’s models…')
    await readCodexUsage(id, true)
    const ready = codexReads.get(id)?.modelsStatus === 'ready'
    const fresh = ready && earlier.size ? codexModelsFor(id).filter((m) => !earlier.has(m.id)) : []
    return { ready, installed, latest: check.latest, updatedTo, ...(updateError ? { updateError } : {}), fresh }
  } finally {
    refreshStep(null)
  }
}

// Lazy storage permits registration through the existing account/chat import cycle.
var codexUsageListeners: ((id: string, usage: CodexUsage) => void)[]
export function onCodexUsage(listener: (id: string, usage: CodexUsage) => void): void {
  (codexUsageListeners ??= []).push(listener)
}

// An actual refusal invalidates credit authorization before any refresh completes.
export function noteCodexCapacityFailure(id: string): void {
  const previous = codexReads.get(id)?.usage
  codexReads.note(id, { ...(previous ?? { windows: [] }), at: Date.now(), stale: true,
    partial: false, blocked: 'Codex refused more work on this account. Check its usage again.', blockKind: 'hard' })
  changed()
  for (const listener of codexUsageListeners ?? []) listener(id, withCreditGuard(id, codexReads.get(id)!.usage)!)
}

// ---- What's offered ----

export function providerOptions(): ProviderOptions {
  const encryption = safeStorage.isEncryptionAvailable()
  const noKeys = encryption ? undefined : 'This computer can’t encrypt saved keys, so Evani.App won’t save one.'
  const offline = headless && !testMode ? 'Adding accounts is off in this test copy of Evani.App.' : undefined
  const apiKey = { available: !noKeys && !offline, ...(noKeys || offline ? { reason: noKeys || offline } : {}) }
  const exe = codexPath()
  const chatgpt = exe
    ? headless
      ? { available: false, reason: 'Signing in is off in this test copy of Evani.App.' }
      : { available: true }
    : { available: false, reason: 'Needs OpenAI’s Codex on this computer. Install it, then come back; or use an API key.' }
  return {
    encryption,
    openai: { apiKey, subscription: chatgpt },
    claude: { apiKey }
  }
}

// ---- The list ----

export function listProviderAccounts(): ProviderAccountInfo[] {
  const s = theStore()
  return s.list().map((a) => {
    const login = logins.get(a.id)?.state.phase
    const busy = checking.has(a.id)
    return {
      ...a,
      status: login === 'starting' || login === 'waiting' ? 'signing-in' : busy ? 'checking' : (a.state ?? 'unknown'),
      ...(a.method === 'subscription' ? { folder: s.codexHome(a.id) } : {}),
      ...(a.method === 'subscription' ? { modelsStatus: codexReads.get(a.id)?.modelsStatus ?? 'unknown' } : {}),
      ...(a.method === 'subscription' && codexRefreshStep?.id === a.id
        ? { codexOutdated: codexRefreshStep.line }
        : a.method === 'subscription' && codexOutdatedLine(codexCheck?.installed, codexCheck?.latest) ? { codexOutdated: codexOutdatedLine(codexCheck?.installed, codexCheck?.latest)! } : {}),
      ...(a.method === 'subscription' && codexReads.get(a.id) ? { usage: withCreditGuard(a.id, codexReads.get(a.id)!.usage), models: codexReads.get(a.id)!.models } : {})
    }
  })
}

// The guard's stop, a hold or a review starting on credits changes what the cards show and what may start.
onCreditGuardChange(() => changed())

function changed(): void {
  const list = listProviderAccounts()
  send('providers:changed', list)
  // Told once each time an OpenAI account's known status says its sign-in or key is gone (signInNotice.ts).
  noteSignInProblems('openai', list.flatMap((a) => {
    const kind = openAiSignInKind(a)
    return kind ? [{ id: a.id, label: a.label, kind }] : []
  }))
}

// ---- API keys ----

function keyBase(provider: AccountProvider): string | undefined {
  if (headless && !testMode) throw new Error('Adding accounts is off in this test copy of Evani.App.')
  return testBase(provider)
}

export async function addProviderKey(provider: OtherProvider, label: string | undefined, rawKey: string): Promise<ProviderAccountInfo[]> {
  if (!isOtherProvider(provider)) throw new Error('Unknown provider.')
  const key = cleanKey(rawKey)
  const problem = keyProblem(provider, key)
  if (problem) throw new Error(problem)
  if (!safeStorage.isEncryptionAvailable()) throw new Error('This computer can’t encrypt saved keys, so Evani.App won’t save one.')
  const s = theStore()
  if (s.list().some((a) => a.provider === provider && a.method === 'api-key' && s.key(a.id) === key))
    throw new Error(`That key is already added (${s.list().find((a) => a.provider === provider && s.key(a.id) === key)!.label}).`)
  const check = await checkKey(provider, key, { fetch, base: keyBase(provider) })
  if (check.state !== 'connected') throw new Error(check.message)
  s.add({ provider, label, method: 'api-key', key, state: 'connected' })
  refreshMasks()
  changed()
  return listProviderAccounts()
}

export async function replaceProviderKey(id: string, rawKey: string): Promise<ProviderAccountInfo[]> {
  const s = theStore()
  const a = s.get(id)
  if (!a) throw new Error('That account isn’t set up in Evani.App.')
  const key = cleanKey(rawKey)
  const problem = keyProblem(a.provider, key)
  if (problem) throw new Error(problem)
  const check = await checkKey(a.provider, key, { fetch, base: keyBase(a.provider) })
  if (check.state !== 'connected') throw new Error(check.message)
  s.setKey(id, key)
  s.update(id, { state: 'connected', checkedAt: Date.now(), error: undefined })
  refreshMasks()
  changed()
  return listProviderAccounts()
}

const checking = new Set<string>()

// Check an account again: its key with the provider, or its ChatGPT sign-in with Codex.
export async function recheckProviderAccount(id: string): Promise<ProviderAccountInfo[]> {
  const s = theStore()
  const a = s.get(id)
  if (!a) throw new Error('That account isn’t set up in Evani.App.')
  if (checking.has(id)) return listProviderAccounts()
  checking.add(id)
  changed()
  try {
    if (a.method === 'subscription') {
      const st = await codexStatus(id)
      s.update(id, {
        state: st.signedIn ? 'connected' : 'signed-out',
        checkedAt: Date.now(),
        error: st.signedIn ? undefined : (st.error ?? 'Not signed in.'),
        plan: st.signedIn && st.method === 'chatgpt' ? 'ChatGPT' : undefined
      })
      // Its usage limits and models, read afresh (no quota used).
      if (st.signedIn) await readCodexUsage(id, true)
      else codexReads.delete(id)
    } else {
      const key = s.key(id)
      if (!key) s.update(id, { state: 'bad-key', checkedAt: Date.now(), error: 'No saved key on this computer. Replace the key.' })
      else {
        const check = await checkKey(a.provider, key, { fetch, base: keyBase(a.provider) })
        s.update(id, { state: check.state, checkedAt: Date.now(), error: check.state === 'connected' ? undefined : check.message })
      }
    }
  } finally {
    checking.delete(id)
    changed()
  }
  return listProviderAccounts()
}

export function renameProviderAccount(id: string, label: string): ProviderAccountInfo[] {
  theStore().update(id, { label })
  changed()
  return listProviderAccounts()
}

// Forget the account and its saved key. A ChatGPT sign-in's folder stays on disk.
export function removeProviderAccount(id: string): ProviderAccountInfo[] {
  cancelProviderLogin(id, false)
  codexReads.delete(id)
  theStore().remove(id)
  refreshMasks()
  changed()
  return listProviderAccounts()
}

// ---- Sign in with ChatGPT (codex login, in this account's own folder) ----

interface LoginRun {
  state: ProviderLogin
  cancel: () => void
  fresh: boolean // added by this sign-in: forgotten again if it doesn't finish
  /** Its device page, open in the account's own window (accountSignInRoute.ts). */
  page?: SignInPageHandle
}

const logins = new Map<string, LoginRun>()

// The window gets the sign-in's words only: its page's address and its one-time code stay in the main process (the
// account's own window opens the page and shows the code; review S2).
function loginState(state: CodexLoginState): void {
  const { url: _url, code: _code, ...shown } = state
  send('providers:login', shown)
  changed()
}

function killTree(child: ChildProcess): void {
  if (child.exitCode !== null || !child.pid) return
  if (process.platform === 'win32') void killTreeAsync(child.pid)
  else child.kill()
}

export function signInChatGPT(label?: string, existingId?: string): ProviderLogin {
  if (existingId && logins.has(existingId)) return logins.get(existingId)!.state
  const option = providerOptions().openai.subscription
  if (!option.available) throw new Error(option.reason ?? 'Signing in with ChatGPT isn’t available.')
  const exe = codexPath()!
  const s = theStore()
  let id = existingId
  let fresh = false
  if (id) {
    const a = s.get(id)
    if (!a || a.method !== 'subscription') throw new Error('That account doesn’t sign in with ChatGPT.')
  } else {
    id = s.add({ provider: 'openai', label, method: 'subscription', state: 'signed-out' }).id
    fresh = true
  }
  cancelProviderLogin(id, false)
  const home = s.codexHome(id)
  fs.mkdirSync(home, { recursive: true })
  // Its login goes in a file in its own folder, not the Windows keyring every Codex folder shares.
  const config = path.join(home, 'config.toml')
  if (!fs.existsSync(config)) fs.writeFileSync(config, CODEX_CONFIG)
  // Owned like a session (procOwner.ts): it shows in the processes list, Stop
  // and Stop all end it, and it can't outlive Evani.App. The same program,
  // arguments and environment either way; no shell.
  const accountId = id
  const run: LoginRun = {
    state: { accountId, phase: 'starting', message: 'Starting sign-in…' },
    cancel: () => {},
    fresh
  }
  logins.set(accountId, run)
  const flow = createCodexLogin({
    accountId,
    deviceOnly: true,
    // No code in these words: they go to the app's window; the code is shown only in the account's own window (review S2).
    deviceMessage: () => 'Sign in with the same ChatGPT account in its own window (it opened), then enter the one-time code shown at the top of that window. If device sign-in is turned off, turn it on in ChatGPT’s security settings (or ask your workspace administrator).',
    start: (mode) => ownedSpawn(exe,
      ['login', ...(mode === 'device' ? ['--device-auth'] : []), '-c', 'cli_auth_credentials_store="file"'],
      { env: { ...process.env, CODEX_HOME: home }, cwd: home, ...loginSpawnFlags(process.platform, exe), stdio: ['ignore', 'pipe', 'pipe'] },
      { name: 'Codex sign-in', provider: 'codex', account: s.get(accountId)?.label || 'New ChatGPT account', project: '', projectId: '', kind: 'login' }),
    stop: killTree,
    // Probe the very program being used, in the same isolated account folder.
    // A CLI update or old installation must not receive an invented flag.
    deviceSupported: (signal) => new Promise((resolve) => {
      const args = ['login', '--help']
      const how = appOwnedCommand(exe, args, { belowNormal: true }) ?? { file: exe, args }
      execFile(how.file, how.args, { env: { ...process.env, CODEX_HOME: home }, timeout: 5_000, windowsHide: true, maxBuffer: 64 * 1024, signal },
        (error, stdout) => resolve(!error && supportsDeviceLogin(String(stdout))))
    }),
    signedIn: async (signal) => {
      const st = await codexStatus(accountId, signal)
      return st.signedIn && st.method === 'chatgpt'
    },
    emit: (state) => {
      if (logins.get(accountId) !== run) return
      // The device page opens in this account's own window, nowhere else; no window, no sign-in.
      if (state.phase === 'waiting' && state.url && !run.page) {
        const code = state.code ?? ''
        try {
          run.page = openSignInPage({
            provider: 'openai',
            accountId,
            url: state.url,
            note: codexSignInNote(s.get(accountId)?.label || 'this account', code),
            onClosed: () => {
              if (logins.get(accountId) === run) cancelProviderLogin(accountId)
            }
          })
        } catch (e) {
          flow.fail(e instanceof Error ? e.message : 'Couldn’t open this account’s own sign-in window.')
          return
        }
      }
      const { url: _url, code: _code, ...kept } = state
      run.state = kept
      loginState(run.state)
    },
    finish: (state) => {
      if (logins.get(accountId) !== run) return
      logins.delete(accountId)
      const ok = state.phase === 'done'
      if (!ok && run.fresh && s.get(accountId)) s.remove(accountId)
      else if (s.get(accountId)) s.update(accountId, { checkedAt: Date.now(), error: ok ? undefined : state.message, ...(ok ? { state: 'connected', plan: 'ChatGPT' } : {}) })
      if (ok) void readCodexUsage(accountId, true)
      run.page?.end(ok, ok ? undefined : `${state.message ?? 'Sign-in didn’t finish.'} ${s.get(accountId)?.label || 'This account'} isn’t signed in for Evani.App.`)
      run.state = state
      loginState(state)
    }
  })
  run.cancel = flow.cancel
  const { url: _startUrl, code: _startCode, ...first } = flow.state() // returned to the app's window: never the code
  run.state = first
  loginState(run.state)
  return run.state
}

export function cancelProviderLogin(id: string, notify = true): void {
  const run = logins.get(id)
  if (!run) return
  // Drop the entry first for silent removal/shutdown; finish owns normal cleanup.
  if (!notify) logins.delete(id)
  run.cancel()
  run.page?.end(false, 'Sign-in cancelled: this account isn’t signed in for Evani.App.')
  if (!notify && run.fresh && theStore().get(id)) theStore().remove(id)
}

export function stopProviderLogins(): void {
  for (const id of [...logins.keys()]) cancelProviderLogin(id, false)
}

// ---- Claude API-key accounts (main/accounts.ts keeps the account; its key is kept here) ----
//
// The key is checked with Anthropic (one free read of the Console's model list), then saved encrypted in the
// same file as the OpenAI keys and masked wherever Evani.App shows text. Only main/accounts.ts calls these;
// nothing returns the key to the window or an agent: it goes only into that account's sessions' environment.

// Tidy and check a pasted Claude key. Throws a plain error; returns the clean key and Anthropic's answer.
export async function checkClaudeKey(rawKey: string): Promise<{ key: string; state: 'connected' | 'bad-key' | 'unreachable'; message: string }> {
  const key = cleanKey(rawKey)
  const problem = keyProblem('claude', key)
  if (problem) throw new Error(problem)
  const check = await checkKey('claude', key, { fetch, base: keyBase('claude') })
  return { key, state: check.state, message: check.message }
}

// The account already using this key, if any (the same key twice adds nothing).
export function claudeKeyTwin(key: string, ids: readonly string[]): string | undefined {
  const s = theStore()
  return ids.find((id) => s.claudeKey(id) === key)
}

export function saveClaudeKey(accountId: string, key: string): void {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('This computer can’t encrypt saved keys, so Evani.App won’t save one.')
  theStore().setClaudeKey(accountId, key)
  refreshMasks()
}

// Main process only: the key a Claude key account's sessions get as ANTHROPIC_API_KEY (accountDirs.ts).
export function claudeKeyOf(accountId: string): string | undefined {
  try {
    return theStore().claudeKey(accountId)
  } catch {
    return undefined
  }
}

// Recheck a saved Claude key with Anthropic (Check again).
export async function recheckClaudeKey(accountId: string): Promise<{ state: 'connected' | 'bad-key' | 'unreachable'; message: string }> {
  const key = claudeKeyOf(accountId)
  if (!key) return { state: 'bad-key', message: 'No saved key on this computer. Replace the key.' }
  const check = await checkKey('claude', key, { fetch, base: keyBase('claude') })
  return { state: check.state, message: check.message }
}

export function forgetClaudeKey(accountId: string): void {
  theStore().removeClaudeKey(accountId)
  refreshMasks()
}

// ---- For delegation (main process only) ----

// A usable credential for one OpenAI account: its key (and the
// variables a tool reads it from), or its Codex folder. Never send this to the
// window or put it in an agent's tool result: hand `env` to the process.
export function getProviderCredential(accountId: string): ProviderCredential {
  return credentialFor({ store: theStore(), codexPath, base: testBase }, accountId)
}

// The accounts a delegation feature can offer, without secrets.
export function listDelegationAccounts(): ReturnType<typeof delegationAccounts> {
  return delegationAccounts(theStore())
}

// ---- Requests from the window ----

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerProviderHandlers(handle: Handle): void {
  // Loading the account picker also restores its in-memory model catalogues.
  // This covers launch and restored chats that do not start a new session.
  handle('providers:list', () => refreshCodexUsage())
  handle('providers:options', () => providerOptions())
  handle('providers:addKey', (provider: OtherProvider, label: string | undefined, key: string) => addProviderKey(provider, label, String(key ?? '')))
  handle('providers:replaceKey', (id: string, key: string) => replaceProviderKey(id, String(key ?? '')))
  handle('providers:check', (id: string) => recheckProviderAccount(id))
  handle('providers:usage', () => refreshCodexUsage())
  handle('providers:signIn', (label?: string, id?: string) => signInChatGPT(label, id))
  handle('providers:cancelSignIn', (id: string) => cancelProviderLogin(id))
  handle('providers:rename', (id: string, label: string) => renameProviderAccount(id, label))
  handle('providers:remove', (id: string) => removeProviderAccount(id))
  // Load the store once Electron is ready (safeStorage), so its keys are masked from the start.
  app
    .whenReady()
    .then(() => theStore())
    .catch(() => {})
}

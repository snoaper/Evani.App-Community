// Settings > Evani library, Electron side (the work is in evaniPlatformCore.ts):
//
//   - The device key and the session are kept only in
//     userData/evani-platform/session.bin, encrypted with Electron safeStorage
//     (Windows DPAPI). Without encryption nothing is kept and sign-in says so.
//     Agents can't reach that folder (dataGuardCore.ts PRIVATE_ITEMS), and the
//     tokens are masked wherever Evani.App shows text (secretRedact.ts).
//   - The window gets plain answers only (evaniIpcHandlers), and only its own
//     window may ask.
//   - Claude's library tools (evani_*, evaniToolsCore.ts) use the same client, in
//     process only; their publish card (source 'evani') uploads only on the user's click.
//   - The server address: EVANI_PLATFORM_URL, else the one saved in Settings,
//     else the configured site's server (shared/evaniSite.ts: the local test
//     site for now, the test deployment once it's filled in).
//   - Headless test copies (VIBEDECK_HEADLESS=1) open no web pages. With
//     EVANI_PLATFORM_TEST_HANDLE set they sign in with the server's test
//     sign-in instead (a stand-in browser).
//   - There is no upload form: uploads go only through Claude's evani_publish
//     tools and the card the user clicks (evaniToolsCore.ts).

import { app, BrowserWindow, ipcMain, powerMonitor, safeStorage, shell } from 'electron'
import { onServiceQuit } from './serviceShutdown'
import { noteCloudRead } from './cloudCredits'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createRenewLock } from './renewLockCore'
import { EvaniPlatformClient, evaniIpcHandlers, makeTestBrowser, normalizeServerUrl, PlatformError, type FetchLike, type SavedState } from './evaniPlatformCore'
import { fromOwnWindow, headless, NOT_OWN_WINDOW, registeredChannels } from './health'
import { patternsFor, setRedactionSecrets } from './secretRedact'
import { findProject, getState } from './store'
import { createAccountLinkDesk } from './evaniAccountLinkCore'
import { setAccountLinkHandler } from './evaniLink'
import { developerSignal } from './entitlementCore'
import { selfBuilt } from './shellSelfBuild'
import { serverFieldShown } from '../shared/evaniAccount'
import { createEvaniToolDesk, EVANI_APP_AGENT, EVANI_TOOL_FULL_NAMES, type EvaniToolDesk } from './evaniToolsCore'
import { recordGamePublished, setGameDesk } from './evaniDevPublish'
import { pressedDesk } from './evaniDevPublishCore'
import { noteOwnerClick, ownerGrantSpent, withdrawOwnerGrant } from './ownerGrants'
import { createPreviewServers } from './evaniPreviewCore'
import { setEvaniToolHandlers } from './evaniTool'
import { EVANI_SITE_TARGETS, resolveSiteAddresses, type SiteAddresses, type SiteConfigFile } from '../shared/evaniSite'
import { EVANI_CHANGED, EVANI_CHANNELS } from '../shared/evaniPlatform'
import { accountGateOn } from '../shared/accountGate'
import { askRequests, onAskList, onAttentionAnswer, raiseAttention, settleAttention } from './askUserControl'
import { onHookEvent } from './activity'
import { queue } from './queueControl'
import * as chat from './chat'
import { accountPremiumChanged, refreshPremium, setAccountPremium } from './entitlement'
import { checkInBody, installId, startCheckIn, startHeartbeat } from './appHeartbeatCore'
import { startTabUsage } from './tabUsageCore'
import { appHeartbeatOn } from '../shared/appHeartbeat'
import { ceoHoldsPublishIn, publishFreeFor, publishSwitchFree } from './publishSwitch'
import { takeOwnerAllowedStep } from './ownerStepAllows'
import { recordCommonsUse } from './commonsRegister'

export const DEFAULT_EVANI_SERVER = EVANI_SITE_TARGETS.live.api

const dir = () => path.join(app.getPath('userData'), 'evani-platform')
const SESSION = () => path.join(dir(), 'session.bin')
const CONFIG = () => path.join(dir(), 'config.json')

const NO_ENCRYPTION = 'This computer can’t encrypt the sign-in, so Evani.App won’t keep it. Sign in to Windows normally and try again.'

function readConfig(): { serverUrl?: string } & SiteConfigFile {
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG(), 'utf8'))
    return c && typeof c === 'object' ? c : {}
  } catch {
    return {}
  }
}

// The Website tab's site and its server (env, then config.json, then shared/evaniSite.ts's defaults).
export function siteAddresses(): SiteAddresses {
  return resolveSiteAddresses(process.env, readConfig())
}

// The library server's origin (Evani Remote: its preview pictures may show on the phone).
export function evaniServerOrigin(): string | null {
  try {
    return new URL(serverUrl()).origin
  } catch {
    return null
  }
}

function serverUrl(): string {
  return normalizeServerUrl(process.env.EVANI_PLATFORM_URL) ?? normalizeServerUrl(readConfig().serverUrl) ?? normalizeServerUrl(siteAddresses().api) ?? DEFAULT_EVANI_SERVER
}

function setServerUrl(url: string | null): void {
  fs.mkdirSync(dir(), { recursive: true })
  const c = readConfig()
  if (url) c.serverUrl = url
  else delete c.serverUrl
  fs.writeFileSync(CONFIG(), JSON.stringify(c, null, 2))
}

const storage = {
  async load(): Promise<SavedState | null> {
    if (!fs.existsSync(SESSION()) || !safeStorage.isEncryptionAvailable()) return null
    return JSON.parse(safeStorage.decryptString(fs.readFileSync(SESSION())))
  },
  async save(state: SavedState): Promise<void> {
    if (!safeStorage.isEncryptionAvailable()) throw new PlatformError(NO_ENCRYPTION)
    fs.mkdirSync(dir(), { recursive: true })
    const tmp = `${SESSION()}.tmp`
    fs.writeFileSync(tmp, safeStorage.encryptString(JSON.stringify(state)))
    fs.renameSync(tmp, SESSION())
  },
  async clear(): Promise<void> {
    fs.rmSync(SESSION(), { force: true })
  }
}

// One renewal of the sign-in at a time across every copy of Evani.App on this data folder: a lock
// file next to session.bin (renewLockCore.ts). It never blocks the app: a broken or stale lock is
// handled within seconds, and a lock another running copy holds for too long makes this renewal
// back off and try again later, keeping the sign-in.
const renewLock = createRenewLock({
  dir,
  busy: () => new PlatformError('Another copy of Evani.App is renewing the Evani sign-in. Try again in a moment.', 'renew-busy'),
  log: (line) => console.log(`[evani] ${line}`)
})

// Node's own fetch: it sends no browser headers (Origin, cookies), which the server refuses.
const netFetch: FetchLike = (url, init) => globalThis.fetch(url, init as RequestInit)

function openBrowser(): (url: string) => Promise<void> {
  const handle = process.env.EVANI_PLATFORM_TEST_HANDLE
  if (headless && handle) return makeTestBrowser(netFetch, handle)
  return async (url) => {
    if (headless) throw new PlatformError('A test copy of Evani.App doesn’t open web pages.')
    if (!/^https?:\/\//i.test(url)) throw new PlatformError('That sign-in page can’t be opened.')
    await shell.openExternal(url)
  }
}

// ---- The account gate (AccountGate.tsx): Evani.App needs an Evani account ----
// Always on in a normal start; off only in a headless test copy (health.ts) unless
// EVANI_ACCOUNT_GATE=on (scripts/evani-signin-check.mjs). See shared/accountGate.ts.
export const accountGateRequired = false // Local use is independent. Cloud and Plus still require an account.

// Tells every window the sign-in changed; each asks for the gate again.
function tellWindows(): void {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(EVANI_CHANGED)
}

// Others that follow the sign-in (the Evani.app tab, evaniSite.ts: sign its page in or out).
const signedInListeners = new Set<(signedIn: boolean) => void>()
export function onEvaniSignedInChange(fn: (signedIn: boolean) => void): () => void {
  signedInListeners.add(fn)
  return () => signedInListeners.delete(fn)
}

let client: EvaniPlatformClient | null = null
export function getClient(): EvaniPlatformClient {
  if (!client) {
    client = new EvaniPlatformClient({
      fetch: netFetch,
      storage,
      serverUrl,
      openBrowser: openBrowser(),
      deviceName: `Evani.App on ${os.hostname()}`.slice(0, 60),
      client: 'evani-app',
      renewLock,
      log: (line) => console.log(`[evani] ${line}`),
      onSecrets: (secrets) => setRedactionSecrets(secrets.flatMap(patternsFor), 'evani-platform'),
      onCloudRead: noteCloudRead,
      onSignedInChange: (signedIn) => {
        console.log(`[evani] ${signedIn ? 'signed in' : 'signed out'} (account gate ${accountGateRequired ? 'on' : 'off'})`)
        tellWindows()
        for (const fn of signedInListeners) {
          try {
            fn(signedIn)
          } catch (e) {
            console.log(`[evani] sign-in listener failed: ${e instanceof Error ? e.message : 'unknown'}`)
          }
        }
      }
    })
  }
  return client
}

export async function openCloudCheckout(quoteId: string, requestId: string): Promise<{ opened: true; orderId: string; url: string }> {
  const checkout = await getClient().cloudCheckout(quoteId, requestId)
  await openExternal(checkout.url)
  return { opened: true, orderId: checkout.orderId, url: checkout.url }
}

// While Evani.App runs, now and then ask the server whether this computer is still
// connected (the account page's Disconnect, a revoked or expired sign-in). Offline or
// a server problem changes nothing: the saved sign-in stays and so does the app.
const SESSION_CHECK_FIRST_MS = 20_000
const SESSION_CHECK_EVERY_MS = 15 * 60_000
const PREMIUM_CHECK_EVERY_MS = 6 * 60 * 60_000
// Coming back to Evani.App (a window gets focus) checks too, at most once a minute: signing
// out on evani.app in the browser signs Evani.App out by the time you're back here.
const SESSION_CHECK_FOCUS_GAP_MS = 60_000
function watchSession(): void {
  const check = () => void getClient().checkSession().catch(() => 'unknown')
  let lastFocusCheck = Date.now()
  const onFocus = () => {
    const now = Date.now()
    if (now - lastFocusCheck < SESSION_CHECK_FOCUS_GAP_MS) return
    lastFocusCheck = now
    check()
  }
  // Electron says so app-wide; the Rust shell's windows say so on the window only.
  app.on('browser-window-focus', onFocus)
  const hooked = new WeakSet<BrowserWindow>()
  const hookWindows = () => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (w.isDestroyed() || hooked.has(w)) continue
      hooked.add(w)
      w.on('focus', onFocus)
    }
  }
  hookWindows()
  const round = () => {
    hookWindows()
    check()
  }
  setTimeout(round, Number(process.env.EVANI_SESSION_CHECK_FIRST_MS) || SESSION_CHECK_FIRST_MS).unref?.()
  setInterval(round, Number(process.env.EVANI_SESSION_CHECK_EVERY_MS) || SESSION_CHECK_EVERY_MS).unref?.()
  // Back from sleep: check soon, rather than wait for the next round.
  powerMonitor.on('resume', () => setTimeout(check, 10_000).unref?.())
}

// "Count this copy as in use" (appHeartbeatCore.ts, Settings > App > Privacy): every 5 minutes
// while signed in and switched on, only this copy's random install id; and the install check-in
// below. Test copies never send either.
// This copy's random install id (kept in install-id.json): the heartbeat, the install check-in and
// the tab usage counter all use this one id.
let cachedInstallId: string | null = null
// (Also the holder of an Evani.commons block claim: src/main/commonsFlow.ts.)
export const thisInstallId = (): string => ownId()
function ownId(): string {
  const file = path.join(dir(), 'install-id.json')
  return (cachedInstallId ??= installId({
    read: () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null),
    write: (text) => {
      fs.mkdirSync(dir(), { recursive: true })
      fs.writeFileSync(file, text, 'utf8')
    }
  }))
}

// Tab usage (tabUsageCore.ts, shared/tabUsage.ts): the window reports small counts over
// 'tabUsage:report'; they are added up here and sent to the Evani Centre every 15 minutes and at
// quit. Always on (no setting). Test copies never count or send.
function watchTabUsage(): void {
  if (headless) return
  const file = path.join(dir(), 'tab-usage-pending.json')
  const usage = startTabUsage({
    send: (batch) => getClient().sendTabUsage(batch),
    id: ownId,
    files: {
      read: () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null),
      write: (text) => {
        fs.mkdirSync(dir(), { recursive: true })
        fs.writeFileSync(file, text, 'utf8')
      },
      remove: () => fs.rmSync(file, { force: true })
    }
  })
  ipcMain.on('tabUsage:report', (event, rows: unknown) => {
    if (!fromOwnWindow(event.sender)) return
    usage.add(rows)
  })
  app.on('before-quit', () => void usage.quit())
}

function watchHeartbeat(): void {
  if (headless) return
  const hb = startHeartbeat({
    send: (installId) => getClient().heartbeat(installId),
    signedIn: () => !!getClient().signedInUserId(),
    enabled: () => appHeartbeatOn(getState().settings),
    id: ownId
  })
  onEvaniSignedInChange((signedIn) => hb.onSignedInChange(signedIn))
  watchCheckIn(ownId)
}

// The install check-in for Evani Centre's installs roster (appHeartbeatCore.ts startCheckIn, the
// same switch): once soon after opening or signing in, then about every 6 hours. After each one it
// keeps where the Windows uninstaller's "uninstalled" note goes (install-note.json beside the
// install id, rust-shell/scripts/uninstall-note.mjs): the server it checked in with, nothing else.
const NOTE_FILE = () => path.join(dir(), 'install-note.json')
function keepNoteAddress(): void {
  const base = getClient().serverUrl()
  if (!base) return
  const text = JSON.stringify({ url: `${base}/v1/install/uninstalled` })
  try {
    if (fs.existsSync(NOTE_FILE()) && fs.readFileSync(NOTE_FILE(), 'utf8') === text) return
    fs.mkdirSync(dir(), { recursive: true })
    fs.writeFileSync(NOTE_FILE(), text, 'utf8')
  } catch {}
}
function watchCheckIn(id: () => string): void {
  const ci = startCheckIn({
    send: async (installId) => {
      const body = checkInBody(installId, process.platform, process.arch, app.getVersion())
      if (!body) throw new Error('skip')
      await getClient().installCheckIn(body)
    },
    checkedIn: keepNoteAddress,
    signedIn: () => !!getClient().signedInUserId(),
    enabled: () => appHeartbeatOn(getState().settings),
    id
  })
  onEvaniSignedInChange((signedIn) => ci.onSignedInChange(signedIn))
}

// "Open evani.app signed in": only the user's normal browser, only a web address, never
// from a hidden test copy. The one-time link is opened at once and not kept or logged.
async function openExternal(url: string): Promise<void> {
  if (headless) throw new PlatformError('A test copy of Evani.App doesn’t open web pages.')
  let u: URL
  try {
    u = new URL(url)
  } catch {
    throw new PlatformError('That page can’t be opened.')
  }
  const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]'
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && loopback))) throw new PlatformError('That page can’t be opened.')
  await shell.openExternal(u.toString())
}

// The server address is a developer field (shared/evaniAccount.ts): a source copy, or the
// PC that builds Evani.App (entitlementCore.ts, read only).
function devFields(): boolean {
  try {
    return serverFieldShown({
      packaged: app.isPackaged,
      ownerPC: developerSignal({ selfBuilt: selfBuilt(), projectFolders: getState().projects.map((p) => p.path), exists: (f) => fs.existsSync(f) })
    })
  } catch {
    return !app.isPackaged
  }
}

// Evani Remote (remote.ts): the phone's two library reads get the same answers the window does.
let readHandlers: ReturnType<typeof evaniIpcHandlers> | null = null
export function evaniRemoteRead(which: 'status' | 'library', ...args: unknown[]): Promise<unknown> {
  const fn = readHandlers?.[which === 'status' ? 'evaniPlatform:status' : 'evaniPlatform:library']
  return fn ? Promise.resolve(fn(...args)) : Promise.resolve({ ok: false, error: 'The Evani library isn’t ready yet.' })
}

// First-time setup (firstRun.ts): the same sign-in state and sign-in as the window's.
export function evaniCall(which: 'gate' | 'signIn' | 'cancelSignIn', ...args: unknown[]): Promise<unknown> {
  const fn = readHandlers?.[EVANI_CHANNELS[which]]
  return fn ? Promise.resolve(fn(...args)) : Promise.resolve({ ok: false, error: 'The Evani sign-in isn’t ready yet.' })
}

export function registerEvaniPlatform(): void {
  // The website's "Open in Evani.App" (evani://account/signin, evaniLink.ts): a card asks first.
  const accountLink = createAccountLinkDesk({ client: () => getClient(), now: () => Date.now(), newId: randomUUID, changed: tellWindows })
  setAccountLinkHandler((l) => void accountLink.offer(l).catch(() => null))
  const handlers = (readHandlers = evaniIpcHandlers({
    get client() {
      return getClient()
    },
    encryption: () => safeStorage.isEncryptionAvailable(),
    projectFolder: (projectId) => findProject(projectId).path,
    setServerUrl,
    gateRequired: () => accountGateRequired,
    devFields,
    openExternal,
    accountLink
  }))
  for (const [channel, fn] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event, ...args) => {
      if (!fromOwnWindow(event.sender)) throw new Error(NOT_OWN_WINDOW)
      return fn(...args)
    })
    registeredChannels.add(channel) // checked by the updater's smoke test
  }
  // Premium on the Evani account (entitlement.ts): checked against the account signed in here,
  // asked of evani.app once the saved sign-in is read, on every sign-in change and every few hours.
  setAccountPremium({
    userId: () => getClient().signedInUserId(),
    check: () => getClient().premium(),
    checkout: (plan) => getClient().premiumCheckout(plan),
    startTrial: () => getClient().premiumTrial(),
    portal: () => getClient().premiumPortal()
  })
  onEvaniSignedInChange(() => void accountPremiumChanged().catch(() => null))
  // Mask a saved sign-in's tokens from the start (safeStorage needs the app to be ready).
  void app.whenReady().then(() => {
    void getClient()
      .load()
      .catch(() => null)
      .then(() => accountPremiumChanged())
      .catch(() => null)
    watchSession()
    setInterval(() => void refreshPremium().catch(() => null), PREMIUM_CHECK_EVERY_MS).unref?.()
    // Community builds skip install and tab usage reporting.
  })
  registerEvaniTools()
}

// ---- Claude's library tools (evaniToolsCore.ts), for the signed-in account ----

// Who called a publish tool (the orchestrator or a worker), from the PreToolUse hook (like mail.ts).
const callers = new Map<string, string>()
onHookEvent((_project, event, _activity, input) => {
  if (event !== 'PreToolUse' || !EVANI_TOOL_FULL_NAMES.includes(String(input?.tool_name)) || !input?.tool_use_id) return
  callers.set(String(input.tool_use_id), String(input.agent_id || 'orchestrator'))
  while (callers.size > 50) callers.delete(callers.keys().next().value!)
})
const caller = (toolUseId: string | undefined): string => (toolUseId && callers.get(toolUseId)) || 'orchestrator'

// Headless test copies signed in with the test sign-in (scripts/evani-tools-ui-check.mjs):
// the outcome of a card is kept here instead of being sent to a Claude session.
const toolTest = headless && !!process.env.EVANI_PLATFORM_TEST_HANDLE
const told: { projectId: string; agentId: string; text: string }[] = []

async function tell(projectId: string, agentId: string, text: string): Promise<void> {
  if (agentId === EVANI_APP_AGENT) return // the Evani.dev tab's own card: no Claude session asked
  if (toolTest) {
    told.push({ projectId, agentId, text })
    return
  }
  if (agentId === 'orchestrator') {
    if (!chat.chatStatus(projectId).open) await chat.openChat(findProject(projectId))
    queue.send(projectId, text, [], 'steer')
  } else await queue.sendToThread(projectId, agentId, text, 'steer')
}

function registerEvaniTools(): void {
  // The publish card's Preview (evaniPreviewCore.ts): a web demo is served on this computer only, one
  // server per waiting card; it stops when the card is answered or replaced, and when Evani.App closes.
  const preview = createPreviewServers()
  onAskList((list) => {
    void preview.prune(new Set(list.filter((r) => r.state === 'pending' && r.source === 'evani' && r.key).map((r) => r.key!)))
  })
  onServiceQuit('library previews', () => preview.stopAll())
  const desk: EvaniToolDesk = createEvaniToolDesk({
    preview,
    client: getClient,
    projectDir: (projectId) => findProject(projectId).path,
    raise: (input) => raiseAttention(input),
    settle: (match, why) => void settleAttention(match, why),
    tell,
    newId: () => randomUUID(),
    log: (line) => console.log(line),
    // ASK-25: on Bypass with the owner's "ask before publishing something live" off, it uploads with no card.
    bypassSkips: (projectId, agentId) => publishFreeFor(projectId, agentId),
    // CEO mode: his holds win over the switch (publishSwitch.ts); his own Allow on the step's card is his click once.
    ceoHeld: (projectId) => ceoHoldsPublishIn(projectId),
    ownerAllowedStep: (projectId, agentId) => publishSwitchFree(projectId, agentId) && takeOwnerAllowedStep(projectId, agentId, 'evani'),
    // An Evani.Dev game (publish/<game> in the engine project) notes the library's version number.
    onPublished: (rec) => recordGamePublished(findProject(rec.projectId).path, rec.folder, rec.version),
    // The project's Evani.commons register (TOOL-43): what evani_download and evani_fork installed.
    recordUse: (projectId, entry) => recordCommonsUse(projectId, entry),
    // What was published from each project, so the same files are never uploaded twice (across restarts too).
    ledger: {
      load: () => {
        try {
          const v = JSON.parse(fs.readFileSync(path.join(dir(), 'published.json'), 'utf8'))
          return Array.isArray(v) ? v : []
        } catch {
          return []
        }
      },
      save: (all) => {
        fs.mkdirSync(dir(), { recursive: true })
        fs.writeFileSync(path.join(dir(), 'published.json'), JSON.stringify(all))
      }
    }
  })
  // The Evani.dev tab's Publish button raises its card here; the owner's press is that card's Publish (pressedDesk).
  setGameDesk(
    pressedDesk(desk, {
      note: (projectId, folder) => noteOwnerClick(projectId, EVANI_APP_AGENT, { action: 'publish', target: folder, words: 'Publish pressed in the Evani.dev tab' }),
      spent: ownerGrantSpent,
      withdraw: withdrawOwnerGrant
    })
  )
  setEvaniToolHandlers({
    status: () => desk.status(),
    search: (args) => desk.search(args),
    list: (args) => desk.list(args),
    mine: () => desk.mine(),
    download: (projectId, args) => desk.download(projectId, args),
    fork: (projectId, args) => desk.fork(projectId, args),
    check: (projectId, args) => desk.check(projectId, args),
    publish: (projectId, args, toolUseId) => desk.publish(projectId, caller(toolUseId), args),
    publishVersion: (projectId, args, toolUseId) => desk.publishVersion(projectId, caller(toolUseId), args)
  })
  // The card's Preview: the address of the local demo, or the picture and README. Looks only.
  ipcMain.handle('evani:preview', (event, askId: unknown) => {
    if (!fromOwnWindow(event.sender)) throw new Error(NOT_OWN_WINDOW)
    const r = askRequests().find((x) => x.id === askId && x.source === 'evani')
    return r ? desk.previewOf(r) : { kind: 'none' }
  })
  registeredChannels.add('evani:preview')
  // Publish / Not now on the card: only the user's own click uploads (evaniToolsCore.answer).
  onAttentionAnswer('evani', (r) => {
    const out = desk.answer(r)
    void out.work
    return out.delivery
  })
  if (toolTest) {
    ;(globalThis as any).__vibedeckEvaniToolTest = {
      check: (projectId: string, args: unknown) => desk.check(projectId, args),
      publish: (projectId: string, args: unknown) => desk.publish(projectId, 'orchestrator', args),
      publishVersion: (projectId: string, args: unknown) => desk.publishVersion(projectId, 'orchestrator', args),
      status: () => desk.status(),
      told: () => told.slice()
    }
  }
}

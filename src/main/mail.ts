// The Mail tab, Electron side (the work itself is in mailCore.ts and the
// mail*Core.ts files it uses):
//
//   - Each project has its own email accounts; another project never sees them
//     (every request names the project, and the store checks the account is
//     in it).
//   - Passwords and sign-in tokens are kept only in userData/mail-data/
//     secrets.bin, encrypted with Electron safeStorage (Windows DPAPI). Agents
//     can't read mail-data (dataGuardCore.ts PRIVATE_ITEMS), the secrets are
//     masked wherever Evani.App shows text (secretRedact.ts), and the window
//     never receives them. They aren't in the key vault on purpose: the vault
//     hands keys to agents as environment variables.
//   - Mail is only sent by your own click: in the Mail tab, or on the card the
//     orchestrator's mail_send raises (mailAssist.ts), unless you turned on "Let
//     the orchestrator send mail" in Settings (and even then a first-time
//     recipient asks you). Mail the tools read comes back marked untrusted.
//     "Attach to chat" puts a marked, untrusted copy of one email in the
//     orchestrator's message box.
//   - Agents can add an account or domain to their own project (mail_add_account,
//     mailAgentCore.ts): it waits as "needs sign-in" and a "needs you" card asks
//     you for the password or token, which comes here over mail:finishSetup and is
//     never sent back to the window, the chat or the agent.
//   - A Cloudflare key already saved on this computer (CLOUDFLARE_API_TOKEN, also in the
//     user-level Windows environment) is tried first for a domain, with read-only checks
//     (mailSavedKeyCore.ts); only if it can't manage the domain is a token asked for.
//   - Links in an email open in your browser only after you say yes: the
//     reading pane's frame is sandboxed, and its links point at LINK_BASE,
//     which never loads (caught here by will-frame-navigate).
//   - A headless test copy (VIBEDECK_HEADLESS=1 and VIBEDECK_MAIL_TEST=1) may
//     use the stand-in mail server on 127.0.0.1 without encryption
//     (scripts/fakeMail.mjs), never opens web pages, and writes what each
//     request answered to mail-ipc-test.log so the check can look for secrets.

import { app, dialog, ipcMain, safeStorage, shell, type WebContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { CONFIRM_SEND, cleanAccountInput, createMailGate, createMailService, createMailStore, MailProblem, type MailService, type MailStore } from './mailCore'
import { oauthEndpoints, signInWithBrowser, OAuthError, type OAuthProvider } from './mailOAuthCore'
import { markExpected } from '../shared/expectedState'
import { CLOUDFLARE_API, CloudflareError, checkSavedKey, cleanDomain, findZone, getRouting, saveRule, setCatchAll, setRuleEnabled, type CloudflareContext } from './mailCloudflareCore'
import { parseRegValue, savedKeyCandidates, looksLikeToken } from './mailSavedKeyCore'
import { createInboxReader, deployInboxWorker, INBOX_WORKER_VERSION, workerUpgradeDue, type CfCtx, type CfFetch, type InboxReader } from './mailCfInboxCore'
import { createInboxDesk, type InboxDesk } from './mailInboxCore'
import { serveMailImages, theMailImages } from './mailImage' // mail safety
import { checkAttachment, neverOpen, saveAttachmentChecked } from './mailScanCore' // mail safety
import { attachmentGate, type ScanResult } from '../shared/mailScan' // mail safety
import { isMailGone } from '../shared/mailOpen'
import { isMailRebuilt } from '../shared/mailIdentity'
import { fileMemory } from './mailFolderStateCore'
import { createMailOutbox, type MailOutbox, type OutboxAction } from './mailOutboxCore'
import { createSendQueue, type SendQueue } from './mailSendQueueCore' // Evani.Mail: Undo send and Send later
import { cleanSendAt, cleanUndoSeconds, signatureFromText } from '../shared/mailCompose'
import type { MailOutboxState } from '../shared/mailOutbox'
import type { InboxMemory } from './mailCfInboxCore'
import { pinMail, type PinnedMail } from './mailPinCore' // Pin to chat
import { scoreParsedMessage } from './mailScamInput' // mail safety: risky attachments in doubtful mail
import { safeMessageBody } from './mailSafeCore' // mail safety: imported mail shows through the same proxy
import { openFocusStore, type FocusStore } from './mailFocusCore' // Focus / Other
import { patternsFor, setRedactionSecrets } from './secretRedact'
import { findProject, getState } from './store'
import { createMailAgentDesk, lostCardKey, MAIL_TOOL_FULL_NAMES, setupCardKey, type MailAgentDesk } from './mailAgentCore'
import { setMailToolDesk } from './mailTool'
import { forgetMailArchive, refocusMailArchive, registerMailImport, resumeMailImports } from './mailImport' // Import old mail
import { setupMailAssist, type AssistWiring } from './mailAssist'
import { closeCalendarFor, registerCalendar } from './calendar' // Evani.Mail's calendar
import { onAttentionAnswer, raiseAttention, settleAttention } from './askUserControl'
import { onHookEvent } from './activity'
import { sourceOf } from '../shared/askUser'
import { headless, registeredChannels, untrustedSenders } from './health'
import {
  accountStatus,
  CF_INBOX_SIGNIN,
  cleanRule,
  isRetiredAccount,
  providerPreset,
  RETIRED_DETAIL,
  TESS_MAIL_NAME,
  TESS_MAIL_SCOPE,
  type CloudflareRuleInput,
  type DomainSender,
  type MailAccount,
  type MailAccountInput,
  type MailAccountView,
  type MailDraft,
  type MailRule,
  type MailSettingsView
} from '../shared/mail'
import { userProjects } from '../shared/assistant' // EVANI AI's own project is her Mail scope, listed once (TESS_MAIL_SCOPE)
import { isPremium } from './entitlement' // Premium: Email is part of it
// Evani.Mail: conversations, categories, Pin to top, Snooze, the unified Inbox and every-folder search.
import { createOrganizeStore, type OrganizeStore } from './mailOrganizeCore'
import { createConversationBook, mergeNewest, threadInputOf } from './mailListCore'
import { markKey, organizeRows } from '../shared/mailOrganize'
import { cleanFilter, type MailSearchFilter } from '../shared/mailFilter'
import { placeKey, type MailListItem, type MailListPage, type MailMultiPage } from '../shared/mail'

export const LINK_BASE = 'http://127.0.0.1:9/vibedeck-mail-link?u='

const testMode = headless && process.env.VIBEDECK_MAIL_TEST === '1'
const testOAuth = testMode ? process.env.VIBEDECK_MAIL_TEST_OAUTH : undefined
const cloudflareBase = testMode && process.env.VIBEDECK_MAIL_TEST_CLOUDFLARE ? process.env.VIBEDECK_MAIL_TEST_CLOUDFLARE : CLOUDFLARE_API
// The public view of a domain's mail servers (DNS over HTTPS); a test copy asks the stand-in.
const dohBase = cloudflareBase === CLOUDFLARE_API ? 'https://cloudflare-dns.com/dns-query' : `${cloudflareBase.replace(/\/client\/v4\/?$/, '')}/dns-query`

let ui: WebContents | null = null
let store: MailStore | null = null
let service: MailService | null = null
const picked = new Set<string>() // files you chose for attaching (only these can be sent)

const dataDir = () => path.join(app.getPath('userData'), 'mail-data')

function theStore(): MailStore {
  if (!store) {
    store = createMailStore({
      dir: dataDir(),
      canEncrypt: () => safeStorage.isEncryptionAvailable(),
      encrypt: (t) => safeStorage.encryptString(t),
      decrypt: (b) => safeStorage.decryptString(b),
      newId: () => randomUUID(),
      now: Date.now,
      onSaved: () => mailSaved?.() // project sync looks whether a synced project's mail changed (mailSync.ts)
    })
  }
  return store
}

// Project sync's view of the mail (SAFE-45, mailSync.ts): the store, told when something is saved, and what a change
// that came from another PC needs here (the Mail tab looks again, secrets are masked, a removed account's connection,
// outbox and notes go).
let mailSaved: (() => void) | null = null
export const mailForSync = {
  store: (): MailStore => theStore(),
  onSaved: (fn: () => void): void => void (mailSaved = fn),
  applied: (projectId: string): void => {
    refreshMasks()
    changed(projectId)
  },
  // Sign-ins that just arrived from the other PC: masked at once, with every saved one, before any of them is saved.
  mask: (values: string[]): void => {
    try {
      setRedactionSecrets([...theStore().secretValues(), ...values].flatMap((v) => patternsFor(v)), 'mail')
    } catch (e) {
      console.error(`[mail] couldn't set the masks: ${(e as Error).message}`)
    }
  },
  // An account the other PC removed: its connection closes and its unsent outbox goes. This PC's own copy of its mail
  // (imported mail, the cache, Focus notes, saved folder records) stays: it was never copied across (SAFE-45).
  closeAccount: (accountId: string): void => {
    try {
      theService().closeAccount(accountId)
      theOutbox().forgetAccount(accountId)
    } catch (e) {
      console.error(`[mail] couldn't close a removed account: ${(e as Error).message}`)
    }
  },
  encrypt: (text: string): Buffer => safeStorage.encryptString(text),
  decrypt: (data: Buffer): string => safeStorage.decryptString(data),
  canEncrypt: (): boolean => safeStorage.isEncryptionAvailable(),
  dir: (): string => dataDir()
}

// Focus / Other: one small store per account (mail-data/focus/<id>.sqlite), opened when first needed.
const focusStores = new Map<string, FocusStore>()
function theFocusStore(accountId: string): FocusStore {
  let s = focusStores.get(accountId)
  if (!s) {
    if (!/^[\w-]{1,80}$/.test(accountId)) throw new Error('Unknown mail account.')
    s = openFocusStore(path.join(dataDir(), 'focus', `${accountId}.sqlite`))
    focusStores.set(accountId, s)
  }
  return s
}

// A removed account's Focus / Other file goes with it.
function forgetFocus(accountId: string): void {
  focusStores.get(accountId)?.close()
  focusStores.delete(accountId)
  service?.focus?.forget(accountId)
  for (const ext of ['', '-wal', '-shm']) fs.rmSync(path.join(dataDir(), 'focus', `${accountId}.sqlite${ext}`), { force: true })
}

// Premium and domain-only (mailCore.ts createMailGate): retired Gmail / Microsoft accounts never
// sync; on the free plan nothing connects, and adding or signing in is refused here, not just in the window.
const mailGate = createMailGate(isPremium)
const mailBlocked = mailGate.blocked
const requireDomainPremium = mailGate.requireDomain

function theService(): MailService {
  if (!service) {
    service = createMailService({
      store: theStore(),
      allowPlain: testMode,
      oauthEndpoints: (p) => oauthEndpoints(p, testOAuth),
      fetch: globalThis.fetch,
      linkBase: LINK_BASE,
      log: (line) => console.log(line),
      inbox: theInboxReader(),
      onInboxAuth: (a) => healInboxDomain(a),
      images: theMailImages(testMode), // mail safety: pictures show through our own proxy
      focusStore: theFocusStore, // Focus / Other
      blocked: mailBlocked, // Premium and domain-only
      // Evani.Mail's rules: categories and Pin on this computer, by Message-ID.
      mark: (accountId, folder, rows, step) => {
        const keys = markKeys(folder, rows)
        if (step.type === 'pin') theOrganizer().setPinned(accountId, keys, true)
        else if (step.type === 'categorize' && step.category) theOrganizer().setCategory(accountId, keys, step.category, true)
      }
    })
  }
  return service
}

// ---- The outbox (mailOutboxCore.ts): what you do in the Mail tab is tried at once, kept when the
// mailbox can't be reached, and tried again until it has gone through (also after a restart) ----

let outbox: MailOutbox | null = null
const everyAccount = (): MailAccount[] => mailScopes().flatMap((s) => theStore().accounts(s.id))

function theOutbox(): MailOutbox {
  if (!outbox) {
    outbox = createMailOutbox({
      service: theService(),
      account: (id) => everyAccount().find((a) => a.id === id),
      accountIds: () => everyAccount().map((a) => a.id),
      file: (id) => path.join(theStore().cacheDir(id), 'outbox.json'),
      // What is kept changed (kept, gone through, refused): the Mail tab reads its marks again. Lines to
      // show once stay here until the tab asks (mail:outboxState), so none is lost while it isn't showing.
      onChange: (id) => {
        const a = everyAccount().find((x) => x.id === id)
        if (a && ui && !ui.isDestroyed()) ui.send('mail:outbox', { projectId: a.projectId, accountId: id })
      },
      log: (line) => console.log(line)
    })
  }
  return outbox
}

// ---- Undo send and Send later (mailSendQueueCore.ts): emails waiting to go, kept beside the outbox ----

let sendQueue: SendQueue | null = null
function theSendQueue(): SendQueue {
  if (!sendQueue) {
    sendQueue = createSendQueue({
      file: (id) => path.join(theStore().cacheDir(id), 'sendqueue.json'),
      send: async (item) => {
        const a = everyAccount().find((x) => x.id === item.accountId)
        if (!a) throw new Error('That account isn’t in Evani.App any more.')
        try {
          item.savedToSent = (await theService().send(a, item.draft, true)).savedToSent
        } catch (e) {
          plain(e)
        }
        assist?.sent(a.projectId, a.id, item.draft)
      },
      told: (item, outcome) => {
        if (ui && !ui.isDestroyed())
          ui.send('mail:queue', {
            projectId: item.projectId,
            accountId: item.accountId,
            id: item.id,
            outcome,
            subject: String(item.draft.subject ?? ''),
            ...(item.savedToSent ? { savedToSent: true } : {}),
            ...(item.problem && outcome === 'failed' ? { problem: item.problem } : {})
          })
      },
      log: (line) => console.log(line)
    })
  }
  return sendQueue
}

// Send through the queue: checked now (the first-send yes too), then it waits undoSeconds (Undo
// send) or until at (Send later). No wait at all: sent at once, as before.
async function queueSend(
  projectId: string,
  accountId: string,
  draft: MailDraft,
  confirmed: boolean,
  at: unknown,
  undoSeconds: unknown
): Promise<{ confirm: true } | { queued: import('../shared/mailCompose').MailQueuedView } | { ok: true; messageId: string; savedToSent: boolean }> {
  const a = acct(projectId, accountId)
  const later = at === null || at === undefined ? null : cleanSendAt(at, Date.now())
  if (at !== null && at !== undefined && later === null) throw new Error('Pick a time at least a minute from now (and within a year).')
  const wait = cleanUndoSeconds(undoSeconds)
  if (later === null && wait === 0) return send(projectId, accountId, draft, confirmed)
  const files = (Array.isArray(draft?.attachments) ? draft.attachments : []).map(String)
  if (files.some((f) => !picked.has(f))) throw new Error('Pick files to attach with the Attach files button.')
  try {
    theService().checkDraft(a, draft, confirmed === true)
  } catch (e) {
    if (e instanceof MailProblem && e.message === CONFIRM_SEND) return { confirm: true }
    return plain(e)
  }
  if (!a.sendConfirmed) theStore().update(a.projectId, a.id, { sendConfirmed: true }) // the first-send yes was given
  const queued = theSendQueue().add({
    id: randomUUID(),
    projectId: a.projectId,
    accountId: a.id,
    draft: { ...draft, attachments: files },
    at: later ?? Date.now() + wait * 1000,
    undo: later === null
  })
  return { queued }
}

const outboxState = (a: MailAccount, folder?: string): MailOutboxState => ({
  waiting: theOutbox().count(a.id),
  failed: theOutbox().failed(a.id),
  marks: folder ? theOutbox().marks(a.id, folder) : [],
  notices: theOutbox().takeNotices(a.id)
})

// ---- Evani.Mail's own marks and conversations (mailOrganizeCore.ts, mailListCore.ts) ----

let organizer: OrganizeStore | null = null
function theOrganizer(): OrganizeStore {
  if (!organizer) organizer = createOrganizeStore({ file: (id) => path.join(theStore().cacheDir(id), 'organize.json'), log: (line) => console.log(line) })
  return organizer
}
const conversations = createConversationBook()

// A page's rows with their categories, pin and snooze (snoozed rows left out unless shown). A snooze
// whose time has come ends here: the email shows again, marked unread (through the outbox, as a click would).
function organizePage<T extends MailListItem>(a: MailAccount, folder: string, items: T[], showSnoozed: boolean): { items: T[]; snoozed: number } {
  let r: ReturnType<typeof organizeRows<T>>
  try {
    r = organizeRows(items, folder, theOrganizer().marks(a.id), Date.now(), showSnoozed)
  } catch {
    return { items, snoozed: 0 } // only sorting marks: the list shows without them
  }
  if (r.due.length) {
    try {
      theOrganizer().endSnoozes(a.id, r.due.map((x) => x.key))
    } catch {
      // tried again with the next read
    }
    const back = new Set(r.due.map((x) => x.uid))
    void theOutbox().submit(a, { kind: 'unseen', folder, uids: [...back] }).catch(() => undefined)
    return { items: r.rows.map((i) => (back.has(i.uid) ? { ...i, seen: false } : i)), snoozed: r.snoozed }
  }
  return { items: r.rows, snoozed: r.snoozed }
}

// The marks' keys for rows the window names ({ uid, messageId } each).
const markKeys = (folder: string, rows: unknown): string[] =>
  (Array.isArray(rows) ? rows : [])
    .slice(0, 5000)
    .map((r) => (r && typeof r === 'object' ? (r as { uid?: unknown; messageId?: unknown }) : {}))
    .filter((r) => Number.isInteger(Number(r.uid)) && Number(r.uid) > 0)
    .map((r) => markKey({ uid: Number(r.uid), messageId: typeof r.messageId === 'string' ? r.messageId.slice(0, 900) : undefined }, folder))

// The accounts the unified Inbox reads: every one of the scope that can sync now.
const unifiedAccounts = (projectId: unknown): MailAccount[] =>
  theStore()
    .accounts(project(projectId))
    .filter((a) => {
      const v = view(a)
      return !v.retired && v.status !== 'needs-sign-in' && !mailBlocked(a)
    })

// An action from the Mail tab, through the outbox.
const viaOutbox =(projectId: unknown, accountId: unknown, action: OutboxAction) => theOutbox().submit(acct(projectId, accountId), action).catch(plain)

// The account answered something (its list, the live check): whatever waits for it is tried now.
const outboxKick = (accountId: unknown): void => {
  void theOutbox()
    .kick(String(accountId))
    .catch(() => undefined)
}
// Its list or live check failed: once it answers again, what waits for it is tried at once.
const outboxLost =
  (accountId: unknown) =>
  (e: unknown): never => {
    theOutbox().lost(String(accountId))
    return plain(e)
  }

// ---- Cloudflare inboxes (mailCfInboxCore.ts): read with their domain's token ----

const cfInboxCtx = (token: string): CfCtx => ({ base: cloudflareBase, token, fetch: globalThis.fetch as unknown as CfFetch, doh: dohBase })

let inboxReader: InboxReader | null = null

// What you've read (seen.json) and flagged (flagged.json) in a Cloudflare inbox: kept on this computer only.
function localUidBook(fileName: string, what: string) {
  const books = new Map<string, Set<number>>()
  const file = (accountId: string) => path.join(theStore().cacheDir(accountId), fileName)
  return {
    get: (accountId: string): Set<number> => {
      let s = books.get(accountId)
      if (!s) {
        try {
          s = new Set((JSON.parse(fs.readFileSync(file(accountId), 'utf8')) as unknown[]).map(Number).filter(Number.isFinite))
        } catch {
          s = new Set()
        }
        books.set(accountId, s)
      }
      return new Set(s)
    },
    set: (accountId: string, uids: Set<number>): void => {
      books.set(accountId, new Set(uids))
      try {
        fs.mkdirSync(theStore().cacheDir(accountId), { recursive: true })
        fs.writeFileSync(file(accountId), JSON.stringify([...uids].slice(-5000)))
      } catch (e) {
        console.error(`[mail] couldn't save what was ${what}: ${(e as Error).message}`)
      }
    }
  }
}

function theInboxReader(): InboxReader {
  if (!inboxReader) {
    inboxReader = createInboxReader({
      where: (a) => {
        const acc = theStore().account(String(a.projectId), a.id)
        const domainId = acc.cloudflare?.domainId ?? ''
        const x = theStore().domains(acc.projectId).find((y) => y.id === domainId)
        const token = theStore().domainToken(domainId)
        if (!x?.inbox?.cfAccountId || !x.inbox.namespaceId || !token) throw markExpected(new CloudflareError('auth', 'This inbox’s domain has no working Cloudflare token right now.'))
        upgradeInboxWorker(acc.projectId, domainId, token)
        return { ctx: cfInboxCtx(token), accountId: x.inbox.cfAccountId, namespaceId: x.inbox.namespaceId }
      },
      seen: localUidBook('seen.json', 'read'),
      flagged: localUidBook('flagged.json', 'flagged'),
      // What it took out of a folder a moment ago, kept across a restart (the storage's list lags behind).
      memory: fileMemory<InboxMemory>((accountId) => path.join(theStore().cacheDir(accountId), 'inbox-left.json'), (line) => console.error(line))
    })
  }
  return inboxReader
}

// An inbox whose domain token is missing or refused: the saved Cloudflare key reconnects it, or
// the user gets the token card. At most once every 10 minutes per domain (reads repeat often).
const healTried = new Map<string, number>()
function healInboxDomain(a: MailAccount): void {
  const domainId = a.cloudflare?.domainId
  if (!domainId || (healTried.get(domainId) ?? 0) > Date.now() - 10 * 60_000) return
  healTried.set(domainId, Date.now())
  const pid = a.projectId
  void theAgentDesk()
    .reconnectDomain(pid, domainId, { refused: !!theStore().domainToken(domainId) })
    .then((r) => {
      if (r.state !== 'reconnected') return
      for (const y of theStore().accounts(pid).filter((z) => z.cloudflare?.domainId === domainId)) theService().clearInboxProblem(y.id)
      console.log('[mail] an inbox’s domain was reconnected using the saved Cloudflare key')
    })
    .catch((e) => console.error(`[mail] couldn't reconnect an inbox's domain: ${(e as Error).message}`))
}

// An inbox set up by an older Evani.App gets the newer Worker once (it also notes each arrival,
// so the Mail tab can tell something came with one cheap read). Best effort: mail keeps arriving either way.
// Only ever over an older Worker (`workerUpgradeDue`): an older build never puts its Worker back over a newer one
// another PC put there (the inbox's record is synced, SAFE-45).
const upgrading = new Set<string>()
function upgradeInboxWorker(projectId: string, domainId: string, token: string): void {
  if (upgrading.has(domainId)) return
  const x = theStore().domains(projectId).find((y) => y.id === domainId)
  const inbox = x?.inbox
  if (!inbox || !workerUpgradeDue(inbox) || !inbox.cfAccountId || !inbox.namespaceId || !inbox.script) return
  upgrading.add(domainId)
  void deployInboxWorker(cfInboxCtx(token), inbox.cfAccountId, inbox.script, inbox.namespaceId, inbox.forwards ?? {})
    .then(() => {
      const now = theStore().domains(projectId).find((y) => y.id === domainId)?.inbox
      if (now) theStore().setInbox(projectId, domainId, { ...now, workerVersion: INBOX_WORKER_VERSION })
    })
    .catch((e) => {
      upgrading.delete(domainId) // try again next time
      console.error(`[mail] couldn't update the inbox's Worker: ${(e as Error).message}`)
    })
}

// Every saved password and token is masked wherever Evani.App shows text.
function refreshMasks(): void {
  try {
    setRedactionSecrets(theStore().secretValues().flatMap((v) => patternsFor(v)), 'mail')
  } catch (e) {
    console.error(`[mail] couldn't set the masks: ${(e as Error).message}`)
  }
}

export function setMailUi(webContents: WebContents): void {
  ui = webContents
  // A link clicked in an email's frame: never loaded there; the window asks you first.
  webContents.on('will-frame-navigate', (event) => {
    if (!event.url.startsWith(LINK_BASE)) return
    event.preventDefault()
    let target = ''
    try {
      target = new URL(event.url).searchParams.get('u') ?? ''
    } catch {
      return
    }
    if (/^(https?:|mailto:)/i.test(target) && !ui?.isDestroyed()) ui?.send('mail:link', { url: target })
  })
}

// ---- Accounts ----

// EVANI AI has a Mail tab of her own (TESS_MAIL_SCOPE); every other scope is a project.
const project = (projectId: unknown): string => (String(projectId) === TESS_MAIL_SCOPE ? TESS_MAIL_SCOPE : findProject(String(projectId)).id)
const mailScopes = (): { id: string; name: string }[] => [{ id: TESS_MAIL_SCOPE, name: TESS_MAIL_NAME }, ...userProjects(getState().projects).map((p) => ({ id: p.id, name: p.name }))]

const view = (a: MailAccount): MailAccountView => {
  const problem = theService().problem(a.id)
  const hasSecret = theStore().hasSecret(a.id)
  const sendNote = theService().sendNote(a)
  const needsReconnect = !!a.cloudflare && (!hasSecret || theService().needsReconnect(a.id))
  const retired = isRetiredAccount(a) // kept, not synced: "No longer supported — remove or keep"
  return {
    ...a,
    hasSecret,
    status: accountStatus({ hasSecret, problem }),
    ...(problem ? { problem } : {}),
    ...(needsReconnect && !retired ? { needsReconnect } : {}),
    canSend: !retired && theService().canSend(a),
    ...(sendNote ? { sendNote } : {}),
    ...(retired ? { retired } : {})
  }
}

// The Mail tab shows a project's new list (an agent added or removed something, a card finished it).
function changed(projectId: string): void {
  if (ui && !ui.isDestroyed()) ui.send('mail:changed', { projectId })
}

function accounts(projectId: string): MailAccountView[] {
  return theStore().accounts(project(projectId)).map(view)
}

const acct = (projectId: unknown, accountId: unknown): MailAccount => theStore().account(project(projectId), String(accountId))

// Evani Remote (remote.ts): the Mail tab's reads for a paired phone, nothing that changes
// anything, and never pictures. remoteApiCore.ts picks what goes out (no sign-in details).
export const remoteMail = {
  accounts: (projectId: string): MailAccountView[] => accounts(projectId),
  folders: (projectId: string, accountId: string) => theService().folders(acct(projectId, accountId)).catch(plain),
  list: (projectId: string, accountId: string, folder: string, query: string, offset: number, box?: 'focus' | 'other') =>
    theService().list(acct(projectId, accountId), folderOf(folder), String(query ?? '').slice(0, 200), Number(offset) || 0, box).catch(plain),
  message: (projectId: string, accountId: string, folder: string, uid: number) =>
    theService().message(acct(projectId, accountId), folderOf(folder), uidOf(uid), false, { markSeen: false }).catch(plain)
}

function settings(): MailSettingsView {
  const c = theStore().config()
  return {
    microsoftClientId: c.microsoftClientId,
    googleClientId: c.googleClientId,
    googleSecretSaved: !!theStore().googleClientSecret(),
    encryption: safeStorage.isEncryptionAvailable(),
    ...(testMode ? { testMode: true } : {})
  }
}

function setSettings(s: { microsoftClientId?: string; googleClientId?: string; googleClientSecret?: string }): MailSettingsView {
  const clean = (v: unknown) => String(v ?? '').trim()
  const patch: { microsoftClientId?: string; googleClientId?: string } = {}
  if (s?.microsoftClientId !== undefined) {
    const v = clean(s.microsoftClientId)
    if (v && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) && !testMode) throw new Error('A Microsoft Application (client) ID looks like 1a2b3c4d-1234-5678-9abc-def012345678.')
    patch.microsoftClientId = v
  }
  if (s?.googleClientId !== undefined) {
    const v = clean(s.googleClientId)
    if (v && !/\.apps\.googleusercontent\.com$/.test(v) && !testMode) throw new Error('A Google client ID ends in .apps.googleusercontent.com.')
    patch.googleClientId = v
  }
  theStore().setConfig(patch)
  if (s?.googleClientSecret !== undefined && clean(s.googleClientSecret)) theStore().setGoogleClientSecret(clean(s.googleClientSecret))
  refreshMasks()
  return settings()
}

// Microsoft or Google: sign in in your browser and come back with tokens.
async function browserSignIn(provider: OAuthProvider, loginHint: string) {
  const cfg = theStore().config()
  const clientId = provider === 'microsoft' ? cfg.microsoftClientId : cfg.googleClientId
  const clientSecret = provider === 'google' ? theStore().googleClientSecret() : undefined
  if (!clientId) throw new Error(`Add your ${provider === 'microsoft' ? 'Microsoft' : 'Google'} sign-in key first (see “How to set this up”).`)
  if (provider === 'google' && !clientSecret) throw new Error('Add the Google client secret too (see “How to set this up”).')
  try {
    return await signInWithBrowser({
      provider,
      ep: oauthEndpoints(provider, testOAuth),
      key: { clientId, ...(clientSecret ? { clientSecret } : {}) },
      loginHint,
      // A test copy never opens a web page: it follows the stand-in sign-in page itself.
      openBrowser: async (url) => {
        if (testMode) void fetch(url).catch(() => undefined)
        else await shell.openExternal(url)
      },
      fetch: globalThis.fetch
    })
  } catch (e) {
    throw new Error(e instanceof OAuthError ? e.message : `The sign-in didn’t finish (${(e as Error).message}).`)
  }
}

async function addAccount(projectId: string, input: MailAccountInput): Promise<MailAccountView> {
  const pid = project(projectId)
  if (!safeStorage.isEncryptionAvailable()) throw new Error('This computer can’t encrypt saved passwords, so Evani.App won’t add email accounts.')
  const fields = cleanAccountInput(input, testMode)
  requireDomainPremium(fields)
  const same = theStore().accounts(pid).find((a) => a.address.toLowerCase() === fields.address.toLowerCase())
  if (same?.setup) throw new Error(`${fields.address} is already here, waiting for you to sign in: pick it and press Finish setting up.`)
  if (same) throw new Error(`${fields.address} is already in this project.`)
  let secret
  if (fields.signIn === 'password') {
    const password = String(input.password ?? '')
    if (!password) throw new Error(providerPreset(fields.provider)?.id === 'gmail' ? 'Type the 16-letter app password from your Google Account.' : 'Type the password (or app password).')
    secret = { password }
  } else {
    if (fields.signIn === 'cloudflare') throw new Error(CF_INBOX_SIGNIN)
    const t = await browserSignIn(fields.signIn, fields.address)
    secret = { refreshToken: t.refreshToken, accessToken: t.accessToken, expiresAt: t.expiresAt }
  }
  const a = theStore().add(pid, fields, secret)
  refreshMasks()
  // Sign in once now, so a wrong password shows up here, not later.
  try {
    await theService().check(a)
  } catch (e) {
    theStore().remove(pid, a.id)
    refreshMasks()
    throw new Error(e instanceof MailProblem ? e.message : `Couldn’t connect: ${(e as Error).message}`)
  }
  return view(a)
}

async function signInAgain(projectId: string, accountId: string, password?: string): Promise<MailAccountView> {
  const a = acct(projectId, accountId)
  if (isRetiredAccount(a)) throw new Error(RETIRED_DETAIL)
  mailGate.require()
  theService().closeAccount(a.id)
  if (a.signIn === 'password') {
    const p = String(password ?? '')
    if (!p) throw new Error('Type the password (or app password).')
    theStore().setSecret(a.id, { password: p })
  } else {
    if (a.signIn === 'cloudflare') throw new Error(CF_INBOX_SIGNIN)
    const t = await browserSignIn(a.signIn, a.address)
    theStore().setSecret(a.id, { refreshToken: t.refreshToken, accessToken: t.accessToken, expiresAt: t.expiresAt })
  }
  refreshMasks()
  await theService().check(a)
  return view(a)
}

function updateAccount(projectId: string, accountId: string, patch: { name?: string; sendAs?: string[]; saveSent?: boolean }): MailAccountView {
  const a = acct(projectId, accountId)
  const next: Parameters<MailStore['update']>[2] = {}
  if (patch?.name !== undefined) next.name = String(patch.name).trim().slice(0, 80)
  if (patch?.sendAs !== undefined) {
    const own = a.address.toLowerCase()
    const list = (Array.isArray(patch.sendAs) ? patch.sendAs : []).map((s) => String(s).trim()).filter(Boolean)
    const bad = list.filter((s) => !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(s))
    if (bad.length) throw new Error(`These don’t look like email addresses: ${bad.join(', ')}`)
    next.sendAs = [...new Set(list.filter((s) => s.toLowerCase() !== own))]
  }
  if (typeof patch?.saveSent === 'boolean') next.saveSent = patch.saveSent
  return view(theStore().update(a.projectId, a.id, next))
}

function moveAccount(projectId: string, accountId: string, to: string): { ok: true; message: string } | { ok: false; message: string } {
  const a = acct(projectId, accountId)
  const target = mailScopes().find((s) => s.id === String(to))
  if (!target) return { ok: false, message: 'That place isn’t there any more.' }
  const r = theAgentDesk().toolMove({ address: a.id, to: target.id })
  return { ok: !r.isError, message: r.content.map((c) => c.text).join(' ') }
}

function removeAccount(projectId: string, accountId: string): MailAccountView[] {
  const a = acct(projectId, accountId)
  theService().closeAccount(a.id)
  theService().forgetAccount(a.id) // its folders' saved records
  theOutbox().forgetAccount(a.id) // and anything still waiting to be done in it
  theSendQueue().forget(a.id) // and emails waiting to go from it
  closeCalendarFor(a.id) // its calendars live in its archive: closed before that goes
  void forgetMailArchive(a.id) // Import old mail: its archive goes too
  forgetFocus(a.id) // Focus / Other
  theOrganizer().forget(a.id) // Evani.Mail's marks (their file goes with the account's data folder)
  conversations.forget(`${a.id}\0`)
  // The owner's own Remove (mail:removeAccount): the one removal project sync carries to the PCs the project is
  // synced with, for this exact account (SAFE-45).
  theStore().remove(a.projectId, a.id, { byOwner: true })
  refreshMasks()
  settleAttention((r) => sourceOf(r) === 'mail' && (r.key === setupCardKey(a.projectId, a.id) || r.key === lostCardKey(a.projectId, a.id)), 'You removed it in the Evani.Mail tab.')
  return accounts(a.projectId)
}

// ---- Reading and sending ----

const uidOf = (v: unknown): number => {
  const n = Number(v)
  if (!Number.isInteger(n) || n < 1) throw new Error('That email isn’t there.')
  return n
}
const uidsOf = (v: unknown): number[] => (Array.isArray(v) ? v : [v]).map(uidOf)
// The folder's edition the window's numbers came from (src/shared/mailIdentity.ts); nothing when it didn't say.
const editionArg = (v: unknown): number | undefined => {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : undefined
}
const folderOf = (v: unknown): string => {
  const s = String(v ?? '')
  if (!s || s.length > 500 || /[\r\n\0]/.test(s)) throw new Error('That folder isn’t there.')
  return s
}

function plain(e: unknown): never {
  if (e instanceof MailProblem) throw new Error(e.message)
  throw e instanceof Error ? e : new Error(String(e))
}

async function send(projectId: string, accountId: string, draft: MailDraft, confirmed: boolean): Promise<{ confirm: true } | { ok: true; messageId: string; savedToSent: boolean }> {
  const a = acct(projectId, accountId)
  const files = (Array.isArray(draft?.attachments) ? draft.attachments : []).map(String)
  const unknown = files.filter((f) => !picked.has(f))
  if (unknown.length) throw new Error('Pick files to attach with the Attach files button.')
  try {
    return await theService().send(a, { ...draft, attachments: files }, confirmed === true)
  } catch (e) {
    if (e instanceof MailProblem && e.message === CONFIRM_SEND) return { confirm: true }
    return plain(e)
  }
}

async function pickFiles(): Promise<{ path: string; name: string; size: number }[]> {
  if (testMode) {
    // A test copy can't click through a dialog: it may name files under its own test folder.
    const dir = process.env.VIBEDECK_MAIL_TEST_FILES
    if (!dir) return []
    return fs.readdirSync(dir).slice(0, 5).map((n) => {
      const p = path.join(dir, n)
      picked.add(p)
      return { path: p, name: n, size: fs.statSync(p).size }
    })
  }
  const r = await dialog.showOpenDialog({ title: 'Attach files', properties: ['openFile', 'multiSelections'] })
  if (r.canceled) return []
  return r.filePaths.map((p) => {
    picked.add(p)
    return { path: p, name: path.basename(p), size: fs.statSync(p).size }
  })
}

// Files dropped on the composer: real files on this computer (20 MB at most each) join the files you
// may attach, as if picked with Attach files.
function dropFiles(paths: unknown): { path: string; name: string; size: number }[] {
  const out: { path: string; name: string; size: number }[] = []
  for (const p of (Array.isArray(paths) ? paths : []).slice(0, 20)) {
    const file = String(p ?? '')
    if (!file || !path.isAbsolute(file)) continue
    try {
      const st = fs.statSync(file)
      if (!st.isFile() || st.size > 20 * 1024 * 1024) continue
      picked.add(file)
      out.push({ path: file, name: path.basename(file), size: st.size })
    } catch {
      // gone, or not readable: left out
    }
  }
  return out
}

async function saveAttachment(projectId: string, accountId: string, folder: string, uid: number, partId: string): Promise<string | null> {
  const a = acct(projectId, accountId)
  const file = await theService().attachment(a, folderOf(folder), uidOf(uid), String(partId)).catch(plain)
  const safeName = file.name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 180) || 'attachment'
  let target: string | undefined
  if (testMode) {
    const dir = process.env.VIBEDECK_MAIL_TEST_SAVE
    if (!dir) return null
    target = path.join(dir, safeName)
  } else {
    const r = await dialog.showSaveDialog({ title: 'Save attachment', defaultPath: path.join(app.getPath('downloads'), safeName) })
    if (r.canceled || !r.filePath) return null
    target = r.filePath
  }
  // mail safety: checked first (an infected one is never written), then marked as downloaded from the internet
  const scan = await saveAttachmentChecked(file.name, file.data, target)
  if (scan.status === 'infected') throw new Error(`${file.name} was not saved: your computer’s protection found a virus in it.`)
  return target
}

// mail safety: the badge on an attachment (checked in a private temp folder, then removed).
async function scanAttachment(projectId: string, accountId: string, folder: string, uid: number, partId: string): Promise<ScanResult> {
  const a = acct(projectId, accountId)
  const file = await theService().attachment(a, folderOf(folder), uidOf(uid), String(partId)).catch(plain)
  return checkAttachment(file.name, file.data)
}

// Pin to chat: the email and what the agent can read of its attachments (mailPinCore.ts). Files the agent
// has to open itself (PDFs, Office files) are saved, after the virus check, in a private folder of ours.
async function pinMailToChat(projectId: string, accountId: string, folder: string, uid: number, folderName: string): Promise<PinnedMail> {
  const a = acct(projectId, accountId)
  const src = await theService().pinSource(a, folderOf(folder), uidOf(uid), String(folderName ?? '')).catch(plain)
  const dir = path.join(app.getPath('userData'), 'pinned-mail', createHash('sha256').update(`${a.id}\0${src.messageId || `${folder}:${uid}`}`).digest('hex').slice(0, 16))
  return pinMail(
    { input: src.input, messageId: src.messageId, files: src.files },
    {
      neverOpen,
      scan: (name, data) => checkAttachment(name, data),
      save: async (name, data) => {
        fs.mkdirSync(dir, { recursive: true })
        const target = path.join(dir, name.replace(/[^\w.\- ()]/g, '_').slice(0, 120) || 'attachment')
        const scan = await saveAttachmentChecked(name, data, target)
        return scan.status === 'infected' ? null : target
      }
    },
    a.id,
    folderOf(folder),
    uidOf(uid)
  )
}

// mail safety: open an attachment with its usual program, only after the check says it isn't infected.
// Programs and scripts are never opened from here, and one that couldn't be checked needs a second yes.
async function openAttachment(
  projectId: string,
  accountId: string,
  folder: string,
  uid: number,
  partId: string,
  force: boolean
): Promise<{ opened: boolean; scan?: ScanResult; message?: string; needsConfirm?: boolean; risky?: boolean }> {
  const a = acct(projectId, accountId)
  const file = await theService().attachment(a, folderOf(folder), uidOf(uid), String(partId)).catch(plain)
  if (neverOpen(file.name)) return { opened: false, message: 'Programs and scripts that arrive by email are never opened from here. Save it if you are sure, and check who sent it first.' }
  // Risky files (web pages, macros, compressed, double endings) in mail the scam check doubts: blocked or asked first.
  const level = a.cloudflare ? undefined : await theService().peek(a, folderOf(folder), uidOf(uid)).then((p) => scoreParsedMessage(p).level).catch(() => undefined)
  const gate = attachmentGate(file.name, level)
  if (gate.kind === 'block') return { opened: false, message: gate.message }
  const scan = await checkAttachment(file.name, file.data)
  if (scan.status === 'infected') return { opened: false, scan, message: `${file.name} was blocked: your computer’s protection found a virus in it.` }
  if ((gate.kind === 'warn' || scan.status === 'unavailable') && !force) {
    const unchecked = scan.status === 'unavailable' ? 'This attachment could not be checked for viruses (protection is off or blocked).' : ''
    return { opened: false, scan, needsConfirm: true, ...(gate.kind === 'warn' ? { risky: true } : {}), message: [gate.kind === 'warn' ? gate.message : '', unchecked, 'Open it anyway?'].filter(Boolean).join(' ') }
  }
  const dir = fs.mkdtempSync(path.join(app.getPath('temp'), 'evani-mail-open-'))
  const target = path.join(dir, file.name.replace(/[^\w.\- ()]/g, '_').slice(0, 120) || 'attachment')
  const saved = await saveAttachmentChecked(file.name, file.data, target)
  if (saved.status === 'infected') return { opened: false, scan: saved, message: `${file.name} was blocked: your computer’s protection found a virus in it.` }
  if (testMode) {
    console.log('[mail] (test) would open an attachment')
    return { opened: true, scan: saved }
  }
  const err = await shell.openPath(target)
  return err ? { opened: false, scan: saved, message: 'No program on this computer could open it. Save it instead.' } : { opened: true, scan: saved }
}

// A link from an email, after you said yes: real web pages and mail addresses only.
function openLink(url: unknown): boolean {
  const u = String(url ?? '')
  if (!/^(https?:\/\/[^\s]+|mailto:[^\s]+)$/i.test(u)) return false
  if (testMode) {
    console.log(`[mail] (test) would open a link`)
    return true
  }
  void shell.openExternal(u)
  return true
}

// ---- Rules ----

function setRules(projectId: string, accountId: string, rules: Partial<MailRule>[]): MailRule[] {
  const a = acct(projectId, accountId)
  const list = (Array.isArray(rules) ? rules : []).slice(0, 100).map((r) => cleanRule(r, () => randomUUID()))
  return theStore().setRules(a.projectId, a.id, list)
}

// ---- Cloudflare domains (forwarding rules only) ----

const cfCtx = (token: string): CloudflareContext => ({ base: cloudflareBase, token, fetch: globalThis.fetch as CloudflareContext['fetch'] })
const cfPlain = (e: unknown): never => {
  throw new Error(e instanceof CloudflareError ? e.message : (e as Error).message)
}

// The user-level setting from the Windows registry (HKCU\\Environment): a running program
// doesn't see settings added after it started. Only the named value is read, and what it
// holds goes nowhere but back to the caller.
function readUserEnv(name: string): Promise<string | null> {
  if (process.platform !== 'win32') return Promise.resolve(null)
  return new Promise((resolve) => {
    execFile('reg', ['query', 'HKCU\\Environment', '/v', name], { windowsHide: true, timeout: 5000 }, (err, stdout) => resolve(err ? null : parseRegValue(String(stdout), name)))
  })
}

// A headless copy never reads this computer's keys (and so never reaches the real Cloudflare);
// a mail test copy may be given a fake one.
const savedKeys = {
  candidates: async (): Promise<string[]> => {
    if (headless) {
      const t = testMode ? String(process.env.VIBEDECK_MAIL_TEST_SAVED_KEY ?? '').trim() : ''
      return looksLikeToken(t) ? [t] : []
    }
    return savedKeyCandidates({ env: process.env, userEnv: readUserEnv })
  },
  check: (token: string, domain: string) => checkSavedKey(cfCtx(token), domain)
}

// A change to a domain's rules: if its key is the one saved on this computer and Cloudflare
// refuses (no edit rights), the domain asks for a token instead, once, with a plain card.
const cfWrite = <T>(projectId: string, domainId: string, fn: () => Promise<T>): Promise<T> => theAgentDesk().guardWrite(project(projectId), String(domainId), fn)

async function addDomain(projectId: string, domain: string, token: string) {
  mailGate.require()
  const pid = project(projectId)
  // No token typed: the key saved on this computer, if it can manage the domain.
  if (!String(token ?? '').trim()) return theAgentDesk().addDomainWithSavedKey(pid, domain)
  // An agent already added it: the token finishes that one.
  const waiting = theStore().domains(pid).find((x) => x.setup && !x.hasToken && x.domain === cleanDomain(domain))
  if (waiting) return finishDomain(pid, waiting.id, token)
  const t = String(token ?? '').trim()
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(t)) throw new Error('That doesn’t look like a Cloudflare API token (a long run of letters and numbers).')
  const zone = await findZone(cfCtx(t), cleanDomain(domain)).catch(cfPlain)
  const v = theStore().addDomain(pid, zone.name, zone.id, t)
  refreshMasks()
  return v
}

function domainCtx(projectId: unknown, domainId: unknown) {
  const pid = project(projectId)
  const d = theStore().domain(pid, String(domainId))
  const token = theStore().domainToken(d.id)
  if (!token) throw new Error('This domain’s Cloudflare connection needs reconnecting: paste its Cloudflare token here to reconnect it.')
  return { d, ctx: cfCtx(token) }
}

// ---- Accounts and domains added by agents (mailAgentCore.ts) ----

let agentDesk: MailAgentDesk | null = null
function theAgentDesk(): MailAgentDesk {
  if (!agentDesk) {
    agentDesk = createMailAgentDesk({
      store: theStore(),
      allowPlain: testMode,
      problem: (id) => theService().problem(id),
      canSend: (a) => theService().canSend(a),
      raise: (item) => raiseAttention(item),
      settle: (key, why) => void settleAttention((r) => sourceOf(r) === 'mail' && r.key === key, why),
      changed,
      refreshMasks,
      savedKey: savedKeys,
      scopes: mailScopes,
      closeAccount: (id) => theService().closeAccount(id),
      premium: isPremium, // Premium: adding accounts and domains is part of it
      now: Date.now
    })
  }
  return agentDesk
}

// Who called a mail tool (the orchestrator or a worker), from the PreToolUse hook.
const callers = new Map<string, string>()
onHookEvent((_project, event, _activity, input) => {
  if (event !== 'PreToolUse' || !MAIL_TOOL_FULL_NAMES.includes(String(input?.tool_name)) || !input?.tool_use_id) return
  callers.set(String(input.tool_use_id), String(input.agent_id || 'orchestrator'))
  while (callers.size > 50) callers.delete(callers.keys().next().value!)
})
const caller = (toolUseId: string | undefined): string => (toolUseId && callers.get(toolUseId)) || 'orchestrator'

async function finishSetup(projectId: string, accountId: string, secret: unknown): Promise<MailAccountView> {
  const pid = project(projectId)
  const a = theStore().account(pid, String(accountId))
  if (isRetiredAccount(a)) throw new Error(RETIRED_DETAIL)
  if (a.cloudflare) mailGate.require()
  else requireDomainPremium(a)
  theService().closeAccount(a.id)
  const done = await theAgentDesk().finishAccount(pid, a.id, secret, {
    check: (x) => theService().check(x),
    signIn: async (kind, address) => {
      const t = await browserSignIn(kind, address)
      return { refreshToken: t.refreshToken, accessToken: t.accessToken, expiresAt: t.expiresAt }
    }
  })
  return view(done)
}

// A mail card's password or token typed on the owner's paired phone (remote.ts mail.finish, over the sealed session):
// the very same finish as the card's field on the PC, once. A sign-in with Microsoft or Google is never started from a
// phone (it would open a window on the PC; it is retired anyway).
export async function phoneFinishMail(projectId: string, kind: 'account' | 'domain', id: string, secret: string): Promise<{ label: string }> {
  if (kind === 'domain') {
    const v = await finishDomain(projectId, id, secret)
    return { label: String((v as { domain?: unknown })?.domain ?? '') }
  }
  const v = await finishSetup(projectId, id, secret)
  return { label: String((v as { address?: unknown })?.address ?? '') }
}

async function finishDomain(projectId: string, domainId: string, token: unknown) {
  mailGate.require()
  const pid = project(projectId)
  const v = await theAgentDesk().finishDomain(pid, String(domainId), token, (t, domain) => findZone(cfCtx(t), domain).catch(cfPlain))
  // A working token is back: the domain's inboxes drop their "needs reconnecting" state and read again.
  for (const a of theStore().accounts(pid).filter((x) => x.cloudflare?.domainId === String(domainId))) theService().clearInboxProblem(a.id)
  // An inbox waiting for this token carries on by itself.
  void theInboxDesk()
    .resume(pid, String(domainId))
    ?.then((r) => console.log(`[mail] inbox setup: ${r.content.map((c) => c.text).join(' ').slice(0, 300)}`))
  return v
}

// ---- Cloudflare inboxes set up by agents (mailInboxCore.ts) ----

let inboxDesk: InboxDesk | null = null
function theInboxDesk(): InboxDesk {
  if (!inboxDesk) {
    inboxDesk = createInboxDesk({
      store: theStore(),
      raise: (item) => raiseAttention(item),
      settle: (key, why) => void settleAttention((r) => sourceOf(r) === 'mail' && r.key === key, why),
      changed,
      refreshMasks,
      savedKey: savedKeys,
      ctx: cfInboxCtx,
      now: Date.now,
      // The DNS records as they were before a move (public data), next to the mail data.
      saveBackup: (name, text) => {
        const dir = path.join(dataDir(), 'dns-backups')
        fs.mkdirSync(dir, { recursive: true })
        const file = path.join(dir, name.replace(/[^A-Za-z0-9._-]/g, '_'))
        fs.writeFileSync(file, text)
        return file
      },
      forget: (accountId) => theInboxReader().forget({ id: accountId }),
      log: (line) => console.log(line)
    })
  }
  return inboxDesk
}

// A domain inbox is part of Premium: on the free plan the tool says so and nothing is added.
const premiumTool = mailGate.tool

// The agents' tools (mailTool.ts), the cards' answers, and cards left over from before.
function registerAgentMail(): void {
  const desk = theAgentDesk
  setMailToolDesk({
    add: (projectId, args, toolUseId) => desk().toolAdd(project(projectId), args, caller(toolUseId)),
    list: (projectId) => desk().toolList(project(projectId)),
    removePending: (projectId, args) => desk().toolRemovePending(project(projectId), args),
    addDomain: (projectId, args, toolUseId) => desk().toolAddDomainSaved(project(projectId), args, caller(toolUseId)),
    addDomainInbox: (projectId, args, toolUseId) => premiumTool(() => theInboxDesk().toolAddDomainInbox(project(projectId), args, caller(toolUseId))),
    undoDomainSwitch: (projectId, args, toolUseId) => theInboxDesk().toolUndoSwitch(project(projectId), args, caller(toolUseId)),
    move: (args) => desk().toolMove(args)
  })
  // Dismissing a setup card only clears it: the account still waits in the Mail tab (Finish setting up).
  // An inbox's "move the mail?" or "put it back?" card: only your own first option says yes.
  onAttentionAnswer('mail', (r) => {
    // The mail assistant's cards (rules that ask first, send / delete approvals, "While you were away").
    const assisted = assist?.answer(r)
    if (assisted) return assisted
    if (!r.key?.startsWith('mailinbox:') || r.mail) return 'app'
    const picked = (r.original.options ?? []).indexOf(r.answer ?? '')
    const work = theInboxDesk().answer(r.key, picked, r.state === 'answered' && !r.auto)
    void work?.then((out) => console.log(`[mail] inbox: ${out.content.map((c) => c.text).join(' ').slice(0, 300)}`))
    return 'app'
  })
  // Finished or removed while Evani.App was closed: those cards no longer need you. After "ready"
  // (it looks at the saved secrets, which can't be read before it).
  void app.whenReady().then(settleMailCards)
}

function settleMailCards(): void {
  const desk = theAgentDesk
  try {
    void settleAttention((r) => {
      if (sourceOf(r) !== 'mail') return false
      if (r.key?.startsWith('mailinbox:') && !r.mail) return !theInboxDesk().isWaiting(r.key)
      if (r.key?.startsWith('mailassist:')) return false // they wait in the assistant's own store (mailAssist.ts)
      if (!r.mail) return false
      try {
        return !desk().stillWaiting(r.projectId, r.mail.id)
      } catch {
        return true
      }
    }, 'It was sorted since.')
  } catch (e) {
    console.error(`[mail] couldn't tidy the setup cards: ${(e as Error).message}`)
  }
  // Test copies only (headless, VIBEDECK_MAIL_TEST=1): the tools as an agent calls them (scripts/mail-agent-ui-check.mjs).
  if (testMode) {
    ;(globalThis as any).__vibedeckMailAgentTest = {
      add: (projectId: string, args: unknown, agentId = 'orchestrator') => desk().toolAdd(project(projectId), args, agentId),
      list: (projectId: string) => desk().toolList(project(projectId)),
      removePending: (projectId: string, args: unknown) => desk().toolRemovePending(project(projectId), args),
      addDomain: (projectId: string, args: unknown, agentId = 'orchestrator') => desk().toolAddDomainSaved(project(projectId), args, agentId),
      addDomainInbox: (projectId: string, args: unknown, agentId = 'orchestrator') => premiumTool(() => theInboxDesk().toolAddDomainInbox(project(projectId), args, agentId)),
      undoDomainSwitch: (projectId: string, args: unknown, agentId = 'orchestrator') => theInboxDesk().toolUndoSwitch(project(projectId), args, agentId),
      move: (args: unknown) => desk().toolMove(args),
      // A stand-in sending service for a domain's inbox (the check's fake SMTP server).
      setSender: (domain: string, sender: DomainSender, secret: { user: string; password: string }) => {
        for (const x of theStore().domainsNamed(domain)) theStore().setSender(x.id, sender, secret)
        refreshMasks()
        for (const x of theStore().domainsNamed(domain)) changed(x.projectId)
      }
    }
  }
}

// ---- A domain's sending service, handed over by scripts/mail-ses-sender.mjs ----
// The script writes the SMTP sign-in into a file only this Windows user can open (DPAPI);
// it's read here once, saved encrypted with the other secrets, and the file is deleted.
function senderDropDir(): string {
  return testMode ? path.join(app.getPath('userData'), 'mail-sender') : path.join(process.env.APPDATA || app.getPath('appData'), 'Evani', 'mail-sender')
}

function unprotect(file: string): Promise<string> {
  const ps =
    'Add-Type -AssemblyName System.Security; $b=[IO.File]::ReadAllBytes($env:EVANI_DROP); ' +
    '$p=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
    '[Console]::Out.Write([Convert]::ToBase64String($p))'
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { env: { ...process.env, EVANI_DROP: file }, windowsHide: true, timeout: 20000 }, (err, out) => {
      if (err) reject(new Error('couldn’t open the file'))
      else resolve(Buffer.from(String(out).trim(), 'base64').toString('utf8'))
    })
  })
}

function importSenderDrops(): void {
  if (process.platform !== 'win32') return
  const dir = senderDropDir()
  let files: string[] = []
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.dpapi'))
  } catch {
    return // nothing handed over
  }
  void (async () => {
    for (const f of files) {
      const file = path.join(dir, f)
      try {
        const j = JSON.parse(await unprotect(file)) as Record<string, unknown>
        const domain = String(j.domain ?? '').toLowerCase()
        const user = String(j.user ?? '')
        const password = String(j.password ?? '')
        const host = String(j.host ?? '')
        if (!domain || !user || !password || !/^[a-z0-9.-]+$/i.test(host)) throw new Error('it isn’t a sending sign-in')
        const sender: DomainSender = {
          route: 'ses-smtp',
          host,
          port: Number(j.port) || 465,
          security: testMode && j.security === 'plain-test' ? 'plain-test' : Number(j.port) === 587 ? 'starttls' : 'tls',
          ...(j.region ? { region: String(j.region) } : {}),
          sandbox: j.sandbox !== false,
          at: Date.now()
        }
        const targets = theStore().domainsNamed(domain)
        if (!targets.length) continue // kept until that domain is added
        for (const x of targets) theStore().setSender(x.id, sender, { user, password })
        refreshMasks()
        fs.rmSync(file, { force: true })
        for (const x of targets) changed(x.projectId)
        console.log(`[mail] sending for ${domain} is set up`)
      } catch (e) {
        console.error(`[mail] couldn't use the sending sign-in in ${f}: ${(e as Error).message}`)
      }
    }
  })()
}

// ---- Requests from the window ----

function testLog(channel: string, reply: unknown): void {
  if (!testMode) return
  try {
    fs.appendFileSync(path.join(app.getPath('userData'), 'mail-ipc-test.log'), `${channel} ${JSON.stringify(reply ?? null)}\n`)
  } catch {
    // only a test aid
  }
}

function handle(channel: string, fn: (...args: any[]) => unknown): void {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!ui || ui.isDestroyed() || event.sender.id !== ui.id || untrustedSenders.has(event.sender)) throw new Error('Not allowed.')
    const reply = await fn(...args)
    testLog(channel, reply)
    return reply
  })
  registeredChannels.add(channel) // checked by the updater's smoke test
}

// The mail assistant (mailAssist.ts): prompt rules, the important-mail memory, the orchestrator's mail tools.
let assist: AssistWiring | null = null

export function registerMail(): void {
  serveMailImages(testMode) // mail safety: the mailimg:// picture address
  assist = setupMailAssist({
    store: theStore,
    service: theService,
    scopeOf: project,
    projectScopes: () => userProjects(getState().projects).map((p) => p.id),
    handle,
    send: (channel, payload) => {
      if (ui && !ui.isDestroyed()) ui.send(channel, payload)
    },
    testMode,
    headless
  })
  registerAgentMail()
  // After "ready": saving the sign-in reads the encrypted secrets, which can't be read before it.
  void app.whenReady().then(importSenderDrops)
  handle('mail:settings', () => settings())
  handle('mail:setSettings', (s) => setSettings(s))
  handle('mail:accounts', (projectId: string) => accounts(projectId))
  handle('mail:addAccount', (projectId: string, input: MailAccountInput) => addAccount(projectId, input))
  // Finishing an account or domain an agent added: from its card or the Mail tab. The secret
  // comes in here once and is never sent back (the reply is the account, as the window sees it).
  handle('mail:finishSetup', (projectId: string, accountId: string, secret: unknown) => finishSetup(projectId, accountId, secret).catch(plain))
  handle('mail:finishDomain', (projectId: string, domainId: string, token: unknown) => finishDomain(projectId, domainId, token))
  handle('mail:signInAgain', (projectId: string, accountId: string, password?: string) => signInAgain(projectId, accountId, password).catch(plain))
  handle('mail:updateAccount', (projectId: string, accountId: string, patch) => updateAccount(projectId, accountId, patch))
  // "Move to…" in an account's ⋯ menu: to another project or to EVANI AI. Only the owner changes (mailCore moveAccount).
  handle('mail:moveAccount', (projectId: string, accountId: string, to: string) => moveAccount(projectId, accountId, to))
  handle('mail:removeAccount', (projectId: string, accountId: string) => removeAccount(projectId, accountId))
  handle('mail:folders', (projectId: string, accountId: string) => theService().folders(acct(projectId, accountId)).catch(plain))
  // Live updates: a small token about the folder that is open, which changes when anything in it changed
  // (the Mail tab asks every so often while it shows, and reads the list again by itself: src/shared/mailLive.ts).
  handle('mail:poll', async (projectId: string, accountId: string, folder?: string) => {
    const token = await theService().poll(acct(projectId, accountId), folder ? folderOf(folder) : 'INBOX').catch(outboxLost(accountId))
    outboxKick(accountId) // the mailbox answers: actions that were waiting for it go now
    return token
  })
  // box: the Inbox's Focus or Other half (Focus / Other); anything else lists the whole folder.
  // filter: Evani.Mail's search filters (src/shared/mailFilter.ts); opts.showSnoozed lists snoozed rows too.
  handle('mail:list', async (projectId: string, accountId: string, folder: string, query: string, offset: number, box?: string, filter?: MailSearchFilter, opts?: { showSnoozed?: boolean }) => {
    const half = box === 'focus' || box === 'other' ? box : undefined
    const a = acct(projectId, accountId)
    const f = cleanFilter(filter)
    const page = await theService().list(a, folderOf(folder), String(query ?? '').slice(0, 200), Number(offset) || 0, half, f).catch(outboxLost(accountId))
    assist?.afterList(projectId, String(accountId), page.folder, page.query, page.offset) // new mail for the prompt rules
    outboxKick(accountId)
    // Rows with something still waiting (or refused) carry its mark (src/shared/mailOutbox.ts).
    const marked = theOutbox().decorate(a, page)
    // Evani.Mail: categories, pins and snoozes, then the conversations of every row read so far.
    const org = organizePage(a, page.folder, marked.items, opts?.showSnoozed === true)
    const listKey = `${a.id}\0${page.folder}\0${page.query}\0${half ?? ''}\0${JSON.stringify(f)}`
    const convs = conversations.add(listKey, page.offset, org.items.map((i) => threadInputOf(String(i.uid), i)))
    return { ...marked, items: org.items, ...(org.snoozed ? { snoozed: org.snoozed } : {}), convs } satisfies MailListPage
  })
  // ---- Evani.Mail ----
  // The unified Inbox: every account's Inbox in this Mail tab, newest first. next: from the last page (null: start).
  handle('mail:listUnified', async (projectId: string, next: Record<string, number> | null, opts?: { showSnoozed?: boolean }) => {
    const start = !next || typeof next !== 'object'
    const pages: MailListItem[][] = []
    const nextOut: Record<string, number> = {}
    const problems: string[] = []
    let total = 0
    let snoozed = 0
    for (const a of unifiedAccounts(projectId)) {
      const key = a.id
      const offset = start ? 0 : Number((next as Record<string, number>)[key])
      if (!start && !(offset > 0)) continue // that Inbox has no more
      try {
        const page = theOutbox().decorate(a, await theService().list(a, 'INBOX', '', offset).catch(outboxLost(a.id)))
        assist?.afterList(projectId, a.id, page.folder, page.query, page.offset)
        outboxKick(a.id)
        const org = organizePage(a, 'INBOX', page.items, opts?.showSnoozed === true)
        snoozed += org.snoozed
        total += page.total
        pages.push(org.items.map((i) => ({ ...i, accountId: a.id, folder: 'INBOX', ...(page.edition ? { edition: page.edition } : {}) })))
        if (page.hasMore) nextOut[key] = offset + 50 // pages count from the newest email, snoozed ones included
      } catch (e) {
        problems.push(`${a.name || a.address}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    const items = mergeNewest(pages, (i) => placeKey(i.accountId ?? '', i.folder ?? '', i.uid))
    const convs = conversations.add(`unified\0${project(projectId)}`, start ? 0 : 1, items.map((i) => threadInputOf(placeKey(i.accountId ?? '', i.folder ?? '', i.uid), i)))
    return { items, hasMore: Object.keys(nextOut).length > 0, next: nextOut, problems, total, ...(snoozed ? { snoozed } : {}), convs } satisfies MailMultiPage
  })
  // A search of every folder of one account (All folders in the search filters).
  handle('mail:searchAll', async (projectId: string, accountId: string, query: string, filter: MailSearchFilter, offset: number) => {
    const a = acct(projectId, accountId)
    const off = Number(offset) || 0
    const r = await theService().searchAll(a, String(query ?? '').slice(0, 200), cleanFilter(filter), off).catch(outboxLost(accountId))
    outboxKick(accountId)
    const items: MailListItem[] = []
    let snoozed = 0
    // Marks per folder (each row's own place).
    for (const folder of [...new Set(r.items.map((i) => i.folder ?? ''))]) {
      const org = organizePage(a, folder, r.items.filter((i) => i.folder === folder), true)
      snoozed += org.snoozed
      items.push(...org.items.map((i) => ({ ...i, accountId: a.id })))
    }
    items.sort((x, y) => y.date - x.date)
    const convs = conversations.add(`${a.id}\0*all\0${String(query ?? '')}\0${JSON.stringify(cleanFilter(filter))}`, off, items.map((i) => threadInputOf(placeKey(a.id, i.folder ?? '', i.uid), i)))
    return { items, hasMore: r.hasMore, next: r.hasMore ? { [a.id]: off + 50 } : {}, problems: r.problems, total: r.total, convs } satisfies MailMultiPage
  })
  // Categories, Pin to top and Snooze (kept on this computer: mailOrganizeCore.ts). rows: [{ uid, messageId }].
  handle('mail:organize', (projectId: string, accountId: string) => {
    const a = acct(projectId, accountId)
    return { categories: theOrganizer().categories(a.id), signature: theOrganizer().signature(a.id) }
  })
  handle('mail:setCategories', (projectId: string, accountId: string, list: unknown[]) => theOrganizer().setCategories(acct(projectId, accountId).id, list))
  handle('mail:categorize', (projectId: string, accountId: string, folder: string, rows: unknown, category: string | null, on: boolean) => {
    const a = acct(projectId, accountId)
    const keys = markKeys(folderOf(folder), rows)
    if (category === null) theOrganizer().clearCategories(a.id, keys)
    else theOrganizer().setCategory(a.id, keys, String(category), on === true)
    return { ok: true }
  })
  handle('mail:pinTop', (projectId: string, accountId: string, folder: string, rows: unknown, pinned: boolean) => {
    theOrganizer().setPinned(acct(projectId, accountId).id, markKeys(folderOf(folder), rows), pinned === true)
    return { ok: true }
  })
  handle('mail:snooze', (projectId: string, accountId: string, folder: string, rows: unknown, until: number) => {
    const at = Number(until) || 0
    theOrganizer().snooze(acct(projectId, accountId).id, markKeys(folderOf(folder), rows), at)
    return { ok: true }
  })
  // Focus / Other: "Always Focus / Always Other" for a sender or a whole domain (box null: forget it).
  handle('mail:focusChoose', (projectId: string, accountId: string, sender: string, box: string | null, scope: string) => {
    const a = acct(projectId, accountId)
    const b = box === 'focus' || box === 'other' ? box : null
    const r = theService().focusChoose(a, String(sender ?? '').slice(0, 320), b, scope === 'domain' ? 'domain' : 'sender')
    const overrides = theService().focus?.overrides(a)
    if (overrides) refocusMailArchive(a.id, overrides) // imported mail from that sender follows too
    return r
  })
  // The email, or { gone: true } when the mailbox says it has left that folder (the tab takes its row off
  // the list). A load that failed for any other reason is thrown with its plain reason (src/shared/mailOpen.ts).
  // edition (last, on this and the actions below): the folder's edition the window's list was read under. A
  // number from a folder rebuilt since then is never opened or acted on: { rebuilt: true } here, MAIL_REBUILT_LINE there.
  handle('mail:message', async (projectId: string, accountId: string, folder: string, uid: number, withImages: boolean, edition?: number) => {
    const v = await theService().open(acct(projectId, accountId), folderOf(folder), uidOf(uid), withImages === true, { edition: editionArg(edition) }).catch(plain)
    if (!isMailGone(v) && !isMailRebuilt(v)) assist?.opened(projectId, String(accountId), v)
    return v
  })
  // Read / unread, flag, move, archive and delete (to Trash) go through the outbox (mailOutboxCore.ts):
  // done now as before, or, when the mailbox can't be reached, kept and answered { pending: true } and
  // tried again until done. Deleting for good and folder changes are never kept: they answer as before.
  handle('mail:setSeen', (projectId: string, accountId: string, folder: string, uids: number[], seen: boolean, edition?: number) =>
    viaOutbox(projectId, accountId, { kind: seen === true ? 'seen' : 'unseen', folder: folderOf(folder), uids: uidsOf(uids), edition: editionArg(edition) })
  )
  handle('mail:setFlagged', (projectId: string, accountId: string, folder: string, uids: number[], flagged: boolean, edition?: number) =>
    viaOutbox(projectId, accountId, { kind: flagged === true ? 'flag' : 'unflag', folder: folderOf(folder), uids: uidsOf(uids), edition: editionArg(edition) })
  )
  handle('mail:move', (projectId: string, accountId: string, folder: string, uids: number[], dest: string, edition?: number) =>
    viaOutbox(projectId, accountId, { kind: 'move', folder: folderOf(folder), uids: uidsOf(uids), dest: folderOf(dest), edition: editionArg(edition) })
  )
  // What is kept for an account (how many, the marks of the folder showing, lines to show once), and the
  // two things a row that says "couldn't …" offers: Try again, or leave the email as it is.
  handle('mail:outboxState', (projectId: string, accountId: string, folder?: string) => outboxState(acct(projectId, accountId), folder ? folderOf(folder) : undefined))
  handle('mail:outboxRetry', async (projectId: string, accountId: string, id: string, folder?: string) => {
    const a = acct(projectId, accountId)
    await theOutbox().retry(a.id, String(id))
    return outboxState(a, folder ? folderOf(folder) : undefined)
  })
  handle('mail:outboxForget', (projectId: string, accountId: string, id: string, folder?: string) => {
    const a = acct(projectId, accountId)
    theOutbox().forget(a.id, String(id))
    return outboxState(a, folder ? folderOf(folder) : undefined)
  })
  // Archive, delete and folders: one service function each (mailCore). Anything that can't be
  // undone replies { confirm } first and runs only when called again with confirmed = true.
  const nameArg = (v: unknown): string => String(v ?? '').slice(0, 200)
  handle('mail:archive', (projectId: string, accountId: string, folder: string, uids: number[], edition?: number) =>
    viaOutbox(projectId, accountId, { kind: 'archive', folder: folderOf(folder), uids: uidsOf(uids), edition: editionArg(edition) })
  )
  // Delete: to Trash, through the outbox. Confirmed means "for good" (asked for in Trash): never kept for later.
  handle('mail:trash', (projectId: string, accountId: string, folder: string, uids: number[], confirmed: boolean, edition?: number) =>
    confirmed === true
      ? theService().trash(acct(projectId, accountId), folderOf(folder), uidsOf(uids), true, editionArg(edition)).catch(plain)
      : viaOutbox(projectId, accountId, { kind: 'trash', folder: folderOf(folder), uids: uidsOf(uids), edition: editionArg(edition) })
  )
  handle('mail:deleteForever', (projectId: string, accountId: string, folder: string, uids: number[], confirmed: boolean, edition?: number) =>
    theService().deleteForever(acct(projectId, accountId), folderOf(folder), uidsOf(uids), confirmed === true, editionArg(edition)).catch(plain)
  )
  handle('mail:emptyFolder', (projectId: string, accountId: string, folder: string, confirmed: boolean) =>
    theService().emptyFolder(acct(projectId, accountId), folderOf(folder), confirmed === true).catch(plain)
  )
  handle('mail:createFolder', (projectId: string, accountId: string, name: string, parent?: string) =>
    theService().createFolder(acct(projectId, accountId), nameArg(name), parent ? folderOf(parent) : undefined).catch(plain)
  )
  handle('mail:renameFolder', (projectId: string, accountId: string, folder: string, name: string) =>
    theService().renameFolder(acct(projectId, accountId), folderOf(folder), nameArg(name)).catch(plain)
  )
  handle('mail:deleteFolder', (projectId: string, accountId: string, folder: string, confirmed: boolean) =>
    theService().deleteFolder(acct(projectId, accountId), folderOf(folder), confirmed === true).catch(plain)
  )
  handle('mail:archiveFolder', (projectId: string, accountId: string, folder: string) =>
    theService().archiveFolder(acct(projectId, accountId), folderOf(folder)).catch(plain)
  )
  handle('mail:send', async (projectId: string, accountId: string, draft: MailDraft, confirmed: boolean) => {
    const r = await send(projectId, accountId, draft, confirmed)
    if ('ok' in r) assist?.sent(projectId, String(accountId), draft)
    return r
  })
  handle('mail:pickFiles', () => pickFiles())
  // Evani.Mail's composer: files dropped on it (their paths, from the window's drop) may be attached.
  handle('mail:dropFiles', (paths: unknown) => dropFiles(paths))
  handle('mail:queueSend', (projectId: string, accountId: string, draft: MailDraft, confirmed: boolean, at: unknown, undoSeconds: unknown) =>
    queueSend(projectId, accountId, draft, confirmed === true, at, undoSeconds)
  )
  // Undo (or Edit): the draft back, or null when it has already gone.
  handle('mail:takeBack', (projectId: string, accountId: string, id: string) => {
    const item = theSendQueue().take(acct(projectId, accountId).id, String(id))
    return item ? { draft: item.draft } : null
  })
  handle('mail:sendNow', async (projectId: string, accountId: string, id: string) => {
    const a = acct(projectId, accountId)
    const sent = await theSendQueue().sendNow(a.id, String(id))
    return { sent, queue: theSendQueue().views(a.id) }
  })
  handle('mail:queue', (projectId: string, accountId: string) => theSendQueue().views(acct(projectId, accountId).id))
  // Drafts: saved into the mailbox's Drafts folder as you write, thrown away on Discard.
  handle('mail:saveDraft', (projectId: string, accountId: string, draft: MailDraft) => {
    const files = (Array.isArray(draft?.attachments) ? draft.attachments : []).map(String).filter((f) => picked.has(f))
    return theService().saveDraft(acct(projectId, accountId), { ...draft, attachments: files }).catch(plain)
  })
  handle('mail:discardDraft', (projectId: string, accountId: string, messageId: string) =>
    theService().discardDraft(acct(projectId, accountId), String(messageId ?? '').slice(0, 900)).catch(plain)
  )
  handle('mail:openDraft', (projectId: string, accountId: string, folder: string, uid: number) =>
    theService().openDraft(acct(projectId, accountId), folderOf(folder), uidOf(uid)).catch(plain)
  )
  // The account's signature: typed as plain lines in the Signature box.
  handle('mail:setSignature', (projectId: string, accountId: string, sig: { text?: unknown; onNew?: unknown; onReply?: unknown }) =>
    theOrganizer().setSignature(acct(projectId, accountId).id, { html: signatureFromText(String(sig?.text ?? '')), onNew: sig?.onNew, onReply: sig?.onReply })
  )
  handle('mail:saveAttachment', (projectId: string, accountId: string, folder: string, uid: number, partId: string) => saveAttachment(projectId, accountId, folder, uid, partId))
  handle('mail:scanAttachment', (projectId: string, accountId: string, folder: string, uid: number, partId: string) => scanAttachment(projectId, accountId, folder, uid, partId)) // mail safety
  handle('mail:openAttachment', (projectId: string, accountId: string, folder: string, uid: number, partId: string, force: boolean) =>
    openAttachment(projectId, accountId, folder, uid, partId, force === true)
  ) // mail safety
  handle('mail:openLink', (url: string) => openLink(url))
  handle('mail:rules', (projectId: string, accountId: string) => theStore().rules(acct(projectId, accountId).id))
  handle('mail:setRules', (projectId: string, accountId: string, rules: Partial<MailRule>[]) => setRules(projectId, accountId, rules))
  handle('mail:runRules', (projectId: string, accountId: string) => theService().runRules(acct(projectId, accountId), 'all').catch(plain))
  // Sweep: clear out one sender's mail now, and (for the lasting kinds) add the rule that keeps doing it.
  handle('mail:sweep', (projectId: string, accountId: string, folder: string, sender: string, mode: string, action: string, target?: string) =>
    theService()
      .sweep(
        acct(projectId, accountId),
        folderOf(folder),
        String(sender ?? '').slice(0, 320),
        (['now', 'future', 'keepLatest', 'olderThan'] as const).find((m) => m === mode) ?? 'now',
        (['delete', 'archive', 'move'] as const).find((x) => x === action) ?? 'delete',
        target === undefined ? undefined : folderOf(target)
      )
      .catch(plain)
  )
  handle('mail:chatText', (projectId: string, accountId: string, folder: string, uid: number, folderName: string) =>
    theService().chatText(acct(projectId, accountId), folderOf(folder), uidOf(uid), String(folderName ?? '')).catch(plain)
  )
  handle('mail:pinData', (projectId: string, accountId: string, folder: string, uid: number, folderName: string) => pinMailToChat(projectId, accountId, folder, uid, folderName))
  handle('mail:domains', (projectId: string) => theStore().domains(project(projectId)))
  handle('mail:addDomain', (projectId: string, domain: string, token: string) => addDomain(projectId, domain, token))
  handle('mail:removeDomain', (projectId: string, domainId: string) => {
    const inboxCard = theStore().domains(project(projectId)).find((x) => x.id === String(domainId))?.inbox?.cardKey
    if (inboxCard) settleAttention((r) => sourceOf(r) === 'mail' && r.key === inboxCard, 'You removed it in the Evani.Mail tab.')
    theStore().removeDomain(project(projectId), String(domainId), { byOwner: true }) // the owner's own Remove (SAFE-45)
    refreshMasks()
    for (const note of [undefined, 'none', 'cannot-manage', 'read-only'] as const)
      settleAttention((r) => sourceOf(r) === 'mail' && r.key === setupCardKey(project(projectId), String(domainId), note), 'You removed it in the Evani.Mail tab.')
    return theStore().domains(project(projectId))
  })
  handle('mail:routing', (projectId: string, domainId: string) => {
    const { d, ctx } = domainCtx(projectId, domainId)
    return getRouting(ctx, d.zoneId, d.domain).catch(cfPlain)
  })
  handle('mail:saveRoute', async (projectId: string, domainId: string, input: CloudflareRuleInput) => {
    const { d, ctx } = domainCtx(projectId, domainId)
    await cfWrite(projectId, d.id, () => saveRule(ctx, d.zoneId, d.domain, input)).catch(cfPlain)
    return getRouting(ctx, d.zoneId, d.domain).catch(cfPlain)
  })
  handle('mail:setRouteEnabled', async (projectId: string, domainId: string, ruleId: string, enabled: boolean) => {
    const { d, ctx } = domainCtx(projectId, domainId)
    await cfWrite(projectId, d.id, () => setRuleEnabled(ctx, d.zoneId, String(ruleId), enabled === true)).catch(cfPlain)
    return getRouting(ctx, d.zoneId, d.domain).catch(cfPlain)
  })
  handle('mail:setCatchAll', async (projectId: string, domainId: string, input: { enabled: boolean; forwardTo: string }) => {
    const { d, ctx } = domainCtx(projectId, domainId)
    await cfWrite(projectId, d.id, () => setCatchAll(ctx, d.zoneId, { enabled: input?.enabled === true, forwardTo: String(input?.forwardTo ?? '') })).catch(cfPlain)
    return getRouting(ctx, d.zoneId, d.domain).catch(cfPlain)
  })
  // ---- Import old mail and the local archive (mailImport.ts) ----
  registerMailImport({
    handle,
    acct,
    allAccounts: () => mailScopes().flatMap((s) => theStore().accounts(s.id)),
    openConnection: (a) => theService().openConnection(a),
    secret: (id) => theStore().secret(id),
    microsoftClientId: () => theStore().config().microsoftClientId,
    oauthEndpoints: (p) => oauthEndpoints(p, testOAuth),
    dataDir,
    linkBase: LINK_BASE,
    testMode,
    ui: () => ui,
    // Archived mail shows like live mail: pictures through the mailimg: proxy, trackers stripped.
    safeBody: (parsed) => safeMessageBody(parsed, LINK_BASE, theMailImages(testMode)),
    // Focus / Other for imported Inbox mail: the account's own choices and Sent lookups.
    focusContext: (a) => theService().focus?.contextFor(a)
  })
  // ---- Evani.Mail's calendar (calendar.ts): calendars in each account's archive, invites in mail ----
  registerCalendar({
    handle,
    acct,
    accountsOf: (projectId) => theStore().accounts(project(projectId)),
    allAccounts: () => mailScopes().flatMap((s) => theStore().accounts(s.id)),
    dataDir,
    ui: () => ui,
    testMode,
    headless,
    attachment: (a, folder, uid, partId) => theService().attachment(a, folderOf(folder), uidOf(uid), partId),
    send: (projectId, accountId, draft, confirmed) => send(projectId, accountId, draft, confirmed)
  })
}

// At start: saved secrets are masked from the first moment (secretRedact.ts).
export function initMail(): void {
  refreshMasks()
  // Domains still waiting for a token get the key saved on this computer tried again, so a
  // card that has been waiting clears by itself. A moment after start, once cards can be raised.
  if (!headless || testMode) {
    const t = setTimeout(() => {
      theAgentDesk()
        .retryPendingDomains()
        .catch((e) => console.error(`[mail] couldn't retry the waiting domains: ${(e as Error).message}`))
      // Connected domains whose token went missing: reconnected with the saved key, or a card asks once.
      theAgentDesk()
        .healLostDomains()
        .then((n) => {
          if (n) console.log(`[mail] reconnected ${n} domain(s) using the saved Cloudflare key`)
        })
        .catch((e) => console.error(`[mail] couldn't reconnect the domains: ${(e as Error).message}`))
      // Accounts whose saved sign-in is gone (say, after moving to the new Evani.App): a card each.
      try {
        const n = theAgentDesk().healLostAccounts()
        if (n) console.log(`[mail] ${n} account(s) need signing in again`)
      } catch (e) {
        console.error(`[mail] couldn't check the accounts' sign-ins: ${(e as Error).message}`)
      }
    }, 3000)
    t.unref?.()
    // Actions kept from before (the mailbox couldn't be reached when Evani.App closed) are tried again.
    const o = setTimeout(() => {
      try {
        theOutbox().resume()
      } catch (e) {
        console.error(`[mail] couldn't pick up the actions that were waiting: ${(e as Error).message}`)
      }
    }, 3000)
    o.unref?.()
    // Emails waiting to go (Send later, or an undo time cut short by closing) go now if their time came.
    const q = setTimeout(() => {
      try {
        theSendQueue().start(everyAccount().map((a) => a.id))
      } catch (e) {
        console.error(`[mail] couldn't pick up the emails waiting to go: ${(e as Error).message}`)
      }
    }, 4000)
    q.unref?.()
    // Import old mail: imports that were running carry on (mailImport.ts).
    const r = setTimeout(resumeMailImports, 8000)
    r.unref?.()
  }
}

// A project removed from Evani.App: its accounts, secrets, caches and domains go too.
export function forgetMailProject(projectId: string): void {
  try {
    for (const a of theStore().accounts(String(projectId))) {
      theService().closeAccount(a.id)
      theService().forgetAccount(a.id) // its folders' saved records
      theOutbox().forgetAccount(a.id)
      theSendQueue().forget(a.id) // Undo send / Send later
      closeCalendarFor(a.id) // Evani.Mail's calendar
      void forgetMailArchive(a.id) // Import old mail: its archive goes too
      forgetFocus(a.id) // Focus / Other
    }
    theStore().forgetProject(String(projectId))
    refreshMasks()
  } catch (e) {
    console.error(`[mail] couldn't forget the project's mail: ${(e as Error).message}`)
  }
}

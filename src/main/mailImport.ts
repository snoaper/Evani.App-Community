// "Import old mail" and the local mail archive, Electron side (the work is in
// mailImportCore.ts and mailStoreCore.ts; types in src/shared/mailArchive.ts).
//
//   - Each project mail account can copy its old mail into its own archive in
//     userData/mail-data/archive/<account id>/ (mail-data is private: agents
//     can't read it, dataGuardCore.ts PRIVATE_ITEMS). Removing the account or
//     its project deletes the archive.
//   - It signs in the way the account already does (mailCore.ts openConnection:
//     the saved app password, or the Microsoft/Google sign-in over IMAP). For a
//     Microsoft sign-in it first asks for a Microsoft Graph token (Mail.Read);
//     that token is kept in memory only, never saved over the account's own
//     tokens, and if Microsoft says no, the import uses IMAP instead.
//   - Imports run in the background here in the main process; the Mail tab
//     gets "mail:importProgress" events. One that was running (or waiting for
//     Gmail's next day) carries on by itself a few seconds after a restart.
//   - An archived email's HTML goes through the same safe display as live mail
//     once the integration step wires MailImportWiring.safeBody (the ADAPTER
//     point: safeMessageBody and the mailimg: picture proxy, trackers
//     stripped). Until then it uses sanitizeMailHtml in a sandboxed frame.
//   - mailArchiveApi is the small API the orchestrator's mail tools call
//     (list folders, list messages, get one as plain text, search).
//   - "From a file": an Outlook data file (.pst) on this computer, read by
//     mailPstReader.ts. It needs no sign-in, so it is the one way to bring old
//     mail into a Cloudflare inbox's archive (importing online stays refused
//     there: Cloudflare keeps that inbox's mail already).
//
// Nothing here logs mail contents, addresses or sign-in details.

import { app, dialog, type WebContents } from 'electron'
import { onServiceQuit } from './serviceShutdown'
import fs from 'node:fs'
import path from 'node:path'
import { createImportManager, type GraphCtx, type ImportManager } from './mailImportCore'
import { openArchive, type MailArchive } from './mailStoreCore'
import { parseMessage, type ParsedMessage } from './mailMimeCore'
import { mailFrameDocument, mailHtmlToText, sanitizeMailHtml, textFrameBody } from './mailHtmlCore'
import type { OAuthEndpoints, OAuthProvider } from './mailOAuthCore'
import type { ImapClient } from './mailImapCore'
import { openPstFile, pstHeld } from './mailPstReader'
import { isRetiredAccount, RETIRED_DETAIL, type MailAccount } from '../shared/mail'
import type { FocusContext, FocusOverrides } from '../shared/mailFocus'
import { archiveTree, ARCHIVE_PAGE, isOutlookFile, type ArchiveFolder, type ArchiveListPage, type ArchiveMessageText, type ArchiveMessageView, type ImportOptions, type ImportPlanView, type ImportProgress, type MailArchiveApi } from '../shared/mailArchive'

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0'
const GRAPH_SCOPE = 'https://graph.microsoft.com/Mail.Read offline_access'

export interface MailImportWiring {
  handle: (channel: string, fn: (...args: any[]) => unknown) => void
  acct: (projectId: unknown, accountId: unknown) => MailAccount // checks the account is in that project
  allAccounts: () => MailAccount[]
  openConnection: (a: MailAccount) => Promise<ImapClient> // a new signed-in IMAP connection
  secret: (accountId: string) => { refreshToken?: string } | undefined
  microsoftClientId: () => string
  oauthEndpoints: (p: OAuthProvider) => OAuthEndpoints
  dataDir: () => string // userData/mail-data
  linkBase: string
  testMode: boolean
  ui: () => WebContents | null
  // ADAPTER (archive HTML -> safeMessageBody/image proxy): the integration step
  // wires this to the live Mail tab's safe display (mailSafeCore.ts and
  // mailImageCore.ts in the main folder), e.g.
  //   safeBody: (p) => safeMessageBody(p, linkBase, theMailImages(testMode))
  // so archived pictures show through the mailimg: proxy with trackers
  // stripped. Left out, archived mail uses the plain sanitiser below.
  safeBody?: (parsed: ParsedMessage) => { html: string; pictures?: number; trackersRemoved?: number }
  // Focus / Other: the account's rules context, so imported Inbox mail is sorted like live mail.
  focusContext?: (a: MailAccount) => FocusContext | undefined
}

let w: MailImportWiring | null = null
let manager: ImportManager | null = null
const archives = new Map<string, MailArchive>()
const graphTokens = new Map<string, { token: string; expiresAt: number }>() // memory only

const safeId = (id: string) => String(id).replace(/[^\w.-]/g, '_').slice(0, 100)
const archiveDir = (accountId: string) => path.join(w!.dataDir(), 'archive', safeId(accountId))
const hasArchive = (accountId: string) => archives.has(accountId) || fs.existsSync(path.join(archiveDir(accountId), 'archive.sqlite'))

function archiveFor(accountId: string): MailArchive {
  let a = archives.get(accountId)
  if (!a) {
    a = openArchive(archiveDir(accountId), { focus: () => focusContextFor(accountId) })
    archives.set(accountId, a)
    sortArchiveFocus(accountId)
  }
  return a
}

// ---- Focus / Other for imported mail ----

function focusContextFor(accountId: string): FocusContext | undefined {
  try {
    const acc = w?.allAccounts().find((x) => x.id === accountId)
    return acc && w?.focusContext ? w.focusContext(acc) : undefined
  } catch {
    return undefined
  }
}

// "Sort everything": an archive's Inbox mail not sorted yet, in batches, once, without holding up the window.
const focusSorting = new Set<string>()
function sortArchiveFocus(accountId: string): void {
  if (focusSorting.has(accountId) || !w?.focusContext) return
  focusSorting.add(accountId)
  let total = 0
  const step = () => {
    const a = archives.get(accountId)
    let n = 0
    try {
      n = a ? a.sortFocus(200) : 0
    } catch (e) {
      console.error(`[mail import] couldn't sort imported mail: ${(e as Error).message}`)
    }
    total += n
    if (n) setTimeout(step, 50).unref?.()
    else {
      focusSorting.delete(accountId)
      if (total) console.log(`[mail import] sorted ${total} imported Inbox email(s) into Focus / Other`)
    }
  }
  setTimeout(step, 0).unref?.()
}

// A changed "Always Focus / Always Other": imported mail from that sender follows too.
export function refocusMailArchive(accountId: string, overrides: FocusOverrides): void {
  if (!w || !hasArchive(accountId)) return
  try {
    if (archiveFor(accountId).resortFocus(overrides)) sortArchiveFocus(accountId)
  } catch (e) {
    console.error(`[mail import] couldn't re-sort imported mail: ${(e as Error).message}`)
  }
}

// Test copies: wait until an archive's background sorting is done.
export const archiveFocusIdle = (accountId: string): boolean => !focusSorting.has(accountId)

// A Microsoft Graph token from the account's Microsoft sign-in (null: use IMAP).
async function graphFor(a: MailAccount): Promise<GraphCtx | null> {
  if (a.signIn !== 'microsoft' || !w) return null
  const testGraph = w.testMode ? process.env.VIBEDECK_MAIL_TEST_GRAPH : undefined
  if (w.testMode && !testGraph) return null
  const refreshToken = w.secret(a.id)?.refreshToken
  const clientId = w.microsoftClientId()
  if (!refreshToken || !clientId) return null
  const ep = w.oauthEndpoints('microsoft')
  const token = async (fresh = false): Promise<string> => {
    const had = graphTokens.get(a.id)
    if (!fresh && had && had.expiresAt - 5 * 60_000 > Date.now()) return had.token
    const res = await fetch(ep.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ client_id: clientId, grant_type: 'refresh_token', refresh_token: refreshToken, scope: GRAPH_SCOPE }).toString(),
      signal: AbortSignal.timeout(30_000)
    })
    const body: any = await res.json().catch(() => null)
    if (!res.ok || !body?.access_token) throw new Error('Microsoft didn’t give a Graph sign-in.')
    // Only the access token is kept, in memory; a new refresh token from this request is not saved.
    const t = { token: String(body.access_token), expiresAt: Date.now() + (Number(body.expires_in) > 0 ? Number(body.expires_in) : 3600) * 1000 }
    graphTokens.set(a.id, t)
    return t.token
  }
  try {
    await token()
  } catch {
    return null // no Graph permission for this sign-in: IMAP it is
  }
  return { base: testGraph ?? GRAPH_BASE, token, fetch: globalThis.fetch as unknown as GraphCtx['fetch'] }
}

function theManager(): ImportManager {
  if (!manager) {
    manager = createImportManager({
      archive: archiveFor,
      imap: (a) => w!.openConnection(a),
      graph: graphFor,
      openFile: openPstFile,
      onProgress: (p) => {
        if (p.state === 'done') sortArchiveFocus(p.accountId) // Focus / Other: anything the import couldn't sort yet
        if (p.method === 'pst' && p.state !== 'running' && p.state !== 'planning' && pstHeld.count) {
          console.log(`[mail import] the Outlook file reader noted ${pstHeld.count} problem(s) (details held back: they can hold mail text)`)
          pstHeld.count = 0
        }
        const ui = w?.ui()
        if (ui && !ui.isDestroyed()) ui.send('mail:importProgress', p)
      },
      log: (line) => console.log(line)
    })
  }
  return manager
}

const plainError = (e: unknown): never => {
  throw new Error(e instanceof Error ? e.message : String(e))
}

// Importing online (IMAP, Gmail, Graph) needs a mail account; a file (fromFile) needs no
// sign-in, so a Cloudflare inbox (and a retired account) can take one into its archive.
function importable(a: MailAccount, fromFile = false): MailAccount {
  if (a.cloudflare && !fromFile) throw new Error('This inbox’s mail is kept by Cloudflare already; importing is for mail accounts.')
  if (a.setup) throw new Error('Finish signing in to this account first.')
  if (isRetiredAccount(a) && !fromFile) throw new Error(RETIRED_DETAIL) // domain-only: kept, not synced
  return a
}

// A file the import may read: an Outlook data file that is there. (Its name and path stay out of the log.)
function outlookFile(file: unknown): string {
  const f = String(file ?? '').trim().replace(/^"(.*)"$/, '$1')
  if (!f || !isOutlookFile(f) || !path.isAbsolute(f)) throw new Error('Pick an Outlook data file (a .pst file).')
  let st: fs.Stats
  try {
    st = fs.statSync(f)
  } catch {
    throw new Error('That file isn’t there. Check where it was saved and pick it again.')
  }
  if (!st.isFile() || st.size < 512) throw new Error('That isn’t an Outlook data file, or it’s empty.')
  return f
}

const savedFile = (accountId: string): string | undefined => (hasArchive(accountId) ? theManager().status(accountId)?.options.file : undefined)

async function pickFile(): Promise<string | null> {
  if (w!.testMode) return process.env.VIBEDECK_MAIL_TEST_PST || null
  const res = await dialog.showOpenDialog({
    title: 'Pick an Outlook data file',
    filters: [{ name: 'Outlook data file', extensions: ['pst'] }],
    properties: ['openFile']
  })
  return res.canceled || !res.filePaths[0] ? null : res.filePaths[0]
}

// ---- Reading the archive ----

function folders(accountId: string): ArchiveFolder[] {
  return hasArchive(accountId) ? archiveTree(archiveFor(accountId).folders()) : []
}

const emptyPage = (folder: string, query: string): ArchiveListPage => ({ folder, query, offset: 0, limit: ARCHIVE_PAGE, total: 0, items: [], hasMore: false })

function listOrSearch(accountId: string, folder: unknown, query: unknown, offset: unknown, limit: unknown = ARCHIVE_PAGE): ArchiveListPage {
  const f = String(folder ?? '').slice(0, 1000)
  const q = String(query ?? '').trim().slice(0, 300)
  if (!hasArchive(accountId)) return emptyPage(f, q)
  const a = archiveFor(accountId)
  const off = Math.max(0, Math.floor(Number(offset)) || 0)
  const lim = Math.min(200, Math.max(1, Math.floor(Number(limit)) || ARCHIVE_PAGE))
  return q ? a.search(q, { folder: f, offset: off, limit: lim }) : a.list(f, off, lim)
}

function readOne(accountId: string, id: unknown) {
  if (!hasArchive(accountId)) return null
  const a = archiveFor(accountId)
  const row = a.get(Math.floor(Number(id)))
  const raw = row ? a.raw(row.id) : null
  return row && raw ? { row, parsed: parseMessage(raw) } : null
}

function messageView(accountId: string, id: unknown): ArchiveMessageView {
  const r = readOne(accountId, id)
  if (!r) throw new Error('That email isn’t in the archive.')
  const { row, parsed } = r
  let html: string
  let blocked = 0
  let pictures: number | undefined
  let trackersRemoved: number | undefined
  if (w!.safeBody) {
    // ADAPTER (archive HTML -> safeMessageBody/image proxy): the same safe display as live mail.
    const s = w!.safeBody(parsed)
    html = s.html
    pictures = s.pictures
    trackersRemoved = s.trackersRemoved
  } else if (parsed.html) {
    // Until the adapter is wired: the plain sanitiser (its frame has no network,
    // so pictures from the internet can't load yet; pictures inside the email do).
    const cid = new Map<string, string>()
    for (const att of parsed.attachments) {
      if (att.contentId && /^image\/(png|jpe?g|gif|webp|bmp)$/.test(att.contentType) && att.size < 3 * 1024 * 1024) cid.set(att.contentId, `data:${att.contentType};base64,${att.data.toString('base64')}`)
    }
    const s = sanitizeMailHtml(parsed.html, { linkBase: w!.linkBase, cid })
    html = mailFrameDocument(s.html)
    blocked = s.blocked
  } else html = mailFrameDocument(textFrameBody(parsed.text))
  return {
    ...row.item,
    cc: row.cc,
    replyTo: row.replyTo,
    html,
    text: parsed.text || (parsed.html ? mailHtmlToText(parsed.html) : ''),
    blockedImages: blocked,
    pictures,
    trackersRemoved,
    attachments: row.attachments.map(({ part: _p, ...att }) => att)
  }
}

function messageText(accountId: string, id: unknown): ArchiveMessageText | null {
  const r = readOne(accountId, id)
  if (!r) return null
  const { row, parsed } = r
  return {
    ...row.item,
    cc: row.cc,
    text: parsed.text || (parsed.html ? mailHtmlToText(parsed.html) : ''),
    attachments: row.attachments.map(({ part: _p, ...att }) => att)
  }
}

async function saveAttachment(accountId: string, id: unknown, attachmentId: unknown): Promise<string | null> {
  const r = hasArchive(accountId) ? archiveFor(accountId).get(Math.floor(Number(id))) : null
  const att = r?.attachments.find((x) => x.id === String(attachmentId))
  const file = att ? archiveFor(accountId).attachmentFile(att.id) : null
  if (!att || !file) throw new Error('That attachment isn’t in the archive.')
  const safeName = att.name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 180) || 'attachment'
  let target: string
  if (w!.testMode) {
    const dir = process.env.VIBEDECK_MAIL_TEST_SAVE
    if (!dir) return null
    target = path.join(dir, safeName)
  } else {
    const res = await dialog.showSaveDialog({ title: 'Save attachment', defaultPath: path.join(app.getPath('downloads'), safeName) })
    if (res.canceled || !res.filePath) return null
    target = res.filePath
  }
  fs.copyFileSync(file, target)
  return target
}

// ---- What the orchestrator's mail tools call ----

export const mailArchiveApi: MailArchiveApi = {
  listFolders: (projectId, accountId) => folders(w!.acct(projectId, accountId).id),
  listMessages: (projectId, accountId, opts = {}) => listOrSearch(w!.acct(projectId, accountId).id, opts.folder, '', opts.offset, opts.limit),
  getMessage: (projectId, accountId, id) => messageText(w!.acct(projectId, accountId).id, id),
  search: (projectId, accountId, query, opts = {}) => listOrSearch(w!.acct(projectId, accountId).id, opts.folder, query, opts.offset, opts.limit)
}

// ---- The wiring ----

export function registerMailImport(wiring: MailImportWiring): void {
  w = wiring
  const { handle, acct } = wiring
  const id = (projectId: unknown, accountId: unknown) => acct(projectId, accountId).id
  handle('mail:importPlan', (projectId: string, accountId: string): Promise<ImportPlanView> => theManager().plan(importable(acct(projectId, accountId))).catch(plainError))
  handle('mail:importPickFile', (projectId: string, accountId: string): Promise<string | null> => {
    importable(acct(projectId, accountId), true)
    return pickFile()
  })
  handle('mail:importPlanFile', (projectId: string, accountId: string, file: string): ImportPlanView => {
    try {
      return theManager().planFile(importable(acct(projectId, accountId), true), outlookFile(file))
    } catch (e) {
      return plainError(e)
    }
  })
  handle('mail:importStart', (projectId: string, accountId: string, options: Partial<ImportOptions>): ImportProgress => {
    const o = options ?? {}
    if (o.file !== undefined) return theManager().start(importable(acct(projectId, accountId), true), { ...o, file: outlookFile(o.file) })
    return theManager().start(importable(acct(projectId, accountId)), o)
  })
  handle('mail:importPause', (projectId: string, accountId: string) => theManager().pause(id(projectId, accountId)))
  handle('mail:importResume', (projectId: string, accountId: string) => {
    const a = acct(projectId, accountId)
    return theManager().resume(importable(a, !!savedFile(a.id)))
  })
  handle('mail:importCancel', (projectId: string, accountId: string) => theManager().cancel(id(projectId, accountId)))
  handle('mail:importStatus', (projectId: string, accountId: string) => {
    const a = id(projectId, accountId)
    return hasArchive(a) ? theManager().status(a) : null
  })
  handle('mail:archiveFolders', (projectId: string, accountId: string) => folders(id(projectId, accountId)))
  handle('mail:archiveList', (projectId: string, accountId: string, folder: string, query: string, offset: number) => listOrSearch(id(projectId, accountId), folder, query, offset))
  handle('mail:archiveMessage', (projectId: string, accountId: string, messageId: number) => messageView(id(projectId, accountId), messageId))
  handle('mail:archiveSaveAttachment', (projectId: string, accountId: string, messageId: number, attachmentId: string) => saveAttachment(id(projectId, accountId), messageId, attachmentId))
  onServiceQuit('mail imports', () => manager?.shutdown())
  onServiceQuit('mail archives', () => {
    for (const a of archives.values()) a.close()
    archives.clear()
  })
}

// After a start: imports that were running carry on by themselves.
export function resumeMailImports(): void {
  if (!w) return
  try {
    const accounts = w.allAccounts().filter((a) => !a.setup && hasArchive(a.id) && ((!a.cloudflare && !isRetiredAccount(a)) || !!savedFile(a.id)))
    const resumed = theManager().resumeAll(accounts)
    if (resumed.length) console.log(`[mail import] carrying on with ${resumed.length} import${resumed.length === 1 ? '' : 's'}`)
  } catch (e) {
    console.error(`[mail import] couldn't carry on the imports: ${(e as Error).message}`)
  }
}

// An account removed (or its project): its import stops and its archive is deleted.
export async function forgetMailArchive(accountId: string): Promise<void> {
  if (!w) return
  try {
    await manager?.forget(accountId)
    archives.get(accountId)?.close()
    archives.delete(accountId)
    graphTokens.delete(accountId)
    fs.rmSync(archiveDir(accountId), { recursive: true, force: true })
  } catch (e) {
    console.error(`[mail import] couldn't delete an archive: ${(e as Error).message}`)
  }
}

// The Mail tab's shared parts (no Electron, no React): the types the window
// and the main process exchange, the providers you can add, and small pure
// helpers (rules, reply subjects, addresses, which "From" to reply as).
//
// Nothing here ever holds a password or token: those stay in the main process
// (src/main/mail.ts) and its encrypted file. The window only sees what's below.

// Mail accounts are filed under a scope: a project's id, or EVANI AI's own (her Mail tab, in her view).
// Project ids are generated, so none is ever 'tess'.
export const TESS_MAIL_SCOPE = 'tess'
export const TESS_MAIL_NAME = 'EVANI AI'
// The scope an id or name points at (case ignored); undefined when it matches none, or several names.
export function pickMailScope(want: string, scopes: { id: string; name: string }[]): { id: string; name: string } | undefined {
  const w = want.trim().toLowerCase()
  if (!w) return undefined
  const byId = scopes.find((s) => s.id.toLowerCase() === w)
  if (byId) return byId
  // "Evani" is short for EVANI AI; the old name "Tess" still works through the scope id (kept as 'tess').
  const named = w === 'evani' ? TESS_MAIL_NAME.toLowerCase() : w
  const byName = scopes.filter((s) => s.name.trim().toLowerCase() === named)
  return byName.length === 1 ? byName[0] : undefined
}

// ---- Providers ----

// How an account signs in. New kinds can be added here later.
// 'cloudflare': a Cloudflare inbox on your own domain (mailCfInboxCore.ts), read with its domain's token.
export type MailSignIn = 'password' | 'microsoft' | 'google' | 'cloudflare'

// tls: encrypted from the start (993, 465). starttls: plain hello, then encrypted
// (587). plain-test: no encryption at all, only for a test copy of Evani.App
// talking to the stand-in mail server on this computer (scripts/fakeMail.mjs).
export type MailSecurity = 'tls' | 'starttls' | 'plain-test'

export interface MailServer {
  host: string
  port: number
  security: MailSecurity
}

export type MailProviderId = 'gmail' | 'outlook' | 'icloud' | 'yahoo' | 'fastmail' | 'gmail-google' | 'other' | 'cloudflare'

export interface MailProviderPreset {
  id: MailProviderId
  label: string
  signIn: MailSignIn
  imap?: MailServer
  smtp?: MailServer
  saveSent: boolean // Evani.App saves a copy in Sent (Gmail and Outlook do it themselves)
  note: string // one plain line shown when you pick it
  advanced?: boolean
  // No longer offered: only accounts on your own domain can be added (Premium). Existing ones
  // stay stored, untouched, and show as RETIRED_LINE with no syncing (isRetiredAccount).
  retired?: boolean
}

export const MAIL_PROVIDERS: MailProviderPreset[] = [
  {
    id: 'gmail',
    retired: true,
    label: 'Gmail',
    signIn: 'password',
    imap: { host: 'imap.gmail.com', port: 993, security: 'tls' },
    smtp: { host: 'smtp.gmail.com', port: 465, security: 'tls' },
    saveSent: false,
    note: 'Gmail needs 2-step verification turned on and an app password (Google Account → Security → App passwords). Use that 16-letter app password here, not your normal password.'
  },
  {
    id: 'outlook',
    retired: true,
    label: 'Outlook, Hotmail or Microsoft 365',
    signIn: 'microsoft',
    imap: { host: 'outlook.office365.com', port: 993, security: 'tls' },
    smtp: { host: 'smtp.office365.com', port: 587, security: 'starttls' },
    saveSent: false,
    note: 'You sign in with Microsoft in your web browser. Evani.App never sees your Microsoft password.'
  },
  {
    id: 'icloud',
    retired: true,
    label: 'iCloud Mail',
    signIn: 'password',
    imap: { host: 'imap.mail.me.com', port: 993, security: 'tls' },
    smtp: { host: 'smtp.mail.me.com', port: 587, security: 'starttls' },
    saveSent: true,
    note: 'iCloud needs an app-specific password (appleid.apple.com → Sign-In and Security → App-Specific Passwords).'
  },
  {
    id: 'yahoo',
    retired: true,
    label: 'Yahoo Mail',
    signIn: 'password',
    imap: { host: 'imap.mail.yahoo.com', port: 993, security: 'tls' },
    smtp: { host: 'smtp.mail.yahoo.com', port: 465, security: 'tls' },
    saveSent: true,
    note: 'Yahoo needs an app password (Account Info → Account security → Generate app password).'
  },
  {
    id: 'fastmail',
    label: 'Fastmail',
    signIn: 'password',
    imap: { host: 'imap.fastmail.com', port: 993, security: 'tls' },
    smtp: { host: 'smtp.fastmail.com', port: 465, security: 'tls' },
    saveSent: true,
    note: 'Fastmail needs an app password (Settings → Privacy & Security → App passwords).'
  },
  {
    id: 'other',
    label: 'Your own domain (enter its mail servers)',
    signIn: 'password',
    saveSent: true,
    note: 'An address on your own domain, like you@yourshop.com. Your mail host’s help pages list its IMAP (incoming) and SMTP (outgoing) servers.'
  },
  {
    id: 'gmail-google',
    retired: true,
    label: 'Gmail: sign in with Google (advanced)',
    signIn: 'google',
    imap: { host: 'imap.gmail.com', port: 993, security: 'tls' },
    smtp: { host: 'smtp.gmail.com', port: 465, security: 'tls' },
    saveSent: false,
    advanced: true,
    note: 'Needs your own Google sign-in key. The app password option above is simpler.'
  }
]

export const providerPreset = (id: string): MailProviderPreset | undefined => MAIL_PROVIDERS.find((p) => p.id === id)

// ---- Domain accounts only ----

// What can be added now: an address on your own domain with its own IMAP/SMTP servers
// ('other'), or a Cloudflare domain and its inboxes (mail_add_domain / mail_add_domain_inbox).
export const ADDABLE_PROVIDERS: MailProviderId[] = ['other']

// Free webmail: an address here isn't on your own domain.
export const PUBLIC_MAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'outlook.co.uk', 'hotmail.com', 'hotmail.co.uk', 'live.com', 'live.co.uk', 'msn.com',
  'icloud.com', 'me.com', 'mac.com', 'yahoo.com', 'yahoo.co.uk', 'ymail.com', 'rocketmail.com', 'aol.com', 'gmx.com', 'gmx.net',
  'mail.com', 'proton.me', 'protonmail.com', 'zoho.com', 'yandex.com', 'fastmail.com', 'fastmail.fm'
])

export const addressDomain = (address: string): string => String(address ?? '').trim().toLowerCase().split('@').pop() ?? ''
export const isPublicMailAddress = (address: string): boolean => PUBLIC_MAIL_DOMAINS.has(addressDomain(address))

export const RETIRED_LINE = 'No longer supported — remove or keep'
export const RETIRED_DETAIL =
  'Gmail and Microsoft accounts are no longer supported: only email on your own domain can be used. It’s kept as it was (nothing is deleted) but doesn’t sync. Remove it, or keep it for now.'
export const DOMAIN_ONLY_LINE = 'Only email on your own domain can be added (like you@yourshop.com). Gmail, Outlook and other free webmail accounts aren’t supported.'

// An account added before domain-only: Gmail, Microsoft (Outlook, Hotmail, 365) or another free
// webmail address. Its data stays stored; it just doesn't sync or send.
export function isRetiredAccount(a: { provider: string; signIn?: string; address: string; cloudflare?: unknown } | null | undefined): boolean {
  if (!a || a.cloudflare) return false
  if (providerPreset(a.provider)?.retired) return true
  if (a.signIn === 'microsoft' || a.signIn === 'google') return true
  return isPublicMailAddress(a.address)
}

// Why a new account can't be added (or nothing): only an address on your own domain.
export function domainAccountProblem(input: { provider: string; address: string }): string | undefined {
  if (!ADDABLE_PROVIDERS.includes(input.provider as MailProviderId)) return DOMAIN_ONLY_LINE
  if (isPublicMailAddress(input.address)) return DOMAIN_ONLY_LINE
  return undefined
}

// ---- Accounts ----

// One account, as saved and as the window sees it. Never a password or token.
export interface MailAccount {
  id: string
  projectId: string
  name: string // what you call it, e.g. "Shop support"
  address: string // its email address
  provider: MailProviderId
  signIn: MailSignIn
  username: string // usually the address
  imap: MailServer
  smtp: MailServer
  sendAs: string[] // other "From" addresses you can send as (e.g. a Cloudflare domain address)
  saveSent: boolean
  sendConfirmed: boolean // you've said yes to sending from it once
  addedAt: number
  // Added by an agent (mail_add_account) and waiting for you to sign in: you enter the
  // password on a card (or in the Mail tab), never in the chat. Gone once it connects.
  setup?: MailSetup
  // A Cloudflare inbox (provider 'cloudflare'): mail your domain's Worker stored, read through
  // Cloudflare's API with that domain's token. No password of its own.
  cloudflare?: { domainId: string }
  // Project sync's own name for this exact account, the same on every PC it is synced to (SAFE-45, mailSyncCore.ts).
  syncId?: string
}

// Its mail can be read but not answered yet: Cloudflare keeps no sending account for it.
export const INBOX_SEND_LINE = 'Replies need a sending service; ask me to set one up.'
// It has no sign-in of its own.
export const CF_INBOX_SIGNIN = 'This inbox uses its domain’s Cloudflare key.'
export const isCloudflareInbox = (a: Pick<MailAccount, 'cloudflare'> | undefined | null): boolean => !!a?.cloudflare

// How a Cloudflare inbox sends: its domain's sending service (Amazon SES over SMTP). The SMTP
// user name and password live with the other secrets (encrypted), never here.
export interface DomainSender {
  route: 'ses-smtp'
  host: string // email-smtp.<region>.amazonaws.com (a stand-in in tests)
  port: number // 465: encrypted from the start
  security: 'tls' | 'starttls' | 'plain-test'
  region?: string
  sandbox: boolean // Amazon SES's sandbox: mail only reaches addresses verified with it
  at: number
}
// Shown while the sending service is in its test mode (Amazon SES's sandbox).
export const SENDER_SANDBOX_LINE = 'Sending is in test mode for now: it only reaches addresses verified with the sending service.'

export interface MailSetup {
  agentId: string // 'orchestrator' or a worker's id
  at: number
}

// What the Mail tab and the agents' list show: signed in and working, waiting for
// you to sign in, or the last connection failed.
export type MailAccountStatus = 'connected' | 'needs-sign-in' | 'error'

export interface MailAccountView extends MailAccount {
  hasSecret: boolean // a password or sign-in is saved for it
  status: MailAccountStatus
  inboxUnread?: number
  problem?: string // the last connection problem, in plain words
  needsReconnect?: boolean // a Cloudflare inbox whose domain token is missing or refused: the tab offers to reconnect it
  canSend?: boolean // a Cloudflare inbox whose domain has a sending service (other accounts always send)
  sendNote?: string // a plain line about sending (SENDER_SANDBOX_LINE while in test mode)
  retired?: boolean // Gmail, Microsoft or other webmail added before domain-only: kept, not synced (RETIRED_LINE)
}

// A Cloudflare inbox is read with its domain's Cloudflare token. When that token is missing or
// Cloudflare no longer accepts it, this is what the Mail tab says (with a "Reconnect" entry).
export const INBOX_RECONNECT_LINE = 'Evani.App can’t reach this inbox right now: the Cloudflare connection needs reconnecting.'

export const accountStatus = (a: { hasSecret: boolean; problem?: string }): MailAccountStatus =>
  !a.hasSecret ? 'needs-sign-in' : a.problem ? 'error' : 'connected'

// What you type to finish signing in, in plain words.
export function secretWord(provider: MailProviderId | string): string {
  return provider === 'other' ? 'password' : 'app password'
}

// A "needs you" card to finish setting up an account or domain an agent added
// (src/main/mailAgentCore.ts). Never holds the secret: you type it on the card and it
// goes straight to the main process (mail:finishSetup), never back to the window.
export interface MailSetupCard {
  kind: 'account' | 'domain'
  id: string // the account's or domain's id
  label: string // the address or domain
  signIn: MailSignIn | 'cloudflare'
  provider: string // the provider's plain name
}

// What the add-account form sends. The password goes to the main process once
// and is never sent back.
export interface MailAccountInput {
  name: string
  address: string
  provider: MailProviderId
  username?: string
  password?: string
  imap?: MailServer
  smtp?: MailServer
  sendAs?: string[]
  saveSent?: boolean
  clientId?: string // Microsoft or Google sign-in key (not a secret)
  clientSecret?: string // Google's "client secret" (kept with the passwords)
}

export interface MailSettingsView {
  microsoftClientId: string
  googleClientId: string
  googleSecretSaved: boolean
  encryption: boolean // this computer can encrypt saved passwords
  testMode?: boolean
}

// ---- Folders and messages ----

export type MailSpecial = 'inbox' | 'sent' | 'drafts' | 'trash' | 'junk' | 'archive' | 'all' | 'flagged'

export interface MailFolder {
  path: string // the server's name for it (send this back)
  name: string // readable last part
  depth: number
  special?: MailSpecial
  selectable: boolean
  unread?: number
}

export interface MailAddress {
  name?: string
  address: string
}

export interface MailListItem {
  uid: number
  from: MailAddress[]
  to: MailAddress[]
  subject: string
  date: number // ms
  seen: boolean
  flagged: boolean
  hasAttachments: boolean
  size: number
  scam?: import('./mailScamCore').ScamSummary // mail safety: only on caution and likely-scam emails (the list's small marker)
  focus?: { box: import('./mailFocus').FocusBox; reason: string } // Inbox only: Focus or Other and why (missing = not sorted yet, counts as Focus)
  pending?: import('./mailOutbox').MailPending // something you did to it that has not reached the mailbox yet, or was refused (src/shared/mailOutbox.ts)
  // Evani.Mail (src/shared/mailThreads.ts, mailOrganize.ts): what conversations and the sorting marks need.
  messageId?: string
  inReplyTo?: string
  conv?: string // its conversation's id in this list (the main process groups them)
  cats?: string[] // colour category ids
  pinned?: number // Pin to top: when
  snoozedUntil?: number // only when snoozed rows are shown
  // A row of a list made from several places (the unified Inbox, a search of every folder): where it is.
  accountId?: string
  folder?: string
  edition?: number
}

// The Inbox's Focus / Other toggle (mailFocusCore.ts): which box this page shows and the unread counts.
export interface MailFocusInfo {
  box: import('./mailFocus').FocusBox
  otherUnread: number
  focusUnread: number
  sorting: number // older Inbox mail still being sorted in the background
}

export interface MailListPage {
  folder: string
  query: string
  offset: number
  total: number
  items: MailListItem[]
  hasMore: boolean
  rules?: MailRulesResult // rules run on new mail as this page loaded
  focus?: MailFocusInfo // the Inbox without a search, when its Focus / Other store is open
  // The folder's edition these rows' numbers belong to (src/shared/mailIdentity.ts): sent back with
  // every open and action, so a number from a rebuilt folder never reaches another email.
  edition?: number
  syncedAt?: number // when the mailbox last answered a read of this folder's list (ms)
  // Most of the folder had gone since it was last read, and a second read agreed (src/shared/mailBrake.ts).
  checkedTwice?: true
  snoozed?: number // rows of this page left out because they are snoozed (src/shared/mailOrganize.ts)
  // Conversations (src/shared/mailThreads.ts): row uid -> conversation id for every row of this list read
  // so far (all pages: a later page can join an earlier row to a conversation).
  convs?: Record<string, string>
}

// A list made from several places at once (src/main/mail.ts): the unified Inbox of every account, or
// a search of every folder of one account. Rows say where they are (accountId, folder, edition).
export interface MailMultiPage {
  items: MailListItem[]
  hasMore: boolean
  next: Record<string, number> // per account id: the offset of its next page (left out: it has no more)
  problems: string[] // places that couldn't be read, in plain words
  total: number
  snoozed?: number
  convs?: Record<string, string> // row key ("<accountId>\0<folder>\0<uid>") -> conversation id
}

// The row key of a list made from several places.
export const placeKey = (accountId: string, folder: string, uid: number): string => `${accountId}\0${folder}\0${uid}`

export interface MailAttachmentInfo {
  id: string // its part number
  name: string
  size: number
  contentType: string
}

export interface MailMessageView {
  folder: string
  uid: number
  edition?: number // the folder's edition its number belongs to (src/shared/mailIdentity.ts)
  subject: string
  from: MailAddress[]
  to: MailAddress[]
  cc: MailAddress[]
  replyTo: MailAddress[]
  date: number
  messageId: string
  html?: string // already made safe (mailHtmlCore.ts); remote pictures blocked unless loaded
  text: string
  blockedImages: number // remote pictures held back
  imagesLoaded: boolean
  attachments: MailAttachmentInfo[]
  replyFrom: string // the address to reply as (the one it was sent to, when it's one of yours)
  scam?: import('./mailScamCore').ScamSummary // mail safety: the scam score and its plain reasons
  trackersRemoved?: number // mail safety: tracking pictures that were never fetched
}

export type MailComposeMode = 'new' | 'reply' | 'replyAll' | 'forward'

export interface MailDraft {
  from: string
  to: string
  cc: string
  subject: string
  text: string
  mode: MailComposeMode
  original?: { folder: string; uid: number } // the message replied to or forwarded
  attachments?: string[] // files on this computer you picked (full paths)
  // Evani.Mail's rich composer (src/shared/mailCompose.ts): the email as HTML, already through
  // DOMPurify in the window; text is then only a fallback (the plain part is made from the HTML).
  html?: string
  messageId?: string // the draft's own Message-ID: its copies in Drafts go once it is sent
  draftOf?: { folder: string; uid: number } // a saved draft opened again: the files it carries go with it
  carried?: string[] // which of draftOf's files (by name) still go; left out: all of them
  // Evani.Mail's calendar: a meeting answer (iMIP, src/main/calendarInviteCore.ts) sent as a text/calendar part
  calendar?: { method: 'REPLY' | 'REQUEST' | 'CANCEL'; ics: string }
}

export interface MailSendResult {
  ok: true
  messageId: string
  savedToSent: boolean
}

// ---- Archive, delete and folders (mailCore.ts; the orchestrator's tools will call the same) ----

// A Cloudflare inbox (own domain) can be read but not sent from yet.
export const INBOX_NO_SEND = 'This address can receive but not send yet.'

// The one-word state each account shows under its address in the Mail tab's list, so you can
// tell at a glance which accounts fully work, which only receive, and which need you.
export type MailAccountBadgeTone = 'ok' | 'limited' | 'needs-you' | 'problem'
export interface MailAccountBadge {
  label: string
  tone: MailAccountBadgeTone
  detail: string // the hover line, in plain words
}
export function accountBadge(
  a: Pick<MailAccountView, 'status' | 'cloudflare' | 'canSend' | 'problem' | 'needsReconnect' | 'sendNote' | 'retired'>
): MailAccountBadge {
  if (a.retired) return { label: 'No longer supported', tone: 'problem', detail: RETIRED_DETAIL }
  if (a.status === 'needs-sign-in') return { label: 'Needs sign-in', tone: 'needs-you', detail: 'Sign in to this account to read and send its mail.' }
  if (a.needsReconnect) return { label: 'Needs reconnecting', tone: 'needs-you', detail: INBOX_RECONNECT_LINE }
  if (a.status === 'error') return { label: 'Not connecting', tone: 'problem', detail: a.problem || 'The last try to reach this account failed.' }
  if (a.cloudflare && a.canSend !== true) return { label: 'Receives only', tone: 'limited', detail: INBOX_NO_SEND }
  if (a.sendNote) return { label: 'Connected (sending in test mode)', tone: 'ok', detail: a.sendNote }
  return { label: 'Connected', tone: 'ok', detail: 'Receives and sends mail.' }
}

// What a change that can't be undone would do, in plain words, before it's done. The Mail tab
// shows it as a confirm; the action runs only when asked again with confirmed = true.
export interface MailConfirm {
  title: string // "Delete 3 emails forever?"
  detail: string // the concrete effect
  action: string // the button: "Delete forever"
  count: number // emails it touches
}

// Done (note: one plain line saying what happened), or a confirm to show first.
export type MailActionResult = { ok: true; note: string; count: number; folder?: string } | { confirm: MailConfirm }

export const needsConfirm = (r: MailActionResult): r is { confirm: MailConfirm } => 'confirm' in r

// Special folders keep their names and place: no rename, delete or archive.
export const fixedFolder = (f: Pick<MailFolder, 'path' | 'special'> | undefined): boolean => !!f && (!!f.special || f.path.toUpperCase() === 'INBOX')

// Trash and Junk can be emptied; deleting there is for good.
export const isBin = (f: Pick<MailFolder, 'special'> | undefined): boolean => f?.special === 'trash' || f?.special === 'junk'

// A folder name as typed: trimmed, one level (no separator), nothing odd. Throws a plain error.
export function cleanFolderName(name: unknown, delimiter: string): string {
  const s = String(name ?? '').replace(/\s+/g, ' ').trim()
  if (!s) throw new Error('Type a name for the folder.')
  if (s.length > 100) throw new Error('That folder name is too long (100 letters at most).')
  if (/[\x00-\x1f\x7f*%]/.test(s)) throw new Error('A folder name can’t contain * or %.')
  if (delimiter && s.includes(delimiter)) throw new Error(`A folder name can’t contain “${delimiter}”.`)
  if (s.toUpperCase() === 'INBOX' || s === '.' || s === '..') throw new Error('Pick another name for the folder.')
  return s
}

export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`
export const emailCount = (n: number): string => plural(n, 'email')

// ---- Rules (Evani.App's own, run on your computer) ----
//
// Evani.Mail's richer rules (21 Nov 2026): several conditions (all or any of them) and several
// actions each (move, mark as read, flag, categorise, pin, delete), and Sweep's rules (keep only the
// latest from a sender, or clear out what's older than some days). They are new optional fields on
// the same saved rule: a rule saved before them (one field, one action) reads as one condition and
// one action, and every rule is still saved with its first condition and action in the old fields,
// so an older copy of Evani.App still reads it.

export type MailRuleField = 'from' | 'subject' | 'fromOrSubject' | 'to' | 'cc' | 'body' | 'olderThanDays'
export type MailRuleAction = 'move' | 'markRead' | 'flag' | 'categorize' | 'pin' | 'delete'

export interface MailRuleCondition {
  field: MailRuleField
  contains: string // the words (for olderThanDays: the number of days)
}
export interface MailRuleStep {
  type: MailRuleAction
  folder?: string // move
  category?: string // categorize: the category's id
}

export interface MailRule {
  id: string
  enabled: boolean
  // The first condition and action, as every rule had them before (kept for older copies of Evani.App).
  field: MailRuleField
  contains: string
  action: MailRuleAction
  folder?: string // for move
  // Evani.Mail's richer rules (optional; left out on a rule from before them):
  conditions?: MailRuleCondition[]
  match?: 'all' | 'any' // all conditions (the default) or any of them
  actions?: MailRuleStep[]
  stop?: boolean // later rules leave alone mail this one took (default: yes, as before)
  keepLatest?: boolean // Sweep: the newest matching email stays, the rest are acted on
  sweep?: boolean // made by Sweep
}

export interface MailRulesResult {
  checked: number
  moved: number
  markedRead: number
  flagged?: number
  categorized?: number
  pinned?: number
  deleted?: number
  problems: string[]
}

export const rulesDidSomething = (r: MailRulesResult | undefined): boolean =>
  !!r && !!(r.moved || r.markedRead || r.flagged || r.categorized || r.pinned || r.deleted || r.problems.length)

export const RULE_FIELD_LABELS: Record<MailRuleField, string> = {
  from: 'From',
  subject: 'Subject',
  fromOrSubject: 'From or Subject',
  to: 'To',
  cc: 'Cc',
  body: 'The text',
  olderThanDays: 'Older than (days)'
}
export const RULE_ACTION_LABELS: Record<MailRuleAction, string> = {
  move: 'move to',
  markRead: 'mark as read',
  flag: 'flag',
  categorize: 'categorise as',
  pin: 'pin to top',
  delete: 'delete (to Trash)'
}
const FIELDS = Object.keys(RULE_FIELD_LABELS) as MailRuleField[]
const ACTIONS = Object.keys(RULE_ACTION_LABELS) as MailRuleAction[]

// A rule's conditions and actions, whether it was saved before the richer rules or after.
export function ruleConditions(r: Pick<MailRule, 'field' | 'contains' | 'conditions'>): MailRuleCondition[] {
  return r.conditions?.length ? r.conditions : [{ field: r.field, contains: r.contains }]
}
export function ruleActions(r: Pick<MailRule, 'action' | 'folder' | 'actions'>): MailRuleStep[] {
  return r.actions?.length ? r.actions : [{ type: r.action, ...(r.folder ? { folder: r.folder } : {}) }]
}
export const ruleStops = (r: Pick<MailRule, 'stop'>): boolean => r.stop !== false

const addressText = (list: MailAddress[] | undefined): string => (list ?? []).map((a) => `${a.name ?? ''} <${a.address}>`).join(', ')

// Does a rule match a message? Case doesn't matter; empty words never match. The text of an email
// isn't in its envelope: a "The text" condition is checked by the mail server's search (mailCore).
export function ruleMatches(
  rule: MailRule,
  msg: { from?: MailAddress[]; to?: MailAddress[]; cc?: MailAddress[]; subject?: string; date?: number; text?: string },
  now = Date.now()
): boolean {
  if (!rule.enabled) return false
  const conds = ruleConditions(rule)
  const one = (c: MailRuleCondition): boolean => {
    const needle = c.contains.trim().toLowerCase()
    if (!needle) return false
    const from = addressText(msg.from).toLowerCase()
    const subject = (msg.subject ?? '').toLowerCase()
    switch (c.field) {
      case 'from':
        return from.includes(needle)
      case 'subject':
        return subject.includes(needle)
      case 'to':
        return addressText(msg.to).toLowerCase().includes(needle)
      case 'cc':
        return addressText(msg.cc).toLowerCase().includes(needle)
      case 'fromOrSubject':
        return from.includes(needle) || subject.includes(needle)
      case 'body':
        return (msg.text ?? '').toLowerCase().includes(needle)
      case 'olderThanDays': {
        const days = Number(needle)
        return Number.isFinite(days) && days > 0 && typeof msg.date === 'number' && msg.date < now - days * 86_400_000
      }
    }
    return false
  }
  return rule.match === 'any' ? conds.some(one) : conds.every(one)
}

// The first rule that matches (rules run top to bottom; one that stops takes the email).
export function firstMatchingRule(rules: MailRule[], msg: { from?: MailAddress[]; to?: MailAddress[]; subject?: string }): MailRule | undefined {
  return rules.find((r) => ruleMatches(r, msg))
}

const conditionText = (c: MailRuleCondition): string =>
  c.field === 'olderThanDays' ? `it is older than ${c.contains} days` : `${RULE_FIELD_LABELS[c.field]} contains “${c.contains}”`
const stepText = (s: MailRuleStep, categoryName?: (id: string) => string | undefined): string =>
  s.type === 'move'
    ? `move it to ${s.folder || '(pick a folder)'}`
    : s.type === 'markRead'
      ? 'mark it as read'
      : s.type === 'flag'
        ? 'flag it'
        : s.type === 'pin'
          ? 'pin it to the top'
          : s.type === 'delete'
            ? 'delete it'
            : `categorise it as ${categoryName?.(s.category ?? '') ?? s.category ?? '(pick a category)'}`

export function ruleSummary(rule: MailRule, categoryName?: (id: string) => string | undefined): string {
  const conds = ruleConditions(rule).map(conditionText).join(rule.match === 'any' ? ' or ' : ' and ')
  const acts = ruleActions(rule).map((s) => stepText(s, categoryName))
  const then = acts.length > 1 ? `${acts.slice(0, -1).join(', ')} and ${acts.at(-1)}` : acts[0]
  return `If ${conds}, ${then}${rule.keepLatest ? ' (keeping the newest one)' : ''}`
}

// A rule as typed in the form, or a plain error. Old-style input (field, contains, action, folder)
// is taken as one condition and one action.
export function cleanRule(input: Partial<MailRule>, newId: () => string): MailRule {
  const rawConds: Partial<MailRuleCondition>[] = Array.isArray(input.conditions) && input.conditions.length ? input.conditions : [{ field: input.field, contains: input.contains }]
  const conditions: MailRuleCondition[] = []
  for (const c of rawConds.slice(0, 10)) {
    const field: MailRuleField = FIELDS.includes(c?.field as MailRuleField) ? (c!.field as MailRuleField) : 'fromOrSubject'
    let contains = String(c?.contains ?? '').trim().slice(0, 200)
    if (field === 'olderThanDays') {
      const n = Math.round(Number(contains))
      if (!contains) continue
      if (!Number.isFinite(n) || n < 1 || n > 3650) throw new Error('“Older than” needs a number of days (1 to 3650).')
      contains = String(n)
    }
    if (contains) conditions.push({ field, contains })
  }
  if (!conditions.length) throw new Error('Type the words the rule looks for.')
  const rawActs: Partial<MailRuleStep>[] = Array.isArray(input.actions) && input.actions.length ? input.actions : [{ type: input.action, folder: input.folder }]
  const actions: MailRuleStep[] = []
  for (const s of rawActs.slice(0, 10)) {
    const type: MailRuleAction = ACTIONS.includes(s?.type as MailRuleAction) ? (s!.type as MailRuleAction) : 'markRead'
    if (actions.some((x) => x.type === type)) continue // each kind once
    if (type === 'move') {
      const folder = String(s?.folder ?? '').trim()
      if (!folder) throw new Error('Pick the folder to move the mail to.')
      actions.push({ type, folder })
    } else if (type === 'categorize') {
      const category = String(s?.category ?? '').trim()
      if (!category) throw new Error('Pick the category to put the mail in.')
      actions.push({ type, category })
    } else actions.push({ type })
  }
  if (actions.some((x) => x.type === 'move') && actions.some((x) => x.type === 'delete')) throw new Error('A rule can move mail or delete it, not both.')
  const first = conditions[0]
  const act = actions[0]
  const rich = conditions.length > 1 || actions.length > 1 || first.field === 'cc' || first.field === 'body' || first.field === 'olderThanDays' || !['move', 'markRead'].includes(act.type)
  return {
    id: typeof input.id === 'string' && input.id ? input.id : newId(),
    enabled: input.enabled !== false,
    field: first.field,
    contains: first.contains,
    action: act.type,
    ...(act.type === 'move' ? { folder: act.folder } : {}),
    ...(rich || input.conditions ? { conditions } : {}),
    ...(rich || input.actions ? { actions } : {}),
    ...(input.match === 'any' && conditions.length > 1 ? { match: 'any' as const } : {}),
    ...(input.stop === false ? { stop: false } : {}),
    ...(input.keepLatest === true ? { keepLatest: true } : {}),
    ...(input.sweep === true ? { sweep: true } : {})
  }
}

// ---- Sweep (Outlook's idea, Evani's own wording): clear out mail from one sender ----

export type SweepMode = 'now' | 'future' | 'keepLatest' | 'olderThan'
export type SweepAction = 'delete' | 'archive' | 'move'
export const SWEEP_DAYS = 10
export const SWEEP_MODE_LABELS: Record<SweepMode, string> = {
  now: 'All of it from this sender, now',
  future: 'All of it now, and any that comes later',
  keepLatest: 'Always keep only the newest one',
  olderThan: `Always clear out what’s older than ${SWEEP_DAYS} days`
}

// ---- Addresses and replies ----

const EMAIL = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/

export const isEmail = (s: string): boolean => EMAIL.test(s.trim())

// "Ann <ann@x.com>, bob@y.com" → addresses. Anything that isn't an address is returned in bad.
export function parseAddressInput(text: string): { list: MailAddress[]; bad: string[] } {
  const list: MailAddress[] = []
  const bad: string[] = []
  // Split on commas and semicolons outside quotes.
  const pieces: string[] = []
  let cur = ''
  let quoted = false
  for (const ch of String(text ?? '')) {
    if (ch === '"') quoted = !quoted
    if ((ch === ',' || ch === ';') && !quoted) {
      pieces.push(cur)
      cur = ''
    } else cur += ch
  }
  pieces.push(cur)
  for (const raw of pieces) {
    const p = raw.trim()
    if (!p) continue
    const m = p.match(/^(.*)<([^<>]+)>\s*$/)
    if (m) {
      const name = m[1].trim().replace(/^"(.*)"$/, '$1').trim()
      const address = m[2].trim()
      if (isEmail(address)) list.push(name ? { name, address } : { address })
      else bad.push(p)
    } else if (isEmail(p)) list.push({ address: p })
    else bad.push(p)
  }
  return { list, bad }
}

export const formatAddress = (a: MailAddress): string => (a.name ? `${a.name} <${a.address}>` : a.address)
export const formatAddressList = (list: MailAddress[]): string => list.map(formatAddress).join(', ')
export const displayName = (a: MailAddress | undefined): string => (a ? a.name || a.address : '')

export function replySubject(subject: string, mode: MailComposeMode): string {
  const s = String(subject ?? '').trim()
  if (mode === 'forward') return /^(fwd?|fw):/i.test(s) ? s : `Fwd: ${s}`
  return /^re:/i.test(s) ? s : `Re: ${s}`
}

// Every address you can send as for an account (its own first).
export function ownAddresses(account: Pick<MailAccount, 'address' | 'sendAs'>): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const a of [account.address, ...(account.sendAs ?? [])]) {
    const k = a.trim().toLowerCase()
    if (k && !seen.has(k)) {
      seen.add(k)
      out.push(a.trim())
    }
  }
  return out
}

// Reply as the address the mail was sent to, when it's one of yours (e.g. a
// Cloudflare domain address forwarded into this Gmail); otherwise the account's own.
export function replyFromFor(account: Pick<MailAccount, 'address' | 'sendAs'>, msg: { to?: MailAddress[]; cc?: MailAddress[]; deliveredTo?: string[] }): string {
  const mine = ownAddresses(account)
  const lower = mine.map((a) => a.toLowerCase())
  for (const a of [...(msg.deliveredTo ?? []), ...(msg.to ?? []).map((x) => x.address), ...(msg.cc ?? []).map((x) => x.address)]) {
    const i = lower.indexOf(String(a).trim().toLowerCase())
    if (i >= 0) return mine[i]
  }
  return mine[0] ?? account.address
}

// Who a reply goes to: Reply-To or From; Reply all adds the other To and Cc people (not you).
export function replyRecipients(
  msg: { from: MailAddress[]; to: MailAddress[]; cc: MailAddress[]; replyTo: MailAddress[] },
  mode: MailComposeMode,
  mine: string[]
): { to: MailAddress[]; cc: MailAddress[] } {
  if (mode === 'forward' || mode === 'new') return { to: [], cc: [] }
  const own = new Set(mine.map((a) => a.toLowerCase()))
  const primary = msg.replyTo.length ? msg.replyTo : msg.from
  const to = primary.filter((a) => !own.has(a.address.toLowerCase()))
  if (mode === 'reply') return { to: to.length ? to : primary.slice(0, 1), cc: [] }
  const seen = new Set(to.map((a) => a.address.toLowerCase()))
  const cc: MailAddress[] = []
  for (const a of [...msg.to, ...msg.cc]) {
    const k = a.address.toLowerCase()
    if (own.has(k) || seen.has(k)) continue
    seen.add(k)
    cc.push(a)
  }
  return { to: to.length ? to : primary.slice(0, 1), cc }
}

// The quoted original under a reply.
export function quoteOriginal(msg: { from: MailAddress[]; date: number; text: string }, mode: MailComposeMode): string {
  const who = msg.from[0] ? formatAddress(msg.from[0]) : 'someone'
  const when = new Date(msg.date).toUTCString()
  if (mode === 'forward') return `\n\n---------- Forwarded message ----------\nFrom: ${who}\nDate: ${when}\n\n${msg.text}`
  const quoted = msg.text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => (l.startsWith('>') ? `>${l}` : `> ${l}`))
    .join('\n')
  return `\n\nOn ${when}, ${who} wrote:\n${quoted}`
}

// ---- Cloudflare domains (Email Routing: forwarding only, no mailbox) ----

export interface CloudflareDomainView {
  id: string
  projectId: string
  domain: string
  zoneId: string // '' until its token is in (an agent added it: mail_add_domain)
  addedAt: number
  hasToken: boolean
  setup?: MailSetup // added by an agent, waiting for you to paste its Cloudflare token
  keyFrom?: 'saved' // connected with the Cloudflare key already saved on this computer (never the key itself)
  note?: DomainNote // why the saved key wasn't enough; it still waits for a pasted token
  inbox?: DomainInbox // a Cloudflare inbox for some of its addresses (mailInboxCore.ts)
  sender?: DomainSender // its inbox can send (never the sending password)
  syncId?: string // project sync's name for this exact domain, the same on every PC (SAFE-45)
}

// ---- A Cloudflare inbox on your own domain (mailCfInboxCore.ts, mailInboxCore.ts) ----

// Where a domain's mail goes today, from its MX records.
export type MailHost = 'cloudflare' | 'microsoft' | 'google' | 'other' | 'none'

// A DNS record as it was before Evani.App changed it (public data, kept to undo the move).
export interface DnsBackupRecord {
  id: string
  type: string
  name: string
  content: string
  priority?: number
  ttl?: number
  proxied?: boolean
}

// The read-only check after the move: each line in plain words.
export interface MailDnsCheck {
  at: number
  routing: string
  mx: { ok: boolean; line: string }
  spf: { ok: boolean; line: string }
  dkim: { ok: boolean; line: string }
  dmarc: { ok: boolean; line: string }
  ok: boolean
}

//   confirm-switch  waiting for your yes to move the domain's mail to Cloudflare
//   needs-access    waiting for a Cloudflare token that can do it (a card names the permissions)
//   working         setting up now
//   ready           mail to its addresses arrives in the Mail tab
//   problem         something failed (problem says what; a move can be undone)
//   confirm-undo    waiting for your yes to put the domain's mail back as it was
//   undone          put back as it was
export type InboxState = 'confirm-switch' | 'needs-access' | 'working' | 'ready' | 'problem' | 'confirm-undo' | 'undone'

export interface DomainInbox {
  addresses: string[]
  state: InboxState
  agentId: string
  at: number // when it was asked for (cards are keyed by it)
  cardKey?: string // the card waiting on you, if any
  accountId?: string // the inbox in the Mail tab
  cfAccountId?: string
  namespaceId?: string
  script?: string
  workerVersion?: number // the Worker's code version (mailCfInboxCore INBOX_WORKER_VERSION); older ones are updated once
  forwards?: Record<string, string[]> // addresses that still forward on, and where
  skipped?: { address: string; why: string }[]
  mailHost?: MailHost
  needsSwitch?: boolean
  switchApproved?: boolean // you said yes to moving the domain's mail
  note?: string // the orchestrator's note for the confirm card (e.g. you already said yes in chat)
  backup?: { at: number; records: DnsBackupRecord[]; created?: string[]; file?: string }
  check?: MailDnsCheck
  problem?: string
}

// Why the key saved on this computer didn't finish a domain. Plain lines for the card and the Mail tab.
export type DomainNote = 'none' | 'cannot-manage' | 'read-only'
export const SAVED_KEY_FROM = 'the Cloudflare key saved on this computer'
export function domainNoteLine(n: DomainNote): string {
  if (n === 'none') return 'No Cloudflare key is saved on this computer, so paste one.'
  if (n === 'read-only') return 'The saved Cloudflare key can read this domain but not change its email settings. Paste a key with Email Routing Rules: Edit.'
  return 'The Cloudflare key saved on this computer can’t manage this domain, so paste one that can.'
}

export interface CloudflareRoutingRule {
  id: string
  name: string
  enabled: boolean
  address: string // the domain address it catches (to)
  action: 'forward' | 'drop' | 'worker' | 'other'
  forwardTo: string[]
  priority: number
}

export interface CloudflareCatchAll {
  enabled: boolean
  action: 'forward' | 'drop' | 'worker' | 'other'
  forwardTo: string[]
}

export interface CloudflareRouting {
  domain: string
  rules: CloudflareRoutingRule[]
  catchAll: CloudflareCatchAll | null
}

export interface CloudflareRuleInput {
  id?: string // set when editing
  address: string
  forwardTo: string
  enabled: boolean
}

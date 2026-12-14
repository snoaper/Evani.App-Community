// Focus / Other sorting for the Inbox, like Outlook's Focused Inbox: promotions, newsletters and
// automatic mail go to "Other"; mail from people and mail you need to see stays in "Focus".
// Plain rules only: no AI, no tokens, no network. Pure and Electron-free, so sync, import and the
// Mail tab can all call classifyFocus() and get the same answer for the same mail.
//
// Order of decisions (first match wins):
//   1. Your own choice: "Always Focus / Always Other" for the exact sender, then for the domain.
//   2. Mail from yourself, a reply in a thread you started, or a sender you have written to -> Focus
//      (a mailing-list reply you are part of stays in Focus even with List-Unsubscribe).
//   3. Security, sign-in code, password, receipt, invoice, order and delivery mail -> Focus, even
//      from a no-reply address (unless the subject is plainly a sale).
//   4. Strong bulk signals -> Other: List-Unsubscribe, List-Id, Precedence bulk/list/junk, ESP
//      headers (Mailchimp, SendGrid, SES, ...), Gmail Promotions/Social/Updates/Forums, Auto-Submitted,
//      a noreply/newsletter/marketing-style sender with a bounce-style Return-Path.
//   5. Weak signals (noreply sender, marketing words in the subject or text, bulk-style sender name,
//      you are only in Bcc) -> Other only when two or more agree.
//   6. Anything else -> Focus. When unsure, Focus: nothing important gets hidden.
//
// FOCUS_SCHEMA_NOTE: storage for the later wiring step (additive; do not change anything existing).
//   - Per message: a nullable `focusBox` column ('focus' | 'other'), default NULL = "not classified
//     yet". Optionally keep `focusReason` text for a tooltip. Classify NULLs in the background after
//     sync and after import ("Sort everything": old mail too), in batches.
//   - Per account: sender overrides, either a `mail_focus_overrides(account_id, key, box)` table or
//     one JSON object per account. Keys are what applyOverride() writes: "name@host" for a sender and
//     "@host" for a whole domain.
//   - Order: the existing mail-rules engine runs first. Focus / Other applies only to mail still in
//     the Inbox after the rules. A user move between Focus and Other is saved as a sender override
//     ("Always Focus / Always Other for this sender") and re-sorts that sender's mail.
//   - ctx lookups come from the stored mail: own addresses = account addresses; sentTo = every
//     recipient in Sent; sentMessageIds = Message-IDs in Sent (use makeFocusContext to build them).

export type FocusBox = 'focus' | 'other'
export type FocusConfidence = 'high' | 'low'
export type FocusScope = 'sender' | 'domain'

export interface FocusResult {
  box: FocusBox
  /** Plain words, fit for a tooltip ("Has an unsubscribe link"). */
  reason: string
  confidence: FocusConfidence
}

export interface FocusMessage {
  /** Sender address; a "Name <a@b.c>" form is also understood. */
  from: string
  fromName?: string
  to?: readonly string[]
  cc?: readonly string[]
  subject?: string
  /** Header names in any case. Values are plain strings. */
  headers?: Readonly<Record<string, string | undefined>>
  /** Provider labels (Gmail: CATEGORY_PROMOTIONS and so on), when known apart from headers. */
  labels?: readonly string[]
  inReplyTo?: string
  references?: string | readonly string[]
  /** A short piece of the body text (first few hundred characters is plenty). */
  snippet?: string
}

export interface Lookup {
  has(value: string): boolean
}

export interface FocusContext {
  /** The user's own addresses, lower case. */
  ownAddresses: Lookup
  /** Addresses the user has written to, lower case. */
  sentTo: Lookup
  /** Message-IDs of mail the user sent, lower case without angle brackets. */
  sentMessageIds: Lookup
  /** "name@host" or "@host" -> box. */
  overrides: Readonly<Record<string, FocusBox>>
}

export type FocusOverrides = Readonly<Record<string, FocusBox>>

// ---------- helpers ----------

const ADDRESS_IN_BRACKETS = /<([^<>]*)>/

/** "Ann <ANN@Example.com>" -> "ann@example.com". Trims, lower-cases, drops mailto:. */
export function normaliseSender(raw: string | undefined | null): string {
  if (!raw) return ''
  let s = String(raw).trim()
  const m = ADDRESS_IN_BRACKETS.exec(s)
  if (m) s = m[1]
  s = s.trim().replace(/^mailto:/i, '').replace(/^["']+|["']+$/g, '').trim()
  return s.toLowerCase()
}

/** The part after the last @ ("" when there is none). */
export function domainOf(addr: string): string {
  const i = addr.lastIndexOf('@')
  return i < 0 ? '' : addr.slice(i + 1)
}

function localPart(addr: string): string {
  const i = addr.lastIndexOf('@')
  return i < 0 ? addr : addr.slice(0, i)
}

/** "<AbC@x.y>" -> "abc@x.y". */
export function normaliseMessageId(raw: string | undefined | null): string {
  if (!raw) return ''
  return String(raw).trim().replace(/^<|>$/g, '').trim().toLowerCase()
}

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k)

/**
 * The saved choice for this sender: the exact address first, then its domain and parent domains
 * (mail.shop.com falls back to shop.com). null when the user has not chosen.
 */
export function overrideFor(ctx: Pick<FocusContext, 'overrides'>, addr: string): FocusBox | null {
  const a = normaliseSender(addr)
  if (!a) return null
  const o = ctx.overrides
  if (hasOwn(o, a)) return o[a]
  let d = domainOf(a)
  while (d) {
    const k = '@' + d
    if (hasOwn(o, k)) return o[k]
    const dot = d.indexOf('.')
    if (dot < 0 || d.indexOf('.', dot + 1) < 0) break // stop at the last two labels
    d = d.slice(dot + 1)
  }
  return null
}

/**
 * Returns a new overrides object with the user's choice added (or removed when box is null).
 * Never changes the object passed in.
 */
export function applyOverride(
  overrides: FocusOverrides | undefined,
  addr: string,
  box: FocusBox | null,
  scope: FocusScope
): FocusOverrides {
  const a = normaliseSender(addr)
  const key = scope === 'domain' ? (domainOf(a) ? '@' + domainOf(a) : '') : a
  const next: Record<string, FocusBox> = { ...(overrides ?? {}) }
  if (!key) return next
  if (box === null) delete next[key]
  else next[key] = box
  return next
}

/** Build a context from plain arrays or sets (normalises addresses and Message-IDs). */
export function makeFocusContext(input: {
  ownAddresses?: Iterable<string>
  sentTo?: Iterable<string>
  sentMessageIds?: Iterable<string>
  overrides?: FocusOverrides
}): FocusContext {
  const addrs = (it?: Iterable<string>): Set<string> => {
    const s = new Set<string>()
    if (it) for (const v of it) { const n = normaliseSender(v); if (n) s.add(n) }
    return s
  }
  const ids = new Set<string>()
  if (input.sentMessageIds) for (const v of input.sentMessageIds) { const n = normaliseMessageId(v); if (n) ids.add(n) }
  return {
    ownAddresses: addrs(input.ownAddresses),
    sentTo: addrs(input.sentTo),
    sentMessageIds: ids,
    overrides: input.overrides ?? {}
  }
}

// ---------- rules ----------

// Headers that only bulk senders add. Exact names, then prefixes (all lower case).
const ESP_HEADER_EXACT = new Set([
  'x-campaign', 'x-campaignid', 'x-campaign-id', 'x-mailgun-sid', 'x-mailgun-variables', 'x-mandrill-user',
  'x-sendgrid-id', 'x-sg-eid', 'x-sg-id', 'x-ses-outgoing', 'x-rpcampaign', 'x-mc-user', 'x-report-abuse',
  'x-csa-complaints', 'x-mailin-client', 'x-sib-id', 'x-ms-exchange-organization-bulk', 'x-newsletter',
  'x-mailjet-campaign', 'x-mj-campaign', 'x-klaviyo-id', 'x-hubspot-bulk', 'x-bulkmail'
])
const ESP_HEADER_PREFIX = [
  'x-mailchimp', 'x-mc-', 'x-sg-', 'x-sendgrid', 'x-ses-', 'x-mailgun', 'x-mandrill', 'x-sparkpost',
  'x-mailjet', 'x-campaign', 'x-klaviyo', 'x-cmail', 'x-constantcontact', 'x-sib-', 'x-elasticemail'
]
const ESP_MAILER = /mailchimp|sendgrid|mailgun|mandrill|sparkpost|constant ?contact|campaign ?monitor|klaviyo|sendinblue|brevo|mailjet|hubspot|marketo|salesforce marketing|exacttarget|braze|iterable|customer\.io|convertkit|substack|amazon ?ses/i
const GMAIL_BULK_CATEGORY = /category[ _]?(promotions|social|updates|forums)/i

// Sender local parts that look automatic or bulk.
const NOREPLY_LOCAL = /^(no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply|noreply[-_.+].*|mailer|auto[-_.]?(mail|reply|confirm))$/i
const BULK_LOCAL = /^(newsletters?|news|marketing|deals?|offers?|promo(tions?)?|info|hello|updates?|digest|campaigns?|mailing|specials?|sales|shop|store|team|rewards|discounts?|events?)$/i

// Subject: promotional wording (a hint, not proof).
const PROMO_WORDS = /(\b\d{1,3}\s?% off\b|\bsale\b|\bdeals?\b|\bdiscounts?\b|\bcoupons?\b|\bpromo(tion|tional)?\b|\boffers?\b|\bnewsletter\b|\blimited time\b|free shipping|black friday|cyber monday|save up to|\bexclusive\b|don'?t miss|last chance|\bwebinar\b|new arrivals|\bbest ?sellers?\b|\bflash sale\b|\bclearance\b|\bwin\b.*\bprize\b)/i
// Body text hints of a mass mailing.
const BULK_TEXT = /(unsubscribe|view (this email|it|in) (in )?(your )?browser|manage (your )?(email )?(preferences|subscription)|you are receiving this (email|message) because|update your preferences)/i

// Mail you need to see even though a robot sent it.
const TX_HARD = /(verification code|security code|security alert|password reset|reset (your )?password|one[- ]time (code|password|passcode)|\botp\b|two[- ]factor|2[- ]?step|\b2fa\b|login code|sign[- ]?in code|confirm(ation)? code)/i
const TX_SOFT = /(sign[- ]?in|log[- ]?in|\bpassword\b|verify your|confirm your (email|account|identity)|suspicious|unusual activity|new device|receipt|invoice|payment (received|failed|declined|due)|\border\b|\bdelivery\b|\bdelivered\b|\bshipped\b|\btracking\b|booking confirm|reservation confirm|appointment|statement is ready|security)/i

const OUT_OF_BAND_RETURN_PATH = /^(bounces?|bounce[-+_.=].*|return|returns|em\d+|mailer-daemon|srs\d*|postmaster|.*[-_.]bounce.*)$/i

function lowerKeys(h: FocusMessage['headers']): Record<string, string> {
  const out: Record<string, string> = Object.create(null)
  if (!h) return out
  for (const k of Object.keys(h)) {
    const v = h[k]
    if (v !== undefined && v !== null) out[k.toLowerCase()] = String(v)
  }
  return out
}

function esp(h: Record<string, string>): string | null {
  for (const k in h) {
    if (ESP_HEADER_EXACT.has(k)) return k
    for (let i = 0; i < ESP_HEADER_PREFIX.length; i++) if (k.startsWith(ESP_HEADER_PREFIX[i])) return k
  }
  if (h['feedback-id']) return 'feedback-id'
  if (h['x-mailer'] && ESP_MAILER.test(h['x-mailer'])) return 'x-mailer'
  return null
}

function sameSite(a: string, b: string): boolean {
  return !!a && !!b && (a === b || a.endsWith('.' + b) || b.endsWith('.' + a))
}

function result(box: FocusBox, reason: string, confidence: FocusConfidence): FocusResult {
  return { box, reason, confidence }
}

/**
 * Decide Focus or Other for one Inbox message. Pure: same input, same answer, no I/O.
 * Callers run the mail rules first and only pass mail still in the Inbox.
 */
export function classifyFocus(msg: FocusMessage, ctx: FocusContext): FocusResult {
  const sender = normaliseSender(msg.from)
  const subject = msg.subject ?? ''

  // 1. The user's own choice.
  const chosen = overrideFor(ctx, sender)
  if (chosen) return result(chosen, chosen === 'focus' ? 'You chose Focus for this sender' : 'You chose Other for this sender', 'high')

  // 2. People and threads the user is part of.
  if (sender && ctx.ownAddresses.has(sender)) return result('focus', 'Sent by you', 'high')
  const irt = normaliseMessageId(msg.inReplyTo)
  if (irt && ctx.sentMessageIds.has(irt)) return result('focus', 'A reply to your message', 'high')
  const refs = msg.references
  if (refs) {
    const list = typeof refs === 'string' ? refs.split(/\s+/) : refs
    for (let i = 0; i < list.length; i++) {
      const id = normaliseMessageId(list[i])
      if (id && ctx.sentMessageIds.has(id)) return result('focus', 'In a conversation you started', 'high')
    }
  }
  if (sender && ctx.sentTo.has(sender)) return result('focus', 'You have written to this sender', 'high')

  const h = lowerKeys(msg.headers)
  const promoSubject = PROMO_WORDS.test(subject)

  // 3. Mail you need to see, even from a no-reply address.
  if (TX_HARD.test(subject)) return result('focus', 'Security or sign-in mail', 'high')
  if (!promoSubject && TX_SOFT.test(subject)) return result('focus', 'Account, receipt or delivery mail', 'high')

  // 4. Strong bulk signals.
  if (h['list-unsubscribe']) return result('other', 'Has an unsubscribe link', 'high')
  if (h['list-id']) return result('other', 'Mailing list', 'high')
  const prec = (h['precedence'] ?? '').trim().toLowerCase()
  if (prec === 'bulk' || prec === 'list' || prec === 'junk') return result('other', 'Sent as bulk mail', 'high')
  const auto = (h['auto-submitted'] ?? '').trim().toLowerCase()
  if (auto && auto !== 'no') return result('other', 'Sent automatically', 'high')
  if (esp(h)) return result('other', 'Sent through a mass-mailing service', 'high')
  const labelText = (h['x-gmail-labels'] ?? '') + ' ' + (msg.labels ? msg.labels.join(' ') : '')
  const cat = GMAIL_BULK_CATEGORY.exec(labelText)
  if (cat) return result('other', 'Gmail filed it under ' + cat[1].charAt(0).toUpperCase() + cat[1].slice(1).toLowerCase(), 'high')

  const local = localPart(sender)
  const senderDomain = domainOf(sender)
  const noreply = NOREPLY_LOCAL.test(local)
  const bulkLocal = BULK_LOCAL.test(local)
  if (noreply || bulkLocal) {
    // A bulk-style sender plus a header that shows a sending service (bounce-style or foreign Return-Path).
    const rp = normaliseSender(h['return-path'])
    if (rp && rp !== '<>') {
      const rpLocal = localPart(rp)
      if (OUT_OF_BAND_RETURN_PATH.test(rpLocal) || (!sameSite(domainOf(rp), senderDomain) && domainOf(rp))) {
        return result('other', 'Looks like a mass mailing (sender name and return address)', 'high')
      }
    }
  }

  // 5. Weak signals: two or more must agree.
  const weak: string[] = []
  if (noreply) weak.push('no-reply sender')
  else if (bulkLocal) weak.push('sender name like ' + local)
  if (promoSubject) weak.push('promotional subject')
  if (msg.snippet && BULK_TEXT.test(msg.snippet)) weak.push('unsubscribe wording')
  if (msg.fromName && /\b(newsletter|deals|marketing|promotions?|offers)\b/i.test(msg.fromName)) weak.push('marketing sender name')
  const directTo = msg.to ? msg.to.length : 0
  if (directTo > 0) {
    let toMe = false
    for (let i = 0; i < msg.to!.length && !toMe; i++) toMe = ctx.ownAddresses.has(normaliseSender(msg.to![i]))
    if (!toMe && msg.cc) for (let i = 0; i < msg.cc.length && !toMe; i++) toMe = ctx.ownAddresses.has(normaliseSender(msg.cc[i]))
    if (!toMe) weak.push('you are not a named recipient')
  }
  if (weak.length >= 2) return result('other', 'Looks promotional (' + weak.slice(0, 2).join(' and ') + ')', 'low')

  // 6. Unsure or personal: Focus.
  if (weak.length === 1) return result('focus', 'Kept in Focus (only one bulk sign: ' + weak[0] + ')', 'low')
  return result('focus', 'Looks like a normal message', 'high')
}

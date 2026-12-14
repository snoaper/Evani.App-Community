// Evani.Mail's rich-text composer (no Electron, no React): what may go into an email you write,
// how replies quote, the signature, inline pictures, drafts and the times for Send later.
//
// The composer itself is Squire (src/renderer/src/vendor/squire, MIT) in MailRichEditor.tsx. What
// you write goes through DOMPurify with COMPOSE_PURIFY there, before it is saved or sent; the main
// process then turns its pictures into cid: parts (inlinePictures) and makes the plain-text part.
// Mail you received is never put into the composer as HTML: a reply quotes its text (quoteHtml),
// so its pictures, styles and links stay inside the locked reading frame.

import type { MailAddress, MailComposeMode } from './mail'

// ---- What may go into an email you write (DOMPurify's options) ----

// Tags Squire makes, plus what pasted text needs; nothing that runs, loads or submits.
export const COMPOSE_TAGS = [
  'a', 'b', 'blockquote', 'br', 'code', 'del', 'div', 'em', 'h1', 'h2', 'h3', 'h4', 'hr', 'i', 'img', 'li', 'ol', 'p',
  'pre', 's', 'span', 'strike', 'strong', 'sub', 'sup', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'u', 'ul'
]
export const COMPOSE_ATTRS = ['href', 'src', 'alt', 'title', 'style', 'class', 'dir', 'colspan', 'rowspan', 'width', 'height', 'data-evani-signature']
// Links: web pages and email addresses. Pictures: only ones inside the email (data: in the composer,
// cid: once sent). No remote pictures: they'd load (and tell the sender) whenever the email is opened.
export const LINK_OK = /^(https?:|mailto:)/i
export const PICTURE_OK = /^(data:image\/(png|jpe?g|gif|webp);base64,|cid:)/i

export const COMPOSE_PURIFY = {
  ALLOWED_TAGS: COMPOSE_TAGS,
  ALLOWED_ATTR: COMPOSE_ATTRS,
  // DOMPurify's URI test runs on href and src alike; each is checked again by kind in cleanComposeNode.
  ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|cid:|data:image\/(?:png|jpe?g|gif|webp);base64,)/i,
  ALLOW_DATA_ATTR: false,
  WHOLE_DOCUMENT: false
}

// After DOMPurify: links only to web pages or addresses, pictures only from inside the email, and
// no url(…) or expression(…) in a style. Works on any DOM element (the renderer's, or a test's).
export function cleanComposeNode(root: { querySelectorAll(sel: string): ArrayLike<ComposeEl> }): void {
  for (const el of Array.from(root.querySelectorAll('a[href]'))) {
    if (!LINK_OK.test(el.getAttribute('href') ?? '')) el.removeAttribute('href')
  }
  for (const el of Array.from(root.querySelectorAll('img'))) {
    if (!PICTURE_OK.test(el.getAttribute('src') ?? '')) el.remove()
  }
  for (const el of Array.from(root.querySelectorAll('[style]'))) {
    const s = el.getAttribute('style') ?? ''
    if (/url\s*\(|expression\s*\(|@import|behavior\s*:/i.test(s)) el.removeAttribute('style')
  }
}
interface ComposeEl {
  getAttribute(name: string): string | null
  removeAttribute(name: string): void
  remove(): void
}

// The main process's second look at HTML from the composer (it went through DOMPurify in the
// window already): anything that runs, loads from the internet or submits is cut out.
export function outgoingHtmlCheck(html: string): string {
  return html
    .replace(/<(script|style|iframe|object|embed|form|template|noscript|svg|math)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<\/?(script|style|iframe|object|embed|form|input|button|link|meta|base|frame|frameset|template|noscript|svg|math)\b[^>]*>/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/<img\b(?![^>]*\bsrc\s*=\s*["']?(?:data:image\/(?:png|jpe?g|gif|webp);base64,|cid:))[^>]*>/gi, '')
    .replace(/\bhref\s*=\s*(["'])\s*(?!https?:|mailto:|#)[^"']*\1/gi, '')
}

// ---- Text and quoting ----

export const escapeHtml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

// Plain text as composer HTML: one <div> per line (Squire's own block), empty lines kept.
export function textToComposeHtml(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => `<div>${l ? escapeHtml(l) : '<br>'}</div>`)
    .join('')
}

// The quoted email under a reply or forward: its text only (see the top of this file), in a
// blockquote for a reply, under a "Forwarded message" head for a forward.
export function quoteHtml(msg: { from: MailAddress[]; date: number; text: string; subject?: string; to?: MailAddress[] }, mode: MailComposeMode): string {
  const who = msg.from[0] ? (msg.from[0].name ? `${msg.from[0].name} <${msg.from[0].address}>` : msg.from[0].address) : 'someone'
  const when = new Date(msg.date).toUTCString()
  const body = textToComposeHtml(msg.text.replace(/\s+$/, ''))
  if (mode === 'forward') {
    const head = [`---------- Forwarded message ----------`, `From: ${who}`, `Date: ${when}`, ...(msg.subject ? [`Subject: ${msg.subject}`] : [])]
    return `<div><br></div><div>${head.map(escapeHtml).join('<br>')}</div><div><br></div>${body}`
  }
  return `<div><br></div><div>On ${escapeHtml(when)}, ${escapeHtml(who)} wrote:</div><blockquote>${body}</blockquote>`
}

// ---- The signature (one per account, kept by src/main/mailOrganizeCore.ts) ----

export interface MailSignature {
  html: string // written as plain lines in the Signature box, kept as composer HTML
  onNew: boolean // added to new emails
  onReply: boolean // added to replies and forwards
}
export const NO_SIGNATURE: MailSignature = { html: '', onNew: true, onReply: true }

// The signature box's text as stored HTML, and back.
export const signatureFromText = (text: string): string => (text.trim() ? textToComposeHtml(text.replace(/\s+$/, '').slice(0, 4000)) : '')
export function signatureText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '')
    .replace(/<\/div>\s*<div>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
}

// A new email's or reply's starting HTML: an empty line to write on, the signature (when it's
// meant for this kind of email), then the quoted email.
export function startingHtml(mode: MailComposeMode, sig: MailSignature | undefined, quote: string): string {
  const wanted = sig && sig.html && (mode === 'new' ? sig.onNew : sig.onReply)
  const signature = wanted ? `<div><br></div><div data-evani-signature="1">${sig!.html}</div>` : ''
  return `<div><br></div>${signature}${quote}`
}

// ---- Inline pictures: data: in the composer, cid: parts in the email ----

export interface InlinePicture {
  cid: string // without the <>
  contentType: string
  base64: string
  name: string
}

const DATA_IMG = /(<img\b[^>]*?\bsrc\s*=\s*)(["'])data:(image\/(?:png|jpe?g|gif|webp));base64,([A-Za-z0-9+/=\s]+)\2/gi

// Every picture written into the email becomes a part of its own, referred to by cid:. The same
// picture twice is one part. domain: for the Content-ID (the sender's domain).
export function inlinePictures(html: string, domain: string, newId: () => string): { html: string; pictures: InlinePicture[] } {
  const pictures: InlinePicture[] = []
  const seen = new Map<string, string>()
  const host = domain.replace(/[^A-Za-z0-9.-]/g, '') || 'evani.local'
  const out = html.replace(DATA_IMG, (_m, before: string, q: string, type: string, data: string) => {
    const base64 = data.replace(/\s+/g, '')
    let cid = seen.get(base64)
    if (!cid) {
      cid = `${newId()}@${host}`
      seen.set(base64, cid)
      const ext = type.split('/')[1].replace('jpeg', 'jpg')
      pictures.push({ cid, contentType: type.toLowerCase(), base64, name: `picture-${pictures.length + 1}.${ext}` })
    }
    return `${before}${q}cid:${cid}${q}`
  })
  return { html: out, pictures }
}

// The other way, for a draft opened again: its cid: pictures back as data: URLs.
export function picturesToData(html: string, parts: { contentId?: string; contentType: string; base64: string }[]): string {
  const byCid = new Map(parts.filter((p) => p.contentId).map((p) => [p.contentId!.replace(/^<|>$/g, '').toLowerCase(), p]))
  return html.replace(/(\bsrc\s*=\s*)(["'])cid:([^"']+)\2/gi, (m, before: string, q: string, cid: string) => {
    const p = byCid.get(cid.toLowerCase())
    return p && /^image\/(png|jpe?g|gif|webp)$/i.test(p.contentType) ? `${before}${q}data:${p.contentType};base64,${p.base64}${q}` : m
  })
}

export const MAX_INLINE_BYTES = 10 * 1024 * 1024 // pictures written into one email, together

// ---- Drafts ----

// Composer HTML with only its signature and an empty line: nothing written yet (no draft is saved).
export function isBlankDraft(d: { to?: string; cc?: string; subject?: string; html?: string; text?: string }, startHtml = ''): boolean {
  if ((d.to ?? '').trim() || (d.cc ?? '').trim() || (d.subject ?? '').trim()) return false
  const html = d.html ?? ''
  if (html && html !== startHtml && /<img\b/i.test(html)) return false
  const words = (html || d.text || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').trim()
  const start = startHtml.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').trim()
  return !words || words === start
}

export const DRAFT_SAVE_MS = 4000 // a draft is saved this long after you stop typing

// ---- Undo send and Send later ----

export const UNDO_SEND_CHOICES = [0, 5, 10, 30] as const
export type UndoSendSeconds = (typeof UNDO_SEND_CHOICES)[number]
export const DEFAULT_UNDO_SEND: UndoSendSeconds = 10
export const cleanUndoSeconds = (v: unknown): UndoSendSeconds => (UNDO_SEND_CHOICES.includes(Number(v) as UndoSendSeconds) ? (Number(v) as UndoSendSeconds) : DEFAULT_UNDO_SEND)

// Send later's ready-made times, from now: tomorrow at 8:00, and next Monday at 8:00 (local time).
export function sendLaterChoices(now: Date): { label: string; at: number }[] {
  const at8 = (d: Date) => {
    const x = new Date(d)
    x.setHours(8, 0, 0, 0)
    return x
  }
  const tomorrow = at8(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1))
  const toMonday = ((8 - now.getDay()) % 7) || 7
  const monday = at8(new Date(now.getFullYear(), now.getMonth(), now.getDate() + toMonday))
  const out = [{ label: 'Tomorrow morning', at: tomorrow.getTime() }]
  if (monday.getTime() !== tomorrow.getTime()) out.push({ label: 'Monday morning', at: monday.getTime() })
  return out
}

// A time picked for Send later: at least a minute ahead, at most a year.
export function cleanSendAt(at: unknown, now: number): number | null {
  const n = Number(at)
  if (!Number.isFinite(n) || n < now + 60_000 || n > now + 366 * 24 * 3600_000) return null
  return Math.round(n)
}

// "Sending tomorrow at 08:00" style line for a scheduled email.
export function whenText(at: number, now: Date): string {
  const d = new Date(at)
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) / 86_400_000)
  if (days === 0) return `today at ${time}`
  if (days === 1) return `tomorrow at ${time}`
  return `${d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })} at ${time}`
}

// What the window shows for each email waiting to go (src/main/mailSendQueueCore.ts).
export interface MailQueuedView {
  id: string
  accountId: string
  to: string
  subject: string
  at: number // when it goes
  undo: boolean // a short undo-send wait, not a Send later
  problem?: string // the last try failed: why, in plain words
}

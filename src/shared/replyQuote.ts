// Reply to one part of a message: the quote chips above the message box, the plain
// prefix they add to what you send, and reading that prefix back for display.
// Pure, so the tests can load it (tests/replyQuote.test.mjs).
//
// What is sent is ordinary text, so nothing about how a message reaches the agent changes:
//
//   Replying to 2 parts of the conversation:
//   > the first quoted part
//   > (more lines of it)
//
//   > the second quoted part
//
//   your own words
//
// A picture that is itself a picture Claude takes (png, jpeg, gif, webp as a data: address)
// goes along as a real attached picture, like a pasted one; any other picture is named in the quote.

import type { ImageAttachment } from './types'

export const MAX_QUOTES = 5
export const SNIPPET_CHARS = 160
// What goes to the agent for one quote (the chip only shows the short snippet).
export const SENT_CHARS = 1200

export type QuoteKind = 'text' | 'heading' | 'list' | 'quote' | 'code' | 'table' | 'link' | 'image'

export interface ReplyDraft {
  kind: QuoteKind
  snippet: string // shown on the chip
  text: string // sent (several lines allowed)
  href?: string
  // The picture a quote is about: `data` is set when it can be attached as a real picture.
  image?: { src: string; alt: string; mediaType?: string; data?: string }
  // Quoted from a job of a project synced with other PCs (SyncJobCard.tsx): that job's id, so the message goes back to
  // the PC that did the work (syncEngineCore.ts prompt `replyTo`), and that PC's name when it is another PC (the chip
  // says where it goes; '' when it ran here).
  syncJob?: string
  syncOn?: string
}

// The synced job a message with these quotes replies to: the newest quote's that has one (undefined: none).
export function replyJobOf(quotes: Pick<ReplyDraft, 'syncJob'>[]): string | undefined {
  for (let i = quotes.length - 1; i >= 0; i--) if (quotes[i].syncJob) return quotes[i].syncJob
  return undefined
}

export interface ReplyQuote extends ReplyDraft {
  id: string
}

const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim()

// A short one-line piece of text: whitespace collapsed, cut with an ellipsis.
export function snippetOf(text: string, max = SNIPPET_CHARS): string {
  const t = collapse(text)
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
}

// The text that is sent: trimmed, and cut when very long.
export function sentText(text: string, max = SENT_CHARS): string {
  const t = text.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim()
  return t.length > max ? `${t.slice(0, max).trimEnd()} …` : t
}

export function hostOf(href?: string): string {
  if (!href) return ''
  try {
    return new URL(href).host.replace(/^www\./, '')
  } catch {
    return ''
  }
}

export function textQuote(kind: Extract<QuoteKind, 'text' | 'heading' | 'list' | 'quote'>, raw: string): ReplyDraft | null {
  const text = sentText(raw)
  if (!text) return null
  return { kind, snippet: snippetOf(text), text }
}

export function codeQuote(lang: string, code: string): ReplyDraft | null {
  if (!code.trim()) return null
  const body = sentText(code, SENT_CHARS - 20)
  const tag = lang.trim()
  return { kind: 'code', snippet: snippetOf(`${tag ? `${tag}: ` : 'Code: '}${code}`), text: `\`\`\`${tag}\n${body}\n\`\`\`` }
}

// `rows`: the table's rows as cell texts, the header first.
export function tableQuote(rows: string[][]): ReplyDraft | null {
  const clean = rows.map((r) => r.map(collapse)).filter((r) => r.some(Boolean))
  if (!clean.length) return null
  const text = sentText(clean.map((r) => r.join(' | ')).join('\n'))
  const more = clean.length - 1
  return { kind: 'table', snippet: snippetOf(`Table: ${clean[0].join(' | ')}${more > 0 ? ` (${more} ${more === 1 ? 'row' : 'rows'})` : ''}`), text }
}

// A link shows its words and where it goes: "Release notes (example.com)".
export function linkQuote(label: string, href?: string): ReplyDraft | null {
  const words = collapse(label)
  if (!words && !href) return null
  const host = hostOf(href)
  const shown = words || href || ''
  const snippet = snippetOf(host && words !== host ? `${shown} (${host})` : shown)
  return { kind: 'link', snippet, text: href ? `[${words || href}](${href})` : words, href }
}

const ATTACHABLE = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/

export function imageQuote(src: string, alt = ''): ReplyDraft | null {
  if (!src) return null
  const words = collapse(alt)
  const label = words || 'Image'
  const m = ATTACHABLE.exec(src)
  const image = { src, alt: words, ...(m ? { mediaType: m[1], data: m[2] } : {}) }
  // A picture sent along needs no address; one that isn't is named by it (data: addresses are far too long).
  const text = m || src.startsWith('data:') ? `[image: ${label}]` : `[image: ${label}] ${src}`
  return { kind: 'image', snippet: snippetOf(label), text, image }
}

// ---- The chips ----

const same = (a: ReplyDraft, b: ReplyDraft) => a.kind === b.kind && a.text === b.text && a.href === b.href && a.image?.src === b.image?.src

// The list with `draft` added (as the newest), unchanged when it is already there or the limit is reached.
export function addQuote(list: ReplyQuote[], draft: ReplyDraft, id: string): { list: ReplyQuote[]; added: boolean; full: boolean } {
  if (list.some((q) => same(q, draft))) return { list, added: false, full: false }
  if (list.length >= MAX_QUOTES) return { list, added: false, full: true }
  return { list: [...list, { ...draft, id }], added: true, full: false }
}

// ---- Sending ----

const quoted = (text: string): string =>
  text
    .split('\n')
    .map((l) => (l ? `> ${l}` : '>'))
    .join('\n')

// The plain text put in front of your message ('' with no quotes).
export function quotePrefix(quotes: Pick<ReplyDraft, 'text'>[]): string {
  const parts = quotes.map((q) => q.text.trim()).filter(Boolean)
  if (!parts.length) return ''
  const head = `Replying to ${parts.length === 1 ? '1 part' : `${parts.length} parts`} of the conversation:`
  return `${head}\n${parts.map(quoted).join('\n\n')}\n\n`
}

// Your message with its quotes in front.
export function withQuotes(quotes: Pick<ReplyDraft, 'text'>[], body: string): string {
  return `${quotePrefix(quotes)}${body}`
}

// The quoted pictures that can go along as real pictures.
export function quoteImages(quotes: Pick<ReplyDraft, 'image'>[]): ImageAttachment[] {
  const out: ImageAttachment[] = []
  for (const q of quotes) if (q.image?.mediaType && q.image.data && !out.some((o) => o.data === q.image!.data)) out.push({ mediaType: q.image.mediaType, data: q.image.data })
  return out
}

// ---- Showing a sent message ----

const HEAD = /^Replying to (\d+) parts? of the conversation:\n/

// A sent message's quotes and your own words. A message that doesn't start with the
// header (every older one) comes back whole, with no quotes.
export function parseQuoted(text: string): { quotes: string[]; body: string } {
  const m = HEAD.exec(text)
  const none = { quotes: [] as string[], body: text }
  if (!m) return none
  const want = Number(m[1])
  const lines = text.slice(m[0].length).split('\n')
  const quotes: string[] = []
  let i = 0
  while (quotes.length < want) {
    const group: string[] = []
    while (i < lines.length && (lines[i] === '>' || lines[i].startsWith('> '))) group.push(lines[i++].slice(2))
    if (!group.length) return none
    quotes.push(group.join('\n'))
    // One blank line ends a quote (and the last one's is the gap before your words).
    if (i < lines.length && lines[i] === '') i++
    else if (i < lines.length) return none
  }
  return { quotes, body: lines.slice(i).join('\n') }
}

// A message body in paragraphs (split at blank lines) for per-paragraph Reply buttons;
// the text of each paragraph is kept exactly.
export function paragraphsOf(text: string): string[] {
  return text.split(/\n[ \t]*\n+/).filter((p) => p.trim())
}

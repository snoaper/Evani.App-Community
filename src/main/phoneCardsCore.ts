// What a card shows on the paired phone, opened on the phone itself (the owner, 2026-11-17: "all card ls should ba
// answerable on the phone no card should push to open on pc"): a card's reading (ASK-19), an update card's Before and
// After (ASK-22), an X post's pictures, a show_in_chat item. The phone can't reach this PC's files or its local pages, so
// the PC reads them and sends their content inside the sealed session, sized for a phone:
//   a picture or a short video      a data: address (at most MAX_REMOTE_ARTIFACT_BYTES)
//   a bigger picture or video       'stream': the phone fetches it in pieces (card.media, src/shared/phoneMedia.ts)
//   a PDF                           'pdf-pages': page by page, each drawn here as a phone-sized picture
//   a note or text                  its words (the start of a long one)
//   a web page (a file, or a page   its HTML, shown in a frame with no scripts (sandbox=""): its own words and styles
//   on this PC's own address)
//   a public https page             its address, opened in the phone's browser or frame
// Nothing here opens anything on the PC (never the computer's own app, never File Explorer). No Electron.

import fs from 'node:fs'
import path from 'node:path'
import type { EmbedOpen } from '../shared/chatEmbeds'
import { MAX_REMOTE_ARTIFACT_BYTES } from '../shared/localArtifactUrl'
import { MAX_PDF_PAGE_BYTES, MEDIA_WORDS, PDF_PAGE_WIDTH, PHONE_MEDIA_CHUNK_BYTES, PHONE_MEDIA_MAX, type MediaChunk, type MediaKind, type MediaPart, type PdfPage } from '../shared/phoneMedia'
import type { CardOp } from '../shared/phoneCardActs'
import type { ChatItem } from '../shared/types'

export const PHONE_WORDS = {
  tooBig: 'This is too big to show on a phone.',
  unknown: 'A phone can show pictures, short videos, notes and pages; this file is none of those.',
  gone: 'This is no longer available.',
  failed: 'This could not be opened. Try again.',
  pageDown: 'Nothing answers at this page’s address right now. Try again in a moment.'
} as const

export const MAX_PHONE_TEXT_BYTES = 256 * 1024
export const MAX_PHONE_HTML_BYTES = 512 * 1024

const IMAGE_MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }
const VIDEO_MIME: Record<string, string> = { mp4: 'video/mp4', webm: 'video/webm', m4v: 'video/mp4', mov: 'video/quicktime' }
const TEXT_EXT = new Set(['md', 'markdown', 'txt', 'log', 'json', 'csv', 'tsv', 'yaml', 'yml', 'toml', 'xml', 'ini'])
const HTML_EXT = new Set(['html', 'htm'])

const extOf = (name: string): string => (name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '')

async function readStart(file: string, max: number): Promise<{ text: string; clipped: boolean }> {
  const handle = await fs.promises.open(file, 'r')
  try {
    const buf = Buffer.alloc(max + 1)
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
    return { text: buf.subarray(0, Math.min(bytesRead, max)).toString('utf8'), clipped: bytesRead > max }
  } finally {
    await handle.close()
  }
}

// A file of the project, or Evani.App's own copy of one, as the phone shows it. `name` decides its kind.
export async function phoneFileView(file: string, name: string): Promise<EmbedOpen> {
  const ext = extOf(name)
  try {
    const st = await fs.promises.stat(file)
    if (!st.isFile()) return { action: 'gone', message: PHONE_WORDS.gone }
    if (IMAGE_MIME[ext] || VIDEO_MIME[ext]) {
      const mime = IMAGE_MIME[ext] ?? VIDEO_MIME[ext]
      const kind: MediaKind = IMAGE_MIME[ext] ? 'image' : 'video'
      // Over 4 MB: the phone fetches it in pieces over the same sealed link, one at a time (up to its cap).
      if (st.size > MAX_REMOTE_ARTIFACT_BYTES) return st.size > PHONE_MEDIA_MAX[kind] ? { action: 'error', message: PHONE_WORDS.tooBig } : { action: 'stream', name, ext, kind, mime, bytes: st.size }
      const data = await fs.promises.readFile(file)
      return { action: kind, name, ext, src: `data:${mime};base64,${data.toString('base64')}` }
    }
    // A PDF: page by page (each drawn here as a picture), or its bytes for the phone to keep where this PC can't draw it.
    if (ext === 'pdf') return st.size > PHONE_MEDIA_MAX.pdf ? { action: 'error', message: PHONE_WORDS.tooBig } : { action: 'pdf-pages', name, bytes: st.size }
    if (HTML_EXT.has(ext)) {
      const t = await readStart(file, MAX_PHONE_HTML_BYTES)
      return { action: 'html', name, html: t.text }
    }
    if (TEXT_EXT.has(ext)) {
      const t = await readStart(file, MAX_PHONE_TEXT_BYTES)
      return ext === 'md' || ext === 'markdown' ? { action: 'markdown', name, text: t.text, clipped: t.clipped, ext } : { action: 'text', name, text: t.text, clipped: t.clipped, ext }
    }
    return { action: 'file', name, bytes: st.size, canOpen: false }
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? { action: 'gone', message: PHONE_WORDS.gone } : { action: 'error', message: PHONE_WORDS.failed }
  }
}

const isLocalHost = (host: string): boolean => /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i.test(host)

// An address as the phone shows it: a page on this PC's own address is fetched here and shown as its HTML (the phone
// can't reach it); a public https page goes to the phone as its address. Anything else is refused.
export async function phonePageView(url: string, name: string, fetcher: typeof globalThis.fetch = globalThis.fetch): Promise<EmbedOpen> {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return { action: 'error', message: PHONE_WORDS.failed }
  }
  if (u.protocol === 'https:' && !isLocalHost(u.hostname)) return { action: 'link', url: u.toString(), name }
  if (u.protocol !== 'http:' || !isLocalHost(u.hostname)) return { action: 'error', message: PHONE_WORDS.failed }
  try {
    const r = await fetcher(u.toString(), { redirect: 'error', signal: AbortSignal.timeout(5000) })
    if (!r.ok) return { action: 'error', message: PHONE_WORDS.pageDown }
    const type = r.headers.get('content-type') ?? ''
    const body = await r.text()
    if (body.length > MAX_PHONE_HTML_BYTES) return { action: 'html', name, html: body.slice(0, MAX_PHONE_HTML_BYTES) }
    if (/text\/html/i.test(type) || /^\s*</.test(body)) return { action: 'html', name, html: body }
    return { action: 'text', name, text: body, clipped: false, ext: 'txt' }
  } catch {
    return { action: 'error', message: PHONE_WORDS.pageDown }
  }
}

// What the phone may be sent (the last check before anything leaves): known actions only, pictures as data: addresses
// of picture types, videos of video types, words capped, an address only https. Everything else: a plain error.
const DATA_IMAGE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/
const DATA_VIDEO = /^data:video\/(?:mp4|webm|quicktime);base64,[A-Za-z0-9+/]+=*$/
const MAX_DATA_CHARS = Math.ceil((MAX_REMOTE_ARTIFACT_BYTES * 4) / 3) + 100
const clip = (s: unknown, n: number): string => (typeof s === 'string' ? s.slice(0, n) : '')
const STREAM_MIME = new Set([...Object.values(IMAGE_MIME), ...Object.values(VIDEO_MIME), 'application/pdf'])
export function phoneSafeOpen(v: unknown): EmbedOpen {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  const name = clip(o.name, 200) || 'File'
  const ext = clip(o.ext, 12)
  switch (o.action) {
    case 'image':
      return typeof o.src === 'string' && o.src.length <= MAX_DATA_CHARS && DATA_IMAGE.test(o.src) ? { action: 'image', src: o.src, name, ext } : { action: 'error', message: PHONE_WORDS.failed }
    case 'video':
      return typeof o.src === 'string' && o.src.length <= MAX_DATA_CHARS && DATA_VIDEO.test(o.src) ? { action: 'video', src: o.src, name, ext } : { action: 'error', message: PHONE_WORDS.failed }
    case 'markdown':
    case 'text':
      return { action: o.action, name, text: clip(o.text, MAX_PHONE_TEXT_BYTES), clipped: o.clipped === true, ext }
    case 'html':
      return { action: 'html', name, html: clip(o.html, MAX_PHONE_HTML_BYTES) }
    case 'link':
      return typeof o.url === 'string' && /^https:\/\/[^\s]+$/i.test(o.url) && o.url.length <= 2000 ? { action: 'link', url: o.url, name } : { action: 'error', message: PHONE_WORDS.failed }
    case 'file':
      return { action: 'file', name, ...(typeof o.bytes === 'number' ? { bytes: o.bytes } : {}), canOpen: false }
    case 'stream': {
      const kind = o.kind === 'image' || o.kind === 'video' || o.kind === 'pdf' ? o.kind : null
      const mime = typeof o.mime === 'string' && STREAM_MIME.has(o.mime) ? o.mime : null
      const bytes = typeof o.bytes === 'number' && Number.isInteger(o.bytes) && o.bytes > 0 ? o.bytes : 0
      return kind && mime && bytes && bytes <= PHONE_MEDIA_MAX[kind] ? { action: 'stream', name, ext, kind, mime, bytes } : { action: 'error', message: PHONE_WORDS.failed }
    }
    case 'pdf-pages': {
      const bytes = typeof o.bytes === 'number' && Number.isInteger(o.bytes) && o.bytes > 0 ? o.bytes : 0
      return bytes && bytes <= PHONE_MEDIA_MAX.pdf ? { action: 'pdf-pages', name, bytes } : { action: 'error', message: PHONE_WORDS.failed }
    }
    case 'gone':
      return { action: 'gone', message: clip(o.message, 300) || PHONE_WORDS.gone }
    default:
      return { action: 'error', message: clip(o.message, 300) || PHONE_WORDS.failed }
  }
}

// The file a show_in_chat item's asset address points at (openEmbedItem's src, made with `base`): its path segments.
export function assetSegments(src: string, base: string, projectId: string, embedId: string, key: string): string[] | null {
  const head = `${base}/ce/${projectId}/${embedId}/${key}/`
  if (!src.startsWith(head)) return null
  const rest = src.slice(head.length)
  return rest ? rest.split('/') : null
}

export const basename = (p: string): string => path.basename(p)

// ---- A card's big picture, video or PDF, part by part (card.media; src/shared/phoneMedia.ts) ----

// Draws one page of a PDF as a phone-sized picture (src/main/pdfPages.ts); null where this PC can't.
export type PdfPager = (file: string, page: number, width: number) => Promise<{ pages: number; png: Buffer } | null>

// One part of the file a card opened (its access check already ran again for this part): a piece of its bytes, or one
// page of a PDF. The file must still be a kind the phone shows and within its cap; anything else is refused in words.
export async function phoneMediaPart(file: string, name: string, part: MediaPart, pdfPage?: PdfPager): Promise<MediaChunk | PdfPage> {
  const ext = extOf(name)
  const kind: MediaKind | null = IMAGE_MIME[ext] ? 'image' : VIDEO_MIME[ext] ? 'video' : ext === 'pdf' ? 'pdf' : null
  if (!kind) throw new Error(PHONE_WORDS.unknown)
  let st: fs.Stats
  try {
    st = await fs.promises.stat(file)
  } catch {
    throw new Error(MEDIA_WORDS.gone)
  }
  if (!st.isFile()) throw new Error(MEDIA_WORDS.gone)
  if (st.size > PHONE_MEDIA_MAX[kind]) throw new Error(PHONE_WORDS.tooBig)
  if (part.kind === 'page') {
    if (kind !== 'pdf') throw new Error('Not allowed: only a PDF has pages.')
    const drawn = pdfPage ? await pdfPage(file, part.page, PDF_PAGE_WIDTH).catch(() => null) : null
    if (!drawn) throw new Error(MEDIA_WORDS.noPages)
    if (part.page >= drawn.pages) throw new Error('Not allowed: there is no such page.')
    if (drawn.png.length > MAX_PDF_PAGE_BYTES) throw new Error(PHONE_WORDS.tooBig)
    return { page: part.page, pages: drawn.pages, src: `data:image/png;base64,${drawn.png.toString('base64')}` }
  }
  if (st.size <= 0 || part.offset >= st.size) throw new Error('Not allowed: bad offset.')
  const handle = await fs.promises.open(file, 'r')
  try {
    const want = Math.min(PHONE_MEDIA_CHUNK_BYTES, st.size - part.offset)
    const buf = Buffer.alloc(want)
    const { bytesRead } = await handle.read(buf, 0, want, part.offset)
    if (bytesRead <= 0) throw new Error(MEDIA_WORDS.broken)
    return { offset: part.offset, size: st.size, data: buf.subarray(0, bytesRead).toString('base64'), done: part.offset + bytesRead >= st.size }
  } finally {
    await handle.close()
  }
}

// ---- Counts once: a confirm from the phone is carried out at most once ----

// The confirms already carried out (by their id), newest last, at most `max`: a second arrival of the same confirm (a
// resend, a replay, a second tap that raced the first) is refused before anything runs.
export function onceGuard(max = 500) {
  const seen: string[] = []
  const set = new Set<string>()
  return {
    take(id: string): boolean {
      if (set.has(id)) return false
      set.add(id)
      seen.push(id)
      while (seen.length > max) set.delete(seen.shift()!)
      return true
    },
    has: (id: string) => set.has(id)
  }
}

// ---- A chat card's own button from the phone (card.act) ----


// The PC's own handlers for each button (remote.ts gives the real ones; tests give fakes), and what is waiting now.
export interface CardActDeps {
  items(): Promise<ChatItem[]> | ChatItem[] // the project's chat, as the PC shows it
  xLoginWaiting(): boolean // an X sign-in card of this project waits
  permissionWaiting(itemId: string): boolean // chat.cardStillWaiting
  handoff(cardId: string, action: 'send' | 'dismiss'): Promise<unknown> | unknown
  safeguardFresh(): Promise<unknown> | unknown
  safeguardModel(card: Extract<ChatItem, { kind: 'safeguard' }>['card'], model: string): Promise<unknown> | unknown
  ownModelRetry(): Promise<unknown> | unknown
  ownModelToClaude(): Promise<unknown> | unknown
  studioDecide(reviewId: string, status: 'approved' | 'changes' | 'rejected', comment?: string): Promise<{ sent?: boolean } | unknown> | { sent?: boolean } | unknown
  researchAsk(cardId: string, question: string): Promise<unknown> | unknown
  xSignIn(): Promise<string> | string
  permission(itemId: string, choice: import('../shared/phoneCardActs').PermissionChoice): void
  // Dismiss on any card (cardDismiss.ts): Not now for one that asks, else it just closes. Never presses the card's own action.
  dismissCard(itemId: string): Promise<{ ok: boolean; why?: string }> | { ok: boolean; why?: string }
}

import { isFinishedCardId } from '../shared/cardDismiss'

export const CARD_GONE = 'Not allowed: that card is no longer waiting.'

// One button, only while its card is in the chat and still waiting (else refused in words the phone shows as
// "Already answered: nothing was changed."), then exactly the PC button's own handler. `refuse` throws the refusal.
export async function runCardAct(op: CardOp, d: CardActDeps, refuse: (why: string) => never): Promise<{ ok: boolean; text?: string }> {
  const items = await d.items()
  const gone = (): never => refuse(CARD_GONE)
  switch (op.kind) {
    case 'handoff':
      if (!items.some((i) => i.kind === 'handoff' && i.card.id === op.cardId && i.card.state === 'offered')) gone()
      await d.handoff(op.cardId, op.action)
      return { ok: true }
    case 'safeguard-fresh':
      if (!items.some((i) => i.kind === 'safeguard' && !i.card.switchedTo)) gone()
      await d.safeguardFresh()
      return { ok: true }
    case 'safeguard-model': {
      const item = items.find((i): i is Extract<ChatItem, { kind: 'safeguard' }> => i.kind === 'safeguard' && i.card.id === op.cardId && !i.card.switchedTo)
      if (!item) return gone()
      await d.safeguardModel(item.card, op.model)
      return { ok: true }
    }
    case 'own-model':
      if (!items.some((i) => i.kind === 'own-model-down' && i.card.resolved !== 'ready')) gone()
      await (op.action === 'retry' ? d.ownModelRetry() : d.ownModelToClaude())
      return { ok: true }
    case 'studio': {
      if (!items.some((i) => i.kind === 'studio-review' && i.card.reviewId === op.reviewId)) gone()
      const r = (await d.studioDecide(op.reviewId, op.status, op.comment)) as { sent?: boolean } | undefined
      return { ok: true, text: op.status === 'approved' ? 'Approved.' : r?.sent ? 'Sent to the orchestrator.' : 'Saved.' }
    }
    case 'research-ask':
      if (!items.some((i) => i.kind === 'prior-art' && i.card.id === op.cardId)) gone()
      await d.researchAsk(op.cardId, op.question)
      return { ok: true }
    case 'x-sign-in': {
      if (!d.xLoginWaiting()) gone()
      return { ok: true, text: await d.xSignIn() }
    }
    case 'permission':
      if (!d.permissionWaiting(op.itemId)) gone()
      d.permission(op.itemId, op.choice)
      return { ok: true }
    case 'dismiss': {
      if (!isFinishedCardId(op.itemId) && !items.some((i) => i.id === op.itemId)) gone()
      const done = await d.dismissCard(op.itemId)
      if (!done.ok) refuse(done.why ?? CARD_GONE)
      return { ok: true }
    }
  }
}

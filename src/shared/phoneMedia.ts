// A card's PDF, or a picture or video over 4 MB, on the paired phone (docs/remote.md, "Every card on the phone"; the
// owner, 2026-11-17: "all card ls should ba answerable on the phone no card should push to open on pc").
//
// The card's first look (asks.reading, asks.picture, embed.view) says what it is and how big (src/main/phoneCardsCore.ts
// phoneFileView): a 'stream' (a big picture or video) or 'pdf-pages' (a PDF). The phone then asks for it in parts with
// `card.media`, naming the same card it opened it from (MediaVia): every part runs that card's own access check again on
// the PC, exactly as the first look did, so a card that is gone, answered or in a project the phone can't see stops the
// rest. The parts go one at a time over the existing paired, sealed link:
//   a big picture or video   256 KB pieces of the file (PHONE_MEDIA_CHUNK_BYTES), put together on the phone and shown
//                            from a blob: address; capped (PHONE_MEDIA_MAX) so a phone never holds more than it can
//   a PDF                    one page at a time, drawn on the PC as a phone-sized picture (src/main/pdfPages.ts);
//                            where the PC can't draw it, its bytes in pieces (capped) for the phone to keep
// Nothing is kept on the PC for it, nothing opens on the PC, and the phone keeps nothing once the card is closed.
// Pure: no Electron, no DOM.

export const PHONE_MEDIA_CHUNK_BYTES = 256 * 1024
// The most a phone fetches of one file (a picture, a video, a PDF to keep): beyond it, the card says it is too big.
export const PHONE_MEDIA_MAX = { image: 40 * 1024 * 1024, video: 80 * 1024 * 1024, pdf: 60 * 1024 * 1024 } as const
// A PDF page, drawn: its width in pixels (sharp on a phone at 3x), and the largest picture of one page that is sent.
export const PDF_PAGE_WIDTH = 1080
export const MAX_PDF_PAGE_BYTES = 4 * 1024 * 1024
export const MAX_PDF_PAGES = 2000

export type MediaKind = keyof typeof PHONE_MEDIA_MAX

// Which card the file was opened from (the phone sends it back with every part).
export type MediaVia = { via: 'reading'; askId: string } | { via: 'picture'; askId: string; index: number } | { via: 'embed'; embedId: string; key: string }
export type MediaPart = { kind: 'chunk'; offset: number } | { kind: 'page'; page: number }

export interface MediaChunk {
  offset: number
  size: number
  data: string // base64
  done: boolean
}
export interface PdfPage {
  page: number
  pages: number
  src: string // data:image/png;base64,...
}

export const MEDIA_WORDS = {
  tooBig: 'This is too big to show on a phone.',
  noPages: 'This PC can’t draw PDF pages, so the PDF comes to the phone to keep instead.',
  broken: 'It didn’t arrive in one piece. Try again.',
  gone: 'This is no longer available.'
} as const

const ID = /^[A-Za-z0-9._:@-]{1,200}$/
const isId = (v: unknown): v is string => typeof v === 'string' && ID.test(v)
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null)

export function cleanMediaVia(v: unknown): MediaVia | null {
  const o = obj(v)
  if (!o) return null
  if (o.via === 'reading' && isId(o.askId)) return { via: 'reading', askId: o.askId }
  if (o.via === 'picture' && isId(o.askId) && Number.isInteger(o.index) && (o.index as number) >= 0 && (o.index as number) < 4) return { via: 'picture', askId: o.askId, index: o.index as number }
  if (o.via === 'embed' && isId(o.embedId) && isId(o.key)) return { via: 'embed', embedId: o.embedId, key: o.key }
  return null
}

export function cleanMediaPart(v: unknown): MediaPart | null {
  const o = obj(v)
  if (!o) return null
  if (o.kind === 'chunk' && Number.isInteger(o.offset) && (o.offset as number) >= 0 && (o.offset as number) < PHONE_MEDIA_MAX.video) return { kind: 'chunk', offset: o.offset as number }
  if (o.kind === 'page' && Number.isInteger(o.page) && (o.page as number) >= 0 && (o.page as number) < MAX_PDF_PAGES) return { kind: 'page', page: o.page as number }
  return null
}

const B64 = /^[A-Za-z0-9+/]*=*$/
// What the phone accepts back (and the PC sends: the last shape check before anything leaves).
export function cleanMediaChunk(v: unknown): MediaChunk | null {
  const o = obj(v)
  if (!o) return null
  const { offset, size, data, done } = o
  if (!Number.isInteger(offset) || !Number.isInteger(size) || typeof data !== 'string' || typeof done !== 'boolean') return null
  if ((offset as number) < 0 || (size as number) <= 0 || (size as number) > PHONE_MEDIA_MAX.video || (offset as number) >= (size as number)) return null
  if (!data.length || data.length > Math.ceil((PHONE_MEDIA_CHUNK_BYTES * 4) / 3) + 8 || !B64.test(data)) return null
  return { offset: offset as number, size: size as number, data, done }
}
const DATA_PNG = /^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+=*$/
export function cleanPdfPage(v: unknown): PdfPage | null {
  const o = obj(v)
  if (!o) return null
  const { page, pages, src } = o
  if (!Number.isInteger(page) || !Number.isInteger(pages) || (pages as number) < 1 || (pages as number) > MAX_PDF_PAGES || (page as number) < 0 || (page as number) >= (pages as number)) return null
  if (typeof src !== 'string' || src.length > Math.ceil((MAX_PDF_PAGE_BYTES * 4) / 3) + 40 || !DATA_PNG.test(src)) return null
  return { page: page as number, pages: pages as number, src }
}

// The phone: the parts of a file, one after another, put together. `get` asks for one part (card.media); `alive` stops
// it as soon as the card is closed (nothing is kept). Each part must carry on exactly where the last ended, with the size
// the card said, else it stops ("didn't arrive in one piece"). Between parts it lets the page breathe (`pause`).
export async function fetchMediaParts(o: {
  size: number
  kind: MediaKind
  get: (offset: number) => Promise<unknown>
  alive: () => boolean
  progress?: (received: number) => void
  pause?: () => Promise<void>
}): Promise<Uint8Array[] | null> {
  if (!Number.isInteger(o.size) || o.size <= 0 || o.size > PHONE_MEDIA_MAX[o.kind]) throw new Error(MEDIA_WORDS.tooBig)
  const parts: Uint8Array[] = []
  let offset = 0
  while (offset < o.size) {
    const piece = cleanMediaChunk(await o.get(offset))
    if (!o.alive()) return null
    if (!piece || piece.offset !== offset || piece.size !== o.size) throw new Error(MEDIA_WORDS.broken)
    const bin = atob(piece.data)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    if (!bytes.length || offset + bytes.length > o.size) throw new Error(MEDIA_WORDS.broken)
    parts.push(bytes)
    offset += bytes.length
    o.progress?.(offset)
    if (piece.done) break
    await o.pause?.()
  }
  if (offset !== o.size) throw new Error(MEDIA_WORDS.broken)
  return parts
}

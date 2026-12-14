// Small previews of the pictures in a thread view (ThreadMedia.tsx), so a tile never waits for its full-size picture
// (owner, 2026-12-04: "the images in these chats are taking way to long to load").
//
//   - The window asks for all the tiles it can see in one call (previewBatch), not one call per tile.
//   - Each picture is found exactly as before (threadMediaCore.ts decides what may load, and the "no longer available"
//     and "wasn't captured" wording), then known by its content: the same bytes always have the same preview.
//   - A preview made before comes back instead of the full picture: a small WebP, about twice the largest tile
//     (PREVIEW_LONG_SIDE), from Evani.App's own cache folder (<userData>/chat-thumbs). Safe to clear: it is made again
//     the next time the picture is shown. The original files are never changed or re-encoded.
//   - With no preview yet, the full picture comes back as before, with a key: the window draws the preview once
//     (chatPreview.ts) and hands it back (save). Only a key this process gave out is accepted, and only a small WebP.
//
// No Electron here: tests/chatThumbs.test.mjs runs it against a real folder.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ThreadMediaResult } from '../shared/threadMedia'
import { PREVIEW_MAX_BYTES, type PreviewRequest, type PreviewResult } from '../shared/chatPreview'

export { PREVIEW_MAX_BYTES }

const MAX_FILES = 4000 // about 100 MB at the most; the oldest quarter goes past this
const MAX_ISSUED = 4000
const MAX_BATCH = 64
const KEY = /^[0-9a-f]{40}$/

// A picture's content key: the same picture (its data address) always gives the same key.
export const previewKeyOf = (src: string): string => crypto.createHash('sha1').update(src).digest('hex')

export const isWebp = (b: Uint8Array): boolean =>
  b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50

export class ChatThumbStore {
  private names: Set<string> | null = null
  private readonly issued = new Map<string, number>() // keys handed to the window, waiting for their preview
  private readonly hot = new Map<string, string>() // key -> data address, the most recent few (a reopened thread)

  readonly dir: string
  private readonly maxFiles: number

  constructor(dir: string, maxFiles = MAX_FILES) {
    this.dir = dir
    this.maxFiles = maxFiles
  }

  private set(): Set<string> {
    if (!this.names) {
      try {
        this.names = new Set(fs.readdirSync(this.dir).filter((n) => /^[0-9a-f]{40}\.webp$/.test(n)))
      } catch {
        this.names = new Set()
      }
    }
    return this.names
  }

  has(key: string): boolean {
    return KEY.test(key) && this.set().has(`${key}.webp`)
  }

  // The preview as a data address (null: none, or it can't be read: it is made again).
  async get(key: string): Promise<string | null> {
    if (!this.has(key)) return null
    const warm = this.hot.get(key)
    if (warm) return warm
    try {
      const bytes = await fs.promises.readFile(path.join(this.dir, `${key}.webp`))
      if (!isWebp(bytes) || bytes.length > PREVIEW_MAX_BYTES) throw new Error('not a preview')
      return this.remember(key, `data:image/webp;base64,${bytes.toString('base64')}`)
    } catch {
      this.set().delete(`${key}.webp`)
      return null
    }
  }

  private remember(key: string, src: string): string {
    this.hot.delete(key)
    this.hot.set(key, src)
    while (this.hot.size > 300) this.hot.delete(this.hot.keys().next().value!)
    return src
  }

  // The window may hand back a preview for this key.
  issue(key: string): void {
    this.issued.delete(key)
    this.issued.set(key, Date.now())
    while (this.issued.size > MAX_ISSUED) this.issued.delete(this.issued.keys().next().value!)
  }

  // A preview the window drew: kept only for a key given out here, and only a small WebP.
  async save(key: unknown, bytes: unknown): Promise<boolean> {
    if (typeof key !== 'string' || !KEY.test(key) || !this.issued.has(key)) return false
    if (!(bytes instanceof Uint8Array) || bytes.length > PREVIEW_MAX_BYTES || !isWebp(bytes)) return false
    this.issued.delete(key)
    const name = `${key}.webp`
    const target = path.join(this.dir, name)
    const part = `${target}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.part`
    try {
      await fs.promises.mkdir(this.dir, { recursive: true })
      await fs.promises.writeFile(part, bytes)
      await fs.promises.rename(part, target)
    } catch {
      await fs.promises.rm(part, { force: true }).catch(() => undefined)
      return false
    }
    const set = this.set()
    set.add(name)
    this.remember(key, `data:image/webp;base64,${Buffer.from(bytes).toString('base64')}`)
    if (set.size > this.maxFiles) await this.prune().catch(() => undefined)
    return true
  }

  // Too many: the oldest quarter goes (they are made again when shown).
  private async prune(): Promise<void> {
    const names = [...this.set()]
    const times = await Promise.all(names.map((n) => fs.promises.stat(path.join(this.dir, n)).then((s) => s.mtimeMs, () => 0)))
    const order = names.map((n, i) => [n, times[i]] as const).sort((a, b) => a[1] - b[1])
    for (const [name] of order.slice(0, Math.ceil(names.length / 4))) {
      await fs.promises.unlink(path.join(this.dir, name)).catch(() => undefined)
      this.set().delete(name)
      this.hot.delete(name.slice(0, 40))
    }
  }
}

// One answer: a cached preview in place of the full picture, or the full picture with the key for its preview.
export async function withPreview(r: ThreadMediaResult, store: ChatThumbStore): Promise<PreviewResult> {
  if (r.action !== 'image' || !r.src.startsWith('data:image/')) return r
  const key = previewKeyOf(r.src)
  const thumb = await store.get(key)
  if (thumb) return { action: 'image', name: r.name, src: '', thumb, thumbKey: key }
  store.issue(key)
  return { ...r, thumbKey: key }
}

// The tiles a thread view can see, in one call. Each is found exactly as a single tile was (ThreadMedia.tsx load):
// its picture inside the transcript, or its file; a file that's gone falls back to the copy inside the transcript.
export async function previewBatch(
  requests: unknown,
  store: ChatThumbStore,
  media: (req: PreviewRequest) => Promise<ThreadMediaResult>,
  inline: (req: PreviewRequest, n: number) => Promise<{ src: string } | null>
): Promise<PreviewResult[]> {
  const list = Array.isArray(requests) ? requests.slice(0, MAX_BATCH) : []
  return Promise.all(
    list.map(async (raw): Promise<PreviewResult> => {
      const req = cleanRequest(raw)
      const name = req?.label ?? 'picture'
      if (!req) return { action: 'unavailable', name }
      try {
        if (req.inline !== undefined) {
          const r = await inline(req, req.inline).catch(() => null)
          return r ? withPreview({ action: 'image', name, src: r.src }, store) : { action: 'missing', name }
        }
        if (!req.path) return { action: 'unavailable', name }
        const r = await media(req)
        if (r.action !== 'image' && req.alsoInline !== undefined) {
          const x = await inline(req, req.alsoInline).catch(() => null)
          if (x) return withPreview({ action: 'image', name, src: x.src }, store)
        }
        return withPreview(r, store)
      } catch {
        return { action: 'unavailable', name }
      }
    })
  )
}

const nat = (v: unknown): number | undefined => (Number.isInteger(v) && (v as number) >= 0 && (v as number) < 1e7 ? (v as number) : undefined)

function cleanRequest(raw: unknown): PreviewRequest | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const entry = nat(o.entry)
  if (entry === undefined) return null
  const label = typeof o.label === 'string' ? o.label.slice(0, 120) : 'picture'
  const p = typeof o.path === 'string' && o.path.length <= 4096 ? o.path : undefined
  const inl = nat(o.inline)
  const also = nat(o.alsoInline)
  return { entry, label, ...(p ? { path: p } : {}), ...(inl !== undefined ? { inline: inl } : {}), ...(also !== undefined ? { alsoInline: also } : {}) }
}

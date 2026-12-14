// The preview behind the Evani library publish card (EvaniPublishAsk.tsx), before the
// user clicks Publish. Electron-free, so tests run it (tests/evaniPreview.test.mjs).
//
//   - A web demo is served from a small read-only file server on 127.0.0.1 only (the
//     same one App Studio uses for plain sites, appStudioServe.ts startStaticServer),
//     for the item's own folder only, and only the files an upload would include (never
//     .env, hidden folders or node_modules). One per waiting card; it stops when the
//     card is answered or replaced, and when Evani.App closes. It is a file server that
//     only answers requests, so it needs no CPU of its own.
//   - Without a web demo, the card gets the preview picture (a small data address) and
//     the README's first lines, read from the folder.
//   - Looking never uploads or changes anything: the server and the reads are read-only.

import fs from 'node:fs'
import path from 'node:path'
import { PREVIEW_IMAGE_BYTES, PREVIEW_README_CHARS, previewPageUrl, type EvaniPreviewCard, type EvaniPreviewInfo, type PreviewTarget } from '../shared/evaniPreview'
import { startStaticServer } from './appStudioServe'
import type { DevServer } from './appStudioDev'

const IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' }

export const normPath = (p: string) => p.replace(/\\/g, '/')

// evani.json from the files an upload would send (it may not be valid JSON: then there is no hint).
export function manifestOf(files: { path: string; data: Buffer }[]): unknown {
  const f = files.find((x) => normPath(x.path).toLowerCase() === 'evani.json')
  if (!f || f.data.length > 200_000) return undefined
  try {
    return JSON.parse(f.data.toString('utf8'))
  } catch {
    return undefined
  }
}

// A file inside the folder (never outside it, not through a link), read as it is now.
function readInside(root: string, rel: string, maxBytes: number): Buffer | null {
  try {
    const realRoot = fs.realpathSync.native(root)
    const real = fs.realpathSync.native(path.resolve(realRoot, ...normPath(rel).split('/')))
    const r = path.relative(realRoot, real)
    if (!r || r.startsWith('..') || path.isAbsolute(r)) return null
    const st = fs.statSync(real)
    if (!st.isFile() || st.size > maxBytes) return null
    return fs.readFileSync(real)
  } catch {
    return null
  }
}

// What the card shows when there is no page: the picture and the README's start.
export function filesPreview(root: string, target: PreviewTarget): EvaniPreviewInfo {
  if (target.kind !== 'files') return { kind: target.kind }
  const info: EvaniPreviewInfo = { kind: 'files' }
  if (target.image) {
    const data = readInside(root, target.image, PREVIEW_IMAGE_BYTES)
    const type = IMAGE_TYPES[path.extname(target.image).slice(1).toLowerCase()]
    if (data && type) info.imageUrl = `data:${type};base64,${data.toString('base64')}`
  }
  if (target.readme) {
    const data = readInside(root, target.readme, 400_000)
    if (data) {
      const text = data.toString('utf8').replace(/\r\n?/g, '\n').trim()
      info.readme = text.slice(0, PREVIEW_README_CHARS)
      if (text.length > PREVIEW_README_CHARS) info.readmeMore = true
    }
  }
  // Nothing readable after all (too big, or gone): say so instead of an empty preview.
  if (!info.imageUrl && !info.readme) return { kind: 'none' }
  return info
}

interface Running {
  dev: DevServer
  root: string
  entry: string
}

// One file server per waiting card (by its key), started on demand, stopped when it's answered.
export function createPreviewServers(start: typeof startStaticServer = startStaticServer) {
  const running = new Map<string, Running>()
  const starting = new Map<string, Promise<Running>>()

  async function ensure(key: string, root: string, entry: string, allowed: readonly string[]): Promise<string> {
    const known = running.get(key)
    if (known && !known.dev.exited) return previewPageUrl(known.dev.url, known.entry)
    running.delete(key)
    let pending = starting.get(key)
    if (!pending) {
      const set = new Set(allowed.map((p) => normPath(p)))
      pending = start(root, { allow: (rel) => set.has(rel) }).then((dev) => {
        const r = { dev, root, entry }
        running.set(key, r)
        return r
      })
      starting.set(key, pending)
      void pending.then(
        () => starting.delete(key),
        () => starting.delete(key)
      )
    }
    const r = await pending
    return previewPageUrl(r.dev.url, r.entry)
  }

  async function stop(key: string): Promise<void> {
    const r = running.get(key) ?? (await starting.get(key)?.catch(() => undefined))
    running.delete(key)
    if (r) await r.dev.stop().catch(() => {})
  }

  return {
    ensure,
    stop,
    // The address now, if it is being served.
    urlOf: (key: string): string | null => {
      const r = running.get(key)
      return r && !r.dev.exited ? previewPageUrl(r.dev.url, r.entry) : null
    },
    keys: () => [...running.keys()],
    // Stops every server whose card is no longer waiting.
    async prune(waiting: ReadonlySet<string>): Promise<void> {
      for (const key of [...running.keys()]) if (!waiting.has(key)) await stop(key)
    },
    async stopAll(): Promise<void> {
      for (const key of [...running.keys()]) await stop(key)
    }
  }
}

export type PreviewServers = ReturnType<typeof createPreviewServers>

// What goes on the card for a target (the address is added once it's served).
export const cardPreview = (target: PreviewTarget, url?: string): EvaniPreviewCard => ({
  kind: target.kind,
  ...(target.kind === 'web' ? { entry: target.entry, because: target.because, ...(url ? { url } : {}) } : {}),
  ...(target.kind === 'files' ? { ...(target.image ? { image: target.image } : {}), ...(target.readme ? { readme: target.readme } : {}) } : {})
})

// "What you're reviewing" notes in the UI (see src/shared/assetBrief.ts): one
// shared store, so the review screen and the Review queue show the same note,
// and a small JPEG of the asset for the model to look at.
//
// Notes are only written when asked: an asset opened for review, or the first
// few items of the Review queue. Everything else only shows notes that were
// already written (viewerBriefs never writes one).

import { useSyncExternalStore } from 'react'
import type { AssetBrief } from '../../../shared/assetBrief'
import type { AssetEntry } from '../../../shared/viewer'
import { api, errorText } from '../util'
import { assetFileUrl, thumbUrl } from './urls'

export interface BriefEntry {
  brief?: AssetBrief
  loading?: boolean
  error?: string
}

// By project, path and version (modified time + size): an edited file starts afresh.
const entries = new Map<string, BriefEntry>()
const listeners = new Set<() => void>()
let version = 0

const keyOf = (projectId: string, asset: Pick<AssetEntry, 'path' | 'mtimeMs' | 'size'>) => `${projectId}\n${asset.path}\n${asset.mtimeMs}\n${asset.size}`

function set(key: string, entry: BriefEntry): void {
  entries.set(key, entry)
  if (entries.size > 5000) entries.delete(entries.keys().next().value!)
  version++
  listeners.forEach((l) => l())
}

export function briefEntry(projectId: string, asset: Pick<AssetEntry, 'path' | 'mtimeMs' | 'size'>): BriefEntry | undefined {
  return entries.get(keyOf(projectId, asset))
}

// Re-render when any note arrives.
export function useBriefVersion(): number {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => version
  )
}

// ---- A small picture for the model ----

const BROWSER_IMAGES = new Set(['png', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'bmp'])
const MAX_SIDE = 768
const MAX_SOURCE_BYTES = 64 * 1024 * 1024

export interface BriefPicture {
  data: string // JPEG, base64
  width: number // the original's size
  height: number
}

function toBase64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

// Any image the browser can decode, shrunk to at most 768 px as a JPEG.
export async function shrinkImage(source: Blob | ImageBitmap): Promise<BriefPicture> {
  const bitmap = source instanceof Blob ? await createImageBitmap(source) : source
  try {
    const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height))
    const w = Math.max(1, Math.round(bitmap.width * scale))
    const h = Math.max(1, Math.round(bitmap.height * scale))
    const canvas = new OffscreenCanvas(w, h)
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = '#202020' // transparent parts on dark grey, as the viewer shows them
    ctx.fillRect(0, 0, w, h)
    ctx.drawImage(bitmap, 0, 0, w, h)
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 })
    return { data: toBase64(new Uint8Array(await blob.arrayBuffer())), width: bitmap.width, height: bitmap.height }
  } finally {
    bitmap.close()
  }
}

export async function pictureFromUrl(url: string): Promise<BriefPicture | null> {
  try {
    const response = await fetch(url)
    if (!response.ok) return null
    return await shrinkImage(await response.blob())
  } catch {
    return null
  }
}

export async function pictureFromPng(png: string): Promise<BriefPicture | null> {
  try {
    const bin = atob(png)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return await shrinkImage(new Blob([bytes], { type: 'image/png' }))
  } catch {
    return null
  }
}

// What can be had without opening it: the image itself, else its thumbnail.
export async function quickPicture(base: string, projectId: string, asset: AssetEntry, thumbKey?: string): Promise<BriefPicture | null> {
  if (asset.kind === 'texture' && BROWSER_IMAGES.has(asset.ext) && asset.size <= MAX_SOURCE_BYTES) {
    const picture = await pictureFromUrl(assetFileUrl(base, projectId, asset))
    if (picture) return picture
  }
  const key = asset.thumb ? asset.thumbKey : thumbKey
  if (!key) return null
  const thumb = await pictureFromUrl(thumbUrl(base, key))
  // A thumbnail's size isn't the asset's.
  return thumb ? { ...thumb, width: 0, height: 0 } : null
}

// ---- Asking for notes ----

const asking = new Map<string, Promise<AssetBrief | null>>()

// Write (or fetch the cached) note for this asset. `picture` is only called
// when a note has to be written (none is cached for this version).
export function requestBrief(projectId: string, asset: AssetEntry, picture: () => Promise<BriefPicture | null>, force = false): Promise<AssetBrief | null> {
  const key = keyOf(projectId, asset)
  const have = entries.get(key)
  if (!force && have?.brief) return Promise.resolve(have.brief)
  const busy = asking.get(key)
  if (busy && !force) return busy
  set(key, { ...have, loading: true, error: undefined })
  const run = (async () => {
    try {
      // Cached already? Then no picture is needed.
      if (!force) {
        const cached = (await api.viewerBriefs(projectId, [asset.path]))[asset.path]
        if (cached) {
          set(key, { brief: cached })
          return cached
        }
      }
      const pic = await picture().catch(() => null)
      const brief = await api.viewerBrief(projectId, {
        path: asset.path,
        image: pic?.data,
        width: pic?.width || undefined,
        height: pic?.height || undefined,
        force
      })
      set(key, { brief })
      return brief
    } catch (e) {
      set(key, { brief: have?.brief, error: errorText(e) })
      return null
    } finally {
      asking.delete(key)
    }
  })()
  asking.set(key, run)
  return run
}

// Load notes already written for these assets (none are written).
export async function loadCachedBriefs(projectId: string, assets: AssetEntry[]): Promise<void> {
  const missing = assets.filter((a) => !entries.has(keyOf(projectId, a)))
  if (!missing.length) return
  try {
    const found = await api.viewerBriefs(
      projectId,
      missing.map((a) => a.path)
    )
    for (const a of missing) if (found[a.path]) set(keyOf(projectId, a), { brief: found[a.path] })
  } catch {
    // Shown without notes.
  }
}

// The Evani.dev tab's asset view, screenshots and pictures (EvaniDevPanel.tsx, src/main/evaniDev.ts).
//
//   - Asset focus: the running game lists its assets (`asset.list`), shows one on its own
//     (`asset.focus`, a turntable or an orbit view) and goes back to the game (`asset.clear`).
//     These are new live commands Evani.App asks Evani.Dev for (docs/evani-dev-asset-view.md);
//     an engine without them answers `unknown_command`, and the tab says in plain words that
//     asset view needs an Evani.Dev update, never showing a broken view.
//   - While an asset is focused, what you send is labelled for that asset only: its name, id,
//     file and a picture of it, so the AI changes just that asset.
//   - Pictures in the strip (paste, drop, attach, the Screenshot button): checked here, then
//     sent with the message the same way the project chat sends them.
//
// Pure: no Electron, no DOM, so tests load it directly.

import type { ImageAttachment } from './types'

// ---- Assets ----

export interface DevAsset {
  id: string // the engine's id for it (`asset.focus { id }`)
  name: string // plain words: "Kart body"
  kind: string // mesh, sprite, prop, character, material, texture... ('' when the engine doesn't say)
  path: string // the file that defines it, relative to the engine folder ('' when the engine doesn't say)
  instances?: number // how many are in the scene now
}

export interface DevAssetFocus extends DevAsset {
  view: AssetViewMode
}

export type AssetViewMode = 'turntable' | 'orbit'
export const ASSET_VIEW_MODES: readonly { value: AssetViewMode; label: string; title: string }[] = [
  { value: 'turntable', label: 'Turntable', title: 'The asset turns slowly on its own' },
  { value: 'orbit', label: 'Orbit', title: 'Drag in the view to turn around the asset; the wheel zooms' }
]

// What the tab knows about the engine's asset view: not asked yet, there, or missing (an older engine).
export type AssetSupport = 'unknown' | 'yes' | 'needs-update'

export const ASSET_VIEW_NEEDS_UPDATE = 'Asset view needs an Evani.Dev update. Until then, feedback goes on the whole game.'
export const ASSET_NOT_CONNECTED = 'The tab isn’t connected to the engine yet. Try again in a moment.'

const MAX_ASSETS = 1000
const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '')

// An engine-relative file path, as the engine reported it: forward slashes, no `..`, no drive.
export function cleanAssetPath(raw: unknown): string {
  const p = str(raw, 300).replace(/\\/g, '/')
  if (!p || /^[a-z]:/i.test(p) || p.startsWith('/') || p.split('/').includes('..')) return ''
  return p
}

export function parseAsset(raw: unknown): DevAsset | null {
  if (!raw || typeof raw !== 'object') return null
  const a = raw as Record<string, unknown>
  const id = str(a.id, 200)
  if (!id) return null
  const name = str(a.name, 120) || id
  const instances = typeof a.instances === 'number' && Number.isFinite(a.instances) && a.instances >= 0 ? Math.floor(a.instances) : undefined
  return { id, name, kind: str(a.kind, 40), path: cleanAssetPath(a.path), ...(instances !== undefined ? { instances } : {}) }
}

// `asset.list`'s result: the assets (focusable ones only), and the one focused now.
export function parseAssetList(raw: unknown): { assets: DevAsset[]; focused: string | null } {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const list = Array.isArray(r.assets) ? r.assets : []
  const seen = new Set<string>()
  const assets: DevAsset[] = []
  for (const item of list.slice(0, MAX_ASSETS)) {
    if (item && typeof item === 'object' && (item as Record<string, unknown>).focusable === false) continue
    const a = parseAsset(item)
    if (!a || seen.has(a.id)) continue
    seen.add(a.id)
    assets.push(a)
  }
  const focused = str(r.focused, 200) || null
  return { assets, focused }
}

// The quick search: every word must match the name, id, kind or file.
export function filterAssets(assets: DevAsset[], query: string): DevAsset[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return assets
  return assets.filter((a) => {
    const hay = `${a.name} ${a.id} ${a.kind} ${a.path}`.toLowerCase()
    return words.every((w) => hay.includes(w))
  })
}

export const parseViewMode = (raw: unknown): AssetViewMode => (raw === 'orbit' ? 'orbit' : 'turntable')

// ---- What goes to the orchestrator while an asset is focused ----

// The label put before your words, so the AI changes just that asset. `picture: false` when no
// picture of the asset could go with the message (the game wasn't on screen to capture).
export type AssetLabelFor = Pick<DevAsset, 'id' | 'name' | 'path'> & { picture?: boolean }
export function assetLabel(focus: AssetLabelFor): string {
  const file = focus.path ? `, file ${focus.path}` : ''
  const shot = focus.picture === false ? '' : ' The attached screenshot shows it on its own in the asset view.'
  return `Feedback on one asset only: "${focus.name}" (asset id ${focus.id}${file}). Change only this asset and leave the rest of the game as it is.${shot}`
}

// ---- The engine's answers, in plain words ----

export interface AssetErrorLike {
  code: string
  message?: string
  data?: Record<string, unknown> | null
}

// What the tab says when the engine turns an asset command down, and whether the list it shows
// is out of date (an id the engine no longer knows: the window asks for the list again).
export function assetErrorText(e: AssetErrorLike, what = 'That'): { text: string; stale: boolean } {
  switch (e.code) {
    case 'unknown_target': {
      const raw = e.data?.did_you_mean
      const guess = str(Array.isArray(raw) ? raw[0] : raw, 120)
      return { text: `That asset isn’t in the game any more${guess ? ` (did you mean ${guess}?)` : ''}. The list has been refreshed.`, stale: true }
    }
    case 'invalid_value':
      return { text: 'That asset can’t be shown on its own (sounds and screen effects can’t).', stale: true }
    case 'no_engine':
    case 'not_connected':
      return { text: ASSET_NOT_CONNECTED, stale: false }
    case 'timeout':
      return { text: 'The game didn’t answer in time. Nothing changed.', stale: false }
    case 'paused': // Windows paused the page (shared/evaniDevHidden.ts): the message says why
      return { text: `${str(e.message || 'The game is paused.', 300)} Nothing changed.`, stale: false }
    default: {
      const msg = str(e.message || e.code || 'unknown error', 300)
      return { text: `${what} didn’t work: ${msg}`, stale: false }
    }
  }
}

// `asset.focus`'s answer, filled in from the list where the engine leaves something out.
export function focusFromReply(result: unknown, id: string, mode: AssetViewMode, known?: DevAsset): DevAssetFocus {
  const got = parseAsset(result)
  const r = result && typeof result === 'object' ? (result as Record<string, unknown>) : {}
  const instances = got?.instances ?? known?.instances
  return {
    id: got?.id ?? id,
    name: got && got.name !== got.id ? got.name : (known?.name ?? got?.name ?? id),
    kind: got?.kind || known?.kind || '',
    path: got?.path || known?.path || '',
    ...(instances !== undefined ? { instances } : {}),
    view: r.view === 'orbit' || r.view === 'turntable' ? r.view : mode
  }
}

// The chat line's tag: what went with your words.
export function sendTag(o: { worker?: string; images: number; asset?: string }): string | undefined {
  const parts = [o.worker, o.images ? `${o.images} picture${o.images === 1 ? '' : 's'}` : '', o.asset ? `asset: ${o.asset}` : ''].filter(Boolean)
  return parts.length ? parts.join(' · ') : undefined
}

// ---- Pictures ----

export const MAX_DEV_IMAGES = 6
export const MAX_DEV_IMAGE_BYTES = 5 * 1024 * 1024 // the model's own limit per picture
export const DEV_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/
export const base64Bytes = (data: string): number => Math.floor((data.length * 3) / 4) - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)

// The pictures sent from the window, checked: known picture types, real base64, each under the
// model's limit, at most six. Anything else is left out (the reason goes back to the window).
export function cleanDevImages(raw: unknown): { images: ImageAttachment[]; dropped: string[] } {
  const images: ImageAttachment[] = []
  const dropped: string[] = []
  if (!Array.isArray(raw)) return { images, dropped }
  for (const item of raw) {
    if (images.length >= MAX_DEV_IMAGES) {
      dropped.push(`Only ${MAX_DEV_IMAGES} pictures go with one message.`)
      break
    }
    const i = item && typeof item === 'object' ? (item as Record<string, unknown>) : {}
    const mediaType = typeof i.mediaType === 'string' ? i.mediaType.toLowerCase() : ''
    const data = typeof i.data === 'string' ? i.data : ''
    if (!(DEV_IMAGE_TYPES as readonly string[]).includes(mediaType)) {
      dropped.push('A picture that isn’t PNG, JPEG, GIF or WebP was left out.')
      continue
    }
    if (!data || data.length % 4 !== 0 || !BASE64.test(data)) {
      dropped.push('A picture that couldn’t be read was left out.')
      continue
    }
    if (base64Bytes(data) > MAX_DEV_IMAGE_BYTES) {
      dropped.push('A picture over 5 MB was left out.')
      continue
    }
    images.push({ mediaType, data })
  }
  return { images, dropped }
}

// The screenshot's file name in the engine project's screenshots folder
// (.vibedeck/screenshots/evani-dev/, the folder Evani.Dev's own checks use).
export const SCREENSHOT_DIR = ['.vibedeck', 'screenshots', 'evani-dev'] as const
export function screenshotName(at: Date, focus?: Pick<DevAsset, 'id'> | null): string {
  const p = (n: number) => String(n).padStart(2, '0')
  const stamp = `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}_${p(at.getHours())}-${p(at.getMinutes())}-${p(at.getSeconds())}`
  const what = focus ? `asset-${focus.id.replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'asset'}` : 'game'
  return `${stamp}-${what}.png`
}

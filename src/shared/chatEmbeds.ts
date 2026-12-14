// Things the orchestrator shows the owner right inside its chat (the Evani Bible, ORCH-35; owner, 2026-11-15: "anything,
// really, that you want me to look at, give me a button, as soon as I press that button, it expands and loads it in the
// channel window"). The orchestrator calls show_in_chat (src/main/chatEmbeds.ts) with a file or an address; the step's
// result carries the embed record (below), so it comes back with the chat after a restart; the chat draws it as an
// inline viewer under the step (src/renderer/src/components/ChatEmbedView.tsx).
//
//   - Opens by itself by default (Settings › AI & replies › "Open things in chat automatically"); off: a button.
//   - Scrolled out of view it closes (its 3D view, page or video is let go) and shows its button; it reopens only on a
//     click. Only the newest few stay open at once (MAX_LIVE_EMBEDS).
//   - Evani.App keeps its own copy of each file for as long as the chat is kept (src/main/chatEmbedsCore.ts); after that,
//     or when there never was one, the button says it is no longer available.
//
// Pure: no Electron, no DOM. tests/chatEmbeds.test.mjs runs it.

import { INLINE_AUDIO_EXTENSIONS, INLINE_IMAGE_EXTENSIONS, INLINE_VIDEO_EXTENSIONS, MARKDOWN_EXTENSIONS, PAGE_EXTENSIONS, baseOfFile, extOfFile } from './fileKinds'

export const SHOW_IN_CHAT_TOOL = 'show_in_chat'
export const SHOW_IN_CHAT_FULL_NAME = `mcp__vibedeck__${SHOW_IN_CHAT_TOOL}`

// What an inline viewer shows: a picture, a video, a sound (a compact player bar), a 3D model, a web page (an address, or a page file served from this
// computer), a note (Markdown), plain text or code, a PDF, or any other file (its name, size and an Open button).
export type EmbedKind = 'image' | 'video' | 'audio' | 'model' | 'page' | 'markdown' | 'text' | 'pdf' | 'file'

export const MODEL_EXTENSIONS = ['glb', 'gltf', 'fbx', 'obj', 'stl', 'ply']
export const TEXT_EXTENSIONS = [
  'txt', 'log', 'json', 'jsonc', 'yaml', 'yml', 'toml', 'ini', 'csv', 'tsv', 'xml',
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rs', 'go', 'java', 'kt', 'swift', 'c', 'h', 'cpp', 'hpp', 'cs', 'css', 'scss',
  'sh', 'ps1', 'bat', 'cmd', 'sql', 'lua', 'rb', 'php', 'diff', 'patch', 'gd', 'glsl', 'wgsl'
]

// The kind of a file, by its name.
export function embedKindOfFile(file: string): Exclude<EmbedKind, 'page'> | 'page' {
  const e = extOfFile(file)
  if (INLINE_IMAGE_EXTENSIONS.includes(e)) return 'image'
  if (INLINE_VIDEO_EXTENSIONS.includes(e)) return 'video'
  if (INLINE_AUDIO_EXTENSIONS.includes(e)) return 'audio'
  if (MODEL_EXTENSIONS.includes(e)) return 'model'
  if (PAGE_EXTENSIONS.includes(e)) return 'page'
  if (MARKDOWN_EXTENSIONS.includes(e)) return 'markdown'
  if (e === 'pdf') return 'pdf'
  if (TEXT_EXTENSIONS.includes(e)) return 'text'
  return 'file'
}

// An address the chat may show in its frame: any https page, or http only on this computer (a dev server: localhost
// and 127.0.0.1 to 127.0.0.7, the hosts the window's frame policy allows, src/renderer/index.html). Returns the cleaned
// address, or null.
export function embedUrlOf(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2000) return null
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    return null
  }
  if (u.username || u.password) return null
  if (u.protocol === 'https:') return u.href
  if (u.protocol !== 'http:') return null
  const h = u.hostname.toLowerCase()
  return h === 'localhost' || /^127\.0\.0\.[1-7]$/.test(h) ? u.href : null
}

export const isLocalEmbedUrl = (url: string): boolean => {
  try {
    const h = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '')
    return h === 'localhost' || h === '::1' || /^127\./.test(h)
  } catch {
    return false
  }
}

// ---- The record a show_in_chat step carries ----

export const MAX_EMBED_ITEMS = 4 // side by side, to compare
export const EMBED_TITLE_MAX = 120

// One thing in an embed. `key`: its own name inside the embed ("i0", "i1" …).
export interface ChatEmbedItem {
  key: string
  kind: EmbedKind
  title: string
  path?: string // a file, as the orchestrator named it (the copy is Evani.App's own: chatEmbedsCore.ts)
  url?: string // an address
  bytes?: number
  // No copy was kept (it opens only while its file is there): too big, the store is full, or it wasn't there.
  noCopy?: 'too-big' | 'full'
}

export interface ChatEmbed {
  id: string // e<12 hex>: its folder in Evani.App's store
  title: string
  items: ChatEmbedItem[]
  at: number
}

const MARK_OPEN = '[[evani-embed '
const MARK_CLOSE = ']]'

const EMBED_ID = /^e[0-9a-f]{12}$/
const ITEM_KEY = /^i[0-3]$/
const KINDS: readonly EmbedKind[] = ['image', 'video', 'audio', 'model', 'page', 'markdown', 'text', 'pdf', 'file']

export const isEmbedId = (id: unknown): id is string => typeof id === 'string' && EMBED_ID.test(id)
export const isItemKey = (key: unknown): key is string => typeof key === 'string' && ITEM_KEY.test(key)

// The line the step's result ends with: what the chat reads back (and nothing a model has to understand).
export function embedMarker(embed: ChatEmbed): string {
  return `${MARK_OPEN}${JSON.stringify(embed)}${MARK_CLOSE}`
}

const clip = (s: unknown, n: number): string => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, n) : '')

// A checked embed from anything (null when it isn't one).
export function parseEmbed(raw: unknown): ChatEmbed | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (!isEmbedId(r.id) || !Array.isArray(r.items) || !r.items.length) return null
  const items: ChatEmbedItem[] = []
  for (const x of r.items.slice(0, MAX_EMBED_ITEMS)) {
    if (!x || typeof x !== 'object') return null
    const i = x as Record<string, unknown>
    if (!isItemKey(i.key) || !KINDS.includes(i.kind as EmbedKind)) return null
    const path = typeof i.path === 'string' && i.path.length <= 1000 && !i.path.includes('\0') ? i.path : undefined
    const url = typeof i.url === 'string' ? (embedUrlOf(i.url) ?? undefined) : undefined
    if (!path && !url) return null
    items.push({
      key: i.key,
      kind: i.kind as EmbedKind,
      title: clip(i.title, EMBED_TITLE_MAX) || (path ? baseOfFile(path) : url!),
      ...(path ? { path } : {}),
      ...(url ? { url } : {}),
      ...(typeof i.bytes === 'number' && i.bytes >= 0 ? { bytes: i.bytes } : {}),
      ...(i.noCopy === 'too-big' || i.noCopy === 'full' ? { noCopy: i.noCopy } : {})
    })
  }
  return { id: r.id, title: clip(r.title, EMBED_TITLE_MAX) || items[0].title, items, at: typeof r.at === 'number' ? r.at : 0 }
}

// The embed a step carries: only show_in_chat's own result, read back from its marker line.
export function embedOfTool(name: string, output: string | undefined, isError?: boolean): ChatEmbed | null {
  if (isError || !output || !(name === SHOW_IN_CHAT_FULL_NAME || name === SHOW_IN_CHAT_TOOL)) return null
  // The marker is the result's last line.
  const at = output.lastIndexOf(MARK_OPEN)
  if (at < 0) return null
  const tail = output.slice(at + MARK_OPEN.length).trimEnd()
  if (!tail.endsWith(MARK_CLOSE)) return null
  try {
    return parseEmbed(JSON.parse(tail.slice(0, -MARK_CLOSE.length)))
  } catch {
    return null
  }
}

// ---- What the window gets when it opens one (chatEmbed:open, src/main/chatEmbeds.ts) ----

// `rel`: where its original is inside the project, while it is there (Open in Viewer tab).
export type EmbedOpen =
  | { action: 'image' | 'video' | 'audio' | 'model' | 'pdf'; src: string; name: string; ext: string; rel?: string } // a vibedeck-asset address
  | { action: 'markdown' | 'text'; name: string; text: string; clipped: boolean; ext: string; rel?: string }
  // A page, shown in the locked-down frame. reach: what a look at it found first (down: nothing answers; refuses: the
  // site doesn't allow being shown inside another app).
  | { action: 'page'; url: string; name: string; local: boolean; reach?: 'ok' | 'down' | 'refuses' }
  | { action: 'file'; name: string; bytes?: number; canOpen: boolean } // a plain file: its card
  // On the paired phone only (src/main/phoneCardsCore.ts): a page's own HTML, shown in a frame with no scripts (the phone
  // can't reach this PC's files or local pages), and a public https page's address.
  | { action: 'html'; name: string; html: string }
  | { action: 'link'; name: string; url: string }
  // On the paired phone only (src/shared/phoneMedia.ts): a picture or video over 4 MB, fetched in pieces, and a PDF,
  // page by page. `via`: the card it was opened from, which the phone sends back with every part (set by the phone).
  | { action: 'stream'; name: string; ext: string; kind: 'image' | 'video' | 'pdf'; mime: string; bytes: number; via?: import('./phoneMedia').MediaVia & { projectId: string } }
  | { action: 'pdf-pages'; name: string; bytes: number; via?: import('./phoneMedia').MediaVia & { projectId: string } }
  | { action: 'gone'; message: string } // no longer available
  | { action: 'error'; message: string }

// What the window gets for an item's "Copy path" / "Copy link" (chatEmbed:place, src/main/chatEmbeds.ts): the file's full
// path, or the address of a url item. Nothing else about the item; `path` is absent when it can't be told.
export interface EmbedPlaceInfo {
  ok: boolean
  path?: string
  url?: string
  message?: string
}

// What "Open folder" answers: `shown` says which file Explorer got (the original, or Evani.App's kept copy when the
// original is gone); `message` is words for the owner (always set on a failure, and on a fallback to the kept copy).
export interface EmbedRevealResult {
  ok: boolean
  shown?: 'original' | 'kept'
  message?: string
}

// The line a viewer item's buttons show: "Open folder" and "Copy path" for a file, "Copy link" for an address (no
// folder). `phone`: the paired phone has no Explorer and never reaches this PC's folders.
export function embedFileButtons(item: { path?: string; url?: string }, phone: boolean): { openFolder: boolean; copy: 'path' | 'link' | null } {
  if (item.url && !item.path) return { openFolder: false, copy: 'link' }
  if (item.path) return { openFolder: !phone, copy: 'path' }
  return { openFolder: false, copy: null }
}

// ---- Words (one place) ----

export const EMBED_WORDS = {
  open: 'Open here',
  close: 'Close',
  openInTab: 'Open in tab',
  openWithApp: 'Open with this computer’s app',
  openFolder: 'Open folder',
  openFolderHint: 'Open File Explorer with this file selected',
  copyPath: 'Copy path',
  copyPathHint: 'Copy the file’s full path',
  copyLink: 'Copy link',
  copyLinkHint: 'Copy the page’s address',
  copied: 'Copied',
  copyFailed: 'That couldn’t be copied. Try again.',
  noPathHere: 'This path stays on the PC.',
  noFolderPhone: 'Open folder works on the PC only.',
  revealKept: 'The original was moved or deleted, so this shows Evani.App’s kept copy.',
  revealGone: 'The original was moved or deleted, and Evani.App has no kept copy to show.',
  revealGoneNoCopy: 'The original was moved or deleted, and it was too big for Evani.App to keep a copy.',
  revealGoneFull: 'The original was moved or deleted, and Evani.App’s store of kept copies was full at the time.',
  soundOn: 'Sound on',
  soundOff: 'Sound off',
  loading: 'Opening…',
  closedHint: 'Closed to keep Evani.App light: it opens again when you click.',
  gone: 'This is no longer available: Evani.App no longer has its file.',
  goneNoCopy: 'This is no longer available: its file was removed, and it was too big for Evani.App to keep a copy.',
  goneFull: 'This is no longer available: its file was removed, and Evani.App’s store of kept copies was full at the time.',
  pageDown: 'This page didn’t load here. It may have stopped running, or the site doesn’t allow being shown inside another app.',
  muted: 'Muted: nothing plays until you press Sound on or click inside the page.',
  framed: 'Shown in a locked-down frame: no access to Evani.App, no pop-ups, nothing plays by itself.',
  failed: 'This didn’t open here. Try again, or open it in its tab.'
} as const

// "1.2 MB"
export function bytesWords(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n) || n < 0) return ''
  if (n < 1024) return `${n} bytes`
  const units = ['KB', 'MB', 'GB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`
}

// ---- What stays open (the window's own memory; chatEmbedStore.ts) ----

// At most this many viewers are live at once; opening one more closes the one opened longest ago (it shows its button).
export const MAX_LIVE_EMBEDS = 4
// The chat remembers the viewers that closed (scrolled away, or closed by hand) so they stay closed: this many, newest kept.
export const MAX_REMEMBERED_CLOSED = 400

// Does a viewer open by itself when it comes into view? Only with the setting on, only one that never closed, and
// only among the newest few embeds of the chat (older ones show their button: the chat stays light).
export function opensByItself(o: { setting: boolean; closedBefore: boolean; newestRank: number }): boolean {
  return o.setting && !o.closedBefore && o.newestRank >= 0 && o.newestRank < MAX_LIVE_EMBEDS
}

// A viewer that opened by itself and left the view again within this long was never really seen (something above it
// finished loading and pushed it down, or the chat jumped): it closes and lets go of everything, but isn't remembered
// as closed, so it opens by itself again when it comes back into view. Only a viewer the owner had in view (or opened
// himself) stays closed until his click. `scrolled`: whether the chat scrolled at all while it was open. One that never
// scrolled was pushed out by something above it growing (a picture or model that took longer than this to load), not
// scrolled away, however long it was open: it opens by itself again too.
export const EMBED_SEEN_MS = 1500
export const closeIsRemembered = (o: { auto: boolean; openMs: number; scrolled: boolean }): boolean => !o.auto || (o.scrolled && o.openMs >= EMBED_SEEN_MS)

// The setting: on unless switched off (Settings › AI & replies › Open things in chat automatically).
export const chatOpenInlineOn = (s: { chatOpenInline?: boolean } | null | undefined): boolean => s?.chatOpenInline !== false

// The live set after `id` opens: the oldest-opened beyond the cap close.
export function liveAfterOpen(live: readonly string[], id: string, max = MAX_LIVE_EMBEDS): { live: string[]; closed: string[] } {
  const next = [...live.filter((x) => x !== id), id]
  const closed = next.length > max ? next.slice(0, next.length - max) : []
  return { live: next.slice(closed.length), closed }
}

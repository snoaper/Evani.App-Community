// Evani.commons "My items (unofficial)": the owner's own items, next to the Official catalogue (docs/evani-commons.md,
// section 5.6). Pure: no Electron, no file access (the store is src/main/commonsMineCore.ts).
//
//   - An item is a name, an art style and the owner's own reference picture (uploaded, or made with ChatGPT through the
//     tab's picture path). It runs through the same rounds as an Official item: Go, the author's rounds, the column's own
//     independent reviewer, the same goal and scoring.
//   - It is saved once for the whole PC, in Evani.App's data folder (commons-global, shared with every project), and
//     shows in every project. It stays on this PC: it is never packed, shared or sent to evani.app or any server.
//   - In the tab a My item column has type "Mine" and the asset key "mine:<id>". The colon can never pass the package
//     format's asset key rule (platform/protocol/commons.ts ASSET_KEY_RE), so an Evani.commons package can't name one.

export const MY_ITEMS_TIER = 'unofficial'
export const OFFICIAL_TIER = 'official'
export type CommonsTier = typeof MY_ITEMS_TIER | typeof OFFICIAL_TIER

// The words the tab and the cards use.
export const OFFICIAL_LABEL = 'Official'
export const MY_ITEMS_LABEL = 'My items (unofficial)'
export const MY_ITEMS_STAY_NOTE = 'My items stay on this computer and aren’t shared'

// Where the store lives: <Evani.App data folder>/commons-global (the folder the global Evani.commons store uses too:
// commonsGlobalCore.ts). The list is one file; each item's pictures sit in their own folder.
export const MY_ITEMS_HOME = 'commons-global'
export const MY_ITEMS_FILE = 'my-items.json'
export const MY_ITEMS_DIR = 'my-items'

// In the tab: the column type and the asset key.
export const MY_ITEM_TYPE = 'Mine'
export const MY_ITEM_KEY_PREFIX = 'mine:'
export const MY_ITEM_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/
export const MY_ITEM_NAME_MAX = 60
export const MY_ITEMS_MAX = 500
// A reference picture: PNG, JPEG or WebP, up to 20 MB (as base64 it fits the bridge's 33 MB transfer limit).
export const MY_ITEM_PICTURE_MAX_BYTES = 20 * 1024 * 1024
export const MY_ITEM_PICTURE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const
export type MyItemPictureType = (typeof MY_ITEM_PICTURE_TYPES)[number]

export const myItemKey = (id: string): string => `${MY_ITEM_KEY_PREFIX}${id}`
export const isMyItemKey = (key: unknown): boolean => typeof key === 'string' && key.startsWith(MY_ITEM_KEY_PREFIX)
export const myItemIdOf = (key: unknown): string | null => (isMyItemKey(key) && MY_ITEM_ID_RE.test((key as string).slice(MY_ITEM_KEY_PREFIX.length)) ? (key as string).slice(MY_ITEM_KEY_PREFIX.length) : null)
export const extOf = (mime: MyItemPictureType): 'png' | 'jpg' | 'webp' => (mime === 'image/png' ? 'png' : mime === 'image/jpeg' ? 'jpg' : 'webp')

// Where an item's reference picture is copied into a project when it is used there (the same path in every project, so
// the tab's stored reference record is right everywhere). Under .evani: never committed with the project.
export const myItemProjectPath = (id: string, style: string, sha256: string, mime: MyItemPictureType): string => `.evani/commons/mine/${id}/${style}/reference-${sha256.slice(0, 12)}.${extOf(mime)}`

// An id from a name: lower-case letters, digits and dashes; "item" when nothing is left.
export function myItemSlug(name: string): string {
  const s = String(name ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '')
  return MY_ITEM_ID_RE.test(s) ? s : 'item'
}

// A name the owner typed: 1-60 characters of plain text (no control characters), spaces tidied.
export function myItemNameProblem(name: unknown): string | null {
  if (typeof name !== 'string' || !name.trim()) return 'Give your item a name.'
  const n = name.replace(/\s+/g, ' ').trim()
  if (n.length > MY_ITEM_NAME_MAX) return `A name can be up to ${MY_ITEM_NAME_MAX} characters.`
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f<>]/.test(n)) return 'A name can’t hold control characters or < >.'
  return null
}
export const tidyName = (name: string): string => name.replace(/\s+/g, ' ').trim()

// One reference picture of an item, for one art style.
export interface MyItemRef {
  style: string
  file: string // inside the item's folder in the store: <style>/reference-<sha12>.<ext>
  path: string // the copy's path in a project that uses it (myItemProjectPath)
  sha256: string
  bytes: number
  mime: MyItemPictureType
  width?: number
  height?: number
  source: 'upload' | 'chatgpt'
  generator: string // "Your own picture" or "OpenAI (ChatGPT image)"
  prompt?: string // the ChatGPT prompt, when it made the picture
  at: number
}

// 5.77 (tab 1.5.207; the owner's card answer, 9 Dec 2026, "Yes, as a new job"; REPO-22): an own item becomes an
// Evani.commons item, a new Community item, only by his own Create draft click. The click locks, for one style, its
// reference picture (by SHA-256) and its reference prompt (version 1) under a block id of its own; nothing on this PC
// changes them afterwards. Kept on the item.
export interface MyItemLibrary {
  block: string // own-<id>-<6 hex>@<style>: an ordinary block id (BLOCK_RE), worked out by Evani.App, never typed
  prompt: string // the locked reference prompt (40 to 1,500 characters: the package's rule)
  prompt_sha256: string
  reference_sha256: string // the locked reference picture: the item's reference for this style when he clicked
  generator: string // who made that picture, as the item's record says ("OpenAI (ChatGPT image)" or "Your own picture")
  at: number
}
export const OWN_BLOCK_PREFIX = 'own-'
export const isOwnBlock = (block: unknown): boolean => typeof block === 'string' && block.startsWith(OWN_BLOCK_PREFIX)

export interface MyItem {
  id: string
  key: string // mine:<id>
  tier: typeof MY_ITEMS_TIER
  name: string
  style: string // the style it was added with (its first reference)
  refs: Record<string, MyItemRef>
  backups?: MyItemRef[] // the pictures a new reference replaced, newest first (their files stay in the store)
  library?: Record<string, MyItemLibrary> // per style, once he pressed Create draft (5.77)
  at: number
}

export interface MyItemsFile {
  v: 1
  items: Record<string, MyItem>
}

// What the bridge answers (the tab's view: a reference says whether this project already has its copy).
// 5.77: each reference also says its own Workshop block id (the one Create draft locks it under).
export type MyItemRefView = MyItemRef & { here: boolean; block: string }
export type MyItemView = MyItem & { refs: Record<string, MyItemRefView> }
// Create draft's lock (commons.mineDraft): the item, its block and its lock; `already`: it was locked before.
export interface MyItemDraftResult {
  item: MyItemView
  block: string
  library: MyItemLibrary
  already: boolean
  words: string
}
export interface MyItemsListResult {
  items: MyItemView[]
  tier: typeof MY_ITEMS_TIER
  label: string
  note: string
}
export interface MyItemAddResult {
  item: MyItemView
  ref: MyItemRef & { here: boolean }
}
export type MyItemUseResult = MyItemRef & { here: true; copied: boolean }
export interface MyItemReplaceResult {
  item: MyItemView
  ref: MyItemRef & { here: boolean }
  was: MyItemRef // the picture it replaced (kept as a backup)
}

// The picture's type and pixel size from its first bytes (PNG, JPEG, WebP), or null when it is none of them.
export function pictureFacts(b: Uint8Array): { mime: MyItemPictureType; width?: number; height?: number } | null {
  const be16 = (i: number) => (b[i] << 8) | b[i + 1]
  const be32 = (i: number) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0
  const le16 = (i: number) => b[i] | (b[i + 1] << 8)
  if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a) return { mime: 'image/png', width: be32(16), height: be32(20) }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    for (let i = 2; i + 9 < b.length; ) {
      if (b[i] !== 0xff) {
        i++
        continue
      }
      const mk = b[i + 1]
      if (mk === 0xff) {
        i++
        continue
      }
      if (mk >= 0xc0 && mk <= 0xcf && mk !== 0xc4 && mk !== 0xc8 && mk !== 0xcc) return { mime: 'image/jpeg', width: be16(i + 7), height: be16(i + 5) }
      if (mk === 0xd8 || (mk >= 0xd0 && mk <= 0xd7) || mk === 0x01) {
        i += 2
        continue
      }
      i += 2 + be16(i + 2)
    }
    return { mime: 'image/jpeg' }
  }
  if (b.length > 30 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
    const c = String.fromCharCode(b[12], b[13], b[14], b[15])
    if (c === 'VP8X') return { mime: 'image/webp', width: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), height: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) }
    if (c === 'VP8 ') return { mime: 'image/webp', width: le16(26) & 0x3fff, height: le16(28) & 0x3fff }
    if (c === 'VP8L') {
      const v = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)
      return { mime: 'image/webp', width: (v & 0x3fff) + 1, height: ((v >>> 14) & 0x3fff) + 1 }
    }
    return { mime: 'image/webp' }
  }
  return null
}

// Why a package must not go out: it is one of the owner's own items. Shown on the refusal and in the tab.
export const myItemShareWords = (name?: string): string => `${name ? `“${name}” is one of your own items (My items, unofficial). ` : 'This is one of your own items (My items, unofficial). '}${MY_ITEMS_STAY_NOTE}, so nothing was sent.`

// The Evani library, harness side (Electron-free, so tests drive it against
// the real server in-process: tests/evaniPlatform.test.mjs). Electron wiring:
// evaniPlatform.ts. The request protocol is shared with the server:
// platform/protocol/harnessProtocol.ts.
//
//   - Sign-in: a device key (Ed25519, made once, kept encrypted by the caller's
//     storage), PKCE, and a one-time loopback address on 127.0.0.1 the system
//     browser comes back to. Only a one-time code arrives there; it is useless
//     without the verifier and the device key, which never leave this process.
//   - Every library request is signed with the device key and carries the
//     session token; the access token is refreshed before it runs out, or once
//     after the server says it has.
//   - Upload packs a folder into an "EVB1" bundle (below); download checks
//     size and SHA-256, then unpacks with strict path checks into
//     <project>/evani/biomes/<name> or evani/assets/<name> (older installs
//     in evani/engines and evani/packages stay where they are).
//   - The window only ever gets the plain fields evaniIpcHandlers builds:
//     never a token, the device key, a signature or a signed upload/download link.
//   - One account with evani.app (platform/server/src/accountLink.ts): webLink opens a
//     browser signed in with a one-time link; exchangeAppLink swaps the website's one-time
//     "Open in Evani.App" code for this computer's own sign-in; signOut({ browsers })
//     can sign out the browsers signed in together with this app.

import { bundleInstallBoundary, commitBundleStaging } from './bundleInstallCore'
import { liveTimeout } from './liveTimeoutCore'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import zlib from 'node:zlib'
import {
  generateDeviceKey,
  ITEM_KINDS,
  KIND_CHOICES,
  kindOf,
  licenceById,
  OPEN_LICENCE_CHOICES,
  OPEN_LICENCES,
  readKind,
  pkceChallenge,
  readOneKind,
  pkceVerifier,
  PREVIEW_LIMITS,
  sha256Hex,
  signRequest,
  UPLOAD_LIMITS,
  PLAYGROUND_MAX_TOTAL_MB,
  type AssetType,
  type DeviceKey,
  type ItemKind,
  type OneKind,
  type PreviewManifest
} from '../../platform/protocol/harnessProtocol'
import { purchaseId } from '../shared/cloudPurchase'
import { purchaseCheckoutUrl, purchaseQuoteRequest as quoteRequest, purchaseQuoteView as quoteView, purchaseReceiptView as receiptView, type AnyCloudQuoteRequest as CloudQuoteRequest, type AnyCloudQuoteView as CloudCreditQuoteView, type AnyCloudPurchaseReceipt as CloudPurchaseReceipt } from '../shared/cloudPurchaseBoundary'
import { checkoutUrlOk, portalUrlOk, type AccountEntitlement } from '../shared/entitlement'
import { closedKindMessage, ONLY_BIOMES_AND_MODELS_FIX, type PlaygroundForm } from '../../platform/protocol/catalog'
import { isTabUsageTab, OWNER_TAB_USAGE_PATH, readTabUsageBatch, TAB_USAGE_PATH, TAB_USAGE_TABS, type TabUsageBatch } from '../../platform/protocol/tabUsage'
import { noticeFiles, originOf,readOrigin, type NoticeInfo, type Origin } from '../../platform/protocol/origin'
import { checkUpload, manifestBytes, MANIFEST_FILE, problemLines, readManifest, safeBundlePath, type Problem, type UploadManifest, type UploadReport } from '../../platform/protocol/uploadRules'
import {
  EVANI_CHANNELS,
  type EvaniBranch,
  type EvaniDownloadDone,
  type EvaniFail,
  type EvaniGate,
  type EvaniHoldReason,
  type EvaniItem,
  type EvaniStanding,
  type EvaniStatus,
  type EvaniUploadDone,
  type EvaniUploadMeta
} from '../shared/evaniPlatform'
import type { AccountLinkDesk } from './evaniAccountLinkCore'
import { MAX_GALLERY_ZIP_BYTES, SHA256_RE, TAB_ID_RE, TAB_VERSION_RE, type AiCheckUpload, type GalleryTabVersion, type MyGalleryTab, type ShareTabReply, type ShareTabRequest } from '../../platform/protocol/tabGallery'
import { asResting } from '../shared/serverResting'

// ---- Types ----

export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array; redirect?: 'manual' | 'follow'; signal?: AbortSignal }
) => Promise<Response>

export interface SavedSession {
  accessToken: string
  refreshToken: string
  accessExpiresAt: number
  refreshExpiresAt: number
  user: { id: string; handle: string; displayName: string }
}

// What the storage keeps (encrypted by the caller): the device key and the session.
export interface SavedState {
  deviceKey: DeviceKey
  session?: SavedSession
  // Why the server ended the last sign-in (its answer's code only, never a key), so the
  // account gate can say why after a restart too. Cleared by the next sign-in or Sign out.
  ended?: { why: SessionEndWhy; at: number }
}

// Why the Evani server ended this computer's sign-in, from its own answer (auth.ts):
// 'refresh-reuse' an old renewal key came back, 'revoked-session' disconnected or signed out
// elsewhere (with the server's own why when it sends one), 'expired-session' run out,
// 'bad-session' / 'device-mismatch' the server no longer knows it.
export type SessionEndWhy = 'refresh-reuse' | 'revoked-session' | 'disconnected' | 'website-signed-out' | 'signed-out' | 'expired-session' | 'bad-session' | 'device-mismatch'
const END_WHYS: readonly SessionEndWhy[] = ['refresh-reuse', 'revoked-session', 'disconnected', 'website-signed-out', 'signed-out', 'expired-session', 'bad-session', 'device-mismatch']
export const endWhyOf = (code: unknown, serverWhy?: unknown): SessionEndWhy => {
  if (code === 'revoked-session' && END_WHYS.includes(serverWhy as SessionEndWhy) && serverWhy !== 'revoked-session') return serverWhy as SessionEndWhy
  return END_WHYS.includes(code as SessionEndWhy) ? (code as SessionEndWhy) : 'bad-session'
}

// A one-time sign-in for the Evani.app tab's browser (EvaniPlatformClient.webHandoff).
export interface WebHandoff {
  url: string // POST here, with code in the form body
  code: string
  cookie: string // the bind cookie's name
  cookiePath: string
  expiresAt: number
}

export interface PlatformStorage {
  load(): Promise<SavedState | null>
  save(state: SavedState): Promise<void>
  clear(): Promise<void>
}

export interface PlatformDeps {
  fetch: FetchLike
  storage: PlatformStorage
  openBrowser: (url: string) => Promise<void> | void
  serverUrl: () => string
  now?: () => number
  deviceName?: string
  // A plain, non-secret marker saying which client this is, so the account's activity
  // page and security emails can tell the Evani app and Evani's own test runs apart.
  client?: 'evani-app' | 'evani-test'
  signInTimeoutMs?: number
  onSecrets?: (secrets: string[]) => void // the tokens in use, so shown text can mask them
  onSignedInChange?: (signedIn: boolean) => void // signed in, signed out, or the server ended the sign-in (the account gate)
  // Every cloud status read and purchase receipt read, so the app can note that credits have been added.
  onCloudRead?: (read: { status?: import('../shared/evaniCloud').EvaniCloudStatus; receipt?: { state?: string } }) => void
  // One renewal at a time across every copy of Evani.App using this storage (evaniPlatform.ts: a lock
  // file next to the saved sign-in). Inside it the client reads the saved sign-in again first.
  renewLock?: <T>(work: () => Promise<T>) => Promise<T>
  // Plain notes for the app's log: never a token, a key or a signed link.
  log?: (line: string) => void
  // Tests: how long a renewal may run (counted only while the app is running), the quiet
  // retries' pauses, and the pauses before saving the renewed sign-in again after a failed save.
  renewTimeoutMs?: number
  renewRetryMs?: readonly number[]
  saveRetryMs?: readonly number[]
  sleep?: (ms: number) => Promise<void>
}

export class PlatformError extends Error {
  code?: string
  status?: number
  // An Evani.commons send the server answered with its record (a refusal at finish, or "already-checked": the same
  // package it already has), and its flags: already (that same package), again (refused only for the server's own gap).
  submission?: Record<string, unknown>
  already?: true
  again?: true
  constructor(message: string, code?: string, status?: number) {
    super(message)
    this.code = code
    this.status = status
  }
}

// ---- Small helpers ----

const API_TIMEOUT_MS = 30_000
// A renewal may take up to 2 minutes of the app really running (liveTimeoutCore.ts), then is
// tried twice more quietly; a failed save of the renewed sign-in is tried again, then every 5 minutes.
const RENEW_TIMEOUT_MS = 120_000
const RENEW_RETRY_MS = [3_000, 20_000] as const
const SAVE_RETRY_MS = [2_000, 10_000, 60_000, 5 * 60_000] as const
// How long a renewal keeps the lock waiting for its save (the first three save tries fit).
const RENEW_SAVE_HOLD_MS = 2 * 60_000
const TRANSFER_TIMEOUT_MS = 10 * 60_000
const REFRESH_EARLY_MS = 60_000
export const MAX_BUNDLE_FILES = 20_000
const MAX_INDEX_BYTES = 16 * 1024 * 1024
const ID = /^[A-Za-z0-9_-]{1,64}$/
const isLoopbackHost = (h: string) => h === '127.0.0.1' || h === 'localhost' || h === '[::1]'

// The server address as an origin (https, or http on this computer only); null when it isn't one.
export function normalizeServerUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const u = new URL(raw.trim())
    if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) return null
    if (u.protocol === 'https:' || (u.protocol === 'http:' && isLoopbackHost(u.hostname))) return u.origin
  } catch {
    // not a web address
  }
  return null
}

// Upload and download links: https, or http on this computer (a local test server).
export function checkTransferUrl(raw: unknown): string {
  try {
    const u = new URL(String(raw))
    if (u.protocol === 'https:' || (u.protocol === 'http:' && isLoopbackHost(u.hostname))) return u.toString()
  } catch {
    // fall through
  }
  throw new PlatformError('The Evani server sent a file link Evani.App won’t use.')
}

// Error text for the window: no link query strings (signed links) and no tokens.
export function scrubText(text: string): string {
  return text
    .replace(/(https?:\/\/[^\s?#'"<>]+)[?#][^\s'"<>]*/g, '$1')
    .replace(/\bev[ar]1\.[A-Za-z0-9_.-]+/g, '[hidden]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [hidden]')
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

const str = (v: unknown, max = 200): string => (typeof v === 'string' ? v.slice(0, max) : '')
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

// The server's numbers for the signed-in user: whole numbers and plain words only (none when the server is older).
export function standingView(x: any): EvaniStanding | null {
  if (!x || typeof x !== 'object') return null
  const n = (v: unknown): number => Math.max(0, Math.floor(num(v)))
  return {
    uploads: n(x.uploads),
    downloads: n(x.downloads),
    trustedItems: n(x.trustedItems),
    uploadsThisMonth: n(x.uploadsThisMonth),
    crown: x.crown === true,
    owner: x.owner === true,
    needTrusted: n(x.needTrusted),
    needUploads: n(x.needUploads),
    moreTrusted: n(x.moreTrusted),
    moreUploads: n(x.moreUploads),
    windowDays: n(x.windowDays) || 30,
    words: str(x.words, 300)
  }
}

function sessionFrom(data: any, fallbackUser?: SavedSession['user']): SavedSession {
  const user = data?.user && typeof data.user.handle === 'string' ? data.user : fallbackUser
  if (
    typeof data?.accessToken !== 'string' ||
    typeof data?.refreshToken !== 'string' ||
    !Number.isFinite(data?.accessExpiresAt) ||
    !Number.isFinite(data?.refreshExpiresAt) ||
    !user ||
    typeof user.id !== 'string' ||
    typeof user.handle !== 'string'
  ) {
    throw new PlatformError('The Evani server’s sign-in answer wasn’t complete. Try again.')
  }
  return {
    accessToken: data.accessToken,
    refreshToken: data.refreshToken,
    accessExpiresAt: data.accessExpiresAt,
    refreshExpiresAt: data.refreshExpiresAt,
    user: { id: user.id, handle: user.handle, displayName: str(user.displayName, 60) || user.handle }
  }
}

function validState(s: any): SavedState | null {
  const k = s?.deviceKey
  if (!k || typeof k.publicKey !== 'string' || typeof k.privateKeyPkcs8 !== 'string' || typeof k.deviceId !== 'string') return null
  let session: SavedSession | undefined
  try {
    session = s.session ? sessionFrom(s.session) : undefined
  } catch {
    session = undefined
  }
  const ended = !session && s.ended && END_WHYS.includes(s.ended.why) && Number.isFinite(s.ended.at) ? { why: s.ended.why as SessionEndWhy, at: Number(s.ended.at) } : undefined
  return { deviceKey: { publicKey: k.publicKey, privateKeyPkcs8: k.privateKeyPkcs8, deviceId: k.deviceId }, ...(session ? { session } : {}), ...(ended ? { ended } : {}) }
}

// An item as the window sees it: picked field by field from the server's reply.
export function itemView(x: any, own = false): EvaniItem {
  // Two kinds; an older server's 'engine' or 'package' is an asset of that sort.
  const k = kindOf({ kind: x?.kind, assetType: x?.assetType })
  const lv = x?.latestVersion
  const latestVersion = typeof lv === 'number' ? lv : lv && typeof lv.number === 'number' ? lv.number : null
  const view: EvaniItem = {
    id: str(x?.id, 64),
    kind: k.kind,
    ...(k.assetType ? { assetType: k.assetType } : {}),
    ...(k.kind === 'biome' && x?.freeRoam === true ? { freeRoam: true } : {}),
    ...(k.kind === 'biome' && x?.form === 'scene' ? { form: 'scene' as const } : {}),
    title: str(x?.title, 100),
    summary: str(x?.summary ?? x?.description, 200),
    creator: { handle: str(x?.creator?.handle, 40) },
    licence: { id: str(x?.licence?.id, 40), name: str(x?.licence?.name, 60) },
    latestVersion,
    downloads: num(x?.counts?.downloads),
    forks: num(x?.counts?.forks)
  }
  // The live version (docs/one-click-publish.md): only when the server says it; none means live = newest.
  const live = x?.liveVersion
  const liveN = typeof live === 'number' ? live : live && typeof live.number === 'number' ? live.number : null
  if (liveN !== null && Number.isInteger(liveN) && liveN > 0 && (latestVersion === null || liveN <= latestVersion)) view.liveVersion = liveN
  if (lv && typeof lv.size === 'number' && Number.isFinite(lv.size) && lv.size > 0) view.size = lv.size
  if (typeof x?.imageUrl === 'string' && /^https?:\/\/\S+$/.test(x.imageUrl) && x.imageUrl.length <= 400) view.imageUrl = x.imageUrl
  if (own) {
    view.visibility = x?.visibility === 'private' ? 'private' : 'public'
    view.listed = x?.listed === true
    const hold = holdView(x?.hold)
    if (hold.length) view.hold = hold
  }
  if (x?.forkOf) view.forkOf = { ...(typeof x.forkOf.title === 'string' ? { title: str(x.forkOf.title, 100) } : {}), creatorHandle: str(x.forkOf.creator?.handle, 40) }
  const branch = branchView(x?.branchOf?.itemId, x?.branchOf?.title, x?.branchOf?.kind)
  if (branch) view.branchOf = branch
  view.origin = originView(x?.origin)
  return view
}

// Whose work it is, checked again: a stored answer that doesn't pass counts as own work (like an old item).
function originView(o: unknown): Origin {
  return originOf({ origin: o && typeof o === 'object' ? (o as Origin) : undefined })
}

// What the server says about an item's credits, field by field (the LICENSE and CREDITS.md added to a download).
const strList = (v: unknown, n: number, max: number): string[] => (Array.isArray(v) ? v : []).filter((t): t is string => typeof t === 'string').slice(0, n).map((t) => t.slice(0, max))
export function noticeInfoView(x: any, title: string): NoticeInfo | null {
  if (!x || typeof x !== 'object') return null
  const person = (p: any) => (p && typeof p === 'object' ? { title: str(p.title, 100), creator: str(p.creator, 40) } : undefined)
  const n: NoticeInfo = {
    title: str(x.title, 100) || title,
    licenceId: str(x.licenceId, 40),
    licenceName: str(x.licenceName, 60) || str(x.licenceId, 40),
    creator: str(x.creator, 40),
    year: Number.isInteger(x.year) && x.year > 1990 && x.year < 3000 ? x.year : new Date().getUTCFullYear(),
    origin: originView(x.origin)
  }
  const earlier = strList(x.earlier, 20, 40)
  if (earlier.length) n.earlier = earlier
  if (x.branchOf) n.branchOf = person(x.branchOf)
  if (x.forkOf) n.forkOf = person(x.forkOf)
  const uses = strList(x.uses, 40, 200)
  if (uses.length) n.uses = uses
  const credits = strList(x.credits, 20, 200)
  if (credits.length) n.credits = credits
  return n
}

// A branch line from the server or the window, field by field (none without a parent).
function branchView(of: unknown, title: unknown, kind: unknown): EvaniBranch | undefined {
  const id = str(of, 300)
  if (!id) return undefined
  return { of: id, ...(typeof title === 'string' && title ? { title: str(title, 100) } : {}), kind: kind === 'variant' ? 'variant' : 'style' }
}

// Why an own item isn't listed: plain lines, field by field.
function holdView(v: unknown): EvaniHoldReason[] {
  return (Array.isArray(v) ? v : []).slice(0, 30).map((r: any) => ({ message: str(r?.message, 300), fix: str(r?.fix, 300) })).filter((r) => r.message)
}

// An EvaniItem copied field by field again (what the IPC handlers send).
export function cleanItem(i: EvaniItem): EvaniItem {
  const k = kindOf({ kind: i?.kind, assetType: i?.assetType })
  const out: EvaniItem = {
    id: str(i?.id, 64),
    kind: k.kind,
    ...(k.assetType ? { assetType: k.assetType } : {}),
    ...(k.kind === 'biome' && i?.freeRoam === true ? { freeRoam: true } : {}),
    ...(k.kind === 'biome' && i?.form === 'scene' ? { form: 'scene' as const } : {}),
    title: str(i?.title, 100),
    summary: str(i?.summary, 200),
    creator: { handle: str(i?.creator?.handle, 40) },
    licence: { id: str(i?.licence?.id, 40), name: str(i?.licence?.name, 60) },
    latestVersion: typeof i?.latestVersion === 'number' ? i.latestVersion : null,
    downloads: num(i?.downloads),
    forks: num(i?.forks)
  }
  if (typeof i?.liveVersion === 'number' && Number.isInteger(i.liveVersion) && i.liveVersion > 0 && (out.latestVersion === null || i.liveVersion <= out.latestVersion)) out.liveVersion = i.liveVersion
  if (typeof i?.size === 'number' && Number.isFinite(i.size) && i.size > 0) out.size = i.size
  if (i?.visibility === 'public' || i?.visibility === 'private') out.visibility = i.visibility
  if (typeof i?.listed === 'boolean') out.listed = i.listed
  // Its preview picture (Evani Remote shows it, only from the library server: pickEvaniLibrary).
  if (typeof i?.imageUrl === 'string' && /^https?:\/\/\S+$/.test(i.imageUrl) && i.imageUrl.length <= 400) out.imageUrl = i.imageUrl
  if (i?.forkOf) out.forkOf = { ...(typeof i.forkOf.title === 'string' ? { title: str(i.forkOf.title, 100) } : {}), creatorHandle: str(i.forkOf.creatorHandle, 40) }
  const branch = branchView(i?.branchOf?.of, i?.branchOf?.title, i?.branchOf?.kind)
  if (branch) out.branchOf = branch
  const hold = holdView(i?.hold)
  if (hold.length) out.hold = hold
  out.origin = originView(i?.origin)
  return out
}

// ---- Paths ----

// A safe relative path inside a bundle ('a/b.txt'), or null: no absolute
// paths, drive letters or other colons, no '.', '..' or empty parts, no
// control characters, no names Windows reserves, no trailing dots or spaces.
export function safeRelPath(p: unknown): string | null {
  return safeBundlePath(p) // the upload rulebook's own check, so both sides agree
}

export function slugify(title: string): string {
  const s = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '')
  return s || 'item'
}

// ---- Bundles ("EVB1") ----
// gzip( "EVB1" | uint32 big-endian index length | index JSON {v:1, files:[{path,size}]} | the files' bytes in index order )

const MAGIC = Buffer.from('EVB1')
const SKIP_DIRS = new Set(['node_modules'])
const SKIP_FILE = /^\.env(\..*)?$/i // secrets usually live there
const TEXT_EXT = new Set(
  'md markdown txt json jsonc js mjs cjs ts tsx jsx mts cts css scss less html htm yml yaml toml ini cfg conf py lua gd gdshader glsl wgsl frag vert shader hlsl cs c h cpp hpp rs go java kt swift sh ps1 bat cmd xml svg csv tsv gitignore gitattributes editorconfig'.split(
    ' '
  )
)
const TEXT_NAMES = /^(readme|license|licence|changelog|makefile|dockerfile|notice|authors)(\..*)?$/i

export interface PackedFile {
  path: string
  size: number
  data: Buffer
}

export interface PackResult {
  bundle: Buffer
  files: { path: string; size: number }[]
  preview: PreviewManifest
  skipped: number
  rawBytes: number
}

// Every file to pack, sorted, leaving out node_modules, hidden folders and .env
// files. Links are never followed or packed: `links` lists them, and the
// upload rulebook refuses a folder that has any.
export function collectFiles(folder: string): { files: PackedFile[]; skipped: number; links: string[] } {
  const root = path.resolve(folder)
  let st: fs.Stats
  try {
    st = fs.statSync(root)
  } catch {
    throw new PlatformError('That folder can’t be found.')
  }
  if (!st.isDirectory()) throw new PlatformError('That isn’t a folder.')
  const files: PackedFile[] = []
  const links: string[] = []
  let skipped = 0
  let total = 0
  const walk = (dir: string, rel: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const e of entries) {
      const relPath = rel ? `${rel}/${e.name}` : e.name
      if (e.isSymbolicLink()) {
        links.push(relPath)
        continue
      }
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || e.name.startsWith('.')) {
          skipped++
          continue
        }
        walk(path.join(dir, e.name), relPath)
        continue
      }
      if (!e.isFile() || SKIP_FILE.test(e.name) || !safeRelPath(relPath)) {
        skipped++
        continue
      }
      const data = fs.readFileSync(path.join(dir, e.name))
      total += data.length
      if (total > UPLOAD_LIMITS.maxBytes) throw new PlatformError(`That folder is too big to upload (over ${UPLOAD_LIMITS.maxBytes / 1024 / 1024} MB, not counting node_modules and hidden folders; a playground can be up to ${PLAYGROUND_MAX_TOTAL_MB} MB in total).`)
      files.push({ path: relPath, size: data.length, data })
      if (files.length > MAX_BUNDLE_FILES) throw new PlatformError(`That folder has too many files to upload (over ${MAX_BUNDLE_FILES}).`)
    }
  }
  walk(root, '')
  return { files, skipped, links }
}

export function encodeBundle(files: { path: string; data: Buffer }[]): Buffer {
  const index = Buffer.from(JSON.stringify({ v: 1, files: files.map((f) => ({ path: f.path, size: f.data.length })) }))
  const len = Buffer.alloc(4)
  len.writeUInt32BE(index.length)
  return zlib.gzipSync(Buffer.concat([MAGIC, len, index, ...files.map((f) => f.data)]))
}

const looksText = (p: string): boolean => {
  const name = p.split('/').pop() ?? p
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : ''
  return TEXT_NAMES.test(name) || TEXT_EXT.has(ext)
}

// The read-only code preview: the file list, and the text of small text files
// (readme and package.json first), within PREVIEW_LIMITS.
export function buildPreview(files: PackedFile[]): PreviewManifest {
  const rank = (p: string) => (/^readme(\..*)?$/i.test(p) ? 0 : p === 'package.json' ? 1 : p.includes('/') ? 3 : 2)
  const candidates = files
    .filter((f) => f.size > 0 && f.size <= PREVIEW_LIMITS.textBytes && looksText(f.path))
    .sort((a, b) => rank(a.path) - rank(b.path) || (a.path < b.path ? -1 : 1))
  const texts: PreviewManifest['texts'] = []
  let total = 0
  for (const f of candidates) {
    if (texts.length >= PREVIEW_LIMITS.texts) break
    if (f.data.includes(0)) continue
    const text = f.data.toString('utf8')
    if (text.includes('�')) continue
    if (total + text.length > PREVIEW_LIMITS.totalBytes) continue
    total += text.length
    texts.push({ path: f.path, text })
  }
  return { files: files.slice(0, PREVIEW_LIMITS.files).map((f) => ({ path: f.path, size: f.size })), texts }
}

export function packFolder(folder: string): PackResult {
  const { files, skipped } = collectFiles(folder)
  const bundle = encodeBundle(files)
  if (bundle.length > UPLOAD_LIMITS.maxBytes) throw new PlatformError(`That folder is too big to upload (over ${UPLOAD_LIMITS.maxBytes / 1024 / 1024} MB packed).`)
  return { bundle, files: files.map((f) => ({ path: f.path, size: f.size })), preview: buildPreview(files), skipped, rawBytes: files.reduce((n, f) => n + f.size, 0) }
}

// ---- Uploads: the rulebook first ----

export interface UploadPlan {
  files: PackedFile[] // the folder's files as found (what a publish card's fingerprint covers)
  skipped: number
  links: string[]
  bundleFiles: PackedFile[] // what goes out: the files, with Evani.App's evani.json at the top
  bundle: Buffer
  report: UploadReport // blocks: refused; warnings: it stays unlisted until fixed
}

// Checks a folder against the Evani upload rulebook (platform/protocol/uploadRules.ts)
// exactly as the server will check the bundle, and builds that bundle. The kind
// is worked out from the files; `claimed` (an own item's kind and sort of asset,
// or one the caller insists on) must match them. Nothing is written to the folder: the
// folder's own evani.json is read, then replaced in the bundle by the one
// Evani.App writes from the details.
// `originDefault`: a new version of an own item that doesn't say whose work it is keeps the item's answer.
export function planUpload(folder: string, meta: Partial<UploadManifest>, claimed?: ItemKind | { kind: ItemKind; assetType?: AssetType; form?: PlaygroundForm }, originDefault?: Origin): UploadPlan {
  const claimedKind = typeof claimed === 'string' ? claimed : claimed?.kind
  const claimedType = typeof claimed === 'object' && claimed.kind === 'asset' ? claimed.assetType : undefined
  // A playground's form (a new version of a Scene that says nothing stays a Scene).
  const claimedForm = typeof claimed === 'object' && claimed.kind === 'biome' && claimed.form === 'scene' ? ('scene' as const) : undefined
  const { files, skipped, links } = collectFiles(folder)
  const asUpload = (list: PackedFile[]) => list.map((f) => ({ path: f.path, data: f.data as Uint8Array }))
  const isManifest = (p: string) => p.toLowerCase() === MANIFEST_FILE
  // First look: the folder's own evani.json (if it has one) under the details.
  const first = checkUpload({ files: asUpload(files), manifest: meta, claimedKind, ...(claimedType ? { claimedType } : {}), ...(claimedForm ? { claimedForm } : {}), facts: { links, ...(originDefault ? { originDefault } : {}) } })
  const own = readManifest(asUpload(files))
  const confirmed = meta.rightsConfirmed === true || (!!own && own !== 'bad' && own.rightsConfirmed === true)
  const manifest: UploadManifest = { ...first.manifest, ...(confirmed ? { rightsConfirmed: true } : {}) }
  const written = Buffer.from(manifestBytes(manifest))
  const bundleFiles: PackedFile[] = [{ path: MANIFEST_FILE, size: written.length, data: written }, ...files.filter((f) => !isManifest(f.path))]
  const bundle = encodeBundle(bundleFiles)
  // Then the bundle as the server will see it.
  const report = checkUpload({ files: asUpload(bundleFiles), manifest: { ...meta, ...(confirmed ? { rightsConfirmed: true } : {}) }, claimedKind, ...(claimedType ? { claimedType } : {}), ...(claimedForm ? { claimedForm } : {}), facts: { links, packedBytes: bundle.length, ...(originDefault ? { originDefault } : {}) } })
  const bad = first.blocks.find((p) => p.code === 'manifest-bad')
  if (bad && !report.blocks.some((p) => p.code === 'manifest-bad')) report.blocks.unshift(bad)
  return { files, skipped, links, bundleFiles, bundle, report }
}

// The refusal for an upload with blocks: the first few problems and their fixes.
export function blockedText(blocks: Problem[], max = 3): string {
  return `It can’t be uploaded yet: ${problemLines(blocks, max).join(' ')}`
}

const NOT_A_BUNDLE = 'That download isn’t a valid Evani bundle, so nothing was installed.'

// Reads and checks a whole bundle before anything is written: every path must
// be safe, no two may clash, and the sizes must add up exactly.
export function readBundle(gz: Buffer): { path: string; data: Buffer }[] {
  let raw: Buffer
  try {
    raw = zlib.gunzipSync(gz, { maxOutputLength: UPLOAD_LIMITS.maxBytes + MAX_INDEX_BYTES })
  } catch {
    throw new PlatformError(NOT_A_BUNDLE)
  }
  if (raw.length < 8 || !raw.subarray(0, 4).equals(MAGIC)) throw new PlatformError(NOT_A_BUNDLE)
  const indexLen = raw.readUInt32BE(4)
  if (indexLen > MAX_INDEX_BYTES || 8 + indexLen > raw.length) throw new PlatformError(NOT_A_BUNDLE)
  let index: any
  try {
    index = JSON.parse(raw.subarray(8, 8 + indexLen).toString('utf8'))
  } catch {
    throw new PlatformError(NOT_A_BUNDLE)
  }
  if (!index || index.v !== 1 || !Array.isArray(index.files) || index.files.length > MAX_BUNDLE_FILES) throw new PlatformError(NOT_A_BUNDLE)
  const out: { path: string; data: Buffer }[] = []
  const seen = new Set<string>()
  const dirs = new Set<string>()
  let offset = 8 + indexLen
  for (const f of index.files) {
    const p = safeRelPath(f?.path)
    if (!p) throw new PlatformError('That download has a file path outside its own folder, so nothing was installed.')
    if (!Number.isInteger(f.size) || f.size < 0 || offset + f.size > raw.length) throw new PlatformError(NOT_A_BUNDLE)
    const key = p.toLowerCase()
    if (seen.has(key) || dirs.has(key)) throw new PlatformError(NOT_A_BUNDLE)
    const parts = key.split('/')
    for (let i = 1; i < parts.length; i++) {
      const d = parts.slice(0, i).join('/')
      if (seen.has(d)) throw new PlatformError(NOT_A_BUNDLE)
      dirs.add(d)
    }
    seen.add(key)
    out.push({ path: p, data: raw.subarray(offset, offset + f.size) })
    offset += f.size
  }
  if (offset !== raw.length) throw new PlatformError(NOT_A_BUNDLE)
  return out
}

// A folder that must be a real folder (made if missing), never a link.
function realDir(dir: string): void {
  let st: fs.Stats | null = null
  try {
    st = fs.lstatSync(dir)
  } catch {
    fs.mkdirSync(dir)
    st = fs.lstatSync(dir)
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new PlatformError(`${path.basename(dir)} in the project isn’t a plain folder, so nothing was installed.`)
}

const exists = (p: string): boolean => {
  try {
    fs.lstatSync(p)
    return true
  } catch {
    return false
  }
}

// Unpacks into <project>/evani/biomes/<name> or evani/assets/<name> (a new folder:
// "-2", "-3"... when the name is taken). An old kind ('engine', 'package') is an
// asset now, so it goes in evani/assets too; earlier installs in evani/engines and
// evani/packages are left where they are. Files go to a fresh hidden folder first,
// which becomes <name> only when everything was written.
// A LICENSE and CREDITS.md are added from `notices` (the server's credits for the item); a file the
// uploader already included is never overwritten (ours gets a suffix). No notices (an older server): none are added.
function stageBundle(gz: Buffer, projectDir: string, given: ItemKind, title: string, notices?: NoticeInfo | null) {
  const kind = readKind(given)?.kind
  if (!kind || !ITEM_KINDS.includes(kind)) throw new PlatformError(NOT_A_BUNDLE)
  const entries = readBundle(gz)
  // The download reply doesn’t name the sort of asset; the bundle’s own evani.json (written when it was published) does.
  const assetType = kind === 'asset' ? bundleAssetType(entries) : undefined
  if (notices) for (const f of noticeFiles({ ...notices, kind }, entries.map((e) => e.path))) entries.push({ path: f.path, data: Buffer.from(f.text, 'utf8') })
  const root = path.resolve(projectDir)
  try {
    if (!fs.statSync(root).isDirectory()) throw new Error()
  } catch {
    throw new PlatformError('That project’s folder can’t be found.')
  }
  const evani = path.join(root, 'evani')
  const kindDir = path.join(evani, `${kind}s`)
  realDir(evani)
  realDir(kindDir)
  const slug = slugify(title)
  let name = slug
  for (let i = 2; exists(path.join(kindDir, name)); i++) {
    if (i > 999) throw new PlatformError('There are too many copies of this item in the project already.')
    name = `${slug}-${i}`
  }
  const staging = fs.mkdtempSync(path.join(kindDir, '.incoming-'))
  const boundary = bundleInstallBoundary(root, staging, path.join(kindDir, name))
  try {
    for (const e of entries) {
      const dest = path.resolve(staging, ...e.path.split('/'))
      const rel = path.relative(staging, dest)
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new PlatformError('That download has a file path outside its own folder, so nothing was installed.')
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.writeFileSync(dest, e.data, { flag: 'wx' })
    }
  } catch (e) {
    removeBundleStaging(boundary) // our own verified unfinished folder
    throw e
  }
  return { boundary, folder: `evani/${kind}s/${name}`, files: entries.length, ...(assetType ? { assetType } : {}) }
}

function removeBundleStaging(boundary: ReturnType<typeof bundleInstallBoundary>): void {
  try { boundary.verify(false); fs.rmSync(boundary.source, { recursive: true, force: true, maxRetries: 2, retryDelay: 30 }) }
  catch { /* Preserve an occupied or changed path; never clean a different folder. */ }
}
// Synchronous compatibility entrypoint for existing callers/tests. Production
// downloads use the async commit below so transient Windows sharing waits do not
// block the app or change validation, naming, permissions, or overwrite policy.
export function installBundle(gz: Buffer, projectDir: string, given: ItemKind, title: string, notices?: NoticeInfo | null): { folder: string; files: number; assetType?: AssetType } {
  const { boundary, ...result } = stageBundle(gz, projectDir, given, title, notices)
  try { boundary.verify(); fs.renameSync(boundary.source, boundary.target) }
  catch (e) { removeBundleStaging(boundary); throw e }
  return result
}
export async function installBundleAsync(gz: Buffer, projectDir: string, given: ItemKind, title: string, notices?: NoticeInfo | null): Promise<{ folder: string; files: number; assetType?: AssetType }> {
  const { boundary, ...result } = stageBundle(gz, projectDir, given, title, notices)
  try { await commitBundleStaging(boundary) }
  catch (e) { removeBundleStaging(boundary); throw e }
  return result
}

function bundleAssetType(entries: { path: string; data: Buffer }[]): AssetType | undefined {
  const m = entries.find((e) => e.path === 'evani.json')
  if (!m || m.data.length > 256 * 1024) return undefined
  try {
    const j = JSON.parse(m.data.toString('utf8'))
    return readKind(j?.kind, j?.assetType)?.assetType
  } catch {
    return undefined
  }
}

// ---- The loopback address the browser comes back to ----

const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  connection: 'close'
}

function answerPage(res: http.ServerResponse, status: number, title: string, text: string): void {
  res.writeHead(status, PAGE_HEADERS)
  res.end(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>` +
      `<style>body{font:16px system-ui,sans-serif;max-width:32em;margin:15vh auto;padding:0 1em;color:#222}@media(prefers-color-scheme:dark){body{background:#1b1b1d;color:#eee}}</style>` +
      `</head><body><h1>${title}</h1><p>${text}</p></body></html>`
  )
}

interface Loopback {
  port: number
  wait(state: string, timeoutMs: number): Promise<{ code: string }>
  cancel(): void
  close(): void
}

function startLoopback(): Promise<Loopback> {
  return new Promise((resolve, reject) => {
    let expected = ''
    let settle: { ok: (v: { code: string }) => void; fail: (e: Error) => void } | null = null
    let timer: NodeJS.Timeout | null = null
    const end = () => {
      expected = ''
      settle = null
      if (timer) clearTimeout(timer)
    }
    const server = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method !== 'GET' || u.pathname !== '/callback') {
        res.writeHead(404, { 'content-type': 'text/plain', connection: 'close' })
        res.end('Not found')
        return
      }
      const state = u.searchParams.get('state') ?? ''
      const code = u.searchParams.get('code') ?? ''
      if (!settle || !expected || !safeEqual(state, expected)) {
        answerPage(res, 400, 'This sign-in doesn’t match', 'Start again from Evani.App: Settings, Evani library, Sign in.')
        return
      }
      const s = settle
      end()
      if (!code || u.searchParams.has('error')) {
        answerPage(res, 400, 'Sign-in didn’t finish', 'Go back to Evani.App and press Sign in to try again.')
        s.fail(new PlatformError('The sign-in didn’t finish in the browser. Press Sign in to try again.'))
        return
      }
      answerPage(res, 200, 'Signed in', 'You can close this tab and go back to Evani.App.')
      s.ok({ code })
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      resolve({
        port,
        wait: (state, timeoutMs) =>
          new Promise((ok, fail) => {
            expected = state
            settle = { ok, fail }
            timer = setTimeout(() => {
              end()
              fail(new PlatformError('The sign-in took too long. Press Sign in to try again.'))
            }, timeoutMs)
            timer.unref?.()
          }),
        cancel: () => {
          const s = settle
          end()
          s?.fail(new PlatformError('Sign-in cancelled.', 'cancelled'))
        },
        close: () => {
          const s = settle
          end()
          s?.fail(new PlatformError('Sign-in cancelled.', 'cancelled'))
          server.close()
          server.closeAllConnections?.()
        }
      })
    })
  })
}

// ---- The client ----

interface Reply {
  status: number
  data: any
  etag?: string
}

// The library filter as the server takes it: ?kind=biome|scene|asset and, for an asset, ?type=<sort>.
// Old words still work: "engine" is ?kind=asset&type=engine, "package" or "Code Pack" ?type=codepack.
// ?kind=scene lists Scenes; ?kind=biome (playground) lists the game examples only.
export function kindQuery(kind?: unknown, type?: unknown): { kind?: ItemKind | 'scene'; type?: AssetType } {
  const k = readKind(kind, type) ?? (readKind('asset', type)?.assetType ? readKind('asset', type) : undefined)
  if (!k) return {}
  if (k.kind === 'biome' && k.form === 'scene') return { kind: 'scene' }
  return { kind: k.kind, ...(k.kind === 'asset' && k.assetType ? { type: k.assetType } : {}) }
}

// The upload details as the rulebook takes them (plain fields only).
export function uploadDetails(meta: Partial<EvaniUploadMeta>): Partial<UploadManifest> {
  const out: Partial<UploadManifest> = { title: str(meta?.title, 200), licence: str(meta?.licenceId, 60) }
  if (typeof meta?.tagline === 'string') out.tagline = str(meta.tagline, 400)
  if (typeof meta?.description === 'string') out.description = str(meta.description, 6000)
  if (Array.isArray(meta?.tags)) out.tags = meta.tags.filter((t): t is string => typeof t === 'string').slice(0, 20)
  if (Array.isArray(meta?.credits)) out.credits = meta.credits.filter((t): t is string => typeof t === 'string').slice(0, 20)
  // The parts, as given (plain strings, "Ref — role" or {ref, role}): the rulebook reads and checks them.
  if (Array.isArray(meta?.uses))
    out.uses = meta.uses
      .filter((u) => typeof u === 'string' || (!!u && typeof u === 'object'))
      .slice(0, 40)
      .map((u) => (typeof u === 'string' ? str(u, 400) : { ref: str(u.ref ?? (u as { name?: unknown }).name, 200), ...(typeof u.role === 'string' ? { role: str(u.role, 200) } : {}) })) as UploadManifest['uses']
  // What a biome carries inside its own folder, as given ("Ocean Engine (engine) — the water, in engine/" or
  // {name, type, path, role}): the rulebook reads and checks them (only a biome lists them; every path is in the folder).
  if (Array.isArray(meta?.includes))
    out.includes = meta.includes
      .filter((e) => typeof e === 'string' || (!!e && typeof e === 'object'))
      .slice(0, 40)
      .map((e) =>
        typeof e === 'string'
          ? str(e, 400)
          : { name: str(e.name, 200), type: str(e.type, 20), ...(typeof e.path === 'string' ? { path: str(e.path, 300) } : {}), ...(typeof e.role === 'string' ? { role: str(e.role, 200) } : {}) }
      ) as unknown as UploadManifest['includes']
  // One kind, biome or asset, picked by what it does (the rulebook refuses a list or an unknown word, reads the old
  // kinds "engine" and "package" as assets of that sort, and checks it against the files), and an asset's sort.
  if (meta?.kind !== undefined) (out as { kind?: unknown }).kind = typeof meta.kind === 'string' ? str(meta.kind, 40) : meta.kind
  // A playground's Scene form ("kind": "scene" says it too; the rulebook checks it as a scene).
  if (meta?.form === 'scene') out.form = 'scene'
  const sort = typeof meta?.assetType === 'string' ? readKind('asset', meta.assetType)?.assetType : undefined
  if (sort) out.assetType = sort
  // An old "size" in the details is accepted and ignored: a playground has no world size (only the total file size is limited).
  if (typeof meta?.branch?.of === 'string' && meta.branch.of.trim()) out.branch = { of: str(meta.branch.of, 300), kind: str(meta.branch.kind, 20) }
  if (meta?.rightsConfirmed === true) out.rightsConfirmed = true
  const origin = readOrigin({ origin: meta?.origin ? { type: meta.origin.type, source: meta.origin.source, author: meta.origin.author } : undefined })
  if (origin) out.origin = origin
  return out
}

const AUTHORIZE_PATH = '/v1/auth/authorize'
const SIGNUP_PATH = '/v1/auth/password/signup'
const WEB_LINK_PATH = '/v1/auth/link' // platform/server/src/accountLink.ts

const SIGNED_OUT_CODES = new Set(['revoked-session', 'bad-session', 'device-mismatch', 'refresh-reuse'])
// A refresh refused with one of these: the session is over on the server.
const SESSION_OVER_CODES = new Set([...SIGNED_OUT_CODES, 'expired-session'])

export class EvaniPlatformClient {
  private deps: PlatformDeps
  private state: SavedState | null | undefined // undefined: not read yet
  private refreshing: Promise<SavedSession> | null = null
  private pending: Loopback | null = null
  private authGeneration = 0
  private signInGeneration: number | null = null
  private loading: Promise<SavedState | null> | null = null
  private persistence: Promise<void> = Promise.resolve()
  private ended: SessionEndWhy | undefined // the last sign-in was ended by the server (why), not by Sign out
  private saveRetry: ReturnType<typeof setTimeout> | null = null

  constructor(deps: PlatformDeps) {
    this.deps = deps
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  serverUrl(): string | null {
    return normalizeServerUrl(this.deps.serverUrl())
  }

  private base(): string {
    const b = this.serverUrl()
    if (!b) throw new PlatformError('The Evani server address isn’t a valid web address.')
    return b
  }

  private unreachable(): PlatformError {
    return new PlatformError(`Can’t reach the Evani server (${this.serverUrl() ?? 'no address'}). Check your internet connection, or try again later.`, 'unreachable')
  }

  async load(): Promise<SavedState | null> {
    if (this.state !== undefined) return this.state
    if (!this.loading) {
      this.loading = (async () => {
        let s: SavedState | null = null
        try { s = validState(await this.deps.storage.load()) } catch { /* unreadable storage is signed out */ }
        // A concurrent sign-out/persist may already have replaced memory.
        if (this.state === undefined) { this.state = s; this.ended ??= s?.ended?.why; this.tellSecrets() }
        return this.state
      })().finally(() => { this.loading = null })
    }
    return this.loading
  }

  private tellSecrets(): void {
    const s = this.state?.session
    this.deps.onSecrets?.(s ? [s.accessToken, s.refreshToken] : [])
  }

  private current(generation: number, session?: SavedSession): void {
    if (generation !== this.authGeneration || (session && this.state?.session !== session)) throw new PlatformError('The Evani sign-in changed while this request was running. Retry for the current account.', 'session-changed')
  }

  private setState(next: SavedState | null): void {
    const owner = this.state?.session?.user.id
    this.state = next
    this.tellSecrets()
    if (owner !== next?.session?.user.id) this.deps.onSignedInChange?.(!!next?.session)
  }

  private async persist(next: SavedState | null, generation = this.authGeneration): Promise<void> {
    this.current(generation)
    // Serialize ALL accepted disk writes: a delayed old save must finish before
    // a newer clear. A stale completion may finish writing, but cannot restore
    // in-memory identity; the newer queued write determines the final disk state.
    const write = this.persistence.then(async () => {
      if (next) await this.deps.storage.save(next)
      else await this.deps.storage.clear()
    })
    this.persistence = write.catch(() => {})
    await write
    if (generation === this.authGeneration) this.setState(next)
  }

  private async deviceKey(): Promise<DeviceKey> {
    const generation = this.authGeneration
    const s = await this.load()
    this.current(generation)
    if (s) return s.deviceKey
    const deviceKey = generateDeviceKey()
    await this.persist({ deviceKey }, generation)
    this.current(generation)
    return deviceKey
  }

  private async session(): Promise<SavedSession> {
    const s = (await this.load())?.session
    if (!s) throw new PlatformError('Sign in to the Evani library first.', 'not-signed-in')
    return s
  }

  // Ends the session here but keeps the device key. Only when the server has said
  // the session is over (disconnected, revoked, run out): never for being offline.
  private async dropSession(expected: SavedSession, generation: number, why: SessionEndWhy): Promise<void> {
    this.current(generation, expected)
    const s = this.state
    if (s?.session) {
      const nextGeneration = ++this.authGeneration
      this.refreshing = null
      this.ended = why
      // The reason only: never a token or key.
      this.log(`the Evani server ended this computer's sign-in (${why}); the account gate asks to sign in again`)
      const next: SavedState = { deviceKey: s.deviceKey, ended: { why, at: this.now() } }
      this.setState(next)
      await this.persist(next, nextGeneration)
    }
  }

  private log(line: string): void {
    try {
      ;(this.deps.log ?? ((l: string) => console.log(`[evani] ${l}`)))(line)
    } catch { /* a log line never breaks the sign-in */ }
  }

  private sleep(ms: number): Promise<void> {
    return this.deps.sleep ? this.deps.sleep(ms) : new Promise((r) => setTimeout(r, ms))
  }

  // Saves a renewed sign-in that is already in use from memory. A failed or slow save never
  // undoes the renewal (the old keys are spent on the server): it is tried again, while this
  // is still the sign-in in use, until it is saved.
  private saveRenewed(next: SavedState, generation: number, attempt = 0): Promise<void> {
    if (this.saveRetry) { clearTimeout(this.saveRetry); this.saveRetry = null }
    const write = this.persistence.then(async () => {
      if (generation !== this.authGeneration || this.state !== next) return // a newer sign-in, renewal or Sign out won
      await this.deps.storage.save(next)
    })
    this.persistence = write.catch(() => {})
    return write.then(
      () => { if (attempt > 0) this.log('the renewed Evani sign-in is saved now') },
      () => {
        if (generation !== this.authGeneration || this.state !== next) return
        const pauses = this.deps.saveRetryMs ?? SAVE_RETRY_MS
        const wait = pauses[Math.min(attempt, pauses.length - 1)] ?? 60_000
        this.log(`couldn't save the renewed Evani sign-in yet; it is kept in use and saved again in ${Math.round(wait / 1000)} s`)
        const t = setTimeout(() => { if (this.saveRetry === t) this.saveRetry = null; void this.saveRenewed(next, generation, attempt + 1) }, wait)
        ;(t as { unref?: () => void }).unref?.()
        this.saveRetry = t
      }
    )
  }

  private async send(method: string, p: string, o: { body?: unknown; query?: Record<string, string | undefined>; token?: string; sign: boolean; key?: DeviceKey; generation?: number; timeoutMs?: number; headers?: Record<string, string> }): Promise<Reply> {
    const base = this.base()
    const raw = o.body === undefined ? '' : JSON.stringify(o.body)
    const query: Record<string, string> = {}
    for (const [k, v] of Object.entries(o.query ?? {})) if (typeof v === 'string' && v) query[k] = v
    const qs = new URLSearchParams(query).toString()
    const headers: Record<string, string> = { ...(o.headers ?? {}), 'content-type': 'application/json', accept: 'application/json' }
    if (o.token) headers.authorization = `Bearer ${o.token}`
    if (o.sign) Object.assign(headers, signRequest({ method, path: p, query: qs ? query : undefined, body: raw, token: o.token, key: o.key ?? await this.deviceKey(), now: this.now() }))
    if (o.generation !== undefined) this.current(o.generation)
    // The time limit counts only while this app is really running (liveTimeoutCore.ts): a frozen
    // main process never throws away an answer that arrived during the freeze.
    const limit = liveTimeout(o.timeoutMs ?? API_TIMEOUT_MS)
    let res: Response
    let text: string
    try {
      try {
        res = await this.deps.fetch(`${base}${p}${qs ? `?${qs}` : ''}`, { method, headers, body: method === 'GET' ? undefined : raw, signal: limit.signal })
      } catch {
        throw this.unreachable()
      }
      text = await res.text().catch(() => '')
    } finally {
      limit.done()
    }
    let data: any = null
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      data = null
    }
    const etag = res.headers?.get?.('etag')
    // The server resting after unusual traffic (AWS's bare 404 while its address is off, or the guard's own 503): one plain
    // 503 "resting", so every caller waits and tries again, and the sign-in is kept (src/shared/serverResting.ts).
    return asResting({ status: res.status, data, ...(etag ? { etag } : {}) }, this.now())
  }

  private failed(r: Reply): PlatformError {
    // An Evani.commons upload refused by the server's static checks answers with the submission and its reason.
    const message = typeof r.data?.message === 'string' ? r.data.message : typeof r.data?.submission?.reason === 'string' ? `Evani.app didn’t take it: ${r.data.submission.reason}` : `The Evani server answered with an error (${r.status}).`
    const e = new PlatformError(message, typeof r.data?.error === 'string' ? r.data.error : undefined, r.status)
    const sub = r.data?.submission
    if (sub && typeof sub === 'object' && !Array.isArray(sub) && typeof sub.id === 'string') e.submission = sub
    if (r.data?.already === true || e.code === 'already-checked') e.already = true
    if (r.data?.again === true || sub?.again === true) e.again = true
    return e
  }

  private refresh(): Promise<SavedSession> {
    if (!this.refreshing) {
      const work = this.doRefresh().finally(() => { if (this.refreshing === work) this.refreshing = null })
      this.refreshing = work
    }
    return this.refreshing
  }

  // One renewal at a time: in this program (refresh() above: every caller waits for the one in
  // flight) and across every copy using the same saved sign-in (deps.renewLock). Its answer is
  // never thrown away: the time limit counts only while the app runs, the new keys are used from
  // memory at once and saved as soon as possible (saveRenewed), and a time-out, no network or a
  // busy server is tried again quietly, keeping the sign-in. Only the server's clear "this
  // sign-in is over" ends it.
  private async doRefresh(): Promise<SavedSession> {
    const generation = this.authGeneration
    const st = await this.load()
    this.current(generation)
    if (!st?.session) throw new PlatformError('Sign in to the Evani library first.', 'not-signed-in')
    if (!this.deps.renewLock) return (await this.renewNow(generation)).session
    // The callers get the new keys at once; the lock is held until the disk has them (at most
    // RENEW_SAVE_HOLD_MS, past a few save retries), so another copy reading the saved sign-in
    // inside the lock sees them. renewLockCore.ts takes a lock over only when it is older than
    // the longest renewal plus this wait.
    const lock = this.deps.renewLock
    return new Promise<SavedSession>((resolve, reject) => {
      lock(async () => {
        const { session, saved } = await this.renewNow(generation)
        resolve(session)
        const limit = new Promise<void>((r) => { const t = setTimeout(r, RENEW_SAVE_HOLD_MS); (t as { unref?: () => void }).unref?.() })
        await Promise.race([saved, limit])
      }).catch(reject)
    })
  }

  private async renewNow(generation: number): Promise<{ session: SavedSession; saved: Promise<void> }> {
    this.current(generation)
    let st = this.state
    let s = st?.session
    if (!st || !s) throw new PlatformError('Sign in to the Evani library first.', 'not-signed-in')
    // Another copy of Evani.App may have renewed while this one waited: its saved sign-in is newer.
    if (this.deps.renewLock) {
      let disk: SavedState | null = null
      try { disk = validState(await this.deps.storage.load()) } catch { /* unreadable: renew from memory */ }
      this.current(generation, s)
      const d = disk?.session
      if (d && d.user.id === s.user.id && d.refreshToken !== s.refreshToken && d.accessExpiresAt > s.accessExpiresAt && disk!.deviceKey.deviceId === st.deviceKey.deviceId) {
        st = { deviceKey: st.deviceKey, session: d }
        this.setState(st)
        if (d.accessExpiresAt - this.now() >= REFRESH_EARLY_MS) return { session: d, saved: Promise.resolve() }
        s = d
      }
    }
    const pauses = this.deps.renewRetryMs ?? RENEW_RETRY_MS
    let r: Reply | null = null
    let lastError: unknown = null
    for (let attempt = 0; attempt <= pauses.length; attempt++) {
      if (attempt > 0) {
        await this.sleep(pauses[attempt - 1])
        this.current(generation, s)
      }
      try {
        // Signed by the device key with no access token: the refresh token is in the signed body.
        // Even when this computer's clock says the refresh token has run out, the server
        // decides (it answers 'expired-session').
        r = await this.send('POST', '/v1/harness/token/refresh', { body: { refreshToken: s.refreshToken }, sign: true, key: st.deviceKey, generation, timeoutMs: this.deps.renewTimeoutMs ?? RENEW_TIMEOUT_MS })
      } catch (e) {
        if (!(e instanceof PlatformError) || e.code !== 'unreachable') throw e
        r = null
        lastError = e
      }
      this.current(generation, s)
      // A busy or briefly broken server (429, 5xx) is tried again like no answer at all.
      if (r && r.status !== 429 && r.status < 500) break
      if (attempt < pauses.length) this.log(`renewing the Evani sign-in didn't get through (${r ? `server answered ${r.status}` : 'no answer'}); trying again quietly`)
    }
    if (!r || r.status === 429 || r.status >= 500) {
      // Offline or the server is busy: the saved sign-in is kept, so the account gate stays open.
      if (r) throw this.failed(r)
      throw lastError ?? this.unreachable()
    }
    if (r.status === 200) {
      const session = sessionFrom(r.data, s.user)
      const next: SavedState = { deviceKey: st.deviceKey, session }
      // In use from memory at once; saved as soon as the disk takes it.
      this.setState(next)
      return { session, saved: this.saveRenewed(next, generation) }
    }
    // The server says the sign-in is over: forget it here (the account gate comes back and says why).
    // A wrong clock or signature ('stale-signature', 'bad-signature') isn't the end of the
    // sign-in, so it stays saved and the error is shown instead.
    if ((r.status === 400 || r.status === 401) && SESSION_OVER_CODES.has(r.data?.error)) {
      await this.dropSession(s, generation, endWhyOf(r.data?.error, r.data?.why))
      throw new PlatformError('Your Evani sign-in has ended. Sign in again.', r.data?.error)
    }
    throw this.failed(r)
  }

  // A signed library request with the session; refreshes when needed.
  private async authed(method: string, p: string, body?: unknown, query?: Record<string, string | undefined>, expectedOwner?: string): Promise<any> {
    const generation = this.authGeneration
    let s = await this.session()
    const checkOwner = () => { this.current(generation); if (expectedOwner && s.user.id !== expectedOwner) throw new PlatformError('The Evani account changed. Reconnect before continuing.') }
    checkOwner()
    if (s.accessExpiresAt - this.now() < REFRESH_EARLY_MS) s = await this.refresh()
    checkOwner()
    let r = await this.send(method, p, { body, query, token: s.accessToken, sign: true, generation })
    checkOwner()
    // 'bad-session' on the access token: the server may hold a renewal whose answer never got
    // here (its new access token replaced this one). Renewing again decides: the server answers
    // with keys, or says plainly that the sign-in is over.
    if (r.status === 401 && (r.data?.error === 'expired-session' || r.data?.error === 'bad-session')) {
      s = await this.refresh()
      checkOwner()
      r = await this.send(method, p, { body, query, token: s.accessToken, sign: true, generation })
      checkOwner()
    }
    if (r.status === 401 && SIGNED_OUT_CODES.has(r.data?.error)) {
      await this.dropSession(s, generation, endWhyOf(r.data.error, r.data?.why))
      throw new PlatformError('You were signed out of the Evani library. Sign in again.', r.data.error)
    }
    if (r.status < 200 || r.status >= 300) throw this.failed(r)
    return r.data
  }

  // ---- What the window can ask for ----

  async status(): Promise<Omit<EvaniStatus, 'encryption' | 'licences'>> {
    await this.load()
    const base = this.serverUrl()
    let server: EvaniStatus['server'] = 'unknown'
    if (base) {
      try {
        const r = await this.deps.fetch(`${base}/v1/health`, { method: 'GET', signal: AbortSignal.timeout(5000) })
        server = r.ok ? 'ok' : 'unreachable'
      } catch {
        server = 'unreachable'
      }
    }
    const u = this.state?.session?.user
    return {
      ok: true,
      signedIn: !!u,
      ...(u ? { handle: u.handle, displayName: u.displayName } : {}),
      serverUrl: base ?? this.deps.serverUrl(),
      server,
      signingIn: this.signingIn
    }
  }

  get signingIn(): boolean {
    return this.signInGeneration !== null
  }

  // The account gate's answer: from the saved sign-in only, no network, so it is
  // instant and works offline.
  async localStatus(): Promise<{ signedIn: boolean; handle?: string; displayName?: string; signingIn: boolean; endedBy?: 'server'; endedWhy?: SessionEndWhy }> {
    const u = (await this.load())?.session?.user
    return { signedIn: !!u, ...(u ? { handle: u.handle, displayName: u.displayName } : {}), signingIn: this.signingIn, ...(!u && this.ended ? { endedBy: 'server' as const, endedWhy: this.ended } : {}) }
  }

  // Asks the server whether this computer's sign-in still holds (the account gate's
  // check while Evani.App runs). 'signed-out': there is none, or the server ended it
  // (it is forgotten here and the gate comes back). 'unknown': the server couldn't be
  // asked or had a problem; the saved sign-in is kept.
  async checkSession(): Promise<'signed-in' | 'signed-out' | 'unknown'> {
    if (!(await this.load())?.session) return 'signed-out'
    try {
      await this.authed('GET', '/v1/harness/me')
      return 'signed-in'
    } catch {
      return (await this.load())?.session ? 'unknown' : 'signed-out'
    }
  }

  // A problem report for the Evani team (supportReport.ts; the server emails it to
  // support@evani.app). Signed with the session and device key when signed in; when
  // not (or the sign-in has ended), unsigned, which the server limits more strictly.
  async sendSupportReport(body: Record<string, unknown>): Promise<{ id: string; signed: boolean }> {
    if ((await this.load())?.session) {
      try {
        const d = await this.authed('POST', '/v1/harness/support-report', body)
        return { id: String(d?.id ?? ''), signed: true }
      } catch (e) {
        if ((await this.load())?.session) throw e // signed in still: a real failure
      }
    }
    const r = await this.send('POST', '/v1/support/report', { body, sign: false })
    if (r.status !== 200) throw this.failed(r)
    return { id: String(r.data?.id ?? ''), signed: false }
  }

  // createAccount: the browser opens on "Create an Evani account" instead of "Sign in".
  async signIn(opts: { createAccount?: boolean } = {}): Promise<void> {
    if (this.signingIn) throw new PlatformError('A sign-in is already waiting for the browser.')
    const generation = ++this.authGeneration
    this.signInGeneration = generation; this.refreshing = null
    let loop: Loopback | null = null
    try {
      const base = this.base()
      const key = await this.deviceKey()
      this.current(generation)
      const verifier = pkceVerifier()
      loop = await startLoopback()
      this.current(generation)
      this.pending = loop
      const redirectUri = `http://127.0.0.1:${loop.port}/callback`
      const r = await this.send('POST', '/v1/harness/signin/start', {
        body: { devicePublicKey: key.publicKey, deviceName: (this.deps.deviceName ?? 'Evani.App').slice(0, 60), codeChallenge: pkceChallenge(verifier), redirectUri, ...(this.deps.client ? { client: this.deps.client } : {}) },
        sign: true, key, generation
      })
      this.current(generation)
      if (r.status !== 200 || typeof r.data?.authorizeUrl !== 'string' || typeof r.data?.state !== 'string') throw this.failed(r)
      const state: string = r.data.state
      let authorizeUrl: URL
      try {
        authorizeUrl = new URL(r.data.authorizeUrl)
      } catch {
        throw new PlatformError('The Evani server sent a sign-in page Evani.App won’t open.')
      }
      if (authorizeUrl.origin !== new URL(base).origin) throw new PlatformError('The Evani server sent a sign-in page on another address, so Evani.App didn’t open it.')
      // The server's "Create an account" page for the same sign-in (the link on its sign-in page).
      if (opts.createAccount && authorizeUrl.pathname === AUTHORIZE_PATH) authorizeUrl.pathname = SIGNUP_PATH
      const waiting = loop.wait(state, this.deps.signInTimeoutMs ?? 5 * 60_000)
      waiting.catch(() => {}) // handled below
      await this.deps.openBrowser(authorizeUrl.toString())
      const { code } = await waiting
      this.current(generation)
      const f = await this.send('POST', '/v1/harness/signin/finish', { body: { state, code, codeVerifier: verifier }, sign: true, key, generation })
      this.current(generation)
      if (f.status !== 200) throw this.failed(f)
      this.ended = undefined
      await this.persist({ deviceKey: key, session: sessionFrom(f.data) }, generation)
      this.current(generation)
    } finally {
      if (this.pending === loop) this.pending = null
      if (this.signInGeneration === generation) this.signInGeneration = null
      loop?.close()
    }
  }

  cancelSignIn(): void {
    if (this.signingIn) {
      this.authGeneration++; this.refreshing = null; this.signInGeneration = null
      this.pending?.cancel(); this.pending = null
      // A completed network exchange may already be waiting on a disk save.
      // Restore the still-current local identity after that write, in queue order.
      if (this.state !== undefined) void this.persist(this.state, this.authGeneration).catch(() => {})
    }
  }

  // Forgets the session locally first, then revokes the captured server session best effort.
  // browsers: also sign out the browsers signed in together with this app (auth.ts pairSessions).
  async signOut(opts: { browsers?: boolean } = {}): Promise<{ revoked: boolean; browsers: number }> {
    this.cancelSignIn()
    const generation = ++this.authGeneration
    this.refreshing = null
    const st = this.state === undefined ? await this.load() : this.state
    this.current(generation)
    this.ended = undefined
    this.setState(null)
    await this.persist(null, generation)
    let revoked = false
    let browsers = 0
    if (st?.session) {
      try {
        // Revoke the captured account/key only. A newer sign-in may already be
        // active while this best-effort request runs; never write local state after it.
        const r = await this.send('POST', '/v1/harness/signout', { body: opts.browsers ? { browsers: true } : {}, token: st.session.accessToken, sign: true, key: st.deviceKey })
        revoked = r.status === 200
        browsers = revoked ? num(r.data?.browsers) : 0
      } catch {
        revoked = false // offline: still signed out here
      }
    }
    return { revoked, browsers }
  }

  // "Open evani.app signed in" (platform/server/src/accountLink.ts): a one-time link (2
  // minutes, one use) that signs a normal browser in as this account. Main process only:
  // it is opened in the browser at once, never shown in a window or logged.
  async webLink(next: string): Promise<string> {
    const d = await this.authed('POST', '/v1/harness/web/link', { next: str(next, 1000) })
    let url: URL
    try {
      url = new URL(String(d?.url))
    } catch {
      throw new PlatformError('The Evani server sent a sign-in link Evani.App won’t open.')
    }
    const keys = [...url.searchParams.keys()]
    const code = url.searchParams.get('c') ?? ''
    if (url.origin !== new URL(this.base()).origin || url.pathname !== WEB_LINK_PATH || keys.length !== 1 || keys[0] !== 'c' || !/^[A-Za-z0-9_-]{43}$/.test(code) || url.username || url.password || url.hash) {
      throw new PlatformError('The Evani server sent a sign-in link Evani.App won’t open.')
    }
    return url.toString()
  }

  // The website's "Open in Evani.App" (an evani://account/signin link, shared/evaniLink.ts):
  // swaps its one-time code for this computer's own sign-in, signed with this device key.
  // Refused here when already signed in as another account; the server refuses a code
  // that isn't for `handle`.
  async exchangeAppLink(code: string, handle: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(code) || !/^[a-z0-9][a-z0-9_-]{2,23}$/.test(handle)) throw new PlatformError('That sign-in link isn’t valid.', 'bad-link')
    if (this.signingIn) throw new PlatformError('A sign-in is already waiting for the browser.')
    const before = this.authGeneration
    const st = await this.load()
    this.current(before)
    if (this.signingIn) throw new PlatformError('A sign-in is already waiting for the browser.')
    if (st?.session) {
      if (st.session.user.handle !== handle) throw new PlatformError(`Evani.App is signed in as @${st.session.user.handle}. Sign out first to use @${handle}.`, 'wrong-account')
      return // already signed in as that account
    }
    const generation = ++this.authGeneration
    this.signInGeneration = generation; this.refreshing = null
    try {
      const key = await this.deviceKey()
      this.current(generation)
      const r = await this.send('POST', '/v1/harness/account-link/exchange', {
        body: { code, as: handle, devicePublicKey: key.publicKey, deviceName: (this.deps.deviceName ?? 'Evani.App').slice(0, 60), ...(this.deps.client ? { client: this.deps.client } : {}) },
        sign: true, key, generation
      })
      this.current(generation)
      if (r.status !== 200) throw this.failed(r)
      const session = sessionFrom(r.data)
      if (session.user.handle !== handle) throw new PlatformError('The Evani server signed in a different account, so Evani.App didn’t keep it.', 'wrong-account')
      this.ended = undefined
      await this.persist({ deviceKey: key, session }, generation)
      this.current(generation)
    } finally {
      if (this.signInGeneration === generation) this.signInGeneration = null
    }
  }

  // Single sign-on into the Evani.app tab (platform/server/src/webHandoff.ts): a
  // one-time code (60 s, one use) for this account and device session, bound to the
  // tab's browser by bindHash (the SHA-256 of a secret only that browser holds as a
  // cookie). Main process only: the code never reaches a window and is never logged.
  async webHandoff(bindHash: string, next: string): Promise<WebHandoff> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(bindHash)) throw new PlatformError('That sign-in hand-off isn’t valid.')
    const d = await this.authed('POST', '/v1/harness/web/handoff', { bind: bindHash, next: str(next, 1000) })
    let url: URL
    try {
      url = new URL(String(d?.url))
    } catch {
      throw new PlatformError('The Evani server sent a sign-in page Evani.App won’t open.')
    }
    const cookie = str(d?.cookie, 40)
    const cookiePath = str(d?.cookiePath, 100)
    const code = str(d?.code, 100)
    if (url.origin !== new URL(this.base()).origin || url.search || !/^[a-z_]{1,40}$/.test(cookie) || !cookiePath.startsWith('/') || !/^[A-Za-z0-9_-]{40,60}$/.test(code)) {
      throw new PlatformError('The Evani server sent a sign-in hand-off Evani.App won’t use.')
    }
    return { url: url.toString(), code, cookie, cookiePath, expiresAt: num(d?.expiresAt) }
  }

  async me(): Promise<{ handle: string; items: EvaniItem[]; standing: EvaniStanding | null }> {
    const d = await this.authed('GET', '/v1/harness/me')
    return { handle: str(d?.user?.handle, 40), items: (Array.isArray(d?.items) ? d.items : []).map((x: unknown) => itemView(x, true)), standing: standingView(d?.standing) }
  }

  async myItems(): Promise<EvaniItem[]> {
    return (await this.me()).items
  }

  // The account this PC is signed in to, from the saved sign-in already read (no disk, no
  // network): what Premium's account grant is checked against (entitlement.ts).
  signedInUserId(): string | undefined {
    return this.state ? this.state.session?.user.id : undefined
  }

  // The signed-in account's own Premium (platform/server/src/premium.ts). null when not signed
  // in; throws when the server can't be reached (the caller keeps its cached answer).
  async cloudStatus(): Promise<import('../shared/evaniCloud').EvaniCloudStatus> {
    const { cloudUnavailable, parseCloudStatus } = await import('../shared/evaniCloud')
    if (!(await this.load())?.session) return cloudUnavailable('Sign in to your Evani account to view cloud models and credits.')
    const owner = this.signedInUserId()
    try { const status = parseCloudStatus(await this.authed('GET', '/v1/harness/cloud', undefined, undefined, owner)); if (owner !== this.signedInUserId()) return cloudUnavailable('The Evani account changed. Refresh to load its cloud models.'); try { this.deps.onCloudRead?.({ status }) } catch {} return status }
    catch { return cloudUnavailable() }
  }

  async cloudQuote(input: CloudQuoteRequest): Promise<CloudCreditQuoteView> {
    const body = quoteRequest(input)
    if (!(await this.load())?.session) throw new PlatformError('Sign in to Evani to review a credit purchase.')
    const owner = this.signedInUserId(), result = await this.authed('POST', '/v1/harness/cloud/quote', body, undefined, owner)
    if (owner !== this.signedInUserId()) throw new PlatformError('The Evani account changed. Request a new quote.')
    const quote = quoteView(result?.quote)
    const managed = 'checkoutMode' in body && body.checkoutMode === 'managed'
    const matches = managed
      ? 'checkoutMode' in quote && quote.checkoutMode === 'managed' && quote.creditValueMinor === body.amountMinor && quote.customerType === body.customerType && quote.customerCountry === body.customerCountry
      : !('checkoutMode' in quote) && 'customer' in body && quote.netMinor === body.amountMinor && JSON.stringify(quote.customer) === JSON.stringify(body.customer)
    if (!matches) throw new PlatformError('The credit quote does not match this purchase. Request a new quote.')
    return quote
  }
  async cloudCheckout(quoteId: string, requestId: string): Promise<{ url: string; orderId: string; checkoutMode?: 'managed' }> {
    if (!/^[a-f0-9]{64}$/.test(quoteId) || !purchaseId(requestId)) throw new PlatformError('Review a valid credit quote first.')
    if (!(await this.load())?.session) throw new PlatformError('Sign in to your Evani account to buy credits.')
    const owner = this.signedInUserId()
    const d = await this.authed('POST', '/v1/harness/cloud/checkout', { quoteId, requestId }, undefined, owner)
    if (owner !== this.signedInUserId()) throw new PlatformError('The Evani account changed. Checkout was not opened.')
    const url = str(d?.url, 2000), orderId = str(d?.orderId, 160)
    if (!purchaseCheckoutUrl(url, this.serverUrl(), d?.checkoutMode) || !purchaseId(orderId)) throw new PlatformError('The Evani server sent an invalid credit payment page.')
    return { url, orderId, ...(d?.checkoutMode === 'managed' ? { checkoutMode: 'managed' as const } : {}) }
  }
  async cloudPurchaseReceipt(orderId: string): Promise<CloudPurchaseReceipt> {
    if (!purchaseId(orderId) || !(await this.load())?.session) throw new PlatformError('Sign in and choose a valid purchase.')
    const owner = this.signedInUserId(), result = await this.authed('GET', '/v1/harness/cloud/receipt', undefined, { orderId }, owner)
    if (owner !== this.signedInUserId()) throw new PlatformError('The Evani account changed. Refresh your wallet.')
    const receipt = receiptView(result)
    if (receipt.orderId !== orderId) throw new PlatformError('The receipt does not match this purchase.')
    try { this.deps.onCloudRead?.({ receipt }) } catch {}
    return receipt
  }

  async cloudJob(action: 'submit' | 'status' | 'cancel', body: Record<string, unknown> | string, owner: string): Promise<{ job: import('./cloudModelProxyCore').CloudProxyJob }> {
    if (!owner || !(await this.load())?.session) throw new PlatformError('Sign in to Evani before running cloud work.')
    try {
      if (action === 'submit') return await this.authed('POST', '/v1/harness/cloud/jobs', body, undefined, owner)
      if (typeof body !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(body)) throw new PlatformError('Invalid cloud job identifier.')
      return await this.authed(action === 'status' ? 'GET' : 'POST', `/v1/harness/cloud/jobs/${encodeURIComponent(body)}${action === 'cancel' ? '/cancel' : ''}`, undefined, undefined, owner)
    } catch (e) {
      // A gateway can return HTTP 502/503/504 before our fetch times out while
      // the Lambda keeps working. Only the cloud proxy may recover by reading
      // its SAME request ID. Never retry this POST or reinterpret explicit
      // authentication/model/configuration errors as transport failures.
      if (e instanceof PlatformError && [502, 503, 504].includes(e.status ?? 0) && (!e.code || e.code === 'cloud-unavailable')) throw new PlatformError('The cloud gateway reply was lost. Check the existing job before retrying.', 'unreachable', e.status)
      throw e
    }
  }

  async cloudMedia(action: 'list' | 'preflight' | 'submit' | 'status' | 'cancel' | 'upload', body: Record<string, unknown> | string | undefined, owner: string): Promise<any> {
    if (!owner || !(await this.load())?.session) throw new PlatformError('Sign in to Evani before using cloud media.')
    if (action === 'list') return this.authed('GET', '/v1/harness/cloud/media', undefined, undefined, owner)
    // An approved attachment: returns {exists:true} or a signed {put} target.
    if (action === 'upload') return this.authed('POST', '/v1/harness/cloud/media/uploads', body, undefined, owner)
    // Every answer that can carry a finished job says this app takes the file host's links (`links=files`,
    // platform/protocol/cloudMedia.ts): the generated file then comes from Evani's file host, not a shareable Amazon link.
    const links = { links: 'files' }
    if (action === 'preflight' || action === 'submit') return this.authed('POST', `/v1/harness/cloud/media/${action === 'preflight' ? 'preflight' : 'jobs'}`, body, action === 'submit' ? links : undefined, owner)
    if (typeof body !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(body)) throw new PlatformError('Invalid media job identifier.')
    return this.authed(action === 'status' ? 'GET' : 'POST', `/v1/harness/cloud/media/jobs/${encodeURIComponent(body)}${action === 'cancel' ? '/cancel' : ''}`, undefined, links, owner)
  }

  // The tiny "app is live" heartbeat (platform/server/src/presence.ts): only a random id this
  // install made for itself; the server keeps its keyed hash for at most 92 days. Signed in only.
  async heartbeat(installId: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]{32,64}$/.test(installId) || !(await this.load())?.session) return
    await this.authed('POST', '/v1/harness/heartbeat', { installId })
  }

  // The install check-in for the owner's installs roster (platform/server/src/installs.ts): this
  // copy's random id, platform, architecture and app version, linked to the signed-in account by
  // the session. Signed in only.
  async installCheckIn(c: { installId: string; platform: string; arch: string; version: string }): Promise<void> {
    if (!/^[A-Za-z0-9_-]{32,64}$/.test(c.installId) || !(await this.load())?.session) return
    await this.authed('POST', '/v1/harness/install/checkin', { installId: c.installId, platform: c.platform, arch: c.arch, version: c.version })
  }

  // Tab usage totals (platform/server/src/tabUsage.ts, src/main/tabUsageCore.ts): one batch of
  // { installId, tabs: [{ tab, activations, seconds }] } and nothing else. Never signed and never
  // with the session, so the totals can't be tied to an account; the server keeps no id at all.
  async sendTabUsage(batch: TabUsageBatch): Promise<void> {
    const ok = readTabUsageBatch(batch)
    if (!ok) throw new PlatformError('That tab usage batch isn’t valid.')
    const r = await this.send('POST', TAB_USAGE_PATH, { body: ok, sign: false })
    if (r.status !== 204) throw this.failed(r)
  }

  async premium(): Promise<AccountEntitlement | null> {
    if (!(await this.load())?.session) return null
    const d = await this.authed('GET', '/v1/harness/me/premium')
    return premiumAnswer(d?.entitlement)
  }

  // The free trial with no subscription (platform/server/src/billing.ts): 7 days of Premium on
  // the signed-in account, once per account. Answers the account's Premium straight after.
  async premiumTrial(): Promise<AccountEntitlement> {
    if (!(await this.load())?.session) throw new PlatformError('Sign in to your Evani account first.')
    const d = await this.authed('POST', '/v1/harness/me/premium/trial')
    return premiumAnswer(d?.entitlement)
  }

  // Paying for Premium (platform/server/src/billing.ts): a Stripe Checkout page for the signed-in
  // account, or its Customer Portal page. Only Stripe's own https pages are passed on.
  async premiumCheckout(plan: 'monthly' | 'yearly'): Promise<{ url: string; trial: boolean }> {
    if (plan !== 'monthly' && plan !== 'yearly') throw new PlatformError('Choose monthly or yearly.')
    if (!(await this.load())?.session) throw new PlatformError('Sign in to your Evani account first.')
    const d = await this.authed('POST', '/v1/harness/me/premium/checkout', { plan })
    const url = str(d?.url, 2000)
    if (!checkoutUrlOk(url)) throw new PlatformError('The Evani server sent a payment page Evani.App won’t open.')
    return { url, trial: d?.trial === true }
  }

  async premiumPortal(): Promise<string> {
    if (!(await this.load())?.session) throw new PlatformError('Sign in to your Evani account first.')
    const d = await this.authed('POST', '/v1/harness/me/premium/portal')
    const url = str(d?.url, 2000)
    if (!portalUrlOk(url)) throw new PlatformError('The Evani server sent a subscription page Evani.App won’t open.')
    return url
  }

  async library(opts: { q?: string; kind?: string; type?: string } = {}): Promise<EvaniItem[]> {
    const d = await this.authed('GET', '/v1/harness/library', undefined, { q: str(opts.q, 100) || undefined, ...kindQuery(opts.kind, opts.type) })
    return (Array.isArray(d?.items) ? d.items : []).map((x: unknown) => itemView(x))
  }

  // One page of the library (the server pages it: up to 60 at a time), and where the next page starts.
  async libraryPage(opts: { q?: string; kind?: string; type?: string; limit?: number; cursor?: string } = {}): Promise<{ items: EvaniItem[]; cursor: string | null }> {
    const limit = Number.isInteger(opts.limit) ? String(Math.min(Math.max(opts.limit as number, 1), 60)) : undefined
    const cursor = typeof opts.cursor === 'string' && /^[A-Za-z0-9_.:#-]{1,200}$/.test(opts.cursor) ? opts.cursor : undefined
    const d = await this.authed('GET', '/v1/harness/library', undefined, { q: str(opts.q, 100) || undefined, ...kindQuery(opts.kind, opts.type), limit, cursor })
    const next = typeof d?.cursor === 'string' && d.cursor ? str(d.cursor, 200) : null
    return { items: (Array.isArray(d?.items) ? d.items : []).map((x: unknown) => itemView(x)), cursor: next }
  }

  // A public item as anyone can see it (no sign-in): its title, kind, creator,
  // licence and whether that licence allows forks. For the Website tab's confirm.
  async publicItem(itemId: string): Promise<{ item: EvaniItem; allowsFork: boolean }> {
    if (!ID.test(itemId)) throw new PlatformError('That item can’t be found.')
    const r = await this.send('GET', `/v1/public/items/${itemId}`, { sign: false })
    if (r.status === 404) throw new PlatformError('That item can’t be found. It may have been removed, or it isn’t public.', 'not-found')
    if (r.status < 200 || r.status >= 300) throw this.failed(r)
    return { item: itemView(r.data?.item), allowsFork: r.data?.item?.licence?.allowsFork !== false }
  }

  async fork(itemId: string, opts: { title?: string; visibility?: 'public' | 'private' } = {}): Promise<EvaniItem> {
    if (!ID.test(itemId)) throw new PlatformError('That item can’t be found.')
    const body: Record<string, string> = {}
    if (opts.title) body.title = str(opts.title, 100)
    if (opts.visibility === 'public' || opts.visibility === 'private') body.visibility = opts.visibility
    const d = await this.authed('POST', `/v1/harness/items/${itemId}/fork`, body)
    return itemView(d?.item, true)
  }

  // One of your own items with its full details (for a new version: the
  // rulebook checks the new files against what the item already says).
  async ownItem(itemId: string): Promise<{ item: EvaniItem; tagline: string; description: string; tags: string[] }> {
    if (!ID.test(itemId)) throw new PlatformError('That item can’t be found.')
    const d = await this.authed('GET', `/v1/harness/items/${itemId}`)
    const x = d?.item
    if (!x || typeof x.visibility !== 'string') throw new PlatformError('That isn’t one of your own items.', 'not-own')
    return {
      item: itemView(x, true),
      tagline: str(x.tagline, 400),
      description: str(x.description, 6000),
      tags: (Array.isArray(x.tags) ? x.tags : []).filter((t: unknown): t is string => typeof t === 'string').slice(0, 20).map((t: string) => t.slice(0, 40))
    }
  }

  // Upload a folder: checked against the rulebook first (blocks refuse it), then
  // made into an item of the kind its files are, then sent and finished.
  async upload(folder: string, meta: EvaniUploadMeta): Promise<Omit<EvaniUploadDone, 'ok'>> {
    // Biomes and models only: an engine, a Code Pack, a HUD or loose textures, sounds or pictures are refused.
    const closed = closedKindMessage(meta?.kind, meta?.assetType)
    if (closed) throw new PlatformError(`${closed} ${ONLY_BIOMES_AND_MODELS_FIX}`, 'kind-closed')
    // Exactly one kind, biome or asset: a list, several kinds or an unknown word is refused.
    const one = readOneKind(meta?.kind)
    if ('problem' in one) throw new PlatformError(one.problem)
    const asked: OneKind | undefined = 'kind' in one ? (readKind(one.kind, one.assetType ?? meta?.assetType) ?? { kind: one.kind }) : undefined
    // A Scene (form 'scene' on the card, or "kind": "scene") is checked and made as one.
    const askedKind: OneKind | undefined = asked?.kind === 'biome' && meta?.form === 'scene' ? { ...asked, form: 'scene' } : asked
    const title = str(meta?.title, 100).replace(/\s+/g, ' ').trim()
    if (!title) throw new PlatformError('Give it a name.')
    if (!licenceById(meta.licenceId)) throw new PlatformError(`Choose a licence: ${OPEN_LICENCE_CHOICES} (MIT if unsure).`)
    if (meta.itemId !== undefined && !ID.test(meta.itemId)) throw new PlatformError('That item can’t be found.')
    await this.session() // signed in before packing anything
    const plan = planUpload(folder, uploadDetails({ ...meta, title }), askedKind)
    if (!plan.files.length) throw new PlatformError('That folder has no files to upload.')
    const r = plan.report
    if (r.blocks.length || !r.kind) throw new PlatformError(blockedText(r.blocks), 'upload-rules')
    if (plan.bundle.length > UPLOAD_LIMITS.maxBytes) throw new PlatformError(`That folder is too big to upload (over ${UPLOAD_LIMITS.maxBytes / 1024 / 1024} MB packed).`)
    const m = r.manifest
    let itemId = meta.itemId
    // An older item leaving a retired licence: switch it first, or the server refuses the version.
    if (itemId && meta.switchLicence) await this.authed('PATCH', `/v1/harness/items/${itemId}`, { licenceId: meta.licenceId })
    if (!itemId) {
      const c = await this.authed('POST', '/v1/harness/items', {
        // A Scene is made as "kind": "scene" (stored as a playground with form 'scene').
        kind: r.kind === 'biome' && m.form === 'scene' ? 'scene' : r.kind,
        ...(r.kind === 'asset' && r.detected.assetType ? { assetType: r.detected.assetType } : {}),
        title: m.title,
        tagline: m.tagline,
        description: m.description,
        tags: m.tags,
        credits: m.credits,
        licenceId: meta.licenceId,
        visibility: meta.visibility === 'private' ? 'private' : 'public',
        // A branch (Ladder with Links), declared when the item is made; the server checks the parent.
        ...(m.branch?.of ? { parent: m.branch.of, branchKind: m.branch.kind } : {})
      })
      itemId = str(c?.item?.id, 64)
      if (!ID.test(itemId)) throw new PlatformError('The Evani server didn’t make the item. Try again.')
    }
    const v = await this.authed('POST', `/v1/harness/items/${itemId}/versions`, { size: plan.bundle.length, sha256: sha256Hex(plan.bundle) })
    const up = v?.upload
    if (!Number.isInteger(v?.version) || typeof up?.url !== 'string' || !up.headers || typeof up.headers !== 'object') throw new PlatformError('The Evani server didn’t give an upload link. Try again.')
    const headers: Record<string, string> = {}
    for (const [k, val] of Object.entries(up.headers)) if (typeof val === 'string') headers[k] = val
    let res: Response
    try {
      res = await this.deps.fetch(checkTransferUrl(up.url), { method: 'PUT', headers, body: plan.bundle, signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) })
    } catch (e) {
      if (e instanceof PlatformError) throw e
      throw this.unreachable()
    }
    if (!res.ok) throw new PlatformError(`The upload didn’t go through (${res.status}). Try again.`)
    const fin = await this.authed('POST', `/v1/harness/items/${itemId}/versions/${v.version}/finalize`, { preview: buildPreview(plan.bundleFiles) })
    return {
      item: itemView(fin?.item, true),
      version: Number(fin?.version) || v.version,
      files: plan.bundleFiles.length,
      bytes: plan.bundle.length,
      skipped: plan.skipped,
      kind: r.kind,
      ...(r.kind === 'asset' && r.detected.assetType ? { assetType: r.detected.assetType } : {}),
      ...(r.kind === 'biome' && m.form === 'scene' ? { form: 'scene' as const } : {}),
      warnings: r.warns.map((p) => ({ message: p.message, fix: p.fix }))
    }
  }

  async download(itemId: string, projectDir: string, version?: number): Promise<Omit<EvaniDownloadDone, 'ok'>> {
    if (!ID.test(itemId)) throw new PlatformError('That item can’t be found.')
    const body = Number.isInteger(version) && (version as number) > 0 ? { version } : {}
    const d = await this.authed('POST', `/v1/harness/items/${itemId}/download`, body)
    // Two kinds; an item stored as 'engine' or 'package' is an asset of that sort (it installs into evani/assets).
    const k = readKind(d?.kind, d?.assetType)
    if (!k) throw new PlatformError(NOT_A_BUNDLE)
    const kind = k.kind
    if (!Number.isInteger(d?.size) || d.size <= 0 || d.size > UPLOAD_LIMITS.maxBytes) throw new PlatformError('That download is too big or empty, so it wasn’t fetched.')
    if (typeof d?.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(d.sha256)) throw new PlatformError('The Evani server didn’t say the file’s checksum, so it wasn’t fetched.')
    let res: Response
    try {
      res = await this.deps.fetch(checkTransferUrl(d.url), { method: 'GET', signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) })
    } catch (e) {
      if (e instanceof PlatformError) throw e
      throw this.unreachable()
    }
    if (!res.ok) throw new PlatformError(`The download didn’t work (${res.status}); the link may have run out. Try again.`)
    const declared = Number(res.headers.get('content-length'))
    if (declared && declared > d.size) throw new PlatformError('That download is bigger than it should be, so it wasn’t installed.')
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length !== d.size) throw new PlatformError('The download didn’t arrive complete, so it wasn’t installed. Try again.')
    if (sha256Hex(buf) !== d.sha256) throw new PlatformError('The download doesn’t match its checksum, so it wasn’t installed.')
    const title = str(d.title, 100) || itemId
    const r = await installBundleAsync(buf, projectDir, kind, title, noticeInfoView(d.notices, title))
    const assetType = k.assetType ?? r.assetType
    return { title, kind, ...(assetType ? { assetType } : {}), version: Number(d.version) || 0, files: r.files, folder: r.folder }
  }

  // ---- Evani.commons (platform/server/src/commons.ts, docs/evani-commons.md) ----

  // The public reads (no sign-in needed): the list, one item, its published version.
  async commonsPublic(p: string, query?: Record<string, string | undefined>): Promise<any> {
    const r = await this.send('GET', `/v1/public/commons${p}`, { sign: false, ...(query ? { query } : {}) })
    if (r.status === 404) throw new PlatformError(str(r.data?.message, 300) || 'That isn’t in Evani.commons.', r.data?.error === 'none-published' ? 'none-published' : 'not-found')
    if (r.status < 200 || r.status >= 300) throw this.failed(r)
    return r.data
  }

  // A public Evani.commons picture (a reference or one of the server's renders) as a data: URL for the tab, which
  // has no network. Only pictures, only small ones.
  async commonsPicture(publicPath: string, maxBytes = 4 * 1024 * 1024): Promise<string | null> {
    if (!/^\/v1\/public\/commons\/[a-z0-9-]+\/[a-z0-9-]+\/(?:reference|versions\/[0-9a-f]{12}\/renders\/[a-z0-9-]+)$/.test(publicPath)) return null
    let res: Response
    try {
      res = await this.deps.fetch(`${this.base()}${publicPath}`, { method: 'GET', signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) })
    } catch {
      return null
    }
    // A busy server (the account's Lambda limit) is told apart from a picture that isn't there: the caller tries again a few times.
    if (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) throw new PlatformError(`The Evani server is busy (${res.status}).`, undefined, res.status)
    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim()
    if (!res.ok || !/^image\/(png|jpeg|webp)$/.test(type)) return null
    const buf = Buffer.from(await res.arrayBuffer())
    return buf.length && buf.length <= maxBytes ? `data:${type};base64,${buf.toString('base64')}` : null
  }

  // After the owner's Share click (or an automatic send): reserve, upload the ZIP, and finish (the server's static checks run then).
  // trust (the owner, 2026-11-17; Bible REPO-09): the round's trust record v 2 (who made it, the trusted model that scored
  // it, against which certified reference prompt and locked reference), as the tab sent it and commonsCore.ts checked it; the server refuses a send without a certified one and holds
  // every certified version for the owner's approval. trustSeen: what Evani.App itself read from the reviewer helper's own session.
  // auto: an automatic send of a better catalogue round (commonsCore.ts autoShare): the server checks the reviewer and holds it.
  // auto.goal / total / rule (2026-11-12, optional): why the tab sent it (Bible REPO-22), recorded by the server.
  async commonsShare(zip: Buffer, x: { asset: string; style: string; area: string; contentHash: string; trust: unknown; trustSeen?: unknown; auto?: { reviewerModel: string; goal?: { stars: number | null; of100: number | null }; total?: number; rule?: string } }): Promise<any> {
    const why = x.auto ? { ...(x.auto.goal ? { goal: { ...(x.auto.goal.stars !== null ? { stars: x.auto.goal.stars } : {}), ...(x.auto.goal.of100 !== null ? { of100: x.auto.goal.of100 } : {}) } } : {}), ...(x.auto.total !== undefined ? { total: x.auto.total } : {}), ...(x.auto.rule ? { rule: x.auto.rule } : {}) } : {}
    const s = await this.authed('POST', '/v1/harness/commons/submissions', { asset: x.asset, style: x.style, area: x.area, size: zip.length, sha256: sha256Hex(zip), content_hash: x.contentHash, trust: x.trust, ...(x.trustSeen !== undefined ? { trust_seen: x.trustSeen } : {}), ...(x.auto ? { auto: true, reviewer_model: x.auto.reviewerModel, ...why } : {}) })
    const up = s?.upload
    const id = str(s?.submission?.id, 60)
    if (typeof up?.url !== 'string' || !up.headers || typeof up.headers !== 'object' || !id) throw new PlatformError('The Evani server didn’t give an upload link. Try again.')
    const headers: Record<string, string> = {}
    for (const [k, val] of Object.entries(up.headers)) if (typeof val === 'string') headers[k] = val
    let res: Response
    try {
      res = await this.deps.fetch(checkTransferUrl(up.url), { method: 'PUT', headers, body: zip, signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) })
    } catch (e) {
      if (e instanceof PlatformError) throw e
      throw this.unreachable()
    }
    if (!res.ok) throw new PlatformError(`The upload didn’t go through (${res.status}). Try again.`)
    const fin = await this.authed('POST', `/v1/harness/commons/submissions/${encodeURIComponent(id)}/finish`, {})
    if (!fin?.submission || typeof fin.submission !== 'object') throw new PlatformError('The Evani server didn’t finish the upload. Try again.')
    return fin.submission
  }

  // ---- The clean rebuild's Evani.commons flow (src/main/commons/adapters.ts RawSite, site.ts CommonsSite) ----
  // Its modules read every answer themselves (a wait, a refusal, a proof), so these three answer and never throw, and
  // none of them ends the sign-in: a 401 is handed back as it is. Status 0: the website could not be reached.

  // One request. `/v1/public/…` goes unsigned; everything else as the signed-in account (nobody signed in: 401).
  async commonsRequest(method: string, p: string, o: { body?: unknown; query?: Record<string, string>; headers?: Record<string, string> } = {}): Promise<{ status: number; data: any; etag?: string }> {
    if (typeof p !== 'string' || !p.startsWith('/v1/') || p.includes('..') || /[?#\s]/.test(p)) return { status: 0, data: null }
    try {
      if (p.startsWith('/v1/public/')) return await this.send(method, p, { query: o.query, headers: o.headers, sign: false })
      const generation = this.authGeneration
      let s = (await this.load())?.session
      if (!s) return { status: 401, data: { error: 'not-signed-in', message: 'Sign in to the Evani library first.' } }
      if (s.accessExpiresAt - this.now() < REFRESH_EARLY_MS) s = await this.refresh()
      let r = await this.send(method, p, { body: o.body, query: o.query, headers: o.headers, token: s.accessToken, sign: true, generation })
      if (r.status === 401 && (r.data?.error === 'expired-session' || r.data?.error === 'bad-session')) {
        s = await this.refresh()
        r = await this.send(method, p, { body: o.body, query: o.query, headers: o.headers, token: s.accessToken, sign: true, generation })
      }
      return r
    } catch (e) {
      const code = e instanceof PlatformError ? e.code : undefined
      if (code && code !== 'unreachable' && code !== 'session-changed') return { status: 401, data: { error: code, message: (e as Error).message } }
      return { status: 0, data: null }
    }
  }

  // The bytes of a hand-in, to the upload link the website gave for it.
  async commonsPut(upload: { url: string; headers: Record<string, string> }, bytes: Buffer): Promise<boolean> {
    try {
      const headers: Record<string, string> = {}
      for (const [k, val] of Object.entries(upload?.headers ?? {})) if (typeof val === 'string') headers[k] = val
      const res = await this.deps.fetch(checkTransferUrl(upload?.url), { method: 'PUT', headers, body: bytes, signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) })
      return res.ok
    } catch {
      return false
    }
  }

  // A file of the website: one of its own paths ("/v1/public/…", a redirect to the file is followed) or a transfer
  // link it gave. null: not there, unreachable, or bigger than maxBytes.
  async commonsFile(url: string, maxBytes: number): Promise<Buffer | null> {
    try {
      const own = typeof url === 'string' && url.startsWith('/v1/') && !url.includes('..') && !/[#\s]/.test(url)
      const res = await this.deps.fetch(own ? `${this.base()}${url}` : checkTransferUrl(url), { method: 'GET', signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) })
      if (!res.ok) return null
      const said = Number(res.headers?.get?.('content-length') ?? 0)
      if (said > maxBytes) return null
      const bytes = Buffer.from(await res.arrayBuffer())
      return bytes.length <= maxBytes ? bytes : null
    } catch {
      return null
    }
  }

  // The owner certifies a new version of an item's reference prompt (Evani.Dev's v2 note; Bible REPO-09): his account
  // only (anyone else gets "not found"), from the version he saw; the server bumps it by one.
  async commonsUpdatePrompt(asset: string, style: string, x: { promptId: string; fromVersion: number; text: string }): Promise<{ ok: true; prompt_id: string; prompt_version: number; prompt_sha256: string }> {
    const r = await this.authed('POST', `/v1/harness/commons/admin/${encodeURIComponent(asset)}/${encodeURIComponent(style)}/prompt`, { prompt_id: x.promptId, from_version: x.fromVersion, text: x.text })
    if (r?.ok !== true || typeof r.prompt_id !== 'string' || !Number.isInteger(r.prompt_version) || typeof r.prompt_sha256 !== 'string') throw new PlatformError('The Evani server didn’t confirm the new prompt. Try again.')
    return { ok: true, prompt_id: r.prompt_id, prompt_version: r.prompt_version, prompt_sha256: r.prompt_sha256 }
  }

  // The owner's rollback of an item's live version to its nearest published ancestor (the registry, 2026-11-22; server
  // commonsRegistry.ts): his account only (anyone else gets "not found"). toEngine: with no ancestor, no version is live
  // (the engine's own code). The server's refusal (409) comes back as its plain reason.
  async commonsRollback(asset: string, style: string, x: { why: string; toEngine?: boolean }): Promise<{ ok: boolean; why: string; to?: string | null }> {
    const r = await this.authed('POST', `/v1/harness/commons/admin/${encodeURIComponent(asset)}/${encodeURIComponent(style)}/rollback`, { why: x.why.slice(0, 300), ...(x.toEngine ? { to_engine: true } : {}) })
    if (!r || typeof r.ok !== 'boolean') throw new PlatformError('The Evani server didn’t answer the rollback. Try again.')
    return { ok: r.ok, why: String(r.why ?? ''), ...(r.to !== undefined ? { to: typeof r.to === 'string' ? r.to : null } : {}) }
  }

  // What the server does with a send (2026-11-12): { send: { trusted_hold, goal_rule, withdrawn_resend, model_trust,
  // trusted_models, trust_v, prompt_update, owner } }. An older server answers 404 (thrown).
  async commonsAbilities(): Promise<{ send?: Record<string, unknown> } | null> {
    const r = await this.authed('GET', '/v1/harness/commons/abilities')
    return r && typeof r === 'object' ? r : null
  }

  async commonsSubmission(id: string): Promise<any> {
    if (!/^cs_[A-Za-z0-9_-]{8,40}$/.test(id)) throw new PlatformError('That isn’t one of your Evani.commons uploads.')
    return (await this.authed('GET', `/v1/harness/commons/submissions/${encodeURIComponent(id)}`))?.submission ?? null
  }

  async commonsMine(): Promise<any[]> {
    const r = await this.authed('GET', '/v1/harness/commons/mine')
    return Array.isArray(r?.submissions) ? r.submissions.slice(0, 50) : []
  }

  // One published (or earlier accepted) version's ZIP, checked against the server's size and SHA-256.
  async commonsPackage(asset: string, style: string, version: string): Promise<{ zip: Buffer; contentHash: string }> {
    const d = await this.authed('GET', `/v1/harness/commons/${encodeURIComponent(asset)}/${encodeURIComponent(style)}/versions/${encodeURIComponent(version)}/package`)
    if (!Number.isInteger(d?.size) || d.size <= 0 || d.size > 12 * 1024 * 1024 || typeof d?.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(d.sha256)) throw new PlatformError('The Evani server didn’t describe that package, so it wasn’t fetched.')
    let res: Response
    try {
      res = await this.deps.fetch(checkTransferUrl(d.url), { method: 'GET', signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) })
    } catch (e) {
      if (e instanceof PlatformError) throw e
      throw this.unreachable()
    }
    if (!res.ok) throw new PlatformError(`The download didn’t work (${res.status}); the link may have run out. Try again.`)
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length !== d.size || sha256Hex(buf) !== d.sha256) throw new PlatformError('The download doesn’t match its checksum, so nothing was put in the project.')
    return { zip: buf, contentHash: str(d.content_hash, 80) }
  }

  // ---- The Tabs gallery, the maker's side (platform/protocol/tabGallery.ts) ----

  // In-app Share: the tab's ZIP with the AI check this app already ran on it (never a 'block').
  async shareTab(zip: Buffer, tabId: string, version: string, aiCheck: AiCheckUpload): Promise<ShareTabReply> {
    if (!TAB_ID_RE.test(tabId) || !TAB_VERSION_RE.test(version)) throw new PlatformError('That tab’s id or version can’t go in the gallery.')
    if (!zip.length || zip.length > MAX_GALLERY_ZIP_BYTES) throw new PlatformError('This tab is too big for the gallery.')
    const sha256 = sha256Hex(zip)
    if (aiCheck.sha256 !== sha256 || aiCheck.level === 'block' || aiCheck.passes !== 2) throw new PlatformError('The AI check isn’t for this exact package, so it wasn’t shared.')
    const body: ShareTabRequest = { tabId, version, size: zip.length, sha256, aiCheck }
    const s = await this.authed('POST', '/v1/harness/tabs/share', body)
    const up = s?.upload
    if (typeof up?.url !== 'string' || !up.headers || typeof up.headers !== 'object') throw new PlatformError('The Evani server didn’t give an upload link. Try again.')
    const headers: Record<string, string> = {}
    for (const [k, val] of Object.entries(up.headers)) if (typeof val === 'string') headers[k] = val
    let res: Response
    try {
      res = await this.deps.fetch(checkTransferUrl(up.url), { method: 'PUT', headers, body: zip, signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) })
    } catch (e) {
      if (e instanceof PlatformError) throw e
      throw this.unreachable()
    }
    if (!res.ok) throw new PlatformError(`The upload didn’t go through (${res.status}). Try again.`)
    const fin = await this.authed('POST', `/v1/harness/tabs/${encodeURIComponent(tabId)}/versions/${encodeURIComponent(version)}/finish`, {})
    if (!fin?.version || typeof fin.version !== 'object') throw new PlatformError('The Evani server didn’t finish the share. Try again.')
    return { version: fin.version as GalleryTabVersion, listed: fin.listed === true, pagePath: str(fin.pagePath, 200) }
  }

  // Your gallery tabs, every status (a web upload waits for "Run AI check").
  async myGalleryTabs(): Promise<MyGalleryTab[]> {
    const r = await this.authed('GET', '/v1/harness/tabs/mine')
    return Array.isArray(r?.tabs) ? (r.tabs as MyGalleryTab[]).filter((t) => t && typeof t === 'object' && typeof t.id === 'string' && TAB_ID_RE.test(t.id) && Array.isArray(t.versions)).slice(0, 200) : []
  }

  // One of your own versions' ZIP (any status), checked against the fingerprint the server listed.
  async myGalleryTabPackage(tabId: string, version: string, sha256: string): Promise<Buffer> {
    if (!TAB_ID_RE.test(tabId) || !TAB_VERSION_RE.test(version) || !SHA256_RE.test(sha256)) throw new PlatformError('That gallery tab can’t be found.')
    const d = await this.authed('GET', `/v1/harness/tabs/${encodeURIComponent(tabId)}/versions/${encodeURIComponent(version)}/package`)
    let res: Response
    try {
      res = await this.deps.fetch(checkTransferUrl(d?.url), { method: 'GET', signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) })
    } catch (e) {
      if (e instanceof PlatformError) throw e
      throw this.unreachable()
    }
    if (!res.ok) throw new PlatformError(`The download didn’t work (${res.status}); try again.`)
    const declared = Number(res.headers.get('content-length'))
    if (declared && declared > MAX_GALLERY_ZIP_BYTES) throw new PlatformError('That tab is bigger than a gallery tab may be.')
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > MAX_GALLERY_ZIP_BYTES) throw new PlatformError('That tab is bigger than a gallery tab may be.')
    if (sha256Hex(buf) !== sha256) throw new PlatformError('The download doesn’t match its fingerprint, so it wasn’t checked.')
    return buf
  }

  // "Run AI check" on a web upload: the outcome of this app's two passes, for that exact package.
  async galleryAiCheck(tabId: string, version: string, aiCheck: AiCheckUpload): Promise<GalleryTabVersion> {
    if (!TAB_ID_RE.test(tabId) || !TAB_VERSION_RE.test(version)) throw new PlatformError('That gallery tab can’t be found.')
    const r = await this.authed('POST', `/v1/harness/tabs/${encodeURIComponent(tabId)}/versions/${encodeURIComponent(version)}/ai-check`, aiCheck)
    if (!r?.version || typeof r.version !== 'object') throw new PlatformError('The Evani server didn’t take the AI check. Try again.')
    return r.version as GalleryTabVersion
  }
}

// ---- A stand-in browser for headless checks (test sign-in only) ----
// Opens the authorize page with the server's test sign-in, then follows its
// single redirect to the loopback address, as a real browser would.
export function makeTestBrowser(serverFetch: FetchLike, handle: string, loopbackFetch: FetchLike = serverFetch): (url: string) => Promise<void> {
  return async (url) => {
    const u = new URL(url)
    if (u.pathname === SIGNUP_PATH) u.pathname = AUTHORIZE_PATH // "Create account": the test sign-in makes the account
    u.searchParams.set('provider', 'test')
    u.searchParams.set('handle', handle)
    const r = await serverFetch(u.toString(), { method: 'GET', redirect: 'manual' })
    const loc = r.headers.get('location')
    if (r.status < 300 || r.status >= 400 || !loc) throw new PlatformError('The test sign-in didn’t send the browser back to Evani.App.')
    const back = new URL(loc)
    if (back.protocol !== 'http:' || back.hostname !== '127.0.0.1' || back.pathname !== '/callback') throw new PlatformError('The test sign-in sent the browser somewhere else.')
    const page = await loopbackFetch(back.toString(), { method: 'GET' })
    await page.text().catch(() => '')
  }
}

// ---- The IPC handlers ----
// Each answer is built here from plain fields only, never passed through from
// the server, so tokens, keys, signatures and signed links can't reach the window.

export interface HandlerDeps {
  client: EvaniPlatformClient
  encryption: () => boolean
  projectFolder: (projectId: string) => string
  setServerUrl: (url: string | null) => void // null: back to the default
  gateRequired?: () => boolean // the account gate is on (default); off only for headless test copies
  devFields?: () => boolean // developer-only fields show (shared/evaniAccount.ts serverFieldShown)
  openExternal?: (url: string) => Promise<void> // the normal browser ("Open evani.app signed in")
  accountLink?: AccountLinkDesk // the website's "Open in Evani.App" card (evaniAccountLinkCore.ts)
}

export function plainError(e: unknown): EvaniFail {
  const text = e instanceof PlatformError ? e.message : e instanceof Error ? `Something went wrong: ${e.message}` : 'Something went wrong.'
  return { ok: false, error: scrubText(text).slice(0, 300) }
}

type Handler = (...args: unknown[]) => Promise<unknown>

export function evaniIpcHandlers(d: HandlerDeps): Record<string, Handler> {
  const safe =
    <A extends unknown[]>(fn: (...args: A) => Promise<unknown>): Handler =>
    async (...args) => {
      try {
        return await fn(...(args as A))
      } catch (e) {
        return plainError(e)
      }
    }
  const status = async (): Promise<EvaniStatus> => {
    const s = await d.client.status()
    return {
      ok: true,
      signedIn: s.signedIn === true,
      ...(s.signedIn ? { handle: str(s.handle, 40), displayName: str(s.displayName, 60) } : {}),
      serverUrl: str(s.serverUrl, 200),
      server: s.server === 'ok' || s.server === 'unreachable' ? s.server : 'unknown',
      signingIn: s.signingIn === true,
      encryption: d.encryption(),
      // Only the open ones: what new uploads and new versions may choose (MIT first).
      licences: OPEN_LICENCES.map((l) => ({ id: l.id, name: l.name, summary: l.summary })),
      devFields: d.devFields?.() === true
    }
  }
  const gate = async (): Promise<EvaniGate> => {
    const s = await d.client.localStatus()
    return {
      ok: true,
      required: d.gateRequired ? d.gateRequired() !== false : true,
      signedIn: s.signedIn === true,
      ...(s.signedIn ? { handle: str(s.handle, 40), displayName: str(s.displayName, 60) } : {}),
      signingIn: s.signingIn === true,
      encryption: d.encryption(),
      ...(!s.signedIn && s.endedBy === 'server' ? { endedBy: 'server' as const, ...(s.endedWhy ? { endedWhy: s.endedWhy } : {}) } : {})
    }
  }
  return {
    [EVANI_CHANNELS.status]: safe(status),
    [EVANI_CHANNELS.gate]: safe(gate),
    [EVANI_CHANNELS.setServer]: safe(async (url: unknown) => {
      const raw = typeof url === 'string' ? url.trim() : ''
      if (raw) {
        const n = normalizeServerUrl(raw)
        if (!n) throw new PlatformError('That isn’t a server address Evani.App can use (https://…, or http:// on this computer).')
        d.setServerUrl(n)
      } else d.setServerUrl(null)
      return status()
    }),
    [EVANI_CHANNELS.signIn]: safe(async (opts?: unknown) => {
      if (!d.encryption()) throw new PlatformError('This computer can’t encrypt the sign-in, so Evani.App won’t keep it. Sign in to Windows normally and try again.')
      const createAccount = !!opts && typeof opts === 'object' && (opts as { createAccount?: unknown }).createAccount === true
      await d.client.signIn({ createAccount })
      return status()
    }),
    [EVANI_CHANNELS.cancelSignIn]: safe(async () => {
      d.client.cancelSignIn()
      return { ok: true }
    }),
    // opts.browsers: also sign out the browsers signed in together with this app.
    [EVANI_CHANNELS.signOut]: safe(async (opts?: unknown) => {
      const browsers = !!opts && typeof opts === 'object' && (opts as { browsers?: unknown }).browsers === true
      const r = await d.client.signOut({ browsers })
      return { ...(await status()), revoked: r.revoked === true, browsers: num(r.browsers) }
    }),
    // "Open evani.app signed in": 'account' (your account page) or 'home' (the website).
    // The one-time link goes straight to the browser; the window only hears ok.
    [EVANI_CHANNELS.openWebsite]: safe(async (where?: unknown) => {
      if (!d.openExternal) throw new PlatformError('This copy of Evani.App doesn’t open your browser.')
      const s = await d.client.localStatus()
      if (!s.signedIn) throw new PlatformError('Sign in to your Evani account first.', 'not-signed-in')
      const base = d.client.serverUrl()
      const url = await d.client.webLink(where === 'account' && base ? `${base}/v1/account` : '')
      await d.openExternal(url)
      return { ok: true }
    }),
    [EVANI_CHANNELS.linkView]: safe(async () => ({ ok: true, ask: d.accountLink?.view() ?? null })),
    [EVANI_CHANNELS.linkAnswer]: safe(async (id: unknown, yes: unknown) => ({ ok: true, ask: (await d.accountLink?.answer(id, yes)) ?? null })),
    [EVANI_CHANNELS.myItems]: safe(async () => {
      const m = await d.client.me()
      return { ok: true, items: m.items.map(cleanItem), standing: m.standing }
    }),
    [EVANI_CHANNELS.library]: safe(async (opts: unknown) => {
      const o = (opts ?? {}) as { q?: unknown; kind?: unknown; type?: unknown }
      return { ok: true, items: (await d.client.library({ q: str(o.q, 100), kind: str(o.kind, 20), type: str(o.type, 20) })).map(cleanItem) }
    }),
    [EVANI_CHANNELS.download]: safe(async (itemId: unknown, projectId: unknown, version?: unknown): Promise<EvaniDownloadDone> => {
      const folder = d.projectFolder(String(projectId ?? ''))
      const r = await d.client.download(String(itemId ?? ''), folder, typeof version === 'number' ? version : undefined)
      const k = kindOf({ kind: r.kind, assetType: r.assetType })
      return { ok: true, title: str(r.title, 100), kind: k.kind, ...(k.assetType ? { assetType: k.assetType } : {}), version: num(r.version), files: num(r.files), folder: str(r.folder, 200) }
    }),
    [EVANI_CHANNELS.fork]: safe(async (itemId: unknown) => ({ ok: true, item: cleanItem(await d.client.fork(String(itemId ?? ''))) }))
  }
}

// The server's Premium answer, checked field by field (GET /v1/harness/me/premium and the trial).
function premiumAnswer(e: any): AccountEntitlement {
  const plans = ['lifetime', 'monthly', 'yearly']
  if (!e || typeof e.account?.userId !== 'string' || (e.plan !== 'premium' && e.plan !== 'free')) throw new PlatformError('The Evani server’s Premium answer wasn’t complete.')
  const g = e.plan === 'premium' && e.grant && plans.includes(e.grant.plan) ? e.grant : null
  const b = e.billing && typeof e.billing === 'object' ? e.billing : null
  return {
    plan: g ? 'premium' : 'free',
    ...(g
      ? {
          grant: {
            plan: g.plan,
            lifetime: g.plan === 'lifetime',
            ...(Number.isFinite(g.expiresAt) ? { expiresAt: g.expiresAt } : {}),
            ...(Number.isFinite(g.periodEnd) ? { periodEnd: g.periodEnd } : {}),
            ...(g.trial === true ? { trial: true } : {}),
            ...(g.cancelled === true ? { cancelled: true } : {})
          }
        }
      : {}),
    account: { userId: e.account.userId, ...(typeof e.account.handle === 'string' ? { handle: str(e.account.handle, 40) } : {}), ...(typeof e.account.email === 'string' ? { email: str(e.account.email, 200) } : {}) },
    billing: { payments: b?.payments === true, trial: b?.trial === true, manage: b?.manage === true }
  }
}

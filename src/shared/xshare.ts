// Share to X: types and pure helpers shared by the main process, the preload
// bridge and the React UI (character counting, media checks, hashtag ideas).
// No imports, so Node can load it directly in tests.
//
// Posting only ever happens from the Share panel after you click Post and
// confirm (see src/main/xShare.ts). Claude can only draft (src/mcp/x-share).

// ---- Account ----

export interface XStatus {
  projectId?: string // whose connection `account` is (each project connects its own X account)
  clientId: string // the X app's OAuth 2.0 Client ID ('' if not set)
  clientIdSource?: string // where it came from, e.g. "Settings" or "C:\VibeArea\bot\.env"
  hasSecret: boolean // a client secret is stored (confidential app); never sent to the UI
  redirectUri: string // what to register as the callback URL in the X developer portal
  port: number
  scopes: string[]
  encryption: boolean // Electron safeStorage can encrypt on this machine
  connecting: boolean // waiting for you in the project's "Connect X to Evani.App" window
  account?: XAccount // connected
  mcpEnabled: boolean // orchestrator chats get the x-share drafting tools
  ffmpeg: boolean // ffmpeg and ffprobe found on PATH
  lastError?: string
}

export interface XAccount {
  id: string
  username: string // without @
  name: string
  subscription?: string // X's subscription_type: None, Basic, Premium, PremiumPlus
  verifiedType?: string // X's verified_type: none, blue, business, government
  longVideo: boolean // the account can post longer videos (Premium / verified)
  connectedAt: number
  checkedAt: number
}

// Credentials found on this machine (env vars or .env files). Secrets stay in
// the main process: the UI only learns that one exists.
export interface XFoundCredentials {
  id: string
  source: string // e.g. "Environment" or a .env file path
  clientIdKey: string // e.g. X_CLIENT_ID
  clientIdHint: string // first and last few characters
  secretKey?: string // e.g. X_CLIENT_SECRET (value not shared)
}

// ---- Media ----

export type XMediaKind = 'image' | 'gif' | 'video'

export interface XMediaInfo {
  path: string // full path on disk
  name: string
  kind: XMediaKind
  mime: string
  size: number // bytes
  width?: number
  height?: number
  duration?: number // seconds
  fps?: number
  frames?: number // GIF frames
  videoCodec?: string // e.g. h264
  videoProfile?: string // e.g. High
  pixFmt?: string // e.g. yuv420p
  audioCodec?: string // e.g. aac ('' = no audio)
  audioProfile?: string // e.g. LC
  probedWith: 'ffprobe' | 'mp4' | 'gif' | 'image' | 'none'
  thumb?: string // data URL for the preview
  converted?: boolean // made by "Fix for X" (in Evani.App's data folder)
}

export type XFixOp = 'transcode' | 'trim' | 'compress' | 'scale' | 'gifToMp4' | 'compressImage'

export interface XFixOptions {
  op: XFixOp
  start?: number // trim, seconds
  end?: number
  targetMB?: number // compress
}

export interface XIssue {
  level: 'error' | 'warning'
  code: string
  message: string
  fix?: XFixOp // what "Fix" would do (needs ffmpeg)
}

// X's limits (docs.x.com, media best practices). The "classic" video limits
// (140 s, 512 MB) are what standard accounts have long been held to; X's
// current docs list more (20 min / 8 GB, Premium 125 min / 16 GB), so going
// over the classic limit is a warning and only the documented maximum blocks.
export const X_LIMITS = {
  maxImages: 4,
  imageBytes: 5 * 1024 * 1024,
  gifBytes: 15 * 1024 * 1024,
  gifMaxWidth: 1280,
  gifMaxHeight: 1080,
  gifMaxFrames: 350,
  videoClassicSeconds: 140,
  videoClassicBytes: 512 * 1024 * 1024,
  videoMaxSeconds: 20 * 60,
  videoMaxBytes: 8 * 1024 * 1024 * 1024,
  videoLongMaxSeconds: 125 * 60,
  videoLongMaxBytes: 16 * 1024 * 1024 * 1024,
  videoMinSeconds: 0.5,
  videoMaxLong: 1280, // longest side (docs: 32x32 to 1280x1024)
  videoMaxShort: 1024,
  videoMinSide: 32,
  videoMaxFps: 60,
  maxAspect: 3 // between 1:3 and 3:1
} as const

export const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp']
export const GIF_EXTS = ['.gif']
export const VIDEO_EXTS = ['.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi']
// What X takes as is; other video files need converting first.
export const X_VIDEO_MIMES = ['video/mp4', 'video/quicktime']

export function mediaKindFor(fileName: string): XMediaKind | null {
  const ext = fileName.slice(fileName.lastIndexOf('.')).toLowerCase()
  if (GIF_EXTS.includes(ext)) return 'gif'
  if (IMAGE_EXTS.includes(ext) || ['.bmp', '.tif', '.tiff'].includes(ext)) return 'image'
  if (VIDEO_EXTS.includes(ext)) return 'video'
  return null
}

export function mimeFor(fileName: string): string {
  const ext = fileName.slice(fileName.lastIndexOf('.')).toLowerCase()
  const map: Record<string, string> = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.bmp': 'image/bmp',
    '.tif': 'image/tiff',
    '.tiff': 'image/tiff',
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.mov': 'video/quicktime',
    '.webm': 'video/webm',
    '.mkv': 'video/x-matroska',
    '.avi': 'video/x-msvideo'
  }
  return map[ext] ?? 'application/octet-stream'
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

export function formatSeconds(s: number): string {
  if (s < 60) return `${s.toFixed(1)} s`
  const m = Math.floor(s / 60)
  return `${m}:${String(Math.round(s % 60)).padStart(2, '0')}`
}

// Problems with one file. `longVideo`: the account may post longer videos.
export function checkMedia(m: XMediaInfo, longVideo = false): XIssue[] {
  const L = X_LIMITS
  const issues: XIssue[] = []
  const err = (code: string, message: string, fix?: XFixOp) => issues.push({ level: 'error', code, message, fix })
  const warn = (code: string, message: string, fix?: XFixOp) => issues.push({ level: 'warning', code, message, fix })

  if (m.kind === 'image') {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(m.mime)) err('image-format', 'X takes JPG, PNG or WEBP images.', 'compressImage')
    if (m.size > L.imageBytes) err('image-size', `${formatBytes(m.size)} is over X's 5 MB image limit.`, 'compressImage')
    return issues
  }

  if (m.kind === 'gif') {
    if (m.size > L.gifBytes) err('gif-size', `${formatBytes(m.size)} is over X's 15 MB GIF limit. Convert it to MP4 (smaller, same look).`, 'gifToMp4')
    if ((m.width ?? 0) > L.gifMaxWidth || (m.height ?? 0) > L.gifMaxHeight)
      err('gif-resolution', `${m.width}x${m.height} is over X's 1280x1080 GIF limit.`, 'gifToMp4')
    if ((m.frames ?? 0) > L.gifMaxFrames) err('gif-frames', `${m.frames} frames is over X's 350-frame GIF limit.`, 'gifToMp4')
    return issues
  }

  // Video
  if (!X_VIDEO_MIMES.includes(m.mime)) err('video-container', 'X takes MP4 or MOV video. Convert it to MP4 (H.264/AAC).', 'transcode')
  if (m.probedWith === 'none') {
    warn('video-unknown', "Couldn't read this video's codec, length or size. Install ffmpeg (with ffprobe) so Evani.App can check and fix it.")
  }
  if (m.videoCodec && m.videoCodec !== 'h264') err('video-codec', `The video is ${m.videoCodec.toUpperCase()}; X needs H.264.`, 'transcode')
  if (m.audioCodec && m.audioCodec !== 'aac') err('audio-codec', `The audio is ${m.audioCodec.toUpperCase()}; X needs AAC.`, 'transcode')
  if (m.audioCodec === 'aac' && m.audioProfile && !/LC/i.test(m.audioProfile))
    warn('audio-profile', `The audio is AAC ${m.audioProfile}; X asks for AAC-LC.`, 'transcode')
  if (m.pixFmt && m.pixFmt !== 'yuv420p') warn('pix-fmt', `Pixel format ${m.pixFmt}; X expects yuv420p (4:2:0).`, 'transcode')
  if (m.fps && m.fps > L.videoMaxFps + 0.5) err('fps', `${Math.round(m.fps)} fps is over X's 60 fps limit.`, 'transcode')

  if (m.width && m.height) {
    const long = Math.max(m.width, m.height)
    const short = Math.min(m.width, m.height)
    if (short < L.videoMinSide) err('resolution-small', `${m.width}x${m.height} is under X's 32x32 minimum.`)
    if (long / short > L.maxAspect) err('aspect', `Aspect ratio ${m.width}:${m.height} is outside X's 1:3 to 3:1.`)
    if (long > L.videoMaxLong || short > L.videoMaxShort)
      warn('resolution', `${m.width}x${m.height} is over X's documented 1280x1024. X usually accepts it but may scale it down or reject it.`, 'scale')
  }

  const maxSeconds = longVideo ? L.videoLongMaxSeconds : L.videoMaxSeconds
  const maxBytes = longVideo ? L.videoLongMaxBytes : L.videoMaxBytes
  if (m.duration !== undefined) {
    if (m.duration < L.videoMinSeconds) err('too-short', 'X needs videos of at least 0.5 s.')
    else if (m.duration > maxSeconds) err('too-long', `${formatSeconds(m.duration)} is over X's ${formatSeconds(maxSeconds)} limit.`, 'trim')
    else if (m.duration > L.videoClassicSeconds && !longVideo)
      warn('long', `${formatSeconds(m.duration)} is over 140 s, the classic limit for standard accounts. X may reject it; trim to be safe.`, 'trim')
  }
  if (m.size > maxBytes) err('video-size', `${formatBytes(m.size)} is over X's ${formatBytes(maxBytes)} limit.`, 'compress')
  else if (m.size > L.videoClassicBytes && !longVideo)
    warn('video-big', `${formatBytes(m.size)} is over 512 MB, the classic limit for standard accounts. Compress to be safe.`, 'compress')
  return issues
}

// Problems with the set: up to 4 images, or one video, or one GIF.
export function checkMediaSet(media: XMediaInfo[]): XIssue[] {
  const videos = media.filter((m) => m.kind === 'video').length
  const gifs = media.filter((m) => m.kind === 'gif').length
  const images = media.filter((m) => m.kind === 'image').length
  const issues: XIssue[] = []
  if (videos + gifs > 1 || ((videos || gifs) && images))
    issues.push({ level: 'error', code: 'mix', message: 'A post can have up to 4 images, or one video, or one GIF.' })
  if (images > X_LIMITS.maxImages) issues.push({ level: 'error', code: 'too-many', message: 'A post can have at most 4 images.' })
  return issues
}

// ---- Counting characters like X does ----
// X's weighted count (twitter-text v3): most Latin and common punctuation
// count 1, other characters (CJK, emoji...) count 2, every URL counts 23.
// The limit is 280 for standard accounts.

export const X_MAX_CHARS = 280
export const X_LONG_MAX_CHARS = 25000 // X Premium (and Basic) subscribers can post longer text
export const X_URL_LENGTH = 23

export function maxPostChars(account?: Pick<XAccount, 'subscription'> | null): number {
  return /basic|premium/i.test(account?.subscription ?? '') ? X_LONG_MAX_CHARS : X_MAX_CHARS
}

const TLDS =
  'com|net|org|io|gg|dev|co|tv|ly|me|app|ai|uk|us|xyz|game|games|info|biz|edu|gov|de|fr|jp|ca|au|nl|es|it|se|no|fi|dk|pl|ru|br|in|eu|so|sh|to|fm|gl|cc|link|site|online|store|page|live|art|studio'
const URL_RE = new RegExp(
  `(?:https?:\\/\\/[^\\s]+)|(?:\\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+(?:${TLDS})\\b(?:\\/[^\\s]*)?)`,
  'gi'
)

// The URLs X would shorten to t.co links.
export function findUrls(text: string): string[] {
  return (text.match(URL_RE) ?? []).map((u) => u.replace(/[.,!?;:)\]'"]+$/, ''))
}

function charWeight(codePoint: number): number {
  if (codePoint <= 4351) return 1
  if (codePoint >= 8192 && codePoint <= 8205) return 1
  if (codePoint >= 8208 && codePoint <= 8223) return 1
  if (codePoint >= 8242 && codePoint <= 8247) return 1
  return 2
}

const EMOJI_RE = /\p{Extended_Pictographic}/u

export function countPostChars(text: string): number {
  let rest = text.normalize('NFC')
  let count = 0
  for (const url of findUrls(rest)) {
    const i = rest.indexOf(url)
    if (i < 0) continue
    count += X_URL_LENGTH
    rest = rest.slice(0, i) + rest.slice(i + url.length)
  }
  // An emoji (even a ZWJ sequence or with a skin tone) counts 2.
  const Segmenter = (Intl as any).Segmenter
  const graphemes: string[] = Segmenter ? [...new Segmenter('en', { granularity: 'grapheme' }).segment(rest)].map((s: any) => s.segment) : [...rest]
  for (const g of graphemes) {
    if (EMOJI_RE.test(g)) count += 2
    else for (const ch of g) count += charWeight(ch.codePointAt(0)!)
  }
  return count
}

// ---- Hashtag ideas ----

export type XEngine = 'unity' | 'unreal' | 'godot' | 'threejs' | 'phaser' | 'pixi' | 'babylon' | 'bevy' | 'blender' | 'gamemaker' | 'love2d' | 'pico8'

const ENGINE_TAGS: Record<XEngine, string[]> = {
  unity: ['#madewithunity', '#unity3d'],
  unreal: ['#UnrealEngine', '#UE5'],
  godot: ['#GodotEngine', '#madewithgodot'],
  threejs: ['#threejs', '#webgl'],
  phaser: ['#phaserjs', '#html5games'],
  pixi: ['#pixijs', '#html5games'],
  babylon: ['#babylonjs', '#webgl'],
  bevy: ['#bevyengine', '#rustlang'],
  blender: ['#b3d', '#blender'],
  gamemaker: ['#gamemaker'],
  love2d: ['#love2d'],
  pico8: ['#pico8']
}

const KEYWORD_TAGS: [RegExp, string][] = [
  [/pixel ?art|pixels?\b/i, '#pixelart'],
  [/shader|vfx|particles?/i, '#shaders'],
  [/procedural|procgen/i, '#procgen'],
  [/devlog|progress|update/i, '#devlog'],
  [/\bwip\b|work in progress/i, '#WIP'],
  [/wishlist|steam/i, '#wishlist'],
  [/low ?poly/i, '#lowpoly'],
  [/animation|animated|rigging/i, '#gameanimation'],
  [/\b3d\b|model(l)?ing/i, '#3dart'],
  [/level design|level editor/i, '#leveldesign'],
  [/roguelike|roguelite/i, '#roguelike'],
  [/puzzle/i, '#puzzlegame'],
  [/platformer/i, '#platformer'],
  [/\bai\b|claude|llm/i, '#AIgamedev'],
  [/web ?game|browser/i, '#webgamedev'],
  [/game ?jam/i, '#gamejam']
]

// Up to `max` hashtags that fit the text, the project's engine, the media and the day.
export function suggestHashtags(input: { text: string; engines?: XEngine[]; kinds?: XMediaKind[]; day?: number; max?: number }): string[] {
  const { text, engines = [], kinds = [], day = new Date().getDay(), max = 8 } = input
  const tags: string[] = []
  const add = (t: string) => {
    if (!tags.some((x) => x.toLowerCase() === t.toLowerCase())) tags.push(t)
  }
  // Weekly community tags game devs use.
  if (day === 6 && kinds.length) add('#ScreenshotSaturday')
  if (day === 3) add('#WIPWednesday')
  if (day === 5) add('#FollowFriday')
  add('#gamedev')
  add('#indiedev')
  for (const e of engines) for (const t of ENGINE_TAGS[e] ?? []) add(t)
  for (const [re, tag] of KEYWORD_TAGS) if (re.test(text)) add(tag)
  add('#indiegame')
  if (kinds.includes('video') || kinds.includes('gif')) add('#gameplay')
  add('#gaming')
  const used = new Set((text.match(/#[\p{L}\p{N}_]+/gu) ?? []).map((t) => t.toLowerCase()))
  return tags.filter((t) => !used.has(t.toLowerCase())).slice(0, max)
}

// ---- Composing and posting ----

export interface XComposePost {
  text: string
}

export interface XPostInput {
  text: string
  media: string[] // full paths, in order (checked again before upload)
  replies: XComposePost[] // optional thread replies, text only
  draftId?: string // posted from a draft: remove it afterwards
  projectId?: string // the project it was shared from (its history)
}

export type XProgressPhase = 'convert' | 'upload' | 'processing' | 'post' | 'done' | 'error'

export interface XProgress {
  job: string // 'post' or the path being converted
  phase: XProgressPhase
  label: string
  fraction?: number // 0..1 when known
}

export interface XPostResult {
  id: string
  url: string
  replyIds: string[]
  // A reply failed after the main post went up: what was posted is above.
  partialError?: string
}

export interface XPostRecord {
  id: string
  url: string
  text: string
  handle: string
  postedAt: number
  media: { name: string; kind: XMediaKind }[]
  replies: { id: string; url: string; text: string }[]
  fromDraft?: boolean
  projectId?: string // the project it was shared from (unset: before history was per project)
}

// A post Claude drafted with the x-share MCP tools. It waits in the Share
// panel; nothing is posted until you click Post and confirm.
export interface XDraft {
  id: string
  text: string
  media: string[]
  replies: string[]
  note?: string // Claude's note for you, e.g. why this clip
  project?: string // the folder it was drafted in
  projectId?: string // the project it was drafted in (unset: before drafts were per project)
  createdAt: number
}

// An X API error, as the UI shows it.
//   auth       401: reconnect
//   forbidden  403: app permissions or API tier
//   rate       429: wait until resetAt
//   payment    402: out of API credits / plan
export type XErrorKind = 'auth' | 'forbidden' | 'rate' | 'payment' | 'invalid' | 'server' | 'network' | 'processing'

// Evani.Live Stream: a small, AI-run, low-delay live studio inside Evani.App that streams to
// YouTube Live (LiveStreamPanel.tsx, src/main/liveStream.ts). What the window and the main side
// share: the view, the settings and their limits, and the plain words for each state.
// Pure: no Electron, no React (tests/liveStream.test.mjs).

import type { DevChatLine } from './evaniDev'
import { DEFAULT_CAM_SETTINGS, cleanCamSettings, cleanHotkeys, isCameraSourceId, type CamSettings, type CameraView, type HotkeyMap } from './phoneCam'
import { DEFAULT_LIVE_GPU, cleanLiveGpu, type LiveGpuSettings, type LiveGpuView } from './liveGpu'
import type { LiveHealthView, LiveLostView } from './liveGoLive'
import type { BannerPart, PartLocks } from './liveParts'
import type { NumberTag, NumberTone, OwnNumbers, SlotChoices } from './liveNumbers'
import { isLinkSourceId, type LinkView } from './liveLink'
import { DEFAULT_MIXER, cleanMixer, type LiveMixer } from './liveMixer'
import { cleanHiddenCameras, type HiddenCamera } from './liveHiddenCameras'
import { KBPS_MAX, KBPS_MIN, fitPreset, isLiveHeight, type HealthIssue, type LivePreset, type LiveQualityView } from './liveQuality'
import { cleanKbpsChoice, effectiveKbps } from './liveBitrate'

export { KBPS_MAX, KBPS_MIN }

export const LIVE_UPDATE = 'live:update'

// ---- What to share ----

export type LiveSourceKind = 'screen' | 'window' | 'game' | 'test' | 'camera'

export interface LiveSource {
  id: string // "screen:<monitor handle>", "window:<window handle>", "test:bars" (headless checks), a camera (src/shared/phoneCam.ts) or "link:<device>.<name>" (src/shared/liveLink.ts)
  kind: LiveSourceKind
  title: string
  app?: string // the program, for a window ("chrome.exe")
  width: number
  height: number
  primary?: boolean // the main screen
  thumb?: string // a small JPEG picture of it (data: URL), refreshed while the picker is open
}

const SOURCE_ID = /^(screen|window):\d{1,20}$|^test:bars$/
export const isSourceId = (id: unknown): id is string => typeof id === 'string' && (SOURCE_ID.test(id) || isCameraSourceId(id) || isLinkSourceId(id))

// ---- Settings ----

export type LiveLatency = 'ultraLow' | 'low' | 'normal'
export const LIVE_LATENCIES: readonly LiveLatency[] = ['ultraLow', 'low', 'normal']
export const LATENCY_LABEL: Record<LiveLatency, string> = {
  ultraLow: 'Lowest delay (about 3–5 s, up to 1080p, no captions)',
  low: 'Low delay (about 8–10 s)',
  normal: 'Normal delay (about 15–30 s, best quality for viewers)'
}

export type LivePrivacy = 'private' | 'unlisted' | 'public'
export const LIVE_PRIVACIES: readonly LivePrivacy[] = ['private', 'unlisted', 'public']
export const PRIVACY_LABEL: Record<LivePrivacy, string> = {
  private: 'Private (only you)',
  unlisted: 'Unlisted (anyone with the link)',
  public: 'Public (everyone)'
}
// The "Who can watch" picker's words: a short name, and one plain sentence on what it means.
export const PRIVACY_NAME: Record<LivePrivacy, string> = { public: 'Public', unlisted: 'Unlisted', private: 'Private' }
export const PRIVACY_HELP: Record<LivePrivacy, string> = {
  public: 'Anyone can find and watch it on YouTube, and your subscribers may be told.',
  unlisted: 'Only people you send the link to can watch; it isn’t on your channel or in search.',
  private: 'Only you can watch it, signed in to your channel.'
}
// The picker's order: the safe ones first. A first stream is Unlisted; Public only when picked.
export const PRIVACY_ORDER: readonly LivePrivacy[] = ['unlisted', 'public', 'private']

export interface LiveSettings {
  latency: LiveLatency
  // The stream's size: one of YouTube's 16:9 presets (src/shared/liveQuality.ts), the screen scaled to
  // it. height and fps together are the preset ("1080p30"); the bitrate follows the preset on its own.
  height: LivePreset['height']
  fps: 30 | 60
  // The video bitrate the encoder is given: this stream's override, else the computer's ruler choice,
  // else YouTube's recommended for the size, always kept on the ruler (src/shared/liveBitrate.ts).
  kbps: number
  bitrateKbps?: number | null // Computer Setup's bitrate ruler (one for every project); absent: recommended
  kbpsOverride?: number | null // Edit details' "this stream only" bitrate; absent: none
  presetPicked?: boolean // the owner chose a size (else a PC with no video card encoder starts at 720p30)
  dvr: boolean // viewers can rewind (YouTube DVR): set when the broadcast is made, so it changes with the next stream
  desktopAudio: boolean // what the computer plays
  mic: boolean
  micId: string | null // null: the default microphone; "phone:<serial>": a phone's, over USB
  privacy: LivePrivacy
  clock: boolean // a small clock burned into the corner (the delay check turns it on for a moment)
  showTagline: boolean // the tagline as a line across the bottom of the stream
  cam: CamSettings // a camera source's own settings (frame rate, quality, turn, zoom, exposure…)
  hotkeys: HotkeyMap // switch camera or microphone, mute, test video: action -> key
  // A device's name, kept when its shortcut is set (action -> name), so an unplugged camera or
  // microphone still shows its name with its shortcut (src/shared/liveDevices.ts).
  deviceNames?: Record<string, string>
  // Cameras the owner never uses ("Hide" in the Cameras list), kept by the device and the camera's label,
  // never by a source id, so they stay hidden after an unplug, a reconnect or a restart (src/shared/
  // liveHiddenCameras.ts). Absent or empty: nothing hidden (settings saved before this loaded as that).
  hiddenCameras?: HiddenCamera[]
  // Windows, a screen wider than 16:9: its right-hand strip kept for the streamer's panels while live
  // (src/main/liveStripCore.ts). On, going live never changes the screen size; off, screenSize applies.
  strip: LiveStripSettings
  screenSize: LiveScreenSize // Windows: the shared screen's size while live (src/main/liveDisplayCore.ts)
  gpu: LiveGpuSettings // which card draws and which encodes, for the stream only (src/shared/liveGpu.ts)
  // Receive from Evani.Link: ask the other PC for a sharper picture, up to 1440p, instead of full HD at
  // 60 pictures a second (the default, the smoothest for a game; src/shared/liveLink.ts). Absent: off.
  linkSharp?: boolean
  // Sound mixer, ducking, soundtrack and zoom (src/shared/liveMixer.ts): the stream's own, never Windows'.
  mixer: LiveMixer
  // ---- The Evani Live redesign (three tabs: Live Studio, Project Setup, Computer Setup) ----
  madeForKids?: boolean // Project Setup › Audience: YouTube's "made for kids" (absent: not made for kids)
  record?: boolean // Project Setup › Playback: keep a replay on YouTube (absent: on)
  startScene?: string | null // the scene a stream opens with (a scene id; absent: the one on show)
  introThen?: string | null // the scene shown when the intro video ends (absent: the starting scene)
  linkProcess?: boolean // Computer Setup: let the linked computer do the processing (absent: off)
  cameraId?: string | null // Computer Setup: the camera every project starts with (absent: none picked)
}

// The settings that belong to this computer, not to a project (Computer Setup: "Used by every project on
// this computer"). Kept once for the whole computer (src/main/liveStream.ts computer.json) and laid over
// every project's settings when it opens; a change made in one project reaches every project.
export const COMPUTER_KEYS = ['desktopAudio', 'micId', 'cameraId', 'cam', 'hotkeys', 'deviceNames', 'hiddenCameras', 'strip', 'screenSize', 'gpu', 'bitrateKbps', 'linkProcess'] as const
export type ComputerKey = (typeof COMPUTER_KEYS)[number]
export type LiveComputerSettings = Partial<Pick<LiveSettings, ComputerKey>>

// The computer's part of a project's settings.
export function computerPartOf(s: LiveSettings): LiveComputerSettings {
  const out: Record<string, unknown> = {}
  for (const k of COMPUTER_KEYS) if (s[k] !== undefined) out[k] = structuredClone(s[k])
  return out as LiveComputerSettings
}

// A project's settings with the computer's laid over them (cleaned, so a bad file can't harm).
export function withComputer(s: LiveSettings, c: LiveComputerSettings | null): LiveSettings {
  if (!c) return s
  const next = cleanLiveSettings(c, s)
  // the computer's optional keys it doesn't have (absent means "none") follow the computer too
  for (const k of ['deviceNames', 'hiddenCameras', 'bitrateKbps', 'linkProcess', 'cameraId'] as const) if (c[k] === undefined || c[k] === null) delete next[k]
  return cleanLiveSettings({}, next)
}

// A patch touches the computer's settings.
export const touchesComputer = (patch: Record<string, unknown>): boolean => COMPUTER_KEYS.some((k) => k in patch)

// The reserved strip (src/main/liveStripCore.ts): on unless switched off; name: who counts as the
// owner in the chat ("Snoaper" matches "@Snoaper"), empty: the YouTube channel's own name.
export interface LiveStripSettings {
  on: boolean
  name: string
  // The cameras left out of the side panels' deck (their ids; the Cameras list's "Side panel" ticks,
  // owner 2026-11-19). The camera in use always shows. Absent or empty: every camera shows.
  hidden?: string[]
}

export const DEFAULT_STRIP: LiveStripSettings = { on: true, name: '' }
export const STRIP_HIDDEN_MAX = 64

export function cleanStrip(raw: unknown, base: LiveStripSettings = DEFAULT_STRIP): LiveStripSettings {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const out = { ...base }
  if (typeof r.on === 'boolean') out.on = r.on
  // eslint-disable-next-line no-control-regex
  if (typeof r.name === 'string') out.name = r.name.replace(/[\u0000-\u001f]/g, '').trim().replace(/^@+/, '').slice(0, 60)
  if (Array.isArray(r.hidden)) out.hidden = [...new Set(r.hidden.filter((id): id is string => isCameraSourceId(id)))].slice(0, STRIP_HIDDEN_MAX)
  if (!out.hidden?.length) delete out.hidden
  return out
}

// Whether a camera shows in the side panels' deck: ticked (not hidden), or the one in use.
export const stripShowsCamera = (strip: Pick<LiveStripSettings, 'hidden'> | undefined, id: string, inUse: boolean): boolean => inUse || !(strip?.hidden ?? []).includes(id)

// The Live tab's "Dynamic screen streaming" (Windows only; stored as `strip`, its old name "Panels
// beside the stream"; which part is streamed: src/shared/liveScreenCrop.ts).
export interface LiveStripView {
  possible: boolean // the shared screen is wider than 16:9 (room for a strip)
  screen: { width: number; height: number } | null // that screen's size
  region: { width: number; height: number } | null // the part the stream shows
  stripWidth: number
  held: boolean // kept right now (while live)
  panels: boolean // the panels are showing
  fullscreen: boolean // a full-screen app is running (it covers the strip)
  words: string // what is happening, plain
  problem: string | null
  leftover: boolean // a strip a crash left may still be there: "Restore my screen"
  channel: string | null // the name mentions match when none is set
  ready: boolean // the strip program is in this copy of Evani.App
  // While live (src/main/liveStream.ts checkStrip): what of the dynamic display went (plain words; null:
  // all there), whether it is being put back now, and whether the tab offers Reset dynamic display.
  missing?: string | null
  healing?: boolean
  resettable?: boolean
}

// While live, the shared screen (or the screen the shared window is on) can be set to another size
// (Windows only, off unless picked). The previous size always comes back when the stream ends.
export interface LiveScreenSize {
  on: boolean
  width: number
  height: number
}

export const DEFAULT_SCREEN_SIZE: LiveScreenSize = { on: false, width: 2560, height: 1440 }

export function cleanScreenSize(raw: unknown, base: LiveScreenSize = DEFAULT_SCREEN_SIZE): LiveScreenSize {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const out = { ...base }
  if (typeof r.on === 'boolean') out.on = r.on
  const dim = (v: unknown, min: number, max: number) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max
  if (dim(r.width, 640, 15360) && dim(r.height, 480, 8640)) {
    out.width = r.width as number
    out.height = r.height as number
  }
  return out
}

// The Live Stream tab's "Screen size while live" (only on Windows, where it can be changed).
export interface LiveScreenSizeView {
  monitor: string // the screen it changes ("Screen 1 (main)")
  viaWindow: boolean // a window is shared: the screen it is on
  current: { width: number; height: number; hz: number } | null
  sizes: { width: number; height: number }[] // what that screen offers, largest first
  changed: boolean // switched right now (while live)
}

export const DEFAULT_LIVE_SETTINGS: LiveSettings = {
  latency: 'ultraLow',
  height: 1080,
  fps: 30,
  kbps: 10000,
  dvr: true,
  desktopAudio: true,
  mic: true,
  micId: null,
  privacy: 'unlisted',
  clock: false,
  showTagline: true,
  cam: DEFAULT_CAM_SETTINGS,
  hotkeys: {},
  strip: DEFAULT_STRIP,
  screenSize: DEFAULT_SCREEN_SIZE,
  gpu: DEFAULT_LIVE_GPU,
  mixer: DEFAULT_MIXER
}


// Settings from anywhere (a saved file, the window, the AI), cleaned: anything unknown keeps the
// value it had (or the default).
export function cleanLiveSettings(raw: unknown, base: LiveSettings = DEFAULT_LIVE_SETTINGS): LiveSettings {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const out: LiveSettings = { ...base }
  if (LIVE_LATENCIES.includes(r.latency as LiveLatency)) out.latency = r.latency as LiveLatency
  if (isLiveHeight(r.height)) out.height = r.height
  if (r.fps === 30 || r.fps === 60) out.fps = r.fps
  if (typeof r.dvr === 'boolean') out.dvr = r.dvr
  // The size is one of YouTube's presets that the delay can carry (the lowest delay goes up to 1080p).
  // The bitrate is YouTube's recommended for it unless the ruler (Computer Setup) or this stream's
  // override (Edit details) says otherwise, always kept on the ruler (src/shared/liveBitrate.ts).
  const fit = fitPreset(out.height, out.fps, { latency: out.latency, hardware: true })
  out.height = fit.height
  out.fps = fit.fps
  if ('bitrateKbps' in r) {
    const k = cleanKbpsChoice(r.bitrateKbps)
    if (k === null) delete out.bitrateKbps
    else out.bitrateKbps = k
  } else if (out.bitrateKbps != null && cleanKbpsChoice(out.bitrateKbps) === null) delete out.bitrateKbps
  if ('kbpsOverride' in r) {
    const k = cleanKbpsChoice(r.kbpsOverride)
    if (k === null) delete out.kbpsOverride
    else out.kbpsOverride = k
  } else if (out.kbpsOverride != null && cleanKbpsChoice(out.kbpsOverride) === null) delete out.kbpsOverride
  if (out.bitrateKbps === null) delete out.bitrateKbps
  if (out.kbpsOverride === null) delete out.kbpsOverride
  out.kbps = effectiveKbps({ height: fit.height, fps: fit.fps, bitrateKbps: out.bitrateKbps, kbpsOverride: out.kbpsOverride })
  if (typeof r.madeForKids === 'boolean') out.madeForKids = r.madeForKids
  if (!out.madeForKids) delete out.madeForKids
  if (typeof r.record === 'boolean') out.record = r.record
  if (out.record !== false) delete out.record
  if ('cameraId' in r) {
    if (isCameraSourceId(r.cameraId)) out.cameraId = r.cameraId
    else delete out.cameraId
  }
  if (!out.cameraId) delete out.cameraId
  if (typeof r.linkProcess === 'boolean') out.linkProcess = r.linkProcess
  if (!out.linkProcess) delete out.linkProcess
  for (const k of ['startScene', 'introThen'] as const) {
    if (k in r) {
      const v = r[k]
      if (typeof v === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(v)) out[k] = v
      else delete out[k]
    }
    if (out[k] == null) delete out[k]
  }
  if ((out.height !== base.height || out.fps !== base.fps) && (r.height !== undefined || r.fps !== undefined)) out.presetPicked = true
  if (r.presetPicked === true) out.presetPicked = true
  if (!out.presetPicked) delete out.presetPicked
  if (typeof r.desktopAudio === 'boolean') out.desktopAudio = r.desktopAudio
  if (typeof r.mic === 'boolean') out.mic = r.mic
  if (r.micId === null || (typeof r.micId === 'string' && r.micId.length <= 400)) out.micId = (r.micId as string | null) || null
  if (LIVE_PRIVACIES.includes(r.privacy as LivePrivacy)) out.privacy = r.privacy as LivePrivacy
  if (typeof r.clock === 'boolean') out.clock = r.clock
  if (typeof r.showTagline === 'boolean') out.showTagline = r.showTagline
  if (r.cam !== undefined) out.cam = cleanCamSettings(r.cam, base.cam ?? DEFAULT_CAM_SETTINGS)
  else out.cam = base.cam ?? DEFAULT_CAM_SETTINGS
  if (r.hotkeys !== undefined) out.hotkeys = cleanHotkeys(r.hotkeys)
  else out.hotkeys = base.hotkeys ?? {}
  if (r.deviceNames !== undefined) out.deviceNames = cleanDeviceNames(r.deviceNames)
  else if (base.deviceNames) out.deviceNames = base.deviceNames
  const hiddenCams = r.hiddenCameras !== undefined ? cleanHiddenCameras(r.hiddenCameras) : cleanHiddenCameras(base.hiddenCameras)
  if (hiddenCams.length) out.hiddenCameras = hiddenCams
  else delete out.hiddenCameras
  out.strip = cleanStrip(r.strip, base.strip ?? DEFAULT_STRIP)
  out.screenSize = cleanScreenSize(r.screenSize, base.screenSize ?? DEFAULT_SCREEN_SIZE)
  out.gpu = cleanLiveGpu(r.gpu, base.gpu ?? DEFAULT_LIVE_GPU)
  out.mixer = cleanMixer(r.mixer, base.mixer ?? DEFAULT_MIXER)
  // (kept only when on, so settings saved before it existed stay as they are)
  const sharp = typeof r.linkSharp === 'boolean' ? r.linkSharp : base.linkSharp === true
  if (sharp) out.linkSharp = true
  else delete out.linkSharp
  return out
}

export function cleanDeviceNames(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [action, name] of Object.entries(raw as Record<string, unknown>).slice(0, 60))
    if (/^(?:cam|mic):.{1,460}$/.test(action) && typeof name === 'string' && name.trim()) out[action] = name.replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 200)
  return out
}

// ---- Title, description, tagline, thumbnail ----

export interface LiveMeta {
  title: string
  description: string
  tagline: string // a short line shown across the bottom of the stream (and on a made thumbnail)
  thumbnail: string | null // a picture file on this computer (JPEG or PNG, up to 2 MB)
}

export const DEFAULT_LIVE_META: LiveMeta = { title: '', description: '', tagline: '', thumbnail: null }

// YouTube's own limits: a title up to 100 characters, a description up to 5000 bytes, neither
// with < or >. A tagline is ours: one line, up to 80 characters.
export const TITLE_MAX = 100
export const DESCRIPTION_MAX_BYTES = 5000
export const TAGLINE_MAX = 80
export const THUMBNAIL_MAX_BYTES = 2 * 1024 * 1024

const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
const noAngles = (s: string) => s.replace(/[<>]/g, '')

export function cleanTitle(raw: unknown): string {
  return [...noAngles(oneLine(String(raw ?? '')))].slice(0, TITLE_MAX).join('')
}

export function cleanTagline(raw: unknown): string {
  return [...oneLine(String(raw ?? ''))].slice(0, TAGLINE_MAX).join('')
}

export function cleanDescription(raw: unknown): string {
  const s = noAngles(String(raw ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')).trim()
  // Cut on a character boundary so the UTF-8 form fits.
  const enc = new TextEncoder()
  let bytes = 0
  let out = ''
  for (const ch of s) {
    bytes += enc.encode(ch).length
    if (bytes > DESCRIPTION_MAX_BYTES) break
    out += ch
  }
  return out.trimEnd()
}

// ---- The stream's state ----

export type LivePhase = 'idle' | 'starting' | 'live' | 'stopping' | 'error'

export interface LiveStats {
  encoder: string | null // the encoder in use ("NVIDIA", "AMD", "Intel", "Windows", "Software")
  fps: number
  kbps: number
  dropped: number
  uptimeS: number
  delayMs: number | null // the last measured delay (burned-in clock read back)
  delayAt: number | null
  delayWhere: 'local' | 'youtube' | null
  health: string | null // YouTube's word for the stream's health ("good", "ok", "bad", "noData")
}

export const EMPTY_STATS: LiveStats = { encoder: null, fps: 0, kbps: 0, dropped: 0, uptimeS: 0, delayMs: null, delayAt: null, delayWhere: null, health: null }

// A plain yes-or-no question in the tab. Going live and changing the title or thumbnail of a live
// broadcast always wait for one; so do the AI's public steps while live (switching what is shared,
// a new tagline on the stream, a chat post as the channel). Only the owner's click answers it.
// endStream: the phone deck's or a script's End stream, shown on the PC as the same End stream confirm.
export type LiveConfirmKind = 'goLive' | 'details' | 'thumbnail' | 'source' | 'tagline' | 'chat' | 'privacy' | 'endStream'

export interface LiveConfirm {
  id: string
  kind: LiveConfirmKind
  question: string
  detail: string[] // the lines under it (what will happen)
  image?: string // a picture to look at (the thumbnail), data: URL
  yes: string
  no: string
}

export interface LiveChatMessage {
  id: string
  author: string
  text: string
  at: number
  mine?: boolean // sent from this tab
  authorId?: string // the writer's YouTube channel (what a time-out or ban names)
  role?: 'owner' | 'mod' | 'member' | 'viewer'
}

export type LiveToolState = 'missing' | 'downloading' | 'checking' | 'ready' | 'error'

export interface LiveToolView {
  state: LiveToolState
  note: string // plain words
  progress?: number // 0..1 while downloading
}

export interface LiveYouTubeView {
  hasClient: boolean // the owner's Google sign-in key is saved
  signedIn: boolean
  // Google refused the saved sign-in (ran out or withdrawn): the tab offers Sign in again.
  expired?: boolean
  channel: string | null
  busy: boolean
  note: string
  // Quick connect (the owner's Google API key, src/main/youtubeApiKeyCore.ts): only a masked hint
  // ("AIza…•••• 4f2c") ever reaches the window, never the key.
  apiKey: string | null
  keyBusy: boolean // a key check is under way
  keyStatus: string // what the key does, in plain words ('' when none)
}

export interface LiveAiView {
  lines: DevChatLine[]
  busy: boolean
  doing: string
  note?: string // why the AI can't be used here (another provider), if so
}

export interface LiveMic {
  id: string
  name: string
}

export interface LiveView {
  projectId: string
  tool: LiveToolView
  youtube: LiveYouTubeView
  sources: LiveSource[]
  sourceId: string | null
  mics: LiveMic[]
  settings: LiveSettings
  meta: LiveMeta
  thumbPreview: string | null // the thumbnail, small (data: URL)
  phase: LivePhase
  phaseNote: string
  stats: LiveStats
  confirm: LiveConfirm | null
  chat: LiveChatMessage[]
  // Evani Live redesign, step 2: polls, branding, the planner, scripts and this stream's extras (src/shared/liveShow.ts)
  show?: import('./liveShow').LiveShowView
  watchUrl: string | null
  studioUrl: string | null
  ai: LiveAiView
  notes: string[] // the last few things that happened, newest last
  protect?: LiveProtectView // "Stream protected": only while a broadcast is live
  camera?: CameraView // the Camera panel: phones over USB, this PC's webcams, the test video
  // The camera and microphone shortcuts: on while this project is live (they then work from any
  // app), and the ones another app holds, in plain words (src/shared/liveDevices.ts).
  deviceKeys?: { on: boolean; problems: string[] }
  scene?: LiveSceneView // the Layout panel: where the screen, a camera and the banner sit
  strip?: LiveStripView // Windows only: the streamer's panels in a strip beside the stream (src/main/liveStripCore.ts)
  screenSize?: LiveScreenSizeView // Windows only: the shared screen's size while live
  // Another project is streaming (or recording a test video): this tab is switched off, opens no
  // camera, preview or feed, and only shows "Live in <name>" with a button to go there.
  lockedBy?: LiveLockView | null
  link?: LinkView // receive from Evani.Link (src/shared/liveLink.ts)
  // The owner's default setup (the tab's top right: Save as default, Reset to defaults). same: the page
  // is as the default has it now.
  defaults?: { saved: boolean; at: number | null; same: boolean }
  // The stream's camera layer got no new picture for about 2 seconds (src/main/camFeedCore.ts).
  cameraStale?: boolean
  // A sound that is on but isn't being heard (a microphone that failed, is muted or isn't there),
  // in plain words (src/main/liveSoundCore.ts soundWarnings). Empty when all is well.
  soundWarnings?: string[]
  // While live with a zoom shortcut set: whether the stream is zoomed on the mouse now, and how far
  // (src/main/liveZoomCore.ts). Null: no shortcut watching (not live, or the shortcut is off).
  zoom?: { watching: boolean; on: boolean; level: number } | null
  // While live: the one health word and its sentence (src/shared/liveGoLive.ts healthOf), and what is
  // shown when the shared window or camera went away (the Be right back card, or the last picture).
  health?: LiveHealthView | null
  lost?: LiveLostView | null
  // The stream's size and bitrate (the Dynamic screen streaming row's size picker), the rewind choice,
  // and what YouTube's stream health says is wrong with the settings, in plain words (liveQuality.ts).
  quality?: LiveQualityView
  healthIssues?: HealthIssue[]
  // The Go live step's Details › Graphics cards (src/main/liveGpuCore.ts gpuViewOf).
  gpu?: LiveGpuView
  // How the last stream here ended, when it ended by itself or was stopped (the Offline card).
  ended?: { words: string; error: boolean; uptimeS: number } | null
  // The last stream's whole chat, saved in the project (src/main/liveChatLogCore.ts): the Offline card
  // shows it with "Send to orchestrator". file: its place inside the project folder.
  chatLog?: LiveChatLogView | null
  // The Break scene is on air: viewers see the Be right back card (src/main/liveStream.ts takeBreak).
  onBreak?: boolean
}

export interface LiveChatLogView {
  file: string // e.g. ".evani/live/chat-logs/2026-11-20-1432-my-stream.md"
  title: string
  messages: number
  startedAt: number
  endedAt: number
  recovered: boolean // finished at start, after Evani.App closed mid-stream
}

// "Send to orchestrator": the text attachment for the project's message box, marked as viewer chat.
export type LiveChatLogResult = { ok: true; attachment: { title: string; text: string } } | { ok: false; error: string }

export interface LiveLockView {
  projectId: string
  name: string
  note: string // "Live in Evani.Social"
}

// ---- The screen layout and the banner (src/shared/liveLayout.ts, src/shared/liveBanner.ts) ----

export interface LiveBannerPrefs {
  optIn: { subscribers: boolean; viewers: boolean } // YouTube's numbers are shown only when ticked
  options: Record<string, Record<string, string | number>> // the owner's option values, per template
  locks: Record<string, PartLocks> // who may change each part, per template (src/shared/liveParts.ts)
  slots: Record<string, SlotChoices> // what each number slot shows, per template (src/shared/liveNumbers.ts)
  own: OwnNumbers // the owner's own number and goal
  // Interactive banners (docs/live-interactive-banners.md), per template:
  // the owner's "Let it post in chat" switch, for this code only (`code`: its fingerprint; new code is off again);
  chatPost: Record<string, { on: boolean; code: string }>
  stopped: Record<string, boolean> // the owner stopped its game (the kill switch)
  gameStore: Record<string, Record<string, unknown>> // what its code keeps with evani.store (16 KB at most)
}

export interface LiveBannerTemplateView {
  id: string
  name: string
  description: string
  source: 'builtin' | 'project'
  ok: boolean
  problems: string[]
  canvas: { width: number; height: number; dock?: string }
  versions: number // earlier versions kept by "Make a banner with AI" (Undo brings the newest back)
  // It plays with live chat (reads it; `say`: it may ask to post, once the owner switches that on).
  interactive?: { say: boolean }
  // A data-only banner that talks about chat or a game (yesterday's hangman): "Make a playing copy" fits it.
  chatHint?: boolean
}

// The banner on show plays with live chat: its game, in the Layout panel (docs/live-interactive-banners.md).
export interface LiveBannerGameView {
  templateId: string
  state: 'running' | 'starting' | 'stopped' | 'paused' // paused: waits for the tab to open or the stream to start
  why: string | null // why it stopped (the owner's Stop, or by itself)
  byOwner: boolean // the owner stopped it (Start brings it back)
  howToPlay: string | null
  canSay: boolean // the banner asks to post in chat
  postOn: boolean // the owner's "Let it post in chat" switch, for this code
  live: boolean // a post could go out now (live from this project)
  posted: number // posts this stream
  lastPost: string | null
}

// A banner the AI made, waiting for the owner's Approve, Change or Cancel (src/main/liveBannerAiCore.ts).
export interface LiveBannerDraft {
  draftId: string
  id: string
  name: string
  description: string
  summary: string // the AI's own plain words about what it made
  preview: string // data:image/png;base64,… (see-through where the banner is)
  width: number
  height: number
  warnings: string[] // advice: hard-to-read text, text that won't fit, …
  note: string | null // e.g. "drawn with shapes only: …"
  attempts: number
  changeOf: string | null // the project template this changes (Undo keeps the old version)
  sources: string[] // the live numbers it uses, in plain words
  refused?: string[] // what the locks kept from changing, in plain words ("The logo is locked, so it stays as it was.")
  copyOf?: string // "Make a playing copy": the banner it copies (that one stays as it is)
  // It plays with live chat (it passed its trial with stand-in chat; `say`: it may ask to post, off until switched on).
  interactive?: { say: boolean; howToPlay: string | null }
}

export interface LiveBannerAiWork {
  attempt: number
  of: number
  words: string
}

export interface LiveBannerOptionView {
  name: string
  type: 'color' | 'text' | 'number'
  label: string
  value: string | number
  max?: number
}

export interface LiveBannerDataView {
  key: string // "youtube.subscribers"
  label: string
  words: string // what the banner shows now
  state: 'fresh' | 'stale' | 'unavailable'
  why?: string
  at: number | null
}

export interface LiveSceneView {
  // hotkey: "Ctrl+Alt+1" or null; share: what it shares in words (null: keeps what is shared)
  scenes: { id: string; name: string; hotkey: string | null; share: string | null }[]
  sceneId: string
  // Scene keys that couldn't be taken because another app holds them (plain words, one per key).
  keyProblems: string[]
  keysOn: boolean // the scene keys work from anywhere right now (the tab is open, or this project is live)
  layout: import('./liveLayout').LiveLayout
  canvas: { width: number; height: number } // the stream's picture
  screenAspect: number // the shared picture's shape (the streamed part of it: src/shared/liveScreenCrop.ts)
  // Dynamic screen streaming: the streamed part of the screen as shares of its width and height,
  // from its top-left corner (null or missing: the whole screen), for the still thumbnail below.
  screenCrop?: { w: number; h: number } | null
  cameraAspect: number
  screenThumb: string | null // the shared screen's live thumbnail (data: URL; the whole screen)
  cameras: { id: string; title: string }[] // what the camera spot can show
  templates: LiveBannerTemplateView[]
  bannerPreview: string | null // the banner page's address for the preview (http://127.0.0.1:…)
  bannerName: string | null
  bannerProblems: string[] // why the picked template can't be shown
  options: LiveBannerOptionView[]
  optIn: { subscribers: boolean; viewers: boolean }
  data: LiveBannerDataView[] // the picked template's live values
  bannerAi: LiveBannerAiWork | null // "Make a banner with AI" is designing one right now
  game?: LiveBannerGameView | null // the banner on show plays with live chat
  liveNote: string | null // what can change while live and what waits for the next stream
  // The Banner step's Parts card: the picked template's parts and their locks.
  parts?: BannerPart[]
  palette?: { name: string; hex: string }[] | null // the template's brand colours, if it has them
  // The Live numbers step: the banner's number slots and what each can show.
  numbers?: LiveNumberSlotView[]
  numberSources?: LiveNumberGroupView[]
  own?: OwnNumbers
}

export interface LiveNumberSlotView {
  name: string // the binding's name
  label: string // "First number", "Goal"
  key: string // what it shows now ("youtube.liveViewers")
  shows: string // "Live viewers"
  group: string // "YouTube"
  words: string // what the banner shows now
  tag: NumberTag
  tone: NumberTone
  say: string
  fix?: { label: string; action: 'youtube' | 'tick' }
  format: 'number' | 'compact' | 'text'
  fallback: string
}

export interface LiveNumberGroupView {
  group: string
  items: { key: string; label: string; tag: NumberTag; tone: NumberTone; say: string; fix?: { label: string; action: 'youtube' | 'tick' }; note?: string; disabled?: boolean }[]
}

// While live, Evani.App's own heavy work waits (src/main/liveProtectCore.ts): the marker in the tab.
export interface LiveProtectView {
  on: boolean
  since: number | null
  held: string[] // what is held back, in plain words
}

export type LiveResult = { ok: true } | { ok: false; error: string }
// Check & connect's answer: `enable` when YouTube Data API v3 is off for the key's project (the card
// then offers "Turn it on", which opens that project's API page).
export type LiveKeyResult = { ok: true } | { ok: false; error: string; enable?: boolean }

// ---- Plain words ----

export function phaseWords(phase: LivePhase): string {
  if (phase === 'starting') return 'Getting ready to go live…'
  if (phase === 'live') return 'Live'
  if (phase === 'stopping') return 'Ending the stream…'
  if (phase === 'error') return 'Something went wrong'
  return 'Not live'
}

export function uptimeWords(s: number): string {
  const t = Math.max(0, Math.floor(s))
  const h = Math.floor(t / 3600)
  const m = Math.floor((t % 3600) / 60)
  const sec = t % 60
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`
}

export function delayWords(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return 'not measured yet'
  return `${(ms / 1000).toFixed(1)} s`
}

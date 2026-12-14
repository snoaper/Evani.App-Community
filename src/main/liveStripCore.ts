// Evani.Live's reserved strip while live (docs/live-reserved-strip.md), without Electron: liveStrip.ts
// runs it; tests/liveStrip.test.mjs and scripts/live-strip-check.mjs run it in plain Node.
//
// On a screen wider than 16:9 (a 3440x1440 ultrawide), going live keeps the right-hand strip for the
// streamer instead of changing the screen size:
//
//   - rust-shell/strip (evani-strip.exe) holds the strip as a real Windows appbar, so maximised and
//     snapped windows fill only the 16:9 part on the left, and gives it back when the stream ends,
//     Evani.App quits or is killed (a state file and `recover` at the next start for a hard crash);
//   - the stream captures only that 16:9 part (the capture's crop_right): the strip is never on stream;
//   - the panels sit in the strip in a topmost window kept out of every capture: the chat messages
//     that mention the owner along the top, the stream deck (the scenes, layouts, the cameras ticked
//     for the side panel and the microphone: the same actions as their shortcuts) in the top-right
//     corner, then the tools (Sound: camera and microphone on and off, each sound's volume and dip;
//     Quality; the banner helper) and the live chat with a box to answer it, down the right side
//     (owner 2026-11-19).
//
// Here: the program's lines read and checked, the mentions, the deck, the panels' data and page,
// and the crop. Our own code.

import path from 'node:path'
import type { LiveChatMessage } from '../shared/liveStream'
import { presetById } from '../shared/liveQuality'
import { DUCK_LIMITS, VOLUME_MAX, type LiveMixer } from '../shared/liveMixer'
import { screenCropFor } from '../shared/liveScreenCrop'

export const STRIP_EXE = 'evani-strip.exe'

// The program: an installed copy's helpers folder, else a build of this checkout.
export function findStripBinary(o: { platform: NodeJS.Platform; resourcesBin?: string; repoDir: string; override?: string; exists: (f: string) => boolean }): string | null {
  if (o.platform !== 'win32') return null
  const places = [
    o.override ? path.join(o.override, STRIP_EXE) : null,
    o.resourcesBin ? path.join(o.resourcesBin, STRIP_EXE) : null,
    path.join(o.repoDir, 'rust-shell', 'target', 'release', STRIP_EXE),
    path.join(o.repoDir, 'rust-shell', 'target', 'debug', STRIP_EXE)
  ].filter((p): p is string => !!p)
  return places.find((p) => o.exists(p)) ?? null
}

// ---- Geometry ----

export interface Box {
  x: number
  y: number
  width: number
  height: number
}

// A screen's split and the crop live in src/shared/liveScreenCrop.ts (the stream and the Layout
// preview use the same one).
export { MIN_STRIP, stripSplit } from '../shared/liveScreenCrop'

const int = (v: unknown, min = -1_000_000, max = 1_000_000): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? Math.round(v) : null)
export function boxOf(v: unknown): Box | null {
  const r = v && typeof v === 'object' ? (v as Record<string, unknown>) : null
  if (!r) return null
  const x = int(r.x)
  const y = int(r.y)
  const width = int(r.width, 1)
  const height = int(r.height, 1)
  return x !== null && y !== null && width !== null && height !== null ? { x, y, width, height } : null
}

// ---- What the program says, checked ----

export type StripEvent =
  | { event: 'reserved'; device: string; handle: string; monitor: Box; strip: Box; region: Box; work: Box | null; workBefore: Box | null; fullscreen: boolean; pid: number }
  | { event: 'released'; ok: boolean; repaired: boolean; work: Box | null }
  | { event: 'recovered'; ok: boolean; nothing: boolean; held: boolean; repaired: boolean }
  | { event: 'moved'; strip: Box }
  | { event: 'fullscreen'; on: boolean }
  | { event: 'notify'; state: string; fullscreen: boolean }
  | { event: 'shown'; excluded: boolean; rect: Box | null; pid: number }
  | { event: 'page'; data: unknown }
  | { event: 'closed' }
  | { event: 'parentGone' }
  | { event: 'failed'; error: string }
  | { event: 'error'; error: string }
  | { event: 'eval'; result: string }
  | { event: 'monitors'; list: { device: string; handle: string; rect: Box; work: Box; primary: boolean; dpi: number }[] }
  | { event: 'status'; on: boolean; strip: Box | null; work: Box | null }

const str = (v: unknown, max = 400): string => (typeof v === 'string' ? v.slice(0, max) : '')
const DEVICE = /^\\\\\.\\DISPLAY\d{1,3}$/

export function stripEventOf(line: string): StripEvent | null {
  let r: Record<string, any>
  try {
    r = JSON.parse(line)
  } catch {
    return null
  }
  if (!r || typeof r !== 'object') return null
  switch (r.event) {
    case 'reserved': {
      const monitor = boxOf(r.monitor)
      const strip = boxOf(r.strip)
      const region = boxOf(r.region)
      if (!DEVICE.test(str(r.device)) || !monitor || !strip || !region) return null
      return { event: 'reserved', device: r.device, handle: /^\d{1,20}$/.test(str(r.handle)) ? r.handle : '', monitor, strip, region, work: boxOf(r.work), workBefore: boxOf(r.workBefore), fullscreen: r.fullscreen === true, pid: int(r.pid, 0) ?? 0 }
    }
    case 'released':
      return { event: 'released', ok: r.ok === true, repaired: r.repaired === true, work: boxOf(r.work) }
    case 'recovered':
      return { event: 'recovered', ok: r.ok === true, nothing: r.nothing === true, held: r.held === true, repaired: r.repaired === true }
    case 'moved': {
      const strip = boxOf(r.strip)
      return strip ? { event: 'moved', strip } : null
    }
    case 'fullscreen':
      return { event: 'fullscreen', on: r.on === true }
    case 'notify':
      return { event: 'notify', state: str(r.state, 40), fullscreen: r.fullscreen === true }
    case 'shown':
      return { event: 'shown', excluded: r.excluded === true, rect: boxOf(r.rect), pid: int(r.pid, 0) ?? 0 }
    case 'page':
      return { event: 'page', data: r.data }
    case 'closed':
    case 'parentGone':
      return { event: r.event }
    case 'failed':
    case 'error':
      return { event: r.event, error: str(r.error) || 'Something went wrong.' }
    case 'eval':
      return { event: 'eval', result: str(r.result, 20_000) }
    case 'status':
      return { event: 'status', on: r.on === true, strip: boxOf(r.strip), work: boxOf(r.work) }
    case 'monitors':
      return {
        event: 'monitors',
        list: (Array.isArray(r.list) ? r.list : []).flatMap((m: any) => {
          const rect = boxOf(m?.rect)
          const work = boxOf(m?.work)
          return DEVICE.test(str(m?.device)) && rect && work ? [{ device: m.device, handle: str(m.handle, 24), rect, work, primary: m.primary === true, dpi: int(m.dpi, 1, 2000) ?? 96 }] : []
        })
      }
    default:
      return null
  }
}

// ---- The crop: only the 16:9 part goes on stream ----

// The capture's crop for a shared screen while the strip is held on it (physical pixels).
export function stripCrop(o: { sharedMonitor: string | null; held: { handle: string; device: string; strip: Box; monitor: Box } | null; sharedDevice?: string | null }): { right: number } | null {
  const h = o.held
  if (!h) return null
  const same = (!!o.sharedMonitor && o.sharedMonitor === h.handle) || (!!o.sharedDevice && o.sharedDevice === h.device)
  if (!same) return null
  const crop = screenCropFor({ screen: null, live: true, held: { monitor: h.monitor, strip: h.strip }, on: true })
  return crop ? { right: crop.right } : null
}

// ---- The dynamic display's watch while live (liveStream.ts checkStrip) ----
//
// The owner (2026-12-08): "If I lose the dynamic display during a stream ... it's still active, but the
// side panel is gone ... you only actually display the part that was there before." While live the
// strip is checked every few seconds; whatever went is put back and the capture follows the strip.

export type StripMissing = 'program' | 'space' | 'panels' | 'moved'

// What is missing now (null: all there). barUp: the program holding the strip runs; status: what it
// says Windows has now (null: no answer); held: the strip the stream was set up with; panelsUp: the
// panels' window runs.
export function stripMissingOf(o: { barUp: boolean; status: { on: boolean; strip: Box | null; work: Box | null } | null; held: { strip: Box } | null; panelsUp: boolean }): StripMissing | null {
  if (!o.barUp || !o.held) return 'program'
  const st = o.status
  if (st) {
    if (!st.on) return 'space'
    // Windows no longer keeps the strip (Explorer restarted, a display change): the screen's work area
    // reaches into it again, so maximised windows spread over the whole width.
    const now = st.strip ?? o.held.strip
    if (st.work && st.work.x + st.work.width > now.x + 2) return 'space'
    if (st.strip && (Math.abs(st.strip.x - o.held.strip.x) > 2 || Math.abs(st.strip.width - o.held.strip.width) > 2)) return 'moved'
  }
  if (!o.panelsUp) return 'panels'
  return null
}

export function stripMissingWords(m: StripMissing): string {
  if (m === 'program') return 'The dynamic display’s helper stopped, so the side panel and its space went.'
  if (m === 'space') return 'Windows stopped keeping the side panel’s space, so windows could spread over the whole screen.'
  if (m === 'panels') return 'The side panel closed.'
  return 'The side panel moved.'
}

// Putting it back by itself: at most 3 tries in 2 minutes (a strip Windows keeps refusing never loops);
// the Reset button always tries.
export const HEAL_TRIES = 3
export const HEAL_WINDOW_MS = 120_000
export function mayHeal(tries: readonly number[], now: number): boolean {
  return tries.filter((t) => now - t < HEAL_WINDOW_MS).length < HEAL_TRIES
}

// ---- Mentions ----

// The names that count as the owner: the name set in the tab, else the channel's own name (spaces
// taken out, as a handle has none). "@Snoaper", "@snoaper" and "@SNOAPER," all match "Snoaper".
export function mentionNames(set: string, channel: string | null): string[] {
  const clean = (s: string) => s.replace(/^@+/, '').replace(/\s+/g, '').slice(0, 60)
  return [...new Set([clean(set), clean(channel ?? '')].filter((n) => n.length >= 2).map((n) => n.toLowerCase()))]
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
export function isMention(text: string, names: readonly string[]): boolean {
  if (!names.length || !text) return false
  const re = new RegExp(`(^|[^\\p{L}\\p{N}_])@(?:${names.map(escape).join('|')})(?![\\p{L}\\p{N}_])`, 'iu')
  return re.test(text)
}

// ---- The stream deck: the existing actions, each one button ----

export type DeckKind = 'scene' | 'layout' | 'camera' | 'mic'
export interface DeckButton {
  id: string // scene:<id> | layout:<preset> | cam:<camera id> | mic:toggle
  kind: DeckKind
  label: string
  key: string | null // its shortcut, shown small
  active: boolean
}

export const LAYOUT_WORDS: Record<string, string> = {
  full: 'Screen only',
  cameraCorner: 'Camera in corner',
  cameraLeft: 'Camera left',
  cameraRight: 'Camera right'
}

// Ticked cameras up to this many (the in-use one first if it would be cut: deckOf).
export const DECK_CAMERAS_MAX = 12

export function deckOf(o: {
  scenes: readonly { id: string; name: string; hotkey: string | null }[]
  sceneId: string
  presets: readonly string[]
  cameras: readonly { id: string; title: string; key: string | null; active: boolean }[]
  micOn: boolean
  micKey: string | null
  hidden?: readonly string[] // cameras left out of the side panel (the camera in use always shows)
}): DeckButton[] {
  const out: DeckButton[] = []
  for (const s of o.scenes.slice(0, 9)) out.push({ id: `scene:${s.id}`, kind: 'scene', label: s.name, key: s.hotkey, active: s.id === o.sceneId })
  for (const p of o.presets) if (LAYOUT_WORDS[p]) out.push({ id: `layout:${p}`, kind: 'layout', label: LAYOUT_WORDS[p], key: null, active: false })
  const hidden = new Set(o.hidden ?? [])
  const cams = o.cameras.filter((c) => c.active || !hidden.has(c.id))
  const shown = cams.slice(0, DECK_CAMERAS_MAX)
  const inUse = cams.find((c) => c.active)
  if (inUse && !shown.includes(inUse)) shown[shown.length - 1] = inUse
  for (const c of shown) out.push({ id: `cam:${c.id}`, kind: 'camera', label: c.title, key: c.key, active: c.active })
  out.push({ id: 'mic:toggle', kind: 'mic', label: o.micOn ? 'Microphone on' : 'Microphone off', key: o.micKey, active: o.micOn })
  return out
}

// A press from the page, checked: only a button that is on the deck now.
export function deckPressOf(raw: unknown, deck: readonly DeckButton[]): DeckButton | null {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
  if (!r || r.type !== 'deck' || typeof r.id !== 'string') return null
  return deck.find((b) => b.id === r.id) ?? null
}

// ---- What the panels show ----

// One sound on the stream, as the side panel's Sound tab shows it.
export type StripSoundId = 'desktop' | 'mic' | 'music' | 'intro'
export interface StripSound {
  id: StripSoundId
  label: string
  on: boolean // the sound is switched on (desktop sound, the microphone, the soundtrack playing, the intro playing)
  canSwitch: boolean // the panel has an on/off switch for it
  volume: number // 0..2
  muted: boolean
  duck: boolean | null // dips while you talk (null: it can't: the microphone itself, the intro)
  hushed: boolean // silent for now because the intro is playing
}

export interface StripQuality {
  preset: string // the size in use ("1080p30"): YouTube's presets only (src/shared/liveQuality.ts)
  choices: { id: string; label: string; enabled: boolean; why: string | null }[]
  height: number
  fps: number
  kbps: number // follows the size
  encoder: string | null // the video encoder in use ("NVIDIA", "Software")
  nowFps: number
  nowKbps: number
  dropped: number
  note: string // "Changing to 720p30…" while a change is being applied
}

export interface StripBannerLine {
  who: 'you' | 'helper'
  text: string
}

export interface StripBanner {
  on: boolean
  name: string | null // the banner showing now
  busy: boolean
  words: string // what it is doing ("Designing…")
  lines: StripBannerLine[]
  canUndo: boolean
}

export interface StripTools {
  camera: { on: boolean; name: string | null; canSwitch: boolean }
  sounds: StripSound[]
  duckAmount: number // dB
  intro: boolean // the intro video is playing: it is over everything
  quality: StripQuality
  banner: StripBanner
  reply: { open: boolean; note: string } // the chat box: open while the live chat is
}

export interface StripFeed {
  type: 'state'
  live: boolean
  status: string // "Live", "Starting…"
  names: string[] // who counts as the owner, for the highlight
  mentions: { id: string; author: string; text: string; at: number }[]
  chat: { id: string; author: string; text: string; at: number; mention: boolean; mine: boolean }[]
  chatNote: string // when there is no chat to show yet
  deck: DeckButton[]
  fullscreen: boolean
  tools?: StripTools
}

export const CHAT_KEEP = 150
export const MENTIONS_KEEP = 12
export const STRIP_BANNER_LINES = 8

export function stripFeedOf(o: { live: boolean; status: string; chat: readonly LiveChatMessage[]; names: readonly string[]; deck: DeckButton[]; fullscreen: boolean; chatOpen: boolean; tools?: StripTools }): StripFeed {
  const chat = o.chat.slice(-CHAT_KEEP).map((m) => ({ id: m.id, author: m.author.slice(0, 80), text: m.text.slice(0, 600), at: m.at, mention: !m.mine && isMention(m.text, o.names), mine: !!m.mine }))
  const mentions = chat
    .filter((m) => m.mention)
    .slice(-MENTIONS_KEEP)
    .reverse()
    .map(({ id, author, text, at }) => ({ id, author, text, at }))
  return {
    type: 'state',
    live: o.live,
    status: o.status,
    names: [...o.names],
    mentions,
    chat,
    chatNote: chat.length ? '' : o.chatOpen ? 'No messages yet.' : 'The chat shows here once you’re live on YouTube.',
    deck: o.deck,
    fullscreen: o.fullscreen,
    ...(o.tools ? { tools: o.tools } : {})
  }
}

// The Sound tab's rows: the sounds the stream has or can have now. The microphone and the desktop
// sound always (each with its switch), the soundtrack once a folder is picked, the intro while it plays.
export function stripSoundsOf(o: { mixer: LiveMixer; desktopOn: boolean; micOn: boolean; music: { folder: boolean; playing: boolean }; intro: { playing: boolean; volume: number } }): StripSound[] {
  const m = o.mixer
  const hushed = o.intro.playing
  const out: StripSound[] = [
    { id: 'mic', label: 'Microphone', on: o.micOn, canSwitch: true, volume: m.mic.volume, muted: m.mic.muted, duck: null, hushed },
    { id: 'desktop', label: 'Desktop sound', on: o.desktopOn, canSwitch: true, volume: m.desktop.volume, muted: m.desktop.muted, duck: m.duck.on, hushed }
  ]
  if (o.music.folder) out.push({ id: 'music', label: 'Music', on: o.music.playing, canSwitch: true, volume: m.music.volume, muted: false, duck: m.duck.music === true, hushed })
  if (o.intro.playing) out.push({ id: 'intro', label: 'Intro video', on: true, canSwitch: true, volume: o.intro.volume, muted: false, duck: null, hushed: false })
  return out
}

// ---- What the panel may ask for (each checked; anything else is ignored) ----

export type StripAction =
  | { type: 'deck'; id: string }
  | { type: 'switch'; what: 'camera' | StripSoundId; on: boolean }
  | { type: 'volume'; id: StripSoundId; value: number }
  | { type: 'mute'; id: 'mic' | 'desktop'; on: boolean }
  | { type: 'duck'; id: 'desktop' | 'music'; on: boolean }
  | { type: 'duckAmount'; value: number }
  | { type: 'quality'; preset: string }
  | { type: 'chat'; text: string }
  | { type: 'banner'; text: string }
  | { type: 'bannerUndo' }
  | { type: 'bannerStop' }

export const STRIP_CHAT_MAX = 200 // YouTube's own limit for a chat message
export const STRIP_BANNER_MAX = 600
const SOUND_IDS: readonly StripSoundId[] = ['desktop', 'mic', 'music', 'intro']
// eslint-disable-next-line no-control-regex
const typed = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim().slice(0, max) : '')
const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

export function stripActionOf(raw: unknown): StripAction | null {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
  if (!r || typeof r.type !== 'string') return null
  switch (r.type) {
    case 'deck':
      return typeof r.id === 'string' && r.id.length <= 500 ? { type: 'deck', id: r.id } : null
    case 'switch':
      return (r.what === 'camera' || SOUND_IDS.includes(r.what as StripSoundId)) && typeof r.on === 'boolean' ? { type: 'switch', what: r.what as 'camera' | StripSoundId, on: r.on } : null
    case 'volume': {
      const v = finite(r.value)
      return SOUND_IDS.includes(r.id as StripSoundId) && v !== null ? { type: 'volume', id: r.id as StripSoundId, value: Math.round(Math.min(VOLUME_MAX, Math.max(0, v)) * 100) / 100 } : null
    }
    case 'mute':
      return (r.id === 'mic' || r.id === 'desktop') && typeof r.on === 'boolean' ? { type: 'mute', id: r.id, on: r.on } : null
    case 'duck':
      return (r.id === 'desktop' || r.id === 'music') && typeof r.on === 'boolean' ? { type: 'duck', id: r.id, on: r.on } : null
    case 'duckAmount': {
      const v = finite(r.value)
      return v !== null ? { type: 'duckAmount', value: Math.round(Math.min(DUCK_LIMITS.amount[1], Math.max(DUCK_LIMITS.amount[0], v))) } : null
    }
    case 'quality': {
      return presetById(r.preset) ? { type: 'quality', preset: String(r.preset) } : null
    }
    case 'chat': {
      const text = typed(r.text, STRIP_CHAT_MAX)
      return text ? { type: 'chat', text } : null
    }
    case 'banner': {
      const text = typed(r.text, STRIP_BANNER_MAX)
      return text ? { type: 'banner', text } : null
    }
    case 'bannerUndo':
    case 'bannerStop':
      return { type: r.type }
    default:
      return null
  }
}

// The mixer after a Sound-tab change (null: not a mixer change). The saved mixer, never the hushed one.
export function mixerAfter(m: LiveMixer, a: StripAction): LiveMixer | null {
  if (a.type === 'volume' && (a.id === 'desktop' || a.id === 'mic')) return { ...m, [a.id]: { ...m[a.id], volume: a.value } }
  if (a.type === 'volume' && a.id === 'music') return { ...m, music: { ...m.music, volume: a.value } }
  if (a.type === 'mute') return { ...m, [a.id]: { ...m[a.id], muted: a.on } }
  if (a.type === 'duck' && a.id === 'desktop') return { ...m, duck: { ...m.duck, on: a.on } }
  if (a.type === 'duck' && a.id === 'music') return { ...m, duck: { ...m.duck, music: a.on } }
  if (a.type === 'duckAmount') return { ...m, duck: { ...m.duck, amount: a.value } }
  return null
}

// A reply to someone in the chat starts with their name, as YouTube shows it ("@Snoaper ").
export const replyPrefix = (author: string): string => {
  const name = author.replace(/^@+/, '').replace(/\s+/g, '').slice(0, 60)
  return name ? `@${name} ` : ''
}

// ---- The tab's words ----

export interface StripStatus {
  held: boolean
  region: Box | null
  strip: Box | null
  excluded: boolean | null
  fullscreen: boolean
  problem: string | null
}

export const FULLSCREEN_WORDS =
  'A full-screen app is running. Full-screen games cover the whole screen, panels included, and ignore the strip. Play in a window (maximised) to keep the panels beside it; the stream still shows only the left 16:9 part.'

export function stripWords(st: StripStatus): string {
  if (st.problem) return st.problem
  if (!st.held || !st.region) return ''
  return `The right ${st.strip?.width ?? 0} px of your screen is kept for your panels while you’re live; the stream shows the ${st.region.width} × ${st.region.height} part on the left.`
}

// ---- The panels' page (drawn by WebView2 in the strip; data arrives as JSON messages) ----
//
// Top: "For you" (chat lines that mention the owner) beside the stream deck. Middle: the tools, one
// tab at a time (Sound, Quality, Banner helper). Bottom: the live chat with a box to answer it
// (clicking a line answers that person). The page sends only the checked actions of stripActionOf (and
// where its typing boxes are, which the strip program keeps for itself);
// the boxes and sliders are built once and only their values follow the feed, so a slider being
// dragged or a half-typed message is never thrown away by an update.
//
// Typing: the window never takes the keyboard from the game on a click, except a click in a typing box
// (the chat reply, the banner helper, the bitrate, a chat line, which answers into the reply box). The page
// reports where those are ({type:'typingBoxes'}, client pixels; rust-shell/strip typing_boxes_of) whenever
// the layout moves, and the window takes the keyboard only for a click inside one (owner 2026-11-21: "I
// can't actually type in the message box or in the AI helper box"). When the strip is too short for every
// panel, the panels give way and the reply and helper boxes stay pinned at the bottom of theirs, their
// lists scrolling above them (the owner's default, 2026-11-21).

export const STRIP_PAGE_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>Evani.Live panels</title>
<style>
:root{color-scheme:dark;--bg:#0d1017;--card:#161b26;--card2:#1c2331;--line:#262f40;--text:#e9edf5;--muted:#8d97ab;--accent:#ff4fa3;--blue:#2f6bff;--lime:#b6f23a;--orange:#ff7a1a;--violet:#8a4dff;--red:#ff3b30}
*{box-sizing:border-box}html,body{margin:0;height:100%;background:var(--bg);color:var(--text);font:15px/1.4 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;overflow:hidden}
#app{display:flex;flex-direction:column;height:100%;padding:12px;gap:10px}
#top{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.15fr);gap:10px;max-height:30vh;min-height:72px;flex:0 1 auto}
@media (max-width:560px){#top{grid-template-columns:minmax(0,1fr);max-height:40vh}}
section{background:var(--card);border:1px solid var(--line);border-radius:14px;display:flex;flex-direction:column;min-height:0;overflow:hidden}
h2{margin:0;padding:10px 14px 8px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);display:flex;align-items:center;gap:8px;font-weight:600;user-select:none}
h2 .n{margin-left:auto;font-variant-numeric:tabular-nums;color:var(--text);background:var(--card2);border-radius:999px;padding:1px 8px;font-size:12px;letter-spacing:0}
.dot{width:8px;height:8px;border-radius:50%;background:var(--muted)}.live .dot{background:var(--red);box-shadow:0 0 0 4px #ff3b3033}
.list{overflow-y:auto;padding:0 10px 10px;min-height:0;flex:1}
.list::-webkit-scrollbar,.pane::-webkit-scrollbar{width:8px}.list::-webkit-scrollbar-thumb,.pane::-webkit-scrollbar-thumb{background:var(--line);border-radius:8px}
.m{background:linear-gradient(90deg,#ff4fa338,#ff4fa314);border:1px solid #ff4fa388;border-radius:10px;padding:8px 10px;margin-top:8px;font-size:16px;cursor:pointer}.m.new{animation:in .3s ease-out}
.m .a,.c .a{font-weight:650;margin-right:6px;overflow-wrap:anywhere}.m .a{color:var(--accent)}
.m .t,.c .t{overflow-wrap:anywhere}
.m .w{float:right;color:var(--muted);font-size:12px;margin-left:8px}
.empty{color:var(--muted);padding:6px 4px 10px;font-size:14px}
#deck .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(108px,1fr));grid-auto-rows:max-content;align-content:start;gap:6px;padding:0 10px 10px;overflow-y:auto;min-height:0}
button{font:inherit;color:inherit;cursor:pointer;background:var(--card2);border:1px solid var(--line);border-radius:10px;transition:transform .08s,border-color .15s,background .15s}
button:hover{border-color:#3a4760}button:active{transform:scale(.97)}button:disabled{opacity:.5;cursor:default;transform:none}
button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible{outline:2px solid var(--blue);outline-offset:1px}
#dg button{padding:8px 10px 6px;display:flex;flex-direction:column;gap:1px;min-height:42px;overflow:hidden;text-align:left}
#dg button .l{font-weight:650;font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#dg button .k{font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#dg button.scene.on{background:#2f6bff26;border-color:var(--blue)}#dg button.camera.on{background:#b6f23a1c;border-color:var(--lime)}
#dg button.mic.on{background:#b6f23a1c;border-color:var(--lime)}#dg button.mic:not(.on){background:#ff3b3022;border-color:var(--red)}
#dg button.layout{border-style:dashed}
.sep{grid-column:1/-1;font-size:11px;color:var(--muted);letter-spacing:.06em;text-transform:uppercase;margin-top:2px}
#tools{max-height:36vh;min-height:150px;flex:0 1 auto}
#chat{flex:1 1 0;min-height:170px}
#p-banner{display:flex;flex-direction:column;overflow:hidden}
#p-banner>*{flex:none}#p-banner>#bLines{flex:1 1 auto;min-height:0;overflow-y:auto}
.tabs{display:flex;gap:4px;padding:8px 10px 0;flex-wrap:wrap}
.tabs button{padding:5px 12px;border-radius:999px;font-size:13px;font-weight:600;color:var(--muted)}
.tabs button.on{background:#2f6bff26;border-color:var(--blue);color:var(--text)}
.pane{overflow-y:auto;padding:8px 10px 10px;min-height:0;flex:1}
.intro{background:#8a4dff26;border:1px solid var(--violet);border-radius:10px;padding:6px 10px;font-size:13px;margin-bottom:8px}
.row{display:grid;grid-template-columns:auto minmax(0,1fr) minmax(70px,150px) 40px 112px;align-items:center;gap:6px 8px;padding:6px 0;border-bottom:1px solid var(--line)}
.row:last-child{border-bottom:0}.row>span:last-child{justify-self:end}
.row .name{font-weight:600;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.row .name small{display:block;color:var(--muted);font-weight:400;font-size:11.5px}
.row .pc{font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums;min-width:38px;text-align:right}
@media (max-width:480px){.row{grid-template-columns:auto minmax(0,1fr) 40px auto}.row input[type=range]{grid-column:1/-1;grid-row:2}}
.sw{position:relative;width:38px;height:22px;border-radius:999px;padding:0;background:#3a2230;border-color:#ff3b3088;flex:none}
.sw::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#e9edf5;transition:left .15s}
.sw.on{background:#b6f23a33;border-color:var(--lime)}.sw.on::after{left:18px}
.chip{font-size:12px;padding:3px 9px;border-radius:999px;white-space:nowrap}
.chip.on{background:#ff7a1a2a;border-color:var(--orange)}
input[type=range]{width:100%;accent-color:var(--blue);margin:0}
.line{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px;color:var(--muted);padding:6px 0}
.line input[type=range]{flex:1;min-width:90px}
.q{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px}
.q label{display:flex;flex-direction:column;gap:3px;font-size:12px;color:var(--muted)}
select,input[type=number],textarea,input[type=text]{font:inherit;font-size:14px;color:var(--text);background:var(--card2);border:1px solid var(--line);border-radius:8px;padding:6px 8px;min-width:0;width:100%}
.stat{font-size:12.5px;color:var(--muted);margin-top:8px;font-variant-numeric:tabular-nums}
.note{font-size:12.5px;color:#ffd2b0;margin-top:6px}
.bl{display:flex;flex-direction:column;gap:6px;margin-bottom:8px}
.bl div{font-size:13.5px;padding:6px 9px;border-radius:9px;overflow-wrap:anywhere}
.bl .you{background:var(--card2);align-self:flex-end;max-width:90%}.bl .helper{background:#2f6bff1f;border:1px solid #2f6bff55;max-width:95%}
form{display:flex;gap:6px;align-items:flex-end}
form textarea{resize:none;height:38px;max-height:90px}
form button,.act{padding:7px 14px;font-weight:650;white-space:nowrap}
.primary{background:var(--blue);border-color:var(--blue);color:#fff}
.small{font-size:12.5px;color:var(--muted)}
#chat .list{display:flex;flex-direction:column}
.c{padding:5px 6px;border-radius:8px;cursor:pointer}.c+.c{margin-top:2px}.c:hover{background:#ffffff0a}
.c.mention{background:#ff4fa314;box-shadow:inset 3px 0 0 var(--accent)}.c.mine .a{color:var(--lime)}.c.mine{cursor:default}
.c .a{color:#7fb0ff}
.composer{flex:none;padding:8px 10px 10px;border-top:1px solid var(--line);display:flex;flex-direction:column;gap:6px}
.to{display:flex;align-items:center;gap:6px;font-size:12.5px;color:var(--muted)}.to b{color:var(--accent);font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.to button{padding:0 7px;border-radius:999px;font-size:12px}
.warn{background:#ff7a1a22;border:1px solid #ff7a1a88;color:#ffd2b0;border-radius:10px;padding:8px 10px;font-size:13px;margin:0 10px 10px}
.hide{display:none!important}
@keyframes in{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:none}}
</style></head>
<body><div id="app">
<div id="top">
<section id="mentions"><h2><span>For you</span><span class="n" id="mn">0</span></h2><div class="list" id="ml"></div></section>
<section id="deck"><h2 id="dh"><span class="dot"></span><span id="status">Stream deck</span></h2><div class="grid" id="dg"></div></section>
</div>
<section id="tools">
<div class="tabs" role="tablist" id="tabs">
<button type="button" role="tab" data-tab="sound" class="on">Sound</button>
<button type="button" role="tab" data-tab="quality">Quality</button>
<button type="button" role="tab" data-tab="banner">Banner helper</button>
</div>
<div class="pane" id="p-sound" role="tabpanel">
<div class="intro hide" id="introNote">The intro video is playing: it is over everything, and the other sounds are silent until it ends.</div>
<div class="row" id="camRow"><button type="button" class="sw" id="camSw" aria-label="Camera on or off"></button><span class="name">Camera<small id="camName"></small></span><span></span><span></span><span></span></div>
<div id="sounds"></div>
<div class="line" id="duckLine"><span>Dip by</span><input type="range" id="duckAmt" min="3" max="40" step="1" aria-label="How far sounds dip while you talk"><span id="duckPc" class="pc"></span></div>
</div>
<div class="pane hide" id="p-quality" role="tabpanel">
<div class="q">
<label>Size<select id="qH"></select></label>
<div class="stat" id="qBit"></div>
</div>
<div class="stat" id="qStat"></div>
<div class="note hide" id="qNote"></div>
</div>
<div class="pane hide" id="p-banner" role="tabpanel">
<div class="small" id="bNow"></div>
<div class="bl" id="bLines"></div>
<form id="bForm"><textarea id="bText" maxlength="600" placeholder="Ask for a change: bigger names, a blue theme, show the viewer count…" aria-label="Ask the banner helper"></textarea><button type="submit" class="primary" id="bSend">Send</button></form>
<div class="line"><span id="bWords"></span><span style="flex:1"></span><button type="button" class="act hide" id="bStop">Stop</button><button type="button" class="act hide" id="bUndo">Undo</button></div>
</div>
</section>
<section id="chat"><h2><span>Live chat</span><span class="n" id="cn">0</span></h2><div class="warn hide" id="fs"></div><div class="list" id="cl"></div>
<div class="composer"><div class="to hide" id="to"><span>Replying to</span><b id="toName"></b><button type="button" id="toX" aria-label="Don’t reply to them">×</button></div>
<form id="cForm"><textarea id="cText" maxlength="200" placeholder="Reply in the live chat…" aria-label="Reply in the live chat"></textarea><button type="submit" class="primary" id="cSend">Send</button></form>
<div class="small" id="cNote"></div></div>
</section>
</div>
<script>
(function(){
var wv = window.chrome && window.chrome.webview;
function $(id){return document.getElementById(id)}
function el(tag, cls, text){var e=document.createElement(tag);if(cls)e.className=cls;if(text!=null)e.textContent=String(text);return e}
function send(m){ if(wv) wv.postMessage(m); if(window.__sent) window.__sent.push(m) }
function ago(at){var s=Math.max(0,Math.round((Date.now()-at)/1000));return s<60?s+'s':Math.round(s/60)+'m'}
var stick = true, last = null, seenM = {}, tab = 'sound', soundsKey = '', replyTo = '';
var cl = $('cl');
cl.addEventListener('scroll', function(){ stick = cl.scrollHeight - cl.scrollTop - cl.clientHeight < 40 });
// tabs
Array.prototype.forEach.call(document.querySelectorAll('#tabs button'), function(b){
  b.addEventListener('click', function(){ tab = b.getAttribute('data-tab'); Array.prototype.forEach.call(document.querySelectorAll('#tabs button'), function(x){ x.className = x === b ? 'on' : ''; x.setAttribute('aria-selected', x === b ? 'true' : 'false') }); ['sound','quality','banner'].forEach(function(t){ $('p-'+t).className = 'pane' + (t === tab ? '' : ' hide') }) });
});
// a value that follows the feed unless the owner is using it right now
function follow(input, v){ if(document.activeElement !== input && input.__drag !== true) input.value = String(v) }
function slider(input, onMove){ var t = 0; input.addEventListener('pointerdown', function(){ input.__drag = true }); input.addEventListener('pointerup', function(){ input.__drag = false }); input.addEventListener('input', function(){ var now = Date.now(); if(now - t > 120){ t = now; onMove(Number(input.value)) } }); input.addEventListener('change', function(){ input.__drag = false; onMove(Number(input.value)) }) }
function sw(btn, on){ btn.className = 'sw' + (on ? ' on' : ''); btn.setAttribute('aria-pressed', on ? 'true' : 'false') }
$('camSw').addEventListener('click', function(){ if(last && last.tools) send({type:'switch', what:'camera', on:!last.tools.camera.on}) });
slider($('duckAmt'), function(v){ $('duckPc').textContent = v + ' dB'; send({type:'duckAmount', value:v}) });
// sounds: rows built when the set of sounds changes, values followed after
function buildSounds(list){
  var box = $('sounds'); box.textContent = '';
  list.forEach(function(s){
    var r = el('div','row'); r.setAttribute('data-sound', s.id);
    var t = el('button','sw'); t.type='button'; t.setAttribute('aria-label', s.label + ' on or off');
    t.addEventListener('click', function(){ var cur = find(s.id); if(cur) send({type:'switch', what:s.id, on:!cur.on}) });
    var n = el('span','name', s.label); var sub = el('small'); n.appendChild(sub);
    var v = el('input'); v.type='range'; v.min='0'; v.max='200'; v.step='1'; v.setAttribute('aria-label', s.label + ' volume');
    var pc = el('span','pc');
    slider(v, function(x){ pc.textContent = x + '%'; send({type:'volume', id:s.id, value:x/100}) });
    var extra = el('span');
    if(s.duck !== null){ var d = el('button','chip','Dip when I talk'); d.type='button'; d.title='Goes quieter while you talk'; d.addEventListener('click', function(){ var cur = find(s.id); if(cur) send({type:'duck', id:s.id, on:!cur.duck}) }); extra.appendChild(d) }
    else if(s.id === 'mic'){ var mu = el('button','chip','Mute'); mu.type='button'; mu.addEventListener('click', function(){ var cur = find(s.id); if(cur) send({type:'mute', id:'mic', on:!cur.muted}) }); extra.appendChild(mu) }
    r.appendChild(t); r.appendChild(n); r.appendChild(v); r.appendChild(pc); r.appendChild(extra);
    box.appendChild(r);
  });
}
function find(id){ var l = last && last.tools ? last.tools.sounds : []; for(var i=0;i<l.length;i++) if(l[i].id===id) return l[i]; return null }
function drawTools(t){
  $('tools').className = '';
  $('introNote').className = 'intro' + (t.intro ? '' : ' hide');
  sw($('camSw'), t.camera.on); $('camSw').disabled = !t.camera.canSwitch;
  $('camName').textContent = t.camera.on ? (t.camera.name || 'On') : 'Off';
  var key = t.sounds.map(function(s){ return s.id + (s.duck === null ? '' : 'd') }).join(',');
  if(key !== soundsKey){ soundsKey = key; buildSounds(t.sounds) }
  t.sounds.forEach(function(s){
    var r = document.querySelector('[data-sound="'+s.id+'"]'); if(!r) return;
    var b = r.children[0], v = r.children[2], pc = r.children[3], chip = r.children[4].firstChild, sub = r.children[1].lastChild;
    sw(b, s.on); b.disabled = !s.canSwitch;
    follow(v, Math.round(s.volume*100)); if(v.__drag !== true) pc.textContent = Math.round(s.volume*100) + '%';
    sub.textContent = s.hushed ? 'Silent while the intro plays' : s.muted ? 'Muted' : s.on ? (s.id === 'intro' ? 'Playing' : s.id === 'music' ? 'Playing' : 'On') : (s.id === 'music' ? 'Paused' : 'Off');
    if(chip){ if(s.duck !== null){ chip.className = 'chip' + (s.duck ? ' on' : ''); chip.setAttribute('aria-pressed', s.duck ? 'true':'false') } else if(s.id==='mic'){ chip.className = 'chip' + (s.muted ? ' on' : ''); chip.textContent = s.muted ? 'Muted' : 'Mute' } }
  });
  var duckable = t.sounds.some(function(s){ return s.duck !== null });
  $('duckLine').className = 'line' + (duckable ? '' : ' hide');
  follow($('duckAmt'), t.duckAmount); if($('duckAmt').__drag !== true) $('duckPc').textContent = t.duckAmount + ' dB';
  var q = t.quality;
  var qs = $('qH'); var qkey = q.choices.map(function(c){ return c.id + (c.enabled ? '' : '!') }).join(',');
  if(qs.__key !== qkey){ qs.__key = qkey; qs.textContent = ''; q.choices.forEach(function(c){ var o = document.createElement('option'); o.value = c.id; o.textContent = c.label + (c.enabled ? '' : ' (not available)'); o.disabled = !c.enabled; if(c.why) o.title = c.why; qs.appendChild(o) }) }
  follow(qs, q.preset); $('qBit').textContent = 'Video bitrate follows the size: ' + q.kbps.toLocaleString('en-GB') + ' kbps';
  $('qStat').textContent = (q.encoder ? q.encoder + ' encoder' : 'Encoder: checked when you go live') + (q.nowFps ? ' · now ' + Math.round(q.nowFps) + ' fps, ' + Math.round(q.nowKbps) + ' kbps' + (q.dropped ? ', ' + q.dropped + ' dropped' : '') : '');
  $('qNote').textContent = q.note; $('qNote').className = 'note' + (q.note ? '' : ' hide');
  var b = t.banner;
  $('bNow').textContent = b.on ? 'On the stream: ' + (b.name || 'a banner') + '. Ask for a change and it shows straight away; Undo puts it back.' : 'No banner on the stream yet. Ask for one and it shows straight away.';
  var bl = $('bLines'); bl.textContent = '';
  b.lines.forEach(function(x){ bl.appendChild(el('div', x.who, x.text)) });
  $('bWords').textContent = b.words; $('bSend').disabled = b.busy;
  $('bStop').className = 'act' + (b.busy ? '' : ' hide'); $('bUndo').className = 'act' + (b.canUndo && !b.busy ? '' : ' hide');
  $('cSend').disabled = !t.reply.open; $('cText').disabled = !t.reply.open; $('cNote').textContent = t.reply.note;
}
$('qH').addEventListener('change', function(){ send({type:'quality', preset:$('qH').value}) });
function submitOn(form, area, go){ form.addEventListener('submit', function(e){ e.preventDefault(); var v = area.value.trim(); if(!v) return; go(v); area.value = '' }); area.addEventListener('keydown', function(e){ if(e.key === 'Enter' && !e.shiftKey && !e.isComposing){ e.preventDefault(); form.requestSubmit() } }) }
submitOn($('bForm'), $('bText'), function(v){ send({type:'banner', text:v}) });
$('bStop').addEventListener('click', function(){ send({type:'bannerStop'}) });
$('bUndo').addEventListener('click', function(){ send({type:'bannerUndo'}) });
function reply(author){ replyTo = author; $('toName').textContent = '@' + author; $('to').className = 'to'; var a = $('cText'); var pre = '@' + author.replace(/^@+/,'').replace(/\\s+/g,'') + ' '; if(a.value.indexOf(pre) !== 0) a.value = pre + a.value.replace(/^@\\S+\\s*/, ''); a.focus(); a.setSelectionRange(a.value.length, a.value.length) }
$('toX').addEventListener('click', function(){ replyTo = ''; $('to').className = 'to hide'; var a = $('cText'); a.value = a.value.replace(/^@\\S+\\s*/, '') });
submitOn($('cForm'), $('cText'), function(v){ send({type:'chat', text:v}); replyTo = ''; $('to').className = 'to hide' });
function draw(s){
  last = s;
  $('dh').className = s.live ? 'live' : '';
  $('status').textContent = s.status || 'Stream deck';
  var ml = $('ml'); ml.textContent='';
  $('mn').textContent = s.mentions.length;
  if(!s.mentions.length) ml.appendChild(el('div','empty', s.names.length ? 'Messages that say @' + s.names[0] + ' show here. Click one to answer it.' : 'Set your chat name in the Live tab to see mentions here.'));
  s.mentions.forEach(function(m){var d=el('div','m'+(seenM[m.id]?'':' new'));seenM[m.id]=1;d.title='Answer '+m.author;d.appendChild(el('span','w',ago(m.at)));d.appendChild(el('span','a',m.author));d.appendChild(el('span','t',m.text));d.addEventListener('click',function(){reply(m.author)});ml.appendChild(d)});
  var dg = $('dg'); dg.textContent='';
  var kinds = {scene:'Scenes', layout:'Layouts', camera:'Cameras', mic:'Sound'}, seen = {};
  s.deck.forEach(function(b){
    if(!seen[b.kind]){seen[b.kind]=1;dg.appendChild(el('div','sep',kinds[b.kind]||''))}
    var x = el('button', b.kind + (b.active ? ' on' : '')); x.type = 'button';
    x.title = b.label; x.appendChild(el('span','l',b.label)); x.appendChild(el('span','k', b.key || (b.active && b.kind!=='mic' ? 'On now' : ' ')));
    x.addEventListener('click', function(){ send({type:'deck', id:b.id}) });
    x.setAttribute('data-id', b.id);
    dg.appendChild(x);
  });
  if(s.tools) drawTools(s.tools); else $('tools').className = 'hide';
  var fs = $('fs');
  fs.className = s.fullscreen ? 'warn' : 'warn hide';
  fs.textContent = s.fullscreen ? 'A full-screen app is covering the screen. Play it in a window to keep these panels beside it.' : '';
  cl.textContent='';
  $('cn').textContent = s.chat.length;
  if(!s.chat.length) cl.appendChild(el('div','empty', s.chatNote));
  s.chat.forEach(function(m){var d=el('div','c'+(m.mention?' mention':'')+(m.mine?' mine':''));d.appendChild(el('span','a',m.author));d.appendChild(el('span','t',m.text));if(!m.mine){d.title='Answer '+m.author;d.addEventListener('click',function(){reply(m.author)})}cl.appendChild(d)});
  if(stick) cl.scrollTop = cl.scrollHeight;
  boxesSoon();
}
// where the typing boxes are, for the window's click rule (see the top of this page)
var boxesKey = '', boxesDue = false;
function clipTo(r, e){ if(!e) return r; var c = e.getBoundingClientRect(); return { left: Math.max(r.left, c.left), top: Math.max(r.top, c.top), right: Math.min(r.right, c.right), bottom: Math.min(r.bottom, c.bottom) } }
function reportBoxes(){
  boxesDue = false;
  var dpr = window.devicePixelRatio || 1, list = [];
  var replyOpen = !$('cText').disabled;
  Array.prototype.forEach.call(document.querySelectorAll('textarea, input[type=number], input[type=text], #ml, #cl'), function(e){
    if(e.disabled || ((e.id === 'ml' || e.id === 'cl') && !replyOpen)) return;
    var r = e.getBoundingClientRect(); if(!r.width || !r.height) return;
    r = clipTo(clipTo(clipTo({ left: r.left, top: r.top, right: r.right, bottom: r.bottom }, e.closest('.pane')), e.closest('section')), document.documentElement);
    if(r.right - r.left < 2 || r.bottom - r.top < 2) return;
    list.push([Math.floor(r.left*dpr), Math.floor(r.top*dpr), Math.ceil(r.right*dpr), Math.ceil(r.bottom*dpr)]);
  });
  var key = JSON.stringify(list);
  if(key !== boxesKey){ boxesKey = key; send({type:'typingBoxes', boxes:list}) }
}
function boxesSoon(){ if(!boxesDue){ boxesDue = true; requestAnimationFrame(reportBoxes) } }
window.__boxes = function(){ reportBoxes(); return JSON.parse(boxesKey || '[]') };
if(window.ResizeObserver){ var ro = new ResizeObserver(boxesSoon); ['app','top','tools','chat','p-banner','p-quality','cl','ml'].forEach(function(id){ ro.observe($(id)) }) }
window.addEventListener('resize', boxesSoon);
document.addEventListener('scroll', boxesSoon, true);
document.addEventListener('click', boxesSoon, true);
boxesSoon();
setInterval(function(){ if(last) { var w = document.querySelectorAll('.m .w'); last.mentions.forEach(function(m,i){ if(w[i]) w[i].textContent = ago(m.at) }) } }, 15000);
if(wv){ wv.addEventListener('message', function(e){ var s = e.data; if(s && s.type === 'state') draw(s) }); wv.postMessage({type:'ready'}) }
window.__draw = draw;
})();
</script></body></html>`

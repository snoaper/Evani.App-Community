// Evani.Live's sound mixer, ducking, soundtrack and zoom settings (docs/live-audio-mixer-zoom.md).
// Kept with the other Live settings (LiveSettings.mixer), so they survive a restart. Everything acts
// on the stream only: never Windows' own volume, never the owner's own screen.
//
//   desktop, mic   a volume (0-2 = 0-200 %) and a mute, each only for its own sound in the stream
//   duck           desktop sound dips while the microphone is above a threshold (off by default)
//   music          the music: Live Studio's player (its playlist, who hears it, its volume:
//                  liveMusicPlayer.ts) and its channel in the stream; the folder is the old soundtrack's
//   zoom           the shortcut that zooms the stream picture on the mouse while live, and how far
//
// The defaults (full volume, nothing muted, ducking off, no folder) build the stream as before.

import { DEFAULT_ROUTE, cleanPlaylist, cleanRoute, type MusicRoute } from './liveMusicPlayer'

export interface MixerChannel {
  volume: number // 0..2 (0-200 %)
  muted: boolean
}

export interface DuckSettings {
  on: boolean
  threshold: number // dBFS of the microphone (RMS) that counts as talking, -60..-10
  amount: number // dB the desktop sound goes down by, 3..40
  attack: number // ms to dip (within 1 dB of the full dip), 10..1000
  release: number // ms to come back (within 1 dB of full) once the talking stops, 100..5000
  // The soundtrack dips too while talking (the same threshold, amount and times; the side panels'
  // per-sound ducking, owner 2026-11-19). Absent: off, so the soundtrack plays as before.
  music?: boolean
}

export interface MusicSettings {
  folder: string | null // the old soundtrack folder (kept in the file, no longer played)
  volume: number // 0..2: the player's volume, on this PC's speakers and in the stream
  shuffle: boolean
  loop: boolean
  playlist: string[] // Live Studio's music player: full paths, in play order
  route: MusicRoute // who hears it: me and viewers, viewers only, only me
}

// tap: Ctrl pressed and released on its own; double: two such taps close together; right: a tap of
// the right Ctrl only; off: no shortcut.
export const ZOOM_KEYS = ['tap', 'double', 'right', 'off'] as const
export type ZoomKey = (typeof ZOOM_KEYS)[number]

export interface ZoomSettings {
  key: ZoomKey
  level: number // 2..6, in 0.5 steps
}

export interface LiveMixer {
  desktop: MixerChannel
  mic: MixerChannel
  duck: DuckSettings
  music: MusicSettings
  zoom: ZoomSettings
}

// Ducking defaults, from how streaming and broadcast tools set a talk-over dip:
//   threshold -30 dB  above a quiet room's noise (about -50 to -60 dB) and below normal speech on a
//                     microphone (about -25 to -10 dB), so talking dips it and the room doesn't;
//   amount 12 dB      the middle of the usual -10 to -15 dB talk-over dip in radio and stream tools
//                     (Windows' own "reduce other sounds by 80%" is about -14 dB);
//   attack 50 ms      dips before the first word is drowned, without a click;
//   release 600 ms    bridges the gaps between words (OBS sidechain guides use 600 ms to 1 s), so
//                     the sound doesn't pump up and down while talking.
export const DEFAULT_DUCK: DuckSettings = { on: false, threshold: -30, amount: 12, attack: 50, release: 600 }
export const DEFAULT_MIXER: LiveMixer = {
  desktop: { volume: 1, muted: false },
  mic: { volume: 1, muted: false },
  duck: DEFAULT_DUCK,
  // the soundtrack starts at half volume: a bed under the voice, not over it
  music: { folder: null, volume: 0.5, shuffle: false, loop: true, playlist: [], route: DEFAULT_ROUTE },
  zoom: { key: 'tap', level: 2 }
}

export const VOLUME_MAX = 2
export const DUCK_LIMITS = { threshold: [-60, -10], amount: [3, 40], attack: [10, 1000], release: [100, 5000] } as const
export const ZOOM_MIN = 2
export const ZOOM_MAX = 6

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const clampTo = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
// two decimals for volumes (sliders move in 1 % steps)
export const cleanVolume = (v: unknown, base = 1): number => {
  const n = num(v)
  return n === null ? base : Math.round(clampTo(n, 0, VOLUME_MAX) * 100) / 100
}
export const cleanZoomLevel = (v: unknown, base = 2): number => {
  const n = num(v)
  return n === null ? base : Math.round(clampTo(n, ZOOM_MIN, ZOOM_MAX) * 2) / 2
}

function cleanChannel(raw: unknown, base: MixerChannel): MixerChannel {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return { volume: cleanVolume(r.volume, base.volume), muted: typeof r.muted === 'boolean' ? r.muted : base.muted }
}

function cleanDuck(raw: unknown, base: DuckSettings): DuckSettings {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const out = { ...base }
  if (typeof r.on === 'boolean') out.on = r.on
  if (r.music === true) out.music = true
  else if (r.music === false) delete out.music
  for (const k of ['threshold', 'amount', 'attack', 'release'] as const) {
    const n = num(r[k])
    if (n !== null) out[k] = Math.round(clampTo(n, DUCK_LIMITS[k][0], DUCK_LIMITS[k][1]))
  }
  return out
}

// A folder path as Windows has it: absolute, one line, not too long. Anything else keeps the old one.
export function cleanFolder(v: unknown, base: string | null): string | null {
  if (v === null) return null
  if (typeof v !== 'string') return base
  const s = v.trim()
  // eslint-disable-next-line no-control-regex
  if (!s || s.length > 1000 || /[\u0000-\u001f"<>|?*]/.test(s) || !/^(?:[A-Za-z]:[\\/]|\\\\)/.test(s)) return base
  return s
}

function cleanMusic(raw: unknown, base: MusicSettings): MusicSettings {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return {
    folder: 'folder' in r ? cleanFolder(r.folder, base.folder) : base.folder,
    volume: cleanVolume(r.volume, base.volume),
    shuffle: typeof r.shuffle === 'boolean' ? r.shuffle : base.shuffle,
    loop: typeof r.loop === 'boolean' ? r.loop : base.loop,
    playlist: 'playlist' in r ? cleanPlaylist(r.playlist, base.playlist ?? []) : (base.playlist ?? []).slice(),
    route: cleanRoute(r.route, base.route ?? DEFAULT_ROUTE)
  }
}

function cleanZoom(raw: unknown, base: ZoomSettings): ZoomSettings {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return { key: (ZOOM_KEYS as readonly unknown[]).includes(r.key) ? (r.key as ZoomKey) : base.key, level: cleanZoomLevel(r.level, base.level) }
}

// From anywhere (the saved file, the window): each part cleaned, anything unknown keeps the value it had.
export function cleanMixer(raw: unknown, base: LiveMixer = DEFAULT_MIXER): LiveMixer {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return {
    desktop: cleanChannel(r.desktop, base.desktop),
    mic: cleanChannel(r.mic, base.mic),
    duck: cleanDuck(r.duck, base.duck),
    music: cleanMusic(r.music, base.music),
    zoom: cleanZoom(r.zoom, base.zoom)
  }
}

// The music player's settings from a view's settings. Main always sends the mixer (cleanMixer above), but a
// window must never crash on a view without it (an older main, a test's sample): the defaults stand in.
export function musicSettingsOf(settings: { mixer?: Partial<LiveMixer> | null } | null | undefined): MusicSettings {
  return settings?.mixer?.music ?? DEFAULT_MIXER.music
}

// What a channel's volume filter is set to: 0 when muted.
export const channelGain = (c: MixerChannel): number => (c.muted ? 0 : cleanVolume(c.volume))

// ---- The soundtrack's files ----

// What the soundtrack plays (the app's ffmpeg decodes them all); anything else in the folder is left out.
export const MUSIC_TYPES = ['mp3', 'wav', 'ogg', 'oga', 'flac', 'm4a', 'aac', 'opus', 'wma'] as const
export const isMusicFile = (name: string): boolean => {
  const m = /\.([A-Za-z0-9]{2,5})$/.exec(String(name ?? ''))
  return !!m && (MUSIC_TYPES as readonly string[]).includes(m[1].toLowerCase())
}
export const MUSIC_MAX_FILES = 2000

// The folder's audio files in folder order (names compared as Explorer does: "2" before "10").
export function musicOrder(names: readonly string[]): string[] {
  const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
  return names.filter(isMusicFile).sort((a, b) => coll.compare(a, b)).slice(0, MUSIC_MAX_FILES)
}

// A shuffled copy (Fisher-Yates); `rand` returns 0 <= x < 1.
export function shuffled<T>(list: readonly T[], rand: () => number = Math.random): T[] {
  const out = list.slice()
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

// ---- What the panel shows about the soundtrack ----

export interface MusicView {
  ok: true
  folder: string | null
  folderName: string | null
  files: number // audio files found in the folder
  skipped: number // other files in it, left out
  playing: boolean // playing into the stream now
  armed: boolean // Play pressed before going live: starts as the stream starts
  live: boolean
  track: string | null // the file playing (or paused on)
  index: number // its place in the play order (0-based), -1 none
  elapsed: number // seconds into it
  unplayable: number // files that couldn't be played and were skipped
  note: string | null // a plain line (e.g. the folder is empty)
}

export const ZOOM_KEY_WORDS: Record<ZoomKey, string> = {
  tap: 'Tap Ctrl',
  double: 'Double-tap Ctrl',
  right: 'Tap right Ctrl',
  off: 'Off'
}

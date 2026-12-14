// Evani Live › Live Studio's music player (owner 2026-12-08: "a simple music player… play, stop, reset…
// two squares… a playlist of a couple of files that merge and blend without any pause").
//
// The window plays the playlist (src/renderer/src/liveMusicEngine.ts): each track blends into the next
// with a short crossfade, and after the last one the list starts again from the first (one track loops
// into itself the same way). Who hears it is the owner's choice:
//
//   both      Me and viewers: this PC's speakers, and the stream
//   viewers   Viewers only: the stream, never this PC's speakers
//   me        Only me: this PC's speakers, never the stream's music channel
//
// The stream gets the music down the soundtrack's own pipe (the helper's "music" pipe, its volume the
// mixer's Music slider), fed with the window's sound. One exception keeps it from being heard twice:
// while the stream takes the computer's own sound (Desktop sound on and not muted), what the speakers
// play is already in it, so "Me and viewers" reaches viewers that way and the pipe stays silent. For the
// same reason "Only me" can't keep it out of the stream then: the panel says so.
//
// Kept with the mixer (LiveSettings.mixer.music: playlist, route, volume), so it survives a restart.

export const MUSIC_ROUTES = ['both', 'viewers', 'me'] as const
export type MusicRoute = (typeof MUSIC_ROUTES)[number]
export const DEFAULT_ROUTE: MusicRoute = 'both'
export const ROUTE_WORDS: Record<MusicRoute, string> = { both: 'Me and viewers', viewers: 'Viewers only', me: 'Only me' }
export const ROUTE_SHORT: Record<MusicRoute, string> = { both: 'Me + viewers', viewers: 'Viewers', me: 'Only me' }

export const PLAYLIST_MAX = 20
// The longest crossfade between two tracks, in seconds; a short track blends over a third of itself.
export const CROSSFADE_S = 3
// The audio the player takes (the same list as the soundtrack's: what Chromium plays is a subset of it).
export const PLAYER_TYPES = ['mp3', 'wav', 'ogg', 'oga', 'flac', 'm4a', 'aac', 'opus'] as const

export const cleanRoute = (v: unknown, base: MusicRoute = DEFAULT_ROUTE): MusicRoute => ((MUSIC_ROUTES as readonly unknown[]).includes(v) ? (v as MusicRoute) : base)

export const isPlayerFile = (p: string): boolean => {
  const m = /\.([A-Za-z0-9]{2,5})$/.exec(String(p ?? ''))
  return !!m && (PLAYER_TYPES as readonly string[]).includes(m[1].toLowerCase())
}

// A full Windows path to an audio file, one line, not too long; anything else is left out.
function cleanTrackPath(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  // eslint-disable-next-line no-control-regex
  if (!s || s.length > 1000 || /[\u0000-\u001f"<>|?*]/.test(s) || !/^(?:[A-Za-z]:[\\/]|\\\\)/.test(s) || s.startsWith('\\\\.\\') || s.startsWith('\\\\?\\')) return null
  return isPlayerFile(s) ? s : null
}

// The saved playlist: full paths to audio files, no repeats (compared without case, as Windows does), at most PLAYLIST_MAX.
export function cleanPlaylist(raw: unknown, base: readonly string[] = []): string[] {
  if (!Array.isArray(raw)) return base.slice()
  const out: string[] = []
  const seen = new Set<string>()
  for (const r of raw) {
    const p = cleanTrackPath(r)
    if (!p || seen.has(p.toLowerCase())) continue
    seen.add(p.toLowerCase())
    out.push(p)
    if (out.length >= PLAYLIST_MAX) break
  }
  return out
}

// Files picked in the dialog go after the ones already there (repeats left out, the list capped).
export const addTracks = (list: readonly string[], picked: readonly string[]): string[] => cleanPlaylist([...list, ...picked])
export const removeTrack = (list: readonly string[], i: number): string[] => list.filter((_, k) => k !== i)
export function moveTrack(list: readonly string[], i: number, by: -1 | 1): string[] {
  const j = i + by
  if (i < 0 || i >= list.length || j < 0 || j >= list.length) return list.slice()
  const out = list.slice()
  ;[out[i], out[j]] = [out[j], out[i]]
  return out
}

// What the owner sees for a track: its file name without the folder or the type.
export function trackName(p: string): string {
  const base = String(p ?? '').split(/[\\/]/).pop() ?? ''
  return base.replace(/\.[A-Za-z0-9]{2,5}$/, '') || base
}

// ---- Play order and the crossfade ----

// After the last track the list starts again from the first; one track follows itself.
export const nextIndex = (i: number, n: number): number => (n <= 0 ? -1 : (Math.max(0, i) + 1) % n)

// How long a track blends into the next: CROSSFADE_S, or a third of a short track (0 when its length isn't known).
export function fadeLength(duration: number): number {
  if (!Number.isFinite(duration) || duration <= 0) return 0
  return Math.min(CROSSFADE_S, duration / 3)
}

// Equal-power blend at p (0..1 through the crossfade): the outgoing and the incoming gain. Their powers
// always add up to one, so the loudness holds steady through the blend.
export function fadeGains(p: number): { out: number; in: number } {
  const x = Math.min(1, Math.max(0, Number.isFinite(p) ? p : 0))
  return { out: Math.cos((x * Math.PI) / 2), in: Math.sin((x * Math.PI) / 2) }
}

// Where the crossfade is, from the outgoing track's own clock: null before it starts, else 0..1.
export function fadeProgress(time: number, duration: number): number | null {
  const f = fadeLength(duration)
  if (f <= 0) return null
  const from = duration - f
  if (time < from) return null
  return Math.min(1, (time - from) / f)
}

export interface PlannedTrack {
  index: number // its place in the playlist
  start: number // seconds from Play when it starts (fading in)
  fadeIn: number // seconds it fades in over (0 for the first)
  end: number // when it has faded out completely
}

// The order the playlist plays in from `from`, for `count` tracks, with when each starts and ends: each
// next track starts as the one before begins to fade out, so the two overlap and there is never silence.
export function planPlayback(durations: readonly number[], from: number, count: number): PlannedTrack[] {
  const n = durations.length
  if (!n) return []
  const out: PlannedTrack[] = []
  let i = Math.min(Math.max(0, from), n - 1)
  let at = 0
  let fadeIn = 0
  for (let k = 0; k < count; k++) {
    const d = durations[i]
    const f = fadeLength(d)
    out.push({ index: i, start: at, fadeIn, end: at + d })
    at += d - f
    fadeIn = f
    i = nextIndex(i, n)
  }
  return out
}

// ---- Who hears it ----

// The computer's own sound reaches the stream: Desktop sound is on and its mixer channel isn't silent.
export function desktopCarries(s: { desktopAudio: boolean; mixer: { desktop: { volume: number; muted: boolean } } }): boolean {
  return !!s.desktopAudio && !s.mixer.desktop.muted && s.mixer.desktop.volume > 0
}

export interface MusicOutputs {
  speakers: boolean // this PC plays it
  stream: 'pipe' | 'desktop' | null // how viewers get it: the music pipe, the computer's own sound, or not at all
  pipe: boolean // the window feeds the stream's music pipe
  leaks: boolean // "Only me" while the stream takes the computer's sound: viewers hear it anyway
}

export function musicOutputs(o: { route: MusicRoute; live: boolean; desktopCarries: boolean }): MusicOutputs {
  const viaDesktop = o.live && o.desktopCarries
  if (o.route === 'me') return { speakers: true, stream: viaDesktop ? 'desktop' : null, pipe: false, leaks: viaDesktop }
  if (o.route === 'viewers') return { speakers: false, stream: o.live ? 'pipe' : null, pipe: o.live, leaks: false }
  return { speakers: true, stream: !o.live ? null : viaDesktop ? 'desktop' : 'pipe', pipe: o.live && !viaDesktop, leaks: false }
}

// One plain line under the player about where it is heard now.
export function routeLine(route: MusicRoute, out: MusicOutputs, live: boolean): string {
  if (out.leaks) return 'Your computer’s sound is in the stream, so viewers hear this too.'
  if (route === 'me') return 'Only you hear it. It stays out of the stream.'
  if (route === 'viewers') return live ? 'Viewers hear it. It stays off your speakers.' : 'Viewers hear it once you go live. It stays off your speakers.'
  return live ? 'You and your viewers hear it.' : 'You hear it now, and viewers too once you go live.'
}

// ---- The window's player and main ----

export interface MusicTrack {
  path: string
  name: string
  url: string // the app's own address for it (vibedeck-asset://…), only good in Evani.App's window
  missing: boolean // the file isn't there any more
}

export interface MusicPlayerView {
  ok: true
  tracks: MusicTrack[]
}

// What the window tells main about the player (the panels and the stream deck show it).
export interface MusicPlayState {
  playing: boolean
  track: string | null
}

// The stream's music pipe takes 16-bit stereo at 48 kHz (sent as WAV, decoded by the helper's ffmpeg).
export const FEED_RATE = 48000
export const FEED_CHANNELS = 2

// A WAV header for a stream of unknown length (16-bit PCM): its sizes say "as long as it goes".
export function wavStreamHeader(rate = FEED_RATE, channels = FEED_CHANNELS): Uint8Array {
  const b = new Uint8Array(44)
  const v = new DataView(b.buffer)
  const ascii = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) b[at + i] = s.charCodeAt(i)
  }
  ascii(0, 'RIFF')
  v.setUint32(4, 0xffffffff, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  v.setUint32(16, 16, true)
  v.setUint16(20, 1, true) // PCM
  v.setUint16(22, channels, true)
  v.setUint32(24, rate, true)
  v.setUint32(28, rate * channels * 2, true)
  v.setUint16(32, channels * 2, true)
  v.setUint16(34, 16, true)
  ascii(36, 'data')
  v.setUint32(40, 0xffffffff, true)
  return b
}

// Float samples (-1..1, interleaved) to 16-bit PCM.
export function toPcm16(f: Float32Array): Int16Array {
  const out = new Int16Array(f.length)
  for (let i = 0; i < f.length; i++) {
    const x = Math.max(-1, Math.min(1, f[i]))
    out[i] = x < 0 ? Math.round(x * 0x8000) : Math.round(x * 0x7fff)
  }
  return out
}

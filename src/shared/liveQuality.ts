// Evani.Live Stream's picture size and bitrate: YouTube's own 16:9 presets, the bitrate each one
// gets, and what the delay mode and the encoder can carry. Pure: no Electron, no React
// (tests/liveQuality.test.mjs). The numbers are YouTube's published H.264 live-encoder table
// ("Choose live encoder settings, bitrates, and resolutions"), written down here as plain facts;
// the code is our own. No 4K: the encoder chain, the PC's load and the lowest delay don't suit it.

export type LiveLatencyMode = 'ultraLow' | 'low' | 'normal'

export interface LivePreset {
  id: string // "1080p30"
  height: 360 | 480 | 720 | 1080 | 1440
  fps: 30 | 60
  label: string // "1080p, 30 pictures a second"
  kbps: number // the bitrate it goes out at (constant bitrate)
  maxKbps: number // the most YouTube advises for it
}

const p = (height: LivePreset['height'], fps: LivePreset['fps'], kbps: number, maxKbps: number): LivePreset => ({
  id: `${height}p${fps}`,
  height,
  fps,
  label: `${height}p, ${fps} fps`,
  kbps,
  maxKbps
})

// Smallest first. kbps = what the stream is sent at, maxKbps = the top of YouTube's range for it.
export const LIVE_PRESETS: readonly LivePreset[] = [
  p(360, 30, 1000, 4000),
  p(480, 30, 2500, 4000),
  p(720, 30, 5000, 8000),
  p(720, 60, 8000, 8000),
  p(1080, 30, 10000, 14000),
  p(1080, 60, 14000, 17000),
  p(1440, 30, 18000, 21000),
  p(1440, 60, 30000, 34000)
]

export const KBPS_MIN = 1000
export const KBPS_MAX = 34000

export const LIVE_HEIGHTS: readonly LivePreset['height'][] = [360, 480, 720, 1080, 1440]
export const isLiveHeight = (h: unknown): h is LivePreset['height'] => LIVE_HEIGHTS.includes(h as LivePreset['height'])

// The widths YouTube's presets use (480p is 854 wide, not 852).
const WIDTH: Record<number, number> = { 360: 640, 480: 854, 720: 1280, 1080: 1920, 1440: 2560 }
export const widthOfHeight = (h: number): number => WIDTH[h] ?? Math.round((h * 16) / 9 / 2) * 2

export const presetOf = (height: number, fps: number): LivePreset | null => LIVE_PRESETS.find((x) => x.height === height && x.fps === fps) ?? null
export const presetById = (id: unknown): LivePreset | null => LIVE_PRESETS.find((x) => x.id === id) ?? null

// What the stream's constant bitrate is for a size: the preset's own number. An unknown pair
// (never saved by this code) falls to the nearest preset at or below that height.
export function presetFor(height: number, fps: number): LivePreset {
  const exact = presetOf(height, fps)
  if (exact) return exact
  const same = LIVE_PRESETS.filter((x) => x.fps === (fps >= 60 ? 60 : 30) && x.height <= height)
  return same[same.length - 1] ?? LIVE_PRESETS[0]
}
export const kbpsFor = (height: number, fps: number): number => presetFor(height, fps).kbps
export const maxKbpsFor = (height: number, fps: number): number => presetFor(height, fps).maxKbps

// A bitrate kept inside YouTube's range for a size (never under what the size needs to look right
// at all, never over what YouTube advises).
export function clampKbps(kbps: number, height: number, fps: number): number {
  const pr = presetFor(height, fps)
  return Math.round(Math.min(pr.maxKbps, Math.max(KBPS_MIN, Number.isFinite(kbps) ? kbps : pr.kbps)))
}

// ---- What can be carried ----

export interface QualityLimits {
  latency: LiveLatencyMode
  hardware: boolean // a video card encoder (NVIDIA, AMD or Intel) does the encoding
}

// The lowest delay goes up to 1080p only (the delay picker says so); the others carry every preset.
export const ULTRA_LOW_MAX_HEIGHT = 1080

export const HARDWARE_ENCODERS: readonly string[] = ['h264_nvenc', 'h264_amf', 'h264_qsv']
export const isHardwareEncoder = (name: string | null | undefined): boolean => !!name && HARDWARE_ENCODERS.includes(name)

// Why a preset can't be used right now, in plain words; null: it can.
export function presetBlock(pr: LivePreset, lim: QualityLimits): string | null {
  if (lim.latency === 'ultraLow' && pr.height > ULTRA_LOW_MAX_HEIGHT) return 'The lowest delay goes up to 1080p. Pick Low or Normal delay under Details for this size.'
  if (pr.fps === 60 && !lim.hardware) return 'Needs a video card encoder (NVIDIA, AMD or Intel). This PC would use the processor, which can’t keep up at 60 fps.'
  return null
}

export interface QualityChoice {
  id: string
  label: string
  kbps: number
  enabled: boolean
  why: string | null
}

export function presetChoices(lim: QualityLimits): QualityChoice[] {
  return LIVE_PRESETS.map((pr) => {
    const why = presetBlock(pr, lim)
    return { id: pr.id, label: pr.label, kbps: pr.kbps, enabled: !why, why }
  })
}

// The preset a new stream starts with: 1080p30 on a video card, 720p30 on the processor.
export const defaultPreset = (hardware: boolean): LivePreset => presetOf(hardware ? 1080 : 720, 30) as LivePreset

// Steps a size down until the delay mode and the encoder can carry it: first the frame rate (60 to
// 30), then the height. Always lands on a preset.
export function fitPreset(height: number, fps: number, lim: QualityLimits): LivePreset {
  const cur = presetFor(height, fps)
  const order = [...LIVE_PRESETS].reverse()
  // the same rate at a smaller height first, then 30 fps at the same or a smaller height
  const tries = [...order.filter((x) => x.fps === cur.fps && x.height <= cur.height), ...order.filter((x) => x.fps === 30 && x.height <= cur.height)]
  return tries.find((x) => !presetBlock(x, lim)) ?? LIVE_PRESETS[0]
}

// ---- What the encoder is told ----

export const KEYFRAME_SECONDS = 2 // YouTube asks for one every 2 s (never over 4)
export const AUDIO_KBPS = 128 // AAC, stereo
export const AUDIO_HZ = 48000
export const AUDIO_HZ_FALLBACK = 44100 // used at the output only, if YouTube's health says 48 kHz is wrong

// ---- YouTube's stream health, in plain words ----

export interface HealthIssue {
  type: string
  severity: 'info' | 'warning' | 'error'
  words: string
}

const ISSUE_WORDS: Record<string, string> = {
  bitrateLow: 'The bitrate is too low for this size. YouTube may show a blurry picture. Pick a smaller size or check your upload speed.',
  bitrateHigh: 'The bitrate is higher than YouTube advises for this size.',
  gopSizeLong: 'Keyframes are too far apart (YouTube wants one every 2 seconds). Viewers may see buffering.',
  gopSizeShort: 'Keyframes come too often (YouTube wants one every 2 seconds).',
  openGop: 'The video uses open keyframes. YouTube wants closed ones.',
  audioBitrateLow: 'The sound’s bitrate is too low (YouTube wants 128 kbps).',
  audioBitrateHigh: 'The sound’s bitrate is higher than YouTube wants (128 kbps).',
  audioSampleRate: 'The sound’s sample rate isn’t one YouTube likes (44.1 kHz or 48 kHz).',
  audioTooManyChannels: 'The sound has more than two channels (YouTube wants stereo).',
  audioCodec: 'The sound isn’t AAC, which YouTube wants.',
  videoCodec: 'The video isn’t H.264, which YouTube wants.',
  videoCodecMismatch: 'The video type changed from what the stream was set up with.',
  resolutionMismatch: 'The picture size isn’t what the stream key was set up with.',
  frameRateHigh: 'The frame rate is higher than YouTube’s advice for this stream.',
  frameRateMismatch: 'The frame rate isn’t what the stream key was set up with.',
  interlacedVideo: 'The video is interlaced. YouTube wants progressive video.',
  noAudioStream: 'There is no sound in the stream.',
  noVideoStream: 'There is no picture in the stream.',
  multipleVideoStreams: 'The stream carries more than one picture.',
  multipleAudioStreams: 'The stream carries more than one sound track.',
  videoIngestionStarved: 'YouTube isn’t getting the picture fast enough. Check the internet connection or pick a smaller size.',
  videoIngestionFasterThanRealtime: 'The picture is arriving faster than real time.',
  badContainer: 'YouTube can’t read how the stream is packed.',
  channelLayoutMismatch: 'The sound’s channel layout changed.'
}

// One issue YouTube lists in status.healthStatus.configurationIssues, as a short plain line. Unknown
// kinds still say something (their own description, shortened).
export function healthIssueOf(raw: unknown): HealthIssue | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const type = typeof r.type === 'string' ? r.type.slice(0, 60) : ''
  if (!/^[A-Za-z][A-Za-z0-9]{0,59}$/.test(type)) return null
  const sev = r.severity === 'error' || r.severity === 'info' ? r.severity : 'warning'
  const own = typeof r.description === 'string' ? r.description.replace(/<[^>]*>/g, '').trim().slice(0, 200) : ''
  return { type, severity: sev, words: ISSUE_WORDS[type] ?? (own || 'YouTube sees a problem with the stream settings.') }
}

export function healthIssuesOf(raw: unknown): HealthIssue[] {
  const list = Array.isArray(raw) ? raw : []
  const out: HealthIssue[] = []
  for (const it of list.slice(0, 20)) {
    const h = healthIssueOf(it)
    if (h && !out.some((x) => x.type === h.type)) out.push(h)
  }
  return out
}

// ---- The Live tab's view of it ----

export interface LiveQualityView {
  current: string // the preset id in use ("1080p30")
  choices: QualityChoice[]
  kbps: number // what it goes out at
  maxKbps: number
  hardware: boolean // a video card encoder is in use
  encoder: string | null // its short name ("NVIDIA", "Software")
  latency: LiveLatencyMode // the delay mode the stream (or the next stream) uses
  dvr: boolean
  dvrLocked: boolean // live: the rewind choice can't change on this broadcast
  dvrWords: string | null // the plain line under the rewind tick while it is locked
  words: string // one plain line about the size and its bitrate
  applying: string | null // while live: "Changing to 720p30…"
}

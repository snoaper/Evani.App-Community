// Evani.Live Stream's encoder side, without Electron (liveStream.ts runs it; tests and
// scripts/live-stream-check.mjs run it in plain Node):
//
//   - which H.264 encoders this ffmpeg has and which works on this PC (NVIDIA, AMD, Intel,
//     Windows, then the software one), each set for low delay: constant bitrate, no B-frames,
//     no look-ahead, a keyframe every 1–2 s;
//   - the one ffmpeg command per stream: Windows Graphics Capture (ffmpeg's gfxcapture, shrunk
//     on the graphics card) or a test pattern, the burned-in clock and the tagline, desktop audio
//     and the microphone mixed to AAC, sent as FLV over RTMPS;
//   - its progress lines read into numbers, and its errors into plain words;
//   - the ffmpeg build checked: its hash against the published list, LGPL (never a GPL build),
//     and that it has the capture filter;
//   - the delay check: a clock (HHMMSSmmm, local time) burned into the corner, read back from the
//     received picture by matching each digit against pictures of the digits that the same ffmpeg
//     drew with the same font at the same place.
//
// Our own design and code (the research report's "build fresh" answer).

import { createHash } from 'node:crypto'
import type { LiveLatency } from '../shared/liveStream'
import type { LayerId, TiltPlan } from '../shared/liveLayout'
import type { LiveMixer } from '../shared/liveMixer'
import { mixerChains, type MixerInputs } from './liveMixerCore'
import { zoomChain } from './liveZoomCore'
import { AUDIO_HZ, AUDIO_KBPS, KEYFRAME_SECONDS, widthOfHeight } from '../shared/liveQuality'

// ---- Encoders ----

export const ENCODER_ORDER = ['h264_nvenc', 'h264_amf', 'h264_qsv', 'h264_mf', 'libopenh264'] as const
export type EncoderName = (typeof ENCODER_ORDER)[number]
export const ENCODER_LABEL: Record<EncoderName, string> = {
  h264_nvenc: 'NVIDIA',
  h264_amf: 'AMD',
  h264_qsv: 'Intel',
  h264_mf: 'Windows',
  libopenh264: 'Software'
}
export const isEncoderName = (n: unknown): n is EncoderName => typeof n === 'string' && (ENCODER_ORDER as readonly string[]).includes(n)

// The H.264 encoders named in `ffmpeg -hide_banner -encoders`, in our order of preference.
export function encodersIn(text: string): EncoderName[] {
  const found = new Set<string>()
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^\s*V[.A-Z]{5}\s+(\S+)/.exec(line)
    if (m) found.add(m[1])
  }
  return ENCODER_ORDER.filter((n) => found.has(n))
}

export interface EncodeOptions {
  fps: number
  kbps: number
  keyframeS: number // seconds between keyframes
}

// A keyframe every 2 s whatever the delay mode: what YouTube asks for (never more than 4 s; its stream
// health warns of anything else). The lowest delay used 1 s before; YouTube wants 2 s there too.
export const keyframeSeconds = (_latency?: LiveLatency): number => KEYFRAME_SECONDS

// The encoder's settings for a live stream with as little delay as it can do.
export function encoderArgs(name: EncoderName, o: EncodeOptions): string[] {
  const k = `${Math.round(o.kbps)}k`
  const gop = String(Math.max(1, Math.round(o.fps * o.keyframeS)))
  const rate = ['-b:v', k, '-maxrate', k, '-bufsize', k]
  const common = ['-g', gop, '-keyint_min', gop, '-bf', '0', '-pix_fmt', 'nv12']
  if (name === 'h264_nvenc') return ['-c:v', name, '-preset', 'p4', '-tune', 'll', '-rc', 'cbr', ...rate, '-rc-lookahead', '0', '-zerolatency', '1', '-forced-idr', '1', '-profile:v', 'high', ...common]
  if (name === 'h264_amf') return ['-c:v', name, '-usage', 'ultralowlatency', '-quality', 'balanced', '-rc', 'cbr', ...rate, '-profile:v', 'high', ...common]
  if (name === 'h264_qsv') return ['-c:v', name, '-preset', 'veryfast', '-look_ahead', '0', '-async_depth', '1', ...rate, '-profile:v', 'high', ...common]
  if (name === 'h264_mf') return ['-c:v', name, '-hw_encoding', '1', '-rate_control', 'cbr', '-scenario', 'live_streaming', ...rate, ...common]
  // The software one: OpenH264 (Cisco's, BSD), not x264 (GPL).
  return ['-c:v', name, '-rc_mode', 'bitrate', '-allow_skip_frames', '0', ...rate, '-g', gop, '-pix_fmt', 'yuv420p']
}

// A tiny encode (a few black frames, thrown away) that tells whether this encoder runs here: an
// NVIDIA encoder is listed in every build, but only opens with an NVIDIA card.
export function probeEncoderArgs(name: EncoderName): string[] {
  return ['-hide_banner', '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=30', '-frames:v', '5', ...encoderArgs(name, { fps: 30, kbps: 2000, keyframeS: 1 }), '-f', 'null', '-']
}

// ---- Picture size ----

const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2)

// The stream's size: the source's shape, inside a 16:9 box of the chosen height (1080p at most
// for the lowest delay), never bigger than the source itself; even numbers (the encoders need it).
export function fitSize(srcW: number, srcH: number, maxH: number): { width: number; height: number } {
  const w = Number.isFinite(srcW) && srcW > 0 ? srcW : 1920
  const h = Number.isFinite(srcH) && srcH > 0 ? srcH : 1080
  const boxH = Math.max(144, Math.round(maxH))
  const boxW = Math.round((boxH * 16) / 9)
  const s = Math.min(1, boxW / w, boxH / h)
  return { width: Math.max(MIN_SIDE, even(w * s)), height: Math.max(MIN_SIDE, even(h * s)) }
}
// The hardware encoders refuse very small pictures (a thin toolbar window).
export const MIN_SIDE = 160

// ---- The burned-in clock ----

export interface ClockGeometry {
  fontsize: number
  x: number
  y: number
  border: number
  crop: { x: number; y: number; w: number; h: number } // where to read it back from
}

export function clockGeometry(height: number): ClockGeometry {
  const f = Math.max(16, Math.round(height / 24))
  const m = Math.round(f / 2)
  const b = Math.max(2, Math.round(f / 6))
  return { fontsize: f, x: m + b, y: m + b, border: b, crop: { x: 0, y: 0, w: even(m + b * 2 + Math.ceil(f * 0.6 * 9) + m), h: even(m + b * 2 + Math.ceil(f * 1.3)) } }
}

// A path as ffmpeg's filter options want it: forward slashes, the drive's colon and any quote escaped.
export const filterPath = (p: string): string => String(p).replace(/\\/g, '/').replace(/'/g, "\\'").replace(/:/g, '\\:')

export const CLOCK_FILTER = 'drawtext@clock'
export const TAGLINE_FILTER = 'drawtext@tagline'

// The clock: nine digits, hours to milliseconds, white on a black box in the top-left corner.
// `text` is the clock itself, or (for the digit pictures) any other text at the same place.
export function clockFilter(o: { height: number; font: string; on: boolean; text?: string }): string {
  const g = clockGeometry(o.height)
  const text = o.text ?? '%{localtime\\:%H%M%S%3N}'
  return `${CLOCK_FILTER}=fontfile='${filterPath(o.font)}':fontsize=${g.fontsize}:fontcolor=white:box=1:boxcolor=black:boxborderw=${g.border}:x=${g.x}:y=${g.y}:text='${text}':enable=${o.on ? 1 : 0}`
}

// The tagline: one line across the bottom, read from a file ffmpeg looks at again every second
// (so the AI can change it without a restart; an empty file shows nothing).
export function taglineFilter(o: { height: number; font: string; file: string; fps: number }): string {
  const f = Math.max(14, Math.round(o.height / 30))
  const b = Math.max(4, Math.round(f / 2))
  return `${TAGLINE_FILTER}=fontfile='${filterPath(o.font)}':textfile='${filterPath(o.file)}':reload=${Math.max(1, Math.round(o.fps))}:expansion=none:fontsize=${f}:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=${b}:x=${b * 2}:y=h-th-${b * 3}`
}

// What ffmpeg reads on its input to turn the clock on or off while it streams.
export const clockCommand = (on: boolean): string => `c${CLOCK_FILTER} -1 enable ${on ? 1 : 0}\n`

// ---- The capture's command ----
//
// Windows only hands over a new picture when the screen or window changes, and ffmpeg's capture
// never repeats one: a still window would stall the stream. So the capture is its own small
// ffmpeg that writes each new picture (raw NV12 at the stream's size) into the helper's relay
// (liveHelperCore.ts), and the stream's ffmpeg reads the relay at a steady rate, the last picture
// repeated. Changing what is shared restarts only the capture; the stream to YouTube stays up.

// The stream's picture: 16:9 at the chosen height (1280x720 or 1920x1080). Every source is fitted
// inside it with black bars, so switching sources never changes the stream's size.
export function canvasSize(height: number): { width: number; height: number } {
  const h = even(Math.max(144, Math.min(2160, Math.round(height || 1080))))
  return { width: widthOfHeight(h), height: h } // YouTube's widths: 640, 854, 1280, 1920, 2560
}

// cropRight: a screen's right-hand strip left out of the picture (physical pixels): the panels' strip
// while live (src/main/liveStripCore.ts), so only the 16:9 part on the left is streamed.
export type CaptureSource = { kind: 'monitor'; handle: string; cropRight?: number } | { kind: 'window'; handle: string } | { kind: 'test' }

// Windows Graphics Capture's own crop (before it scales), for a screen with a strip kept.
export const cropOption = (video: CaptureSource): string => (video.kind === 'monitor' && video.cropRight && video.cropRight > 0 && video.cropRight < 100_000 ? `:crop_right=${Math.round(video.cropRight)}` : '')

// With a screen layout (src/shared/liveLayout.ts), the capture draws the whole stream picture
// itself: the screen at its place on the background, turned by the tilt when it is on (v360: see
// liveLayout.ts tiltPlan). Each new picture from Windows makes one new frame, so the turn costs
// nothing while the screen is still, and a slow turn can never hold up the stream (the relay keeps
// sending the last frame).
export interface CaptureLayer {
  rect: { x: number; y: number; w: number; h: number } // the screen's flat picture on the stream
  tilt: TiltPlan | null
  background: string // #rrggbb
  // Stacked (a camera or a banner is on): the capture writes the screen as its own see-through
  // picture (RGBA, the whole stream picture, nothing but the screen's pixels opaque) instead of
  // drawing it on the background; the stream stacks it with the other layers (videoGraph).
  stacked?: boolean
}

const ffColour = (hex: string): string => (/^#[0-9a-fA-F]{6}$/.test(hex) ? `0x${hex.slice(1)}` : '0x000000')
const fix = (n: number): string => (Math.round(n * 10000) / 10000).toString()

// The filters that turn the screen's picture (input [c], content size) into the stream picture.
export function layerGraph(o: { layer: CaptureLayer; width: number; height: number }): string {
  const W = even(o.width)
  const H = even(o.height)
  const bg = ffColour(o.layer.background)
  const t = o.layer.tilt
  // Stacked: the screen on a fully see-through picture. Outside the screen (the padding, the corners
  // the tilt opens up) nothing is drawn, no background, no black.
  const seeThrough = (x: number, y: number) => `format=rgba,pad=w=${W}:h=${H}:x=${Math.round(x)}:y=${Math.round(y)}:color=black@0[v]`
  if (!t && o.layer.stacked) return `[c]${seeThrough(o.layer.rect.x, o.layer.rect.y)}`
  if (!t) return `[c]pad=w=${W}:h=${H}:x=${Math.round(o.layer.rect.x)}:y=${Math.round(o.layer.rect.y)}:color=${bg},format=nv12[v]`
  const v360 = `v360=input=flat:output=flat:ih_fov=${fix(t.ihFov)}:iv_fov=${fix(t.ivFov)}:h_fov=${fix(t.hFov)}:v_fov=${fix(t.vFov)}:yaw=${fix(t.deg)}:alpha_mask=0:interp=linear:w=${t.outW}:h=${t.outH}`
  if (o.layer.stacked) {
    return [`[c]format=yuva420p,pad=w=iw+${2 * t.edge}:h=ih+${2 * t.edge}:x=${t.edge}:y=${t.edge}:color=black@0,pad=w=iw+${t.padLeft + t.padRight}:h=ih:x=${t.padLeft}:y=0:color=black@0,${v360},${seeThrough(t.x, t.y)}`].join(';')
  }
  return [
    '[c]split=2[a][b]',
    // the background frame, made from the same picture so both halves keep the same times
    `[a]crop=2:2:0:0,format=yuv420p,drawbox=x=0:y=0:w=2:h=2:color=${bg}:t=fill,pad=w=${W}:h=${H}:x=0:y=0:color=${bg}[base]`,
    `[b]format=yuva420p,pad=w=iw+${2 * t.edge}:h=ih+${2 * t.edge}:x=${t.edge}:y=${t.edge}:color=black@0,pad=w=iw+${t.padLeft + t.padRight}:h=ih:x=${t.padLeft}:y=0:color=black@0,${v360}[t]`,
    `[base][t]overlay=x=${t.x}:y=${t.y}:format=yuv420,format=nv12[v]`
  ].join(';')
}

// What Windows hands over for a screen or window (the graphics card's capture, cursor included), or
// the test picture: w x h, the source's shape kept inside it.
function captureSource(video: CaptureSource, w: number, h: number, fps: number): string {
  if (video.kind === 'test') return `testsrc2=size=${w}x${h}:rate=${fps},realtime`
  if (!isHandle(video.handle)) throw new Error('That isn’t a screen or window Evani.App can share.')
  const which = video.kind === 'monitor' ? `hmonitor=${video.handle}` : `hwnd=${video.handle}`
  return `gfxcapture=${which}:max_framerate=${fps}:capture_cursor=1${cropOption(video)}:width=${w}:height=${h}:resize_mode=scale_aspect:scale_mode=bicubic,hwdownload,format=bgra`
}

// The preview's JPEG: good quality (q 3: small text stays readable; q 5 smudged it), two threads
// once the picture is big (a 1920 x 1080 JPEG takes about 12 ms on one thread, 6 ms on two).
export const previewJpeg = (width: number): string[] => ['-c:v', 'mjpeg', '-q:v', '3', ...(width >= 1280 ? ['-threads', '2'] : [])]

// The Layout panel's moving preview of the shared screen (src/main/liveStageFeedCore.ts): the same
// capture as the stream's (scaled on the graphics card, bicubic: bilinear smudged small text), as
// JPEG pictures (multipart) on stdout. Only the pictures Windows hands over (a still screen sends
// none); never more than `fps` a second.
export function screenFeedArgs(o: { video: CaptureSource; width: number; height: number; fps: number }): string[] {
  const fps = Math.max(1, Math.min(60, Math.round(o.fps)))
  const w = even(o.width)
  const h = even(o.height)
  const src = captureSource(o.video, w, h, fps)
  return ['-hide_banner', '-nostdin', '-loglevel', 'error', '-filter_threads', '1', '-filter_complex', `${src},scale=${w}:${h}:flags=bicubic,format=yuvj420p[v]`, '-map', '[v]', '-fps_mode', 'passthrough', ...previewJpeg(w), '-flush_packets', '1', '-f', 'mpjpeg', 'pipe:1']
}

export function captureArgs(o: { video: CaptureSource; width: number; height: number; fps: number; output: string; layer?: CaptureLayer | null }): string[] {
  const fps = Math.max(1, Math.round(o.fps))
  const layer = o.layer ?? null
  // the picture Windows hands over: the whole stream picture, or just the screen's part of it
  const w = even(layer ? (layer.tilt ? layer.tilt.content.w : layer.rect.w) : o.width)
  const h = even(layer ? (layer.tilt ? layer.tilt.content.h : layer.rect.h) : o.height)
  const src = captureSource(o.video, w, h, fps) + (layer ? '' : ',format=nv12')
  const graph = layer ? `${src}[c];${layerGraph({ layer, width: o.width, height: o.height })}` : `${src}[v]`
  // -flush_packets: each picture goes out whole at once (else its last few KB wait for the next
  // one, and a still window would never arrive).
  return ['-hide_banner', '-nostdin', '-loglevel', 'error', '-filter_threads', layer?.tilt ? '2' : '1', '-filter_complex', graph, '-map', '[v]', '-fps_mode', 'passthrough', '-flush_packets', '1', '-f', 'rawvideo', '-pix_fmt', layer?.stacked ? 'rgba' : 'nv12', '-y', o.output]
}

// A single picture of the background colour, for the stream's base relay when the screen is its own
// layer: the relay repeats it, so the base stays that colour until something else is written.
export function backgroundFrameArgs(o: { width: number; height: number; background: string; output: string }): string[] {
  return ['-hide_banner', '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=${ffColour(o.background)}:s=${even(o.width)}x${even(o.height)}:r=1`, '-frames:v', '1', '-flush_packets', '1', '-f', 'rawvideo', '-pix_fmt', 'nv12', '-y', o.output]
}

// ---- When the shared window or camera goes away (docs/concepts/evani-live-stream-experience.md, theme 1 step 7) ----
//
// Viewers see a Be right back card instead of a frozen picture: one picture written into the relay
// the shared picture came through (the relay repeats it), so only the picture is replaced: the
// camera spot, the banner and the clock stay, each on its own layer. Or, if the owner picks it, the
// last picture (the picker's last thumbnail of it), greyed out.

export const BRB_TITLE = 'Be right back'
export const BRB_SUB = 'The stream is still on. Stay tuned.'
// The wordmark's letters and colours (src/shared/liveBannerDraw.mjs), and Arial Black's advances in ems.
const WORDMARK: [string, string, number][] = [
  ['E', '0xff4fa3', 0.667],
  ['v', '0x2f6bff', 0.667],
  ['a', '0xb6f23a', 0.667],
  ['n', '0xff7a1a', 0.667],
  ['i', '0x8a4dff', 0.333]
]

export interface HoldFrame {
  width: number // the relay's picture
  height: number
  rect?: { x: number; y: number; w: number; h: number } | null // where the shared picture sits (else all of it)
  background: string // #rrggbb around the rect (nv12), or see-through (rgba)
  format: 'nv12' | 'rgba'
  output: string
}

const holdOut = (o: HoldFrame, chain: string, rw: number, rh: number): string => {
  const W = even(o.width)
  const H = even(o.height)
  const r = o.rect ? { x: Math.round(o.rect.x), y: Math.round(o.rect.y) } : { x: 0, y: 0 }
  const pad = rw === W && rh === H ? '' : `,pad=w=${W}:h=${H}:x=${r.x}:y=${r.y}:color=${o.format === 'rgba' ? 'black@0' : ffColour(o.background)}`
  return `${chain},format=${o.format === 'rgba' ? 'rgba' : 'yuv420p'}${pad},format=${o.format}[v]`
}

export function brbFrameArgs(o: HoldFrame & { fonts: { text: string; bold?: string; display?: string } }): string[] {
  const rw = even(o.rect ? o.rect.w : o.width)
  const rh = even(o.rect ? o.rect.h : o.height)
  const F = Math.max(12, Math.round(rh * 0.13))
  const total = WORDMARK.reduce((a, [, , adv]) => a + adv, 0)
  const disp = filterPath(o.fonts.display ?? o.fonts.bold ?? o.fonts.text)
  const bold = filterPath(o.fonts.bold ?? o.fonts.text)
  const text = filterPath(o.fonts.text)
  const wy = Math.round(rh * 0.27)
  let at = 0
  const letters = WORDMARK.map(([ch, col, adv]) => {
    const x = `(w-${Math.round(total * F)})/2+${Math.round(at * F)}`
    at += adv
    return `drawtext=fontfile='${disp}':text='${ch}':fontsize=${F}:fontcolor=${col}:borderw=${Math.max(1, Math.round(F * 0.055))}:bordercolor=0x111111:x=${x}:y_align=baseline:y=${wy + Math.round(F * 0.78)}`
  })
  const ty = wy + Math.round(F * 1.35)
  const title = `drawtext=fontfile='${bold}':text='${BRB_TITLE}':fontsize=${Math.max(10, Math.round(rh * 0.085))}:fontcolor=white:x=(w-text_w)/2:y=${ty}`
  const sub = `drawtext=fontfile='${text}':text='${BRB_SUB}':fontsize=${Math.max(8, Math.round(rh * 0.04))}:fontcolor=0xb9b3d6:x=(w-text_w)/2:y=${ty + Math.round(rh * 0.115)}`
  const chain = [`color=c=0x120d26:s=${rw}x${rh}:r=1`, 'format=rgb24', 'vignette=PI/4', ...letters, title, sub].join(',')
  return ['-hide_banner', '-nostdin', '-loglevel', 'error', '-filter_complex', holdOut(o, chain, rw, rh), '-map', '[v]', '-frames:v', '1', '-flush_packets', '1', '-f', 'rawvideo', '-pix_fmt', o.format, '-y', o.output]
}

// The last picture of what was shared (a JPEG or PNG file), fitted and greyed out.
export function lastFrameArgs(o: HoldFrame & { image: string }): string[] {
  const rw = even(o.rect ? o.rect.w : o.width)
  const rh = even(o.rect ? o.rect.h : o.height)
  const chain = `[0:v]scale=${rw}:${rh}:force_original_aspect_ratio=decrease,pad=${rw}:${rh}:(ow-iw)/2:(oh-ih)/2:color=black,hue=s=0,eq=brightness=-0.18`
  return ['-hide_banner', '-nostdin', '-loglevel', 'error', '-i', o.image, '-filter_complex', holdOut(o, chain, rw, rh), '-map', '[v]', '-frames:v', '1', '-flush_packets', '1', '-f', 'rawvideo', '-pix_fmt', o.format, '-y', o.output]
}

// ---- The stream's command ----

export type VideoSource = CaptureSource | { kind: 'pipe'; path: string; width: number; height: number }

export interface AudioPipe {
  path: string // \\.\pipe\…, raw 32-bit float samples
  rate: number
  channels: number
}

export interface StreamPlan {
  video: VideoSource
  srcWidth: number
  srcHeight: number
  height: number // the chosen stream height (720 or 1080)
  fps: number
  kbps: number
  latency: LiveLatency
  encoder: EncoderName
  encoderExtra?: string[] // after the encoder's own settings: NVIDIA's card number (liveGpuCore.ts encoderStepArgs)
  clock: boolean
  fonts: { mono: string; text: string }
  taglineFile: string | null // null: no tagline line at all
  desktop: AudioPipe | null
  mic: AudioPipe | null
  micDshow?: string | null // a microphone read by ffmpeg itself (DirectShow name) instead of a pipe
  // A network source's sound (another PC's, when a receiver carries one; Evani.Link carries none yet), mixed
  // in after the others. None: the command is exactly as before.
  source?: AudioPipe | null
  // The sound mixer (src/main/liveMixerCore.ts): each sound's volume and mute, ducking, the soundtrack's
  // pipe (`music`). None: the command is exactly as before.
  mixer?: LiveMixer | null
  music?: AudioPipe | null
  // The zoom on the mouse (src/main/liveZoomCore.ts): crop@zoom + scale@zoom on the screen's picture,
  // idle (the whole picture) until the shortcut zooms in.
  zoom?: boolean
  // The intro video (a file): full frame over everything, its sound mixed in at `volume` (1 = as
  // recorded, up to 2). When it ends the normal picture shows again in the same running stream.
  intro?: IntroInput | null
  output: string // rtmp(s)://… or a file (tests)
  format?: string // default flv
  audioKbps?: number // AAC: 128 (YouTube's advice)
  audioHz?: 44100 | 48000 // the output's sample rate (48000; 44100 only if YouTube's health asks for it)
  // With a layout that has a camera or a banner: the picture (video, the background colour) with
  // the camera, the screen and the banner stacked over it in the owner's order, each from its own
  // relay. None: the stream is built as it always was.
  stack?: StreamStack
}

export interface OverlayInput {
  path: string // the relay's out pipe
  width: number
  height: number
  fps: number
  x: number
  y: number
  on?: boolean // false: there, but hidden (shown again with stackEnableCommands)
  // The camera's pictures: NV12 (a solid picture the spot's size) or RGBA (the stream's whole picture,
  // see-through, the camera at its top-left: a new spot size then needs no new stream). Default NV12.
  format?: 'nv12' | 'rgba'
}
// The layers over the picture. camera: raw NV12 or RGBA (its `format`); screen and banner: raw RGBA,
// see-through. order: back to front. A layer with no input isn't there at all.
export interface StreamStack {
  order: readonly LayerId[]
  camera?: OverlayInput | null
  screen?: OverlayInput | null
  banner?: OverlayInput | null
}

// Layers in the order their relays are opened (inputs 1, 2, 3): camera, screen, banner.
export const STACK_INPUTS: readonly LayerId[] = ['camera', 'screen', 'banner']
export const stackPresent = (st: Pick<StreamStack, 'camera' | 'screen' | 'banner'>): LayerId[] => STACK_INPUTS.filter((id) => !!st[id])

// ffmpeg can't re-wire a running graph, so every layer has an overlay at every stacking place
// (slot 1 = the back); only the one whose turn it is for that slot is switched on, the others pass
// the picture through. Changing the order is switching them on and off over stdin: no restart.
export const overlayName = (id: LayerId, slot: number): string => `overlay@${id}${slot}`

// The layers that are there, back to front.
export const stackSlots = (order: readonly LayerId[], present: readonly LayerId[]): LayerId[] => {
  const seen = order.filter((id, i) => present.includes(id) && order.indexOf(id) === i)
  return [...seen, ...present.filter((id) => !seen.includes(id))]
}

// Which overlay is switched on, for every layer that is there (`on` has a key for each) at every
// stacking place: { 'camera1': false, 'screen1': true, ... }.
export type StackState = Record<string, boolean>
export function stackEnableState(order: readonly LayerId[], on: Partial<Record<LayerId, boolean>>): StackState {
  const present = STACK_INPUTS.filter((id) => on[id] !== undefined)
  const slots = stackSlots(order, present)
  const state: StackState = {}
  slots.forEach((_, i) => {
    for (const id of present) state[`${id}${i + 1}`] = !!on[id] && slots[i] === id
  })
  return state
}

// What ffmpeg reads on its input to show, hide or re-stack the layers while it streams. ffmpeg takes
// one command line every 0.1 s, so with `from` (what it was last told) only the overlays that change
// are sent, the ones going on first: a swap of two layers is four lines, under half a second, and
// nothing is ever missing from the picture in between.
export function stackEnableCommands(order: readonly LayerId[], on: Partial<Record<LayerId, boolean>>, from?: StackState | null): string {
  const now = stackEnableState(order, on)
  const line = (key: string, v: boolean) => {
    const m = /^(camera|screen|banner)(\d)$/.exec(key) as RegExpExecArray
    return `c${overlayName(m[1] as LayerId, Number(m[2]))} -1 enable ${v ? 1 : 0}\n`
  }
  const keys = Object.keys(now).filter((k) => !from || from[k] !== now[k])
  return [...keys.filter((k) => now[k]), ...keys.filter((k) => !now[k])].map((k) => line(k, now[k])).join('')
}

// Move one layer (every one of its overlays).
export function stackMoveCommands(id: LayerId, slots: number, at: { x: number; y: number }): string {
  const lines: string[] = []
  for (let i = 1; i <= slots; i++) lines.push(`c${overlayName(id, i)} -1 x ${Math.round(at.x)}\nc${overlayName(id, i)} -1 y ${Math.round(at.y)}\n`)
  return lines.join('')
}

// The camera spot while live (its layer is the whole picture, see-through, the camera at its
// top-left): the spot goes exactly where and as big as the layout wants it (`want`: liveLayout.ts
// layoutPixels, the same numbers the Layout preview draws). A new place is a command to the running
// stream; a new size means the camera's capture restarts at that size (`resize`). Never the stream.
export function cameraSpotChange(cur: { x: number; y: number; w: number; h: number }, want: { x: number; y: number; w: number; h: number }, slots: number): { rect: { x: number; y: number; w: number; h: number }; resize: boolean; commands: string } {
  const rect = { x: Math.round(want.x), y: Math.round(want.y), w: want.w, h: want.h }
  const resize = rect.w !== cur.w || rect.h !== cur.h
  const commands = rect.x !== Math.round(cur.x) || rect.y !== Math.round(cur.y) ? stackMoveCommands('camera', slots, rect) : ''
  return { rect, resize, commands }
}

const isHandle = (h: string) => /^\d{1,20}$/.test(h)

// The picture: captured on the graphics card at the stream's size (keeping the source's shape),
// then brought down as NV12 for the clock, the tagline and the encoder.
export function videoGraph(p: StreamPlan): { graph: string; width: number; height: number } {
  const { width, height } = p.video.kind === 'pipe' ? { width: even(p.video.width), height: even(p.video.height) } : fitSize(p.srcWidth, p.srcHeight, p.height)
  const fps = Math.round(p.fps)
  let src: string
  const st = p.stack
  const present = st ? stackPresent(st) : []
  const stacked = p.video.kind === 'pipe' && !!st && present.length > 0
  // the zoom acts on the screen's picture: the main relay, or the screen's own layer when it has one
  const zoomOnBase = !!p.zoom && p.video.kind === 'pipe' && !(stacked && present.includes('screen'))
  const zoomAt = (fmt: string) => `format=${fmt}${zoomOnBase ? `,${zoomChain(width, height)}` : ''}`
  if (p.video.kind === 'pipe') src = `[0:v]${zoomAt('nv12')}`
  else if (p.video.kind === 'test') src = `testsrc2=size=${width}x${height}:rate=${fps},format=nv12`
  else {
    if (!isHandle(p.video.handle)) throw new Error('That isn’t a screen or window Evani.App can share.')
    const which = p.video.kind === 'monitor' ? `hmonitor=${p.video.handle}` : `hwnd=${p.video.handle}`
    src = `gfxcapture=${which}:max_framerate=${fps}:capture_cursor=1${cropOption(p.video)}:width=${width}:height=${height}:resize_mode=scale_aspect:scale_mode=bicubic,hwdownload,format=bgra,fps=${fps},format=nv12`
  }
  const parts = [src, clockFilter({ height, font: p.fonts.mono, on: p.clock })]
  if (p.taglineFile) parts.push(taglineFilter({ height, font: p.fonts.text, file: p.taglineFile, fps }))
  if (!stacked || !st) return { graph: `${parts.join(',')}[vout]`, width, height }
  // The picture, then the layers over it in the owner's order; the clock and the tagline on top of
  // everything (the delay check reads the clock).
  const chain: string[] = [`[0:v]${zoomAt('yuv420p')}[b0]`]
  const n = present.length
  const slots = stackSlots(st.order, present)
  const alphaOf = (id: LayerId) => id !== 'camera' || p.stack?.camera?.format === 'rgba'
  present.forEach((id, k) => {
    const alpha = alphaOf(id)
    const zoom = p.zoom && id === 'screen' ? `,${zoomChain(width, height)}` : ''
    chain.push(`[${k + 1}:v]format=${alpha ? 'yuva420p' : 'yuv420p'}${zoom},split=${n}${Array.from({ length: n }, (_, i) => `[${id}_${i + 1}]`).join('')}`)
  })
  let cur = '[b0]'
  for (let slot = 1; slot <= n; slot++) {
    for (const id of present) {
      const o = st[id] as OverlayInput
      const out = `[s${slot}_${id}]`
      const showing = o.on !== false && slots[slot - 1] === id
      chain.push(`${cur}[${id}_${slot}]${overlayName(id, slot)}=x=${Math.round(o.x)}:y=${Math.round(o.y)}:eof_action=repeat:format=yuv420${alphaOf(id) ? ':alpha=straight' : ''}:enable=${showing ? 1 : 0}${out}`)
      cur = out
    }
  }
  chain.push(`${cur}${['format=nv12', ...parts.slice(1)].join(',')}[vout]`)
  return { graph: chain.join(';'), width, height }
}

// ---- The intro video ----

export interface IntroInput {
  file: string
  volume: number // 0..2 (0-200 %)
  from?: number // seconds into the file (a restart mid-intro carries on where it was)
  audio?: boolean // the file has sound (default true)
}

export const INTRO_OVERLAY = 'overlay@intro'
export const INTRO_VOLUME = 'volume@intro'
export const introVolume = (v: unknown): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : 1
  return Math.round(Math.min(2, Math.max(0, n)) * 100) / 100
}

// The intro's input (read at its own pace, -re), its picture fitted full frame over the stream's,
// and its sound through a volume filter that can be changed while it runs (introVolumeCommand).
export function introParts(
  intro: IntroInput,
  index: number,
  size: { width: number; height: number },
  fps: number,
  audioIndex: number
): { input: string[]; video: (graph: string) => string; audio: string | null } {
  const from = intro.from && intro.from > 0 ? ['-ss', intro.from.toFixed(2)] : []
  const input = ['-re', ...from, '-thread_queue_size', '512', '-i', intro.file]
  const { width: w, height: h } = size
  const video = (graph: string) =>
    `${graph.replace(/\[vout\]$/, '[vbase]')};[${index}:v]scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black,fps=${fps},format=yuv420p[introv];[vbase][introv]${INTRO_OVERLAY}=x=0:y=0:eof_action=pass:format=yuv420:enable=1,format=nv12[vout]`
  const audio = intro.audio === false ? null : `[${index}:a]${INTRO_VOLUME}=volume=${introVolume(intro.volume)},aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${audioIndex}]`
  return { input, video, audio }
}

// While it streams: the intro's volume (ffmpeg's command input, as the layers use).
export const introVolumeCommand = (v: number): string => `c${INTRO_VOLUME} -1 volume ${introVolume(v)}\n`
// Stop the intro now: hidden and silent (the file runs out unseen); the stream goes on.
export const introStopCommands = (): string => `c${INTRO_OVERLAY} -1 enable 0\nc${INTRO_VOLUME} -1 volume 0\n`

// Every argument of the one ffmpeg process that captures, encodes and sends the stream.
// Inputs: the audio pipes (or a silent track: YouTube wants sound in every stream); the picture
// comes from the filter graph itself. ffmpeg's own input stays open for `q` (stop) and the clock.
export function buildStreamArgs(p: StreamPlan): string[] {
  const { graph } = videoGraph(p)
  // ffmpeg takes one command line per period: re-stacking, the mixer and the zoom need 0.1 s
  const quick = stackPresent(p.stack ?? {}).length > 0 || !!p.mixer || !!p.zoom
  const args = ['-hide_banner', '-loglevel', 'warning', '-progress', 'pipe:1', '-stats_period', quick ? '0.1' : '1', '-nostats']
  const audio: string[] = []
  let n = 0
  if (p.video.kind === 'pipe') {
    // The relay's steady pictures: raw NV12, counted at the stream's rate (the relay keeps time).
    args.push('-thread_queue_size', '64', '-probesize', '32', '-analyzeduration', '0', '-f', 'rawvideo', '-pix_fmt', 'nv12', '-video_size', `${even(p.video.width)}x${even(p.video.height)}`, '-framerate', String(Math.round(p.fps)), '-i', p.video.path)
    n = 1
    // the layers' relays (the same steady clock as the picture's)
    for (const [o, fmt] of [[p.stack?.camera, p.stack?.camera?.format === 'rgba' ? 'rgba' : 'nv12'], [p.stack?.screen, 'rgba'], [p.stack?.banner, 'rgba']] as const) {
      if (!o) continue
      args.push('-thread_queue_size', '64', '-probesize', '32', '-analyzeduration', '0', '-f', 'rawvideo', '-pix_fmt', fmt, '-video_size', `${even(o.width)}x${even(o.height)}`, '-framerate', String(Math.round(o.fps)), '-i', o.path)
      n++
    }
  }
  let mixN = 0 // the mix's inputs are [a0] .. [a<mixN - 1>]; `audio` may hold more chains than that
  const pipeArgs = (a: AudioPipe) => args.push('-thread_queue_size', '1024', '-f', 'f32le', '-ar', String(a.rate), '-ac', String(a.channels), '-i', a.path)
  const dshowArgs = (name: string) => args.push('-thread_queue_size', '1024', '-f', 'dshow', '-audio_buffer_size', '50', '-i', `audio=${name}`)
  const pipeIn = (a: AudioPipe) => {
    pipeArgs(a)
    audio.push(`[${n++}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${mixN++}]`)
  }
  if (p.mixer) {
    // The mixer: the same inputs in the same order as without it (so the sum is the same), each sound
    // through its own volume, the desktop ducked by the microphone, then the soundtrack (liveMixerCore.ts).
    const at: MixerInputs = { desktop: null, mic: null, music: null }
    const labels = { desktop: '', mic: '', music: '' }
    if (p.desktop) {
      pipeArgs(p.desktop)
      at.desktop = n++
      labels.desktop = `a${mixN++}`
    }
    if (p.mic) pipeArgs(p.mic)
    else if (p.micDshow) dshowArgs(p.micDshow)
    if (p.mic || p.micDshow) {
      at.mic = n++
      labels.mic = `a${mixN++}`
    }
    if (p.source) pipeIn(p.source)
    if (p.music) {
      pipeArgs(p.music)
      at.music = n++
      labels.music = `a${mixN++}`
    }
    audio.push(...mixerChains(p.mixer, at, labels))
  } else {
    if (p.desktop) pipeIn(p.desktop)
    if (p.mic) pipeIn(p.mic)
    else if (p.micDshow) {
      dshowArgs(p.micDshow)
      audio.push(`[${n++}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${mixN++}]`)
    }
    if (p.source) pipeIn(p.source)
  }
  if (!mixN) {
    args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo')
    audio.push(`[${n++}:a]aformat=sample_fmts=fltp:channel_layouts=stereo[a0]`)
    mixN = 1
  }
  let fullGraph = graph
  if (p.intro) {
    // after the silent track (if any), so the mix never ends when the intro does
    const intro = introParts(p.intro, n++, videoGraph(p), Math.round(p.fps), mixN)
    args.push(...intro.input)
    fullGraph = intro.video(graph)
    if (intro.audio) {
      audio.push(intro.audio)
      mixN++
    }
  }
  const mix = mixN > 1 ? `;${Array.from({ length: mixN }, (_, i) => `[a${i}]`).join('')}amix=inputs=${mixN}:duration=longest:normalize=0[aout]` : ''
  const aOut = mixN > 1 ? '[aout]' : '[a0]'
  args.push('-filter_complex', [fullGraph, ...audio].join(';') + mix)
  args.push('-map', '[vout]', '-map', aOut)
  args.push(...encoderArgs(p.encoder, { fps: p.fps, kbps: p.kbps, keyframeS: keyframeSeconds(p.latency) }), ...(p.encoderExtra ?? []))
  args.push('-fps_mode', 'cfr', '-r', String(Math.round(p.fps)))
  args.push('-c:a', 'aac', '-b:a', `${p.audioKbps ?? AUDIO_KBPS}k`, '-ar', String(p.audioHz ?? AUDIO_HZ), '-ac', '2')
  args.push('-max_muxing_queue_size', '1024', '-flush_packets', '1')
  args.push('-f', p.format ?? 'flv')
  if ((p.format ?? 'flv') === 'flv') args.push('-flvflags', 'no_duration_filesize')
  args.push(p.output)
  return args
}

// ---- Progress ----

export interface FfmpegProgress {
  frame: number
  fps: number
  kbps: number
  dropped: number
  duplicated: number
  outTimeS: number
  speed: number
  ended: boolean
}

// `-progress pipe:1` writes key=value lines, a block at a time, each ending with progress=….
export function createProgressReader(onBlock: (p: FfmpegProgress) => void) {
  let buf = ''
  let cur: Record<string, string> = {}
  const num = (v: string | undefined) => {
    const n = parseFloat(String(v ?? '').replace(/[^\d.+-eE]/g, ''))
    return Number.isFinite(n) ? n : 0
  }
  return {
    feed(chunk: string | Buffer) {
      buf += String(chunk)
      if (buf.length > 64 * 1024) buf = buf.slice(-16 * 1024)
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        const eq = line.indexOf('=')
        if (eq <= 0) continue
        const key = line.slice(0, eq).trim()
        const value = line.slice(eq + 1).trim()
        cur[key] = value
        if (key === 'progress') {
          const outUs = num(cur.out_time_us) || num(cur.out_time_ms)
          onBlock({
            frame: num(cur.frame),
            fps: num(cur.fps),
            kbps: /N\/A/.test(cur.bitrate ?? '') ? 0 : num(cur.bitrate),
            dropped: num(cur.drop_frames),
            duplicated: num(cur.dup_frames),
            outTimeS: outUs / 1e6,
            speed: num(cur.speed),
            ended: value === 'end'
          })
          cur = {}
        }
      }
    }
  }
}

// ffmpeg's last words, in plain ones.
export function ffmpegProblem(stderr: string): string {
  const s = String(stderr ?? '')
  if (/Frame Dimension less than the minimum|dimension.*too small/i.test(s)) return 'That window is too small to stream. Pick a bigger window or a whole screen.'
  if (/Connection refused|Cannot open connection|Connection timed out|Network is unreachable|Failed to resolve hostname/i.test(s)) return 'Couldn’t reach YouTube’s stream server. Check the internet connection.'
  if (/Server returned 4\d\d|Unauthorized|Forbidden|Server error: Unauthorized/i.test(s)) return 'YouTube didn’t accept the stream key. Sign in again or make a new broadcast.'
  if (/Broken pipe|End of file|Error number -10053|Connection reset|I\/O error|Input\/output error/i.test(s)) return 'The connection to YouTube dropped.'
  if (/gfxcapture|Windows\.Graphics\.Capture|capture item|Failed to create capture/i.test(s)) return 'Windows wouldn’t let Evani.App capture that screen or window (it may have closed).'
  if (/No NVENC capable devices|InitializeEncoder failed|Cannot load nvcuda|AMF.*fail|MFX|Error while opening encoder/i.test(s)) return 'The video encoder couldn’t start.'
  if (/No such file or directory/i.test(s)) return 'A file ffmpeg needed wasn’t there.'
  const last = s
    .split(/\r?\n/)
    .map((l) => l.replace(/^\[[^\]]*\]\s*/, '').trim())
    .filter(Boolean)
    .pop()
  return last ? `The stream stopped: ${last.slice(0, 200)}` : 'The stream stopped.'
}

// ---- The ffmpeg build ----

// BtbN's LGPL build of FFmpeg 9.0 for 64-bit Windows: only LGPL parts (OpenH264, not x264), with
// Windows Graphics Capture. Downloaded on the owner's click; its hash is checked against the
// list published with it, then its licence and filters.
export const FFMPEG_ZIP = 'ffmpeg-n9.0-latest-win64-lgpl-9.0.zip'
export const FFMPEG_DIR_IN_ZIP = 'ffmpeg-n9.0-latest-win64-lgpl-9.0'
export const FFMPEG_RELEASE = 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/'
export const FFMPEG_MAX_ZIP_BYTES = 400 * 1024 * 1024

// "sha256  name" lines → name → hash (lower case).
export function parseChecksums(text: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(\S+)\s*$/.exec(line.trim())
    if (m) out.set(m[2], m[1].toLowerCase())
  }
  return out
}

export const sha256Hex = (data: Buffer | Uint8Array): string => createHash('sha256').update(data).digest('hex')

// The tool said nothing at all: it was cut off before it answered (slow to start after a restart, a
// virus scan of its file, a PC busy streaming). That says nothing about its licence, so it is checked
// again shortly (retry: true) instead of being turned away. (2026-12-08: "This ffmpeg doesn't say it is
// LGPL" refused Go live for 9 minutes after a restart; the same tool passed its next check.)
export const TOOL_NO_ANSWER = 'The streaming tool was slow to answer; checking it again in a moment.'

// The build's own words about itself: `ffmpeg -version` (its configure line) and `ffmpeg -L`.
// `retry`: no answer came (TOOL_NO_ANSWER), not a verdict about the build.
export function licenceCheck(versionText: string, licenceText: string): { ok: true } | { ok: false; why: string; retry?: true } {
  const v = String(versionText ?? '')
  const l = String(licenceText ?? '')
  if (!v.trim()) return { ok: false, why: TOOL_NO_ANSWER, retry: true }
  if (/--enable-gpl\b/.test(v)) return { ok: false, why: 'This ffmpeg is a GPL build; Evani.App only uses the LGPL one.' }
  if (/--enable-nonfree\b/.test(v)) return { ok: false, why: 'This ffmpeg has non-free parts; Evani.App only uses the LGPL one.' }
  if (/--enable-libx26[45]\b/.test(v)) return { ok: false, why: 'This ffmpeg includes x264 or x265 (GPL).' }
  if (!l.trim()) return { ok: false, why: TOOL_NO_ANSWER, retry: true }
  if (!/GNU Lesser General Public License/i.test(l)) return { ok: false, why: 'This ffmpeg doesn’t say it is LGPL.' }
  return { ok: true }
}

// How long the tool's check waits for each of its answers: the first start after a restart can take
// 15 s or more on a busy PC (measured 14 s on 2026-12-08).
export const TOOL_ANSWER_MS = 60_000

// When to check the tool again after it didn't answer: soon, then less often; null once it has had
// its tries (it stays "not ready" with its plain words, and Check again still works).
export function toolRetryDelayMs(attempt: number): number | null {
  const steps = [10_000, 30_000, 60_000, 120_000, 300_000, 300_000]
  return attempt >= 0 && attempt < steps.length ? steps[attempt] : null
}

// The ffmpeg that lists this PC's cameras (DirectShow): the checked one once it is ready; before that
// (being checked, or its check got no answer) the one on disk, so the camera list never waits on the
// licence and encoder checks, which listing cameras doesn't need. Never one turned away for its licence.
export function deviceListTool(o: { readyPath: string | null; candidate: string; candidateExists: boolean; refused: boolean }): string | null {
  if (o.readyPath) return o.readyPath
  return !o.refused && o.candidateExists && o.candidate ? o.candidate : null
}

export const hasFilter = (filtersText: string, name: string): boolean => new RegExp(`^\\s*[.A-Z|]{2,4}\\s+${name}\\s`, 'm').test(String(filtersText ?? ''))

// ---- Reading the clock back ----

// The digit pictures: one frame per digit, each showing that digit nine times at the clock's
// place, cropped to the clock's corner, in gray (one byte a pixel), from the same ffmpeg and font.
export function templateArgs(o: { height: number; width: number; font: string }): string[] {
  const g = clockGeometry(o.height)
  const nine = Array.from({ length: 9 }, () => '%{eif\\:n\\:d}').join('')
  const vf = [clockFilter({ height: o.height, font: o.font, on: true, text: nine }), `crop=${g.crop.w}:${g.crop.h}:${g.crop.x}:${g.crop.y}`, 'format=gray'].join(',')
  return ['-hide_banner', '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=gray:s=${o.width}x${o.height}:r=10`, '-frames:v', '10', '-vf', vf, '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1']
}

export interface ClockTemplates {
  w: number
  h: number
  y0: number
  y1: number // the rows the digits use (inclusive)
  cells: { x0: number; x1: number }[] // nine, left to right (x1 exclusive)
  digits: Uint8Array[] // ten pictures, w*h each
}

const INK = 128

export function makeClockTemplates(raw: Uint8Array, w: number, h: number): ClockTemplates {
  const size = w * h
  if (raw.length < size * 10) throw new Error('The digit pictures are incomplete.')
  const digits = Array.from({ length: 10 }, (_, d) => raw.subarray(d * size, (d + 1) * size))
  let xs = w
  let xe = -1
  let y0 = h
  let y1 = -1
  for (const t of digits)
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++)
        if (t[y * w + x] > INK) {
          if (x < xs) xs = x
          if (x > xe) xe = x
          if (y < y0) y0 = y
          if (y > y1) y1 = y
        }
  if (xe < xs || y1 < y0) throw new Error('The digit pictures are blank.')
  const adv = (xe - xs + 1) / 9
  const cells = Array.from({ length: 9 }, (_, i) => ({ x0: Math.round(xs + i * adv), x1: Math.round(xs + (i + 1) * adv) }))
  return { w, h, y0, y1, cells, digits }
}

export interface ClockReading {
  text: string // the nine digits read
  msOfDay: number
  worst: number // the weakest digit's margin (0 = a guess, 1 = certain)
}

// One received picture (the same crop, gray): each of the nine digits is the template it differs
// least from. Null when it isn't a clock (nothing matches well, or the time can't be).
export function readClock(t: ClockTemplates, frame: Uint8Array, minMargin = 0.12): ClockReading | null {
  const r = readDigits(t, frame)
  if (!r || r.worst < minMargin) return null
  const { text, worst } = r
  const hh = Number(text.slice(0, 2))
  const mm = Number(text.slice(2, 4))
  const ss = Number(text.slice(4, 6))
  const ms = Number(text.slice(6, 9))
  if (hh > 23 || mm > 59 || ss > 59) return null
  return { text, msOfDay: ((hh * 60 + mm) * 60 + ss) * 1000 + ms, worst }
}

// The nine digits as they look, with the weakest digit's margin (no check that they are a time).
export function readDigits(t: ClockTemplates, frame: Uint8Array): { text: string; worst: number } | null {
  if (frame.length < t.w * t.h) return null
  let text = ''
  let worst = 1
  for (const c of t.cells) {
    let best = Infinity
    let second = Infinity
    let bestD = -1
    for (let d = 0; d < 10; d++) {
      const tp = t.digits[d]
      let sad = 0
      for (let y = t.y0; y <= t.y1; y++) {
        const row = y * t.w
        for (let x = c.x0; x < c.x1; x++) sad += Math.abs(frame[row + x] - tp[row + x])
      }
      if (sad < best) {
        second = best
        best = sad
        bestD = d
      } else if (sad < second) second = sad
    }
    const margin = second > 0 ? (second - best) / second : 0
    if (margin < worst) worst = margin
    text += String(bestD)
  }
  return { text, worst }
}

export const DAY_MS = 86_400_000
export const msOfDay = (d: Date): number => ((d.getHours() * 60 + d.getMinutes()) * 60 + d.getSeconds()) * 1000 + d.getMilliseconds()

// How long ago the clock was drawn, across midnight too. Negative when the reading is ahead of now
// (a misread or a clock change), which callers drop.
export function clockDelayMs(stampMsOfDay: number, nowMsOfDay: number): number {
  let d = (nowMsOfDay - stampMsOfDay) % DAY_MS
  if (d < 0) d += DAY_MS
  return d > DAY_MS / 2 ? d - DAY_MS : d
}

// The middle of several readings: one odd frame doesn't move it.
export function median(values: readonly number[]): number | null {
  const v = values.filter((n) => Number.isFinite(n)).sort((a, b) => a - b)
  if (!v.length) return null
  const mid = Math.floor(v.length / 2)
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2
}

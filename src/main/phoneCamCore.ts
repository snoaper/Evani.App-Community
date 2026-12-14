// The pure parts of the phone camera for Evani.Live Stream (src/main/phoneCam.ts runs them):
//
//   - the capability manifest the phone camera server prints (android/phonecam/, Probe.java),
//     checked with zod, and what it turns into: the lenses to offer (each with the frame rates the
//     phone really delivered when tested), the controls, and plain lines on what the phone can do.
//     Every choice comes from the phone's own answers, so a phone is never offered what it can't do;
//   - `adb devices -l`, USB phones only (no network or emulators);
//   - the packet stream from the phone ("EVCM" header, then pts/flags, length, data: CameraStream.java);
//   - this PC's own cameras and microphones as ffmpeg (DirectShow) lists them;
//   - the ffmpeg commands: a phone's or webcam's picture into the stream's picture relay, and the
//     test video (the phone's own compressed video copied as it is, plus the picked microphone).
// Pure: no Electron (tests/phoneCam.test.mjs).

import { z } from 'zod'
import { PC_CAMERA_WORDS, phoneSourceId, webcamSourceId, type CamChoice, type CamControls, type PcCameraNote } from '../shared/phoneCam'

// ---- The manifest ----

const num = z.number().finite()
const pair = z.tuple([num, num])

const lensSchema = z.object({
  id: z.string().max(12),
  focalMm: z.array(num).max(8).default([]),
  sensorMm: pair.optional(),
  activePx: pair.optional(),
  error: z.string().max(400).optional()
})

const cameraSchema = z.object({
  id: z.string().regex(/^\d{1,3}$/),
  error: z.string().max(2000).optional(),
  facing: z.enum(['back', 'front', 'external', 'unknown']).default('unknown'),
  level: z.number().int().optional(),
  logical: z.boolean().default(false),
  physical: z.array(lensSchema).max(12).default([]),
  focalMm: z.array(num).max(8).default([]),
  sensorMm: pair.optional(),
  sensorOrientation: z.number().int().default(0),
  videoSizes: z.array(z.object({ w: z.number().int().positive(), h: z.number().int().positive(), maxFps: z.number().int().nonnegative() })).max(80).default([]),
  highSpeed: z.array(z.object({ w: z.number().int(), h: z.number().int(), fps: z.array(pair).max(20) })).max(20).default([]),
  aeFpsRanges: z.array(pair).max(40).default([]),
  zoom: pair.optional(),
  afModes: z.array(z.number().int()).max(20).default([]),
  awbModes: z.array(z.number().int()).max(20).default([]),
  videoStabilization: z.array(z.number().int()).max(10).default([]),
  ois: z.array(z.number().int()).max(10).default([]),
  evRange: pair.optional(),
  evStep: num.optional(),
  isoRange: pair.optional(),
  torch: z.boolean().default(false),
  manualFocus: z.boolean().default(false),
  dynamicRange: z.array(z.string().max(40)).max(20).default([]),
  extensions: z.array(z.string().max(40)).max(20).default([]),
  measured: z.record(z.string(), z.object({ ok: z.boolean(), fps: num.optional(), why: z.string().max(400).optional() })).default({})
})

const encoderSchema = z.object({
  name: z.string().max(200),
  codec: z.enum(['h264', 'h265']),
  hardware: z.boolean(),
  fhd30: z.boolean(),
  fhd60: z.boolean(),
  uhd30: z.boolean().default(false),
  maxKbps: z.number().int().nonnegative().default(0)
})

export const manifestSchema = z.object({
  version: z.literal(1),
  model: z.string().max(100),
  maker: z.string().max(100).default(''),
  android: z.string().max(20).default(''),
  sdk: z.number().int(),
  cameras: z.array(cameraSchema).max(40),
  encoders: z.array(encoderSchema).max(60).default([])
})

export type PhoneManifest = z.infer<typeof manifestSchema>
export type ManifestCamera = z.infer<typeof cameraSchema>

export function parseManifest(output: string): { ok: true; manifest: PhoneManifest } | { ok: false; error: string } {
  const line = output.split(/\r?\n/).find((l) => l.startsWith('EVANI_MANIFEST '))
  if (!line) {
    const err = output.split(/\r?\n/).find((l) => l.startsWith('EVANI_ERROR '))
    return { ok: false, error: err ? err.slice(12).trim().slice(0, 300) : 'The phone didn’t answer the camera check.' }
  }
  let json: unknown
  try {
    json = JSON.parse(line.slice(15))
  } catch {
    return { ok: false, error: 'The phone’s camera check came back garbled.' }
  }
  const r = manifestSchema.safeParse(json)
  if (!r.success) return { ok: false, error: `The phone’s camera check didn’t make sense (${r.error.issues[0]?.path.join('.') || 'shape'}).` }
  return { ok: true, manifest: r.data }
}

// ---- What a phone can do ----

const MIN_SDK = 31

// The 35 mm equivalent of a lens (how wide it looks), from its focal length and sensor size.
export function equivMm(focal: number | undefined, sensor: [number, number] | undefined): number | null {
  if (!focal || !sensor || sensor[0] <= 0 || sensor[1] <= 0) return null
  return (focal * 43.27) / Math.hypot(sensor[0], sensor[1])
}

const hasH264 = (m: PhoneManifest, fps: number) => m.encoders.some((e) => e.codec === 'h264' && e.hardware && (fps >= 50 ? e.fhd60 : e.fhd30))

// The frame rates a camera really gives at Full HD: 30 when it says so (and the test, if run, got
// close), 60 only when the phone's own test delivered at least 57 and the phone can compress it.
export function fpsOf(m: PhoneManifest, c: ManifestCamera): number[] {
  const fhd = c.videoSizes.find((s) => s.w === 1920 && s.h === 1080)
  const out: number[] = []
  for (const fps of [30, 60]) {
    if (!c.aeFpsRanges.some(([lo, hi]) => hi >= fps && lo <= fps)) continue
    if (fhd && fhd.maxFps && fhd.maxFps < fps) continue
    if (!hasH264(m, fps)) continue
    const t = c.measured[String(fps)]
    if (t && (!t.ok || (t.fps ?? 0) < fps * 0.95)) continue
    if (!t && fps > 30) continue // 60 only when tested
    out.push(fps)
  }
  return out
}

export interface LensPlan {
  choice: CamChoice
  cameraId: string
  zoom: number | null
  width: number
  height: number
}

const niceZoom = (z: number): number => {
  for (const n of [0.5, 0.6, 1, 2, 3, 4, 5, 10]) if (Math.abs(z - n) / n < 0.12) return n
  return Math.round(z * 10) / 10
}
const zoomWord = (z: number) => `${z}×`

// The lenses to offer: the back camera's own lenses (ultra-wide, main, telephotos) reached through its
// zoom, so switching lens never restarts the camera; then the other cameras (front ones) that aren't
// one of those lenses again.
export function lensesOf(m: PhoneManifest, serial: string, group: string): LensPlan[] {
  if (m.sdk < MIN_SDK) return []
  const plans: LensPlan[] = []
  const usable = m.cameras.filter((c) => !c.error)
  const sizeOf = (c: ManifestCamera) => {
    if (c.videoSizes.some((s) => s.w === 1920 && s.h === 1080)) return { width: 1920, height: 1080 }
    if (c.videoSizes.some((s) => s.w === 1280 && s.h === 720)) return { width: 1280, height: 720 }
    return null
  }
  const coveredFocal: { facing: string; mm: number }[] = []
  for (const c of usable) {
    const size = sizeOf(c)
    const fps = fpsOf(m, c)
    if (!size || !fps.length) continue
    const mainEq = equivMm(c.focalMm[0], c.sensorMm)
    if (c.logical && c.physical.length > 1 && c.zoom && mainEq) {
      const lenses = c.physical
        .filter((p) => !p.error)
        .map((p) => ({ p, eq: equivMm(p.focalMm[0], p.sensorMm) }))
        .filter((x): x is { p: (typeof c.physical)[number]; eq: number } => x.eq !== null)
        .sort((a, b) => a.eq - b.eq)
      const seen = new Set<number>()
      for (const { p, eq } of lenses) {
        const raw = eq / mainEq
        const z = Math.max(c.zoom[0], Math.min(c.zoom[1], raw < 1 ? c.zoom[0] : niceZoom(raw)))
        const zr = Math.round(z * 100) / 100
        if (seen.has(zr)) continue
        seen.add(zr)
        coveredFocal.push({ facing: c.facing, mm: p.focalMm[0] })
        const name = zr < 0.95 ? 'Ultra-wide' : Math.abs(zr - 1) < 0.05 ? 'Main camera' : 'Telephoto'
        const facingWord = c.facing === 'front' ? 'Front ' : ''
        plans.push({
          cameraId: c.id,
          zoom: Math.abs(zr - 1) < 0.05 ? null : zr,
          ...size,
          choice: { id: phoneSourceId(serial, c.id, Math.abs(zr - 1) < 0.05 ? null : zr), kind: 'phone', title: `${facingWord}${name} (${zoomWord(niceZoom(zr))})`, group, fps, facing: c.facing === 'unknown' ? undefined : c.facing }
        })
      }
      continue
    }
    if (coveredFocal.some((x) => x.facing === c.facing && c.focalMm[0] !== undefined && Math.abs(x.mm - c.focalMm[0]) < 0.05)) continue
    // Two cameras facing the same way (a wide and a closer selfie camera): named by how wide they look.
    const eq = equivMm(c.focalMm[0], c.sensorMm)
    const others = usable.filter((o) => o.facing === c.facing && o !== c && !o.logical).map((o) => equivMm(o.focalMm[0], o.sensorMm) ?? 0)
    const base = c.facing === 'front' ? 'Front camera' : c.facing === 'external' ? 'Plugged-in camera' : 'Back camera'
    const title = others.length && eq ? `${base} (${others.every((o) => eq < o) ? 'wide' : others.every((o) => eq > o) ? 'closer' : `${Math.round(eq)} mm`})` : base
    plans.push({ cameraId: c.id, zoom: null, ...size, choice: { id: phoneSourceId(serial, c.id, null), kind: 'phone', title, group, fps, facing: c.facing === 'unknown' ? undefined : c.facing } })
  }
  return plans
}

const AWB: Record<number, string> = { 1: 'Auto', 2: 'Warm light (bulbs)', 3: 'Fluorescent', 5: 'Daylight', 6: 'Cloudy', 4: 'Warm fluorescent', 7: 'Twilight', 8: 'Shade' }

export function controlsOf(m: PhoneManifest, cameraId: string): CamControls | null {
  const c = m.cameras.find((x) => x.id === cameraId && !x.error)
  if (!c) return null
  return {
    zoom: c.zoom && c.zoom[1] > c.zoom[0] ? [c.zoom[0], c.zoom[1]] : null,
    ev: c.evRange && c.evRange[1] > c.evRange[0] ? [c.evRange[0], c.evRange[1]] : null,
    evStep: c.evStep ?? 1,
    stabilise: c.videoStabilization.includes(1) || c.ois.includes(1),
    focusLock: c.afModes.includes(1),
    torch: c.torch,
    whiteBalance: c.awbModes.filter((x) => AWB[x]).sort((a, b) => a - b).map((mode) => ({ mode, label: AWB[mode] }))
  }
}

// What the phone can do, in plain words (the panel's "What this phone can do").
export function summaryOf(m: PhoneManifest, plans: LensPlan[]): string[] {
  const out: string[] = []
  if (m.sdk < MIN_SDK) return [`Android ${m.android}: too old (needs Android 12 or later).`]
  const back = plans.filter((p) => p.choice.facing !== 'front')
  const front = plans.filter((p) => p.choice.facing === 'front')
  const words = (ps: LensPlan[]) => ps.map((p) => `${p.choice.title} up to ${Math.max(...p.choice.fps)} fps`).join(', ')
  if (back.length) out.push(`Back: ${words(back)}.`)
  if (front.length) out.push(`Front: ${words(front)}.`)
  const hevc = m.encoders.some((e) => e.codec === 'h265' && e.hardware && e.fhd30)
  out.push(`The phone compresses the video itself (H.264${hevc ? '; H.265 too' : ''}), so this PC only shows it.`)
  const main = m.cameras.find((c) => !c.error && c.facing === 'back')
  if (main) {
    const extras = [main.videoStabilization.includes(1) || main.ois.includes(1) ? 'stabilisation' : '', main.evRange ? 'exposure' : '', main.afModes.includes(1) ? 'focus lock' : '', main.awbModes.length > 1 ? 'white balance' : '', main.torch ? 'torch' : ''].filter(Boolean)
    if (extras.length) out.push(`Controls: ${extras.join(', ')}.`)
    if (main.dynamicRange.some((d) => d !== 'SDR')) out.push('HDR video (HLG) exists on this phone, but the stream stays standard (SDR) so this PC never has to convert colours.')
    if (main.extensions.length) out.push('Night, HDR and portrait modes only work for photos, so they aren’t offered for video.')
  }
  return out
}

const NAMES: Record<string, string> = {
  'SM-S928': 'Galaxy S24 Ultra',
  'SM-S926': 'Galaxy S24+',
  'SM-S921': 'Galaxy S24',
  'SM-S938': 'Galaxy S25 Ultra',
  'SM-S936': 'Galaxy S25+',
  'SM-S931': 'Galaxy S25',
  'SM-S918': 'Galaxy S23 Ultra',
  'SM-S916': 'Galaxy S23+',
  'SM-S911': 'Galaxy S23',
  'SM-G991': 'Galaxy S21',
  'SM-G998': 'Galaxy S21 Ultra'
}

export function phoneName(model: string): string {
  const m = model.trim().replace(/_/g, '-')
  const key = Object.keys(NAMES).find((k) => m.toUpperCase().startsWith(k))
  return key ? NAMES[key] : m.slice(0, 60) || 'Android phone'
}

// ---- adb ----

export interface AdbDevice {
  serial: string
  state: 'device' | 'unauthorized' | 'offline' | 'other'
  model: string
}

// USB phones only: an emulator ("emulator-5554") or a network phone ("192.168.1.5:5555") is left out.
export function parseAdbDevices(text: string): AdbDevice[] {
  const out: AdbDevice[] = []
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Za-z0-9._-]{1,64})\s+(device|unauthorized|offline|\S+)(.*)$/.exec(line.trim())
    if (!m || line.startsWith('List of devices') || m[1].startsWith('emulator-')) continue
    const model = /\bmodel:(\S+)/.exec(m[3])?.[1] ?? ''
    const state = m[2] === 'device' || m[2] === 'unauthorized' || m[2] === 'offline' ? m[2] : 'other'
    out.push({ serial: m[1], state, model })
  }
  return out.slice(0, 8)
}

// The phone camera server's command line (run with `adb -s <serial> shell`): every value checked.
export const PHONE_JAR = '/data/local/tmp/evani-phonecam.jar'
const SOCKET = /^evani_[a-z]{3}_[a-f0-9]{8,32}$/

export function cameraCommand(o: { socket: string; cameraId: string; width: number; height: number; fps: number; codec: 'h264' | 'h265'; kbps: number; zoom: number | null; stabilise: boolean; ev: number; torch: boolean }): string[] {
  if (!SOCKET.test(o.socket)) throw new Error('bad socket name')
  if (!/^\d{1,3}$/.test(o.cameraId)) throw new Error('bad camera id')
  const int = (n: number, lo: number, hi: number) => String(Math.round(Math.max(lo, Math.min(hi, n))))
  const args = [`CLASSPATH=${PHONE_JAR}`, 'app_process', '/', 'app.evani.phonecam.Main', 'camera', `socket=${o.socket}`, `camera=${o.cameraId}`, `width=${int(o.width, 160, 3840)}`, `height=${int(o.height, 120, 2160)}`, `fps=${int(o.fps, 1, 60)}`, `codec=${o.codec === 'h265' ? 'h265' : 'h264'}`, `kbps=${int(o.kbps, 500, 60000)}`, `ev=${int(o.ev, -40, 40)}`]
  if (o.zoom !== null && Number.isFinite(o.zoom)) args.push(`zoom=${Math.max(0.1, Math.min(100, o.zoom)).toFixed(2)}`)
  if (o.stabilise) args.push('stab=1')
  if (o.torch) args.push('torch=1')
  return args
}

export function micCommand(socket: string): string[] {
  if (!SOCKET.test(socket)) throw new Error('bad socket name')
  return [`CLASSPATH=${PHONE_JAR}`, 'app_process', '/', 'app.evani.phonecam.Main', 'mic', `socket=${socket}`]
}

export const probeCommand = (test: boolean): string[] => [`CLASSPATH=${PHONE_JAR}`, 'app_process', '/', 'app.evani.phonecam.Main', 'probe', ...(test ? ['test=1'] : [])]

export const PHONE_MIC_FORMAT = { rate: 48000, channels: 2 } // MicStream.java: raw float samples

// ---- The packet stream ----

export interface StreamHeader {
  codec: 'h264' | 'h265'
  width: number
  height: number
  fps: number
}

export interface StreamPacket {
  config: boolean // codec set-up (SPS/PPS): needed before the first picture
  key: boolean
  ptsUs: number
  data: Buffer
}

const HEADER_BYTES = 20
const MAX_PACKET = 8 * 1024 * 1024

// Reads CameraStream.java's stream: the header once, then packets. A bad stream throws.
export function createPacketReader(onHeader: (h: StreamHeader) => void, onPacket: (p: StreamPacket) => void): { feed: (chunk: Buffer) => void } {
  let buf: Buffer = Buffer.alloc(0)
  let header: StreamHeader | null = null
  return {
    feed(chunk: Buffer) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
      if (!header) {
        if (buf.length < HEADER_BYTES) return
        if (buf.toString('latin1', 0, 4) !== 'EVCM' || buf[4] !== 1) throw new Error('That isn’t Evani.App’s phone camera stream.')
        header = { codec: buf[5] === 1 ? 'h265' : 'h264', width: buf.readUInt32BE(8), height: buf.readUInt32BE(12), fps: buf.readUInt32BE(16) }
        buf = buf.subarray(HEADER_BYTES)
        onHeader(header)
      }
      while (buf.length >= 12) {
        const len = buf.readUInt32BE(8)
        if (len > MAX_PACKET) throw new Error('The phone sent a packet that is far too big.')
        if (buf.length < 12 + len) break
        const hi = buf.readUInt32BE(0)
        const lo = buf.readUInt32BE(4)
        const config = (hi & 0x80000000) !== 0
        const key = (hi & 0x40000000) !== 0
        const ptsUs = (hi & 0x3fffffff) * 0x100000000 + lo
        onPacket({ config, key, ptsUs, data: Buffer.from(buf.subarray(12, 12 + len)) })
        buf = buf.subarray(12 + len)
      }
    }
  }
}

// ---- Why a camera stopped, in the panel's plain words (the raw reason goes to the log) ----

export const CAMERA_IN_USE = 'Another app is using this camera (such as Windows Camera or Phone Link). Close it, then press Try again.'
export const CAMERA_PRIVACY_OFF = 'The phone’s camera is turned off in its privacy settings. Turn it on, then press Try again.'

// The phone server's reasons (CameraStream.java: Camera2's in-use, max-cameras and disconnected
// errors, or its exception text such as "Too many cameras already open"), ffmpeg's for a busy webcam,
// a browser's NotReadableError, and who holds the phone's camera (cameraHolderOf).
export function cameraStopWords(raw: string): string {
  if (/privacy settings|CAMERA_DISABLED|camera is disabled/i.test(raw)) return CAMERA_PRIVACY_OFF
  if (/in use|too many cameras|max(imum)?[ _]?cameras|taken by another app|another app|held by|evicted|ERROR_CAMERA_DISCONNECTED|CAMERA_DISCONNECTED|camera device.*disconnected|busy|Could not run graph|I\/O error|0x800705aa|NotReadableError/i.test(raw)) return CAMERA_IN_USE
  return raw
}

// Which app holds the phone's camera now, from `adb shell dumpsys media.camera` (null: none, or only
// this app's own camera server). Only the current state counts, not the "previous open session" part.
export function cameraHolderOf(dumpsys: string): string | null {
  const now = dumpsys.split(/\*+\s*Dumpsys from previous open session/i)[0]
  // Each "Device N is open." entry lists its client a few lines on (after a priority line on Android 16).
  for (const part of now.split(/(?=Device \d+ is (?:open|closed))/).slice(1)) {
    if (!/^Device \d+ is open/.test(part)) continue
    const pkg = /^\s*Client package: (\S+)/m.exec(part.split(/\n\s*CameraDeviceClient/)[0])?.[1]
    if (pkg && pkg !== 'com.android.shell') return pkg
  }
  return null
}

// ---- The preview socket (src/main/phoneCam.ts serves it; src/renderer/src/phoneCamPreview.ts reads it) ----

// Who may open the preview socket, besides knowing its secret address: this app's own window
// (http://evani.localhost in the Rust app, a file or app page in the Electron one) and pages served
// on this computer; never a website. *.localhost always means this computer.
export function previewOriginAllowed(origin: string): boolean {
  if (!/^https?:/i.test(origin)) return true // no Origin, "null", file:, the app's own schemes
  let host: string
  try {
    host = new URL(origin).hostname.toLowerCase()
  } catch {
    return false
  }
  return host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '[::1]'
}

// Binary messages: 1 + JSON (a stream header), 2 + flags(1: config, 2: key frame) + pts(8) + data.
export const previewHeaderMessage = (h: StreamHeader): Buffer => Buffer.concat([Buffer.from([1]), Buffer.from(JSON.stringify(h))])
export function previewPacketMessage(p: StreamPacket): Buffer {
  const head = Buffer.alloc(10)
  head[0] = 2
  head[1] = (p.config ? 1 : 0) | (p.key ? 2 : 0)
  head.writeBigUInt64BE(BigInt(Math.max(0, Math.floor(p.ptsUs))), 2)
  return Buffer.concat([head, p.data])
}

// ---- This PC's cameras and microphones (ffmpeg -list_devices true -f dshow -i dummy) ----

export function parseDshowDevices(text: string): { video: string[]; audio: string[] } {
  const video: string[] = []
  const audio: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const m = /\]\s+"([^"]{1,200})"\s+\((video|audio|none)\)/.exec(line)
    if (!m || /[\u0000-\u001f]/.test(m[1])) continue
    if (m[2] === 'video') video.push(m[1])
    else if (m[2] === 'audio') audio.push(m[1])
  }
  return { video: [...new Set(video)].slice(0, 20), audio: [...new Set(audio)].slice(0, 20) }
}

// Did ffmpeg finish its device answer? A whole answer ends with its "exit requested" / "Error opening
// input" words (or says it could not enumerate any). A run cut off by its time limit, killed, or that
// never started says nothing about the cameras.
export function dshowFinished(text: string): boolean {
  return /Immediate exit requested|Error opening input|Could not enumerate (video|audio) (only )?devices/i.test(String(text ?? ''))
}

// The camera (and microphone) list after one look. Only a finished answer replaces the list: a cut-off
// or failed look keeps the last one (the camera that "isn't plugged in" on air, 2026-12-08: on a busy PC
// the 10 s look was cut off, the empty answer emptied the list, and the stream turned its camera spot
// off). A camera the stream or a preview has open stays listed even if one answer leaves it out.
export function nextDeviceList(
  prev: { video: readonly string[]; audio: readonly string[] },
  look: { text: string; cutOff: boolean },
  inUse: readonly string[] = []
): { video: string[]; audio: string[]; kept: boolean } {
  if (look.cutOff || !dshowFinished(look.text)) return { video: [...prev.video], audio: [...prev.audio], kept: true }
  const d = parseDshowDevices(look.text)
  const video = [...d.video]
  for (const n of inUse) if (n && prev.video.includes(n) && !video.includes(n)) video.push(n)
  return { video, audio: d.audio, kept: false }
}

// Windows' camera switches (Settings › Privacy & security › Camera), read with `reg query <key> /v
// Value`: 'Allow', 'Deny' or unknown. Evani.App only reads them, never changes them.
export interface WindowsCameraSwitches {
  device?: string | null // "Camera access", for the whole computer
  user?: string | null // "Let apps access your camera", for this user
  desktopApps?: string | null // "Let desktop apps access your camera" (Evani.App is a desktop app)
}
export const WINDOWS_CAMERA_KEYS: Record<keyof WindowsCameraSwitches, string> = {
  device: 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\webcam',
  user: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\webcam',
  desktopApps: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\webcam\\NonPackaged'
}
// The "Value" in a `reg query … /v Value` answer (null: not there).
export function regValueOf(text: string): string | null {
  return /^\s*Value\s+REG_SZ\s+(\S+)\s*$/im.exec(String(text ?? ''))?.[1] ?? null
}
// Does Windows stop desktop apps (Evani.App among them) from using the camera? Unknown counts as not.
export function windowsBlocksCamera(s: WindowsCameraSwitches): boolean {
  return [s.device, s.user, s.desktopApps].some((v) => String(v ?? '').trim().toLowerCase() === 'deny')
}

// How this PC's cameras were last looked for: with a tool or not, whether ffmpeg answered, Windows' switch.
export interface WebcamLook {
  tool: boolean
  listed: boolean
  blocked: boolean
}
// The Camera picker's plain line for this PC's own cameras (the words: PC_CAMERA_WORDS). Windows'
// switch comes first: with it off, cameras may still be listed, but none of them would open.
export function webcamNote(look: WebcamLook, count: number): PcCameraNote {
  if (look.blocked) return { state: 'blocked', note: PC_CAMERA_WORDS.blocked }
  if (count > 0) return { state: 'ok', note: '' }
  if (!look.tool) return { state: 'no-tool', note: PC_CAMERA_WORDS['no-tool'] }
  if (!look.listed) return { state: 'looking', note: PC_CAMERA_WORDS.looking }
  return { state: 'none', note: PC_CAMERA_WORDS.none }
}

export function webcamChoices(names: string[]): CamChoice[] {
  return names.map((n) => ({ id: webcamSourceId(n), kind: 'webcam' as const, title: n, group: 'This PC', fps: [30] }))
}

// ---- ffmpeg commands ----

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2)

// The picture fitted into the stream's canvas with black bars (as every source is), turned if asked.
// With `canvas` (the camera spot, src/main/liveStream.ts): that fitted w x h picture at the top-left
// of a see-through canvas (RGBA), so the spot's layer is always the canvas size and a new spot size
// restarts only this capture, never the stream (the stream moves the layer to the spot's place).
export interface CamCanvas {
  width: number
  height: number
}
export function fitFilter(w: number, h: number, turn: boolean, canvas?: CamCanvas | null): string {
  const W = even(w)
  const H = even(h)
  const fit = `${turn ? 'hflip,vflip,' : ''}scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=bicubic,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black`
  if (!canvas) return `${fit},format=nv12`
  return `${fit},format=rgba,pad=${Math.max(W, even(canvas.width))}:${Math.max(H, even(canvas.height))}:0:0:color=black@0`
}
const camPixFmt = (canvas?: CamCanvas | null): string => (canvas ? 'rgba' : 'nv12')

// A phone's compressed video (on stdin, as the phone sent it) decoded on the graphics card where it
// can be, and written as raw pictures into the stream's relay. The phone did the hard part
// (capture and compression); this only unpacks and fits it.
export function phoneCaptureArgs(o: { codec: 'h264' | 'h265'; width: number; height: number; turn: boolean; output: string; canvas?: CamCanvas | null }): string[] {
  return ['-hide_banner', '-nostdin', '-loglevel', 'error', '-hwaccel', 'auto', '-fflags', 'nobuffer', '-flags', 'low_delay', '-probesize', '32', '-analyzeduration', '0', '-use_wallclock_as_timestamps', '1', '-f', o.codec === 'h265' ? 'hevc' : 'h264', '-i', 'pipe:0', '-vf', fitFilter(o.width, o.height, o.turn, o.canvas), '-fps_mode', 'passthrough', '-flush_packets', '1', '-f', 'rawvideo', '-pix_fmt', camPixFmt(o.canvas), '-y', o.output]
}

export function webcamCaptureArgs(o: { name: string; width: number; height: number; fps: number; turn: boolean; output: string; canvas?: CamCanvas | null }): string[] {
  if (/["\u0000-\u001f]/.test(o.name)) throw new Error('bad camera name')
  return ['-hide_banner', '-nostdin', '-loglevel', 'error', '-f', 'dshow', '-rtbufsize', '64M', '-framerate', String(Math.round(o.fps)), '-i', `video=${o.name}`, '-vf', fitFilter(o.width, o.height, o.turn, o.canvas), '-fps_mode', 'passthrough', '-flush_packets', '1', '-f', 'rawvideo', '-pix_fmt', camPixFmt(o.canvas), '-y', o.output]
}

// A webcam's small live preview: 8 JPEG pictures a second, each with its length (multipart).
export function webcamPreviewArgs(name: string): string[] {
  if (/["\u0000-\u001f]/.test(name)) throw new Error('bad camera name')
  return ['-hide_banner', '-nostdin', '-loglevel', 'error', '-f', 'dshow', '-rtbufsize', '32M', '-i', `video=${name}`, '-vf', 'fps=8,scale=640:-2', '-q:v', '7', '-f', 'mpjpeg', 'pipe:1']
}

export type TestAudio = { kind: 'pipe'; path: string; rate: number; channels: number } | { kind: 'dshow'; name: string } | null

// The test video: the phone's own compressed video copied into an MP4 as it is (nothing re-made on
// this PC), with the picked microphone; or a webcam's picture, compressed with the stream's encoder.
//
// The phone's video comes in on stdin as MPEG-TS (createClipVideoFeed below), carrying the phone's
// own capture times, so ffmpeg never has to invent them. It must not stamp the pictures with the PC
// clock as it reads them (-use_wallclock_as_timestamps): with a live microphone alongside, those
// stamps always run ahead of the microphone's, ffmpeg keeps holding the picture back to stay in step,
// and only a few pictures in a hundred reach the file (the frozen test video, 2026-10-25).
//
// The clip starts when the sound does. The microphone is opened first; the picture's times count from
// the moment its first sample was taken (for this PC's microphone, the start ffmpeg reports for it,
// micStartOf; for the phone's, the moment ffmpeg connects to it), so both streams start at 0 and
// last the full length. ffmpeg's "info" level is what reports that start.
export function testRecordArgs(o: { video: { kind: 'phone'; codec: 'h264' | 'h265' } | { kind: 'webcam'; name: string; encoder: string[] }; audio: TestAudio; seconds: number; output: string }): string[] {
  const phone = o.video.kind === 'phone'
  const args = ['-hide_banner', '-nostdin', '-nostats', '-loglevel', phone ? 'info' : 'error']
  const audioArgs: string[] = []
  if (o.audio?.kind === 'pipe') audioArgs.push('-thread_queue_size', '1024', '-f', 'f32le', '-ar', String(o.audio.rate), '-ac', String(o.audio.channels), '-i', o.audio.path)
  else if (o.audio?.kind === 'dshow') {
    if (/["\u0000-\u001f]/.test(o.audio.name)) throw new Error('bad microphone name')
    audioArgs.push('-thread_queue_size', '1024', '-f', 'dshow', '-audio_buffer_size', '50', '-i', `audio=${o.audio.name}`)
  }
  if (o.video.kind === 'phone') {
    args.push(...audioArgs, '-thread_queue_size', '1024', '-f', 'mpegts', '-analyzeduration', '500000', '-i', 'pipe:0')
    args.push('-map', `${o.audio ? 1 : 0}:v:0`)
    if (o.audio) args.push('-map', '0:a:0', '-c:a', 'aac', '-b:a', '160k', '-ar', '48000')
    args.push('-c:v', 'copy')
  } else {
    if (/["\u0000-\u001f]/.test(o.video.name)) throw new Error('bad camera name')
    args.push('-f', 'dshow', '-rtbufsize', '64M', '-i', `video=${o.video.name}`, ...audioArgs, '-map', '0:v:0')
    if (o.audio) args.push('-map', '1:a:0', '-c:a', 'aac', '-b:a', '160k', '-ar', '48000')
    args.push(...o.video.encoder, '-pix_fmt', 'yuv420p')
  }
  args.push('-t', String(Math.max(1, Math.min(60, Math.round(o.seconds)))), '-movflags', '+faststart', '-y', o.output)
  return args
}

// When this PC's microphone took its first sample, in microseconds on this PC's high-resolution clock
// (DirectShow stamps sound with QueryPerformanceCounter, as process.hrtime reads it), from ffmpeg's
// report on its first input: "Input #0, dshow, from 'audio=…':" then "  Duration: N/A, start: 1005811.158000".
export function micStartOf(ffmpegLog: string): number | null {
  const m = /Input #0, dshow,[^\n]*\r?\n\s*Duration:[^\n]*?start: (\d+(?:\.\d+)?)/.exec(ffmpegLog)
  if (!m) return null
  const us = Math.round(Number(m[1]) * 1e6)
  return Number.isFinite(us) && us > 0 ? us : null
}

// ---- The test video's picture: the phone's packets in MPEG-TS, with the phone's own times ----

const TS_VIDEO_PID = 0x100
const TS_PMT_PID = 0x1000

let crcTable: Uint32Array | null = null
// CRC-32/MPEG-2 (the PAT's and PMT's check sum).
export function crc32Mpeg2(b: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let i = 0; i < 256; i++) {
      let c = i << 24
      for (let k = 0; k < 8; k++) c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1
      crcTable[i] = c >>> 0
    }
  }
  let crc = 0xffffffff
  for (const x of b) crc = ((crc << 8) ^ crcTable[((crc >>> 24) ^ x) & 0xff]) >>> 0
  return crc >>> 0
}

const withCrc = (section: number[]): Buffer => {
  const s = Buffer.from(section)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32Mpeg2(s))
  return Buffer.concat([s, crc])
}

// Writes one stream of compressed video (Annex-B, as the phone sends it) as MPEG-TS: a PAT and PMT
// before every key frame, then each picture as one PES with its time (90 kHz; no B-frames, so the
// decode time is the show time). `ptsUs` must not go backwards.
export function createMpegTsWriter(codec: 'h264' | 'h265'): { picture: (data: Buffer, ptsUs: number, key: boolean) => Buffer } {
  const cc = new Map<number, number>()
  const next = (pid: number) => {
    const c = cc.get(pid) ?? 0
    cc.set(pid, (c + 1) & 15)
    return c
  }
  const pat = withCrc([0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00, 0x00, 0x01, 0xe0 | (TS_PMT_PID >> 8), TS_PMT_PID & 0xff])
  const pmt = withCrc([0x02, 0xb0, 0x12, 0x00, 0x01, 0xc1, 0x00, 0x00, 0xe0 | (TS_VIDEO_PID >> 8), TS_VIDEO_PID & 0xff, 0xf0, 0x00, codec === 'h265' ? 0x24 : 0x1b, 0xe0 | (TS_VIDEO_PID >> 8), TS_VIDEO_PID & 0xff, 0xf0, 0x00])
  const psi = (pid: number, section: Buffer): Buffer => {
    const p = Buffer.alloc(188, 0xff)
    p[0] = 0x47
    p[1] = 0x40 | (pid >> 8)
    p[2] = pid & 0xff
    p[3] = 0x10 | next(pid)
    p[4] = 0 // pointer field
    section.copy(p, 5)
    return p
  }
  const ts33 = (n: number) => Math.max(0, Math.round(n)) % 2 ** 33
  const ptsField = (pts: number): Buffer => {
    const hi = Math.floor(pts / 2 ** 30) & 0x07 // bits 32..30
    const mid = Math.floor(pts / 2 ** 15) & 0x7fff // bits 29..15
    const lo = pts & 0x7fff // bits 14..0
    return Buffer.from([0x21 | (hi << 1), mid >> 7, ((mid & 0x7f) << 1) | 1, lo >> 7, ((lo & 0x7f) << 1) | 1])
  }
  const pcrField = (base: number, key: boolean): Buffer => {
    // flags (PCR, random access on a key frame), then 33-bit base, 6 reserved bits, 9-bit extension 0.
    const b = Buffer.alloc(7)
    b[0] = 0x10 | (key ? 0x40 : 0)
    const top = Math.floor(base / 2) // bits 32..1
    b.writeUInt32BE(top >>> 0, 1)
    b[5] = ((base & 1) << 7) | 0x7e
    b[6] = 0
    return b
  }
  return {
    picture(data, ptsUs, key) {
      const pts = ts33((ptsUs * 9) / 100)
      const pes = Buffer.concat([Buffer.from([0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 0x05]), ptsField(pts), data])
      const out: Buffer[] = key ? [psi(0, pat), psi(TS_PMT_PID, pmt)] : []
      for (let at = 0, first = true; at < pes.length; first = false) {
        const body = first ? pcrField(pts, key) : null
        const take = Math.min(184 - (body ? 1 + body.length : 0), pes.length - at)
        const afTotal = 184 - take // the adaptation field, with its length byte; 0: none
        const p = Buffer.alloc(188, 0xff)
        p[0] = 0x47
        p[1] = (first ? 0x40 : 0) | (TS_VIDEO_PID >> 8)
        p[2] = TS_VIDEO_PID & 0xff
        p[3] = (afTotal > 0 ? 0x30 : 0x10) | next(TS_VIDEO_PID)
        if (afTotal > 0) {
          p[4] = afTotal - 1
          if (afTotal > 1) {
            if (body) body.copy(p, 5)
            else p[5] = 0x00
          }
        }
        pes.copy(p, 4 + afTotal, at, at + take)
        at += take
        out.push(p)
      }
      return Buffer.concat(out)
    }
  }
}

// What the test video takes from the phone's packet stream, as MPEG-TS for ffmpeg's stdin: nothing
// until begin(zeroUs) and a key frame taken after that moment (with the codec set-up in front of it),
// then every picture with its time on the clip's timeline, in microseconds after zeroUs (the sound's
// first sample, on this PC's clock nowUs; null: the first picture's own moment). The first picture is
// always at 0, shown from the very start; the rest at the moment they were taken. The phone's clock is
// mapped onto this PC's by the shortest gap seen between a picture's time on the phone and its arrival
// here, frozen at the first picture so the times only ever go forwards.
export interface ClipVideoFeed {
  packet: (p: StreamPacket) => void
  begin: (zeroUs: number | null) => void
  started: () => boolean
  pictures: () => number
}

export function createClipVideoFeed(o: { codec: 'h264' | 'h265'; nowUs: () => number; config?: Buffer | null; write: (b: Buffer) => void }): ClipVideoFeed {
  const ts = createMpegTsWriter(o.codec)
  let config: Buffer | null = o.config ?? null
  let offset = Infinity // this PC's clock minus the phone's, at its shortest
  let begun = false
  let zero: number | null = null
  let last = -1
  let count = 0
  return {
    begin(zeroUs) {
      begun = true
      zero = zeroUs
    },
    packet(p) {
      if (p.config) {
        config = p.data
        return
      }
      if (count === 0) {
        offset = Math.min(offset, o.nowUs() - p.ptsUs)
        if (!begun || !p.key || !config) return
        const taken = p.ptsUs + offset
        // A key frame taken before the sound started would put the picture ahead of it: wait for the next.
        if (zero !== null && taken < zero - 20_000) return
        if (zero === null) zero = taken
      }
      // The first picture at 0; the rest when taken, always forwards (a phone clock hiccup: one 90 kHz
      // tick, 11.1 us, after the picture before).
      const t = count === 0 ? 0 : Math.max(p.ptsUs + offset - (zero as number), last + 12)
      last = t
      // The set-up goes in front of the first picture only, as the phone sent it.
      o.write(ts.picture(count === 0 && config ? Buffer.concat([config, p.data]) : p.data, t, p.key))
      count++
    },
    started: () => count > 0,
    pictures: () => count
  }
}

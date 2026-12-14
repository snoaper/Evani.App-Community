// Cameras for Evani.Live Stream (the Camera panel in LiveStreamPanel.tsx; the pure parts are
// phoneCamCore.ts and src/shared/phoneCam.ts):
//
//   - a phone plugged in with a USB cable: Evani.App copies its small camera server
//     (android/phonecam/, built to resources/android/evani-phonecam.jar) to the phone and runs it as
//     the adb shell user, so no app is installed. It asks the phone what each camera can really do
//     (the manifest, cached per phone), and streams the picked camera: the phone captures and
//     compresses (H.264, in hardware), adb forwards the packets through the cable, and this PC only
//     shows them (WebCodecs in the window) and, when live, unpacks them into the stream's picture
//     relay. Nothing goes over the network; no drivers;
//   - this PC's own webcams (DirectShow, through the streaming tool's ffmpeg);
//   - the phone's microphone (raw samples over the same cable) as a microphone choice;
//   - a short test video: the phone's own compressed video copied into an MP4 as it is, with the
//     picked microphone, played back in the panel.
// With no phone, no adb or a phone that can't do it, the panel says so in plain words and nothing
// else changes. A test copy of Evani.App (headless) never touches adb or a camera.

import { app } from 'electron'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  EMPTY_TEST,
  NO_ADB_NOTE,
  NO_PHONE_NOTE,
  OFFLINE_NOTE,
  OLD_ANDROID_NOTE,
  UNAUTHORIZED_NOTE,
  kbpsFor,
  phoneMicId,
  phoneMicSerial,
  phoneSourceOf,
  webcamNameOf,
  type CamChoice,
  type CamSettings,
  type CameraView,
  type PhoneEntry,
  type TestVideoView
} from '../shared/phoneCam'
import {
  PHONE_JAR,
  PHONE_MIC_FORMAT,
  cameraCommand,
  controlsOf,
  createClipVideoFeed,
  createPacketReader,
  lensesOf,
  micStartOf,
  micCommand,
  parseAdbDevices,
  nextDeviceList,
  parseManifest,
  phoneCaptureArgs,
  phoneName,
  cameraHolderOf,
  cameraStopWords,
  previewHeaderMessage as headerMessage,
  previewOriginAllowed,
  previewPacketMessage as packetMessage,
  probeCommand,
  summaryOf,
  testRecordArgs,
  webcamCaptureArgs,
  webcamChoices,
  webcamNote,
  windowsBlocksCamera,
  regValueOf,
  WINDOWS_CAMERA_KEYS,
  type WebcamLook,
  type WindowsCameraSwitches,
  webcamPreviewArgs,
  type LensPlan,
  type PhoneManifest,
  type StreamHeader,
  type StreamPacket,
  type TestAudio
} from './phoneCamCore'
import { claimAllows, reopenDelayMs, type CamWant } from './camFeedCore'

// A test copy of Evani.App (as src/main/health.ts decides) never touches adb or a camera.
const headless = process.env.VIBEDECK_HEADLESS === '1' || process.argv.includes('--smoke-test')

// Android's SDK, where adb usually is (as App Studio finds it).
function androidHome(): string | null {
  const local = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk') : ''
  return [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, local].find((d): d is string => !!d && fs.existsSync(d)) ?? null
}

const log = (line: string) => console.log(`[phone camera] ${line}`)
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const win = process.platform === 'win32'

const SCAN_MS = 3000
const WEBCAM_SCAN_MS = 15_000 // a camera plugged in (or a phone connected as one) shows within this, by itself
// How long one look for this PC's cameras may take. Right after a restart, or on a PC busy streaming,
// ffmpeg can take 15 s or more just to start (measured 14 s on 2026-12-08); 10 s cut the answer off.
const WEBCAM_LIST_MS = 45_000
const IDLE_STOP_MS = 15_000 // the camera stays on this long after the last use (no restart churn)
const PROBE_TIMEOUT_MS = 90_000
const MAX_CLIPS = 3

// ---- Hooks into the Live Stream tab ----

interface Hooks {
  ffmpeg: () => string | null
  // The ffmpeg that lists this PC's cameras: the checked one, or while it is still being checked the
  // one on disk (liveStreamCore.ts deviceListTool). Left out: the checked one.
  lister?: () => string | null
  encoderArgs: () => string[] // the stream's video encoder, for a webcam's test video
  emit: () => void
}
let hooks: Hooks = { ffmpeg: () => null, encoderArgs: () => ['-c:v', 'libx264', '-preset', 'veryfast'], emit: () => undefined }
export function initPhoneCam(h: Hooks): void {
  hooks = h
}

const dataDir = () => path.join(app.getPath('userData'), 'live-studio')
const clipsDir = () => path.join(dataDir(), 'test-videos')
const manifestFile = (serial: string) => path.join(dataDir(), 'phones', `${serial.replace(/[^A-Za-z0-9._-]/g, '_')}.json`)

// ---- Processes (every one ends by PID when it's no longer needed, and at quit) ----

const kids = new Set<ChildProcess>()
function track(p: ChildProcess): ChildProcess {
  kids.add(p)
  p.on('exit', () => kids.delete(p))
  p.on('error', () => kids.delete(p))
  return p
}
const running = (p: ChildProcess | null | undefined): p is ChildProcess => !!p && p.exitCode === null && p.signalCode === null
function kill(p: ChildProcess | null | undefined): void {
  if (!running(p)) return
  try {
    p.kill()
  } catch {
    // Gone.
  }
}

// ---- adb ----

let adbFile: string | null | undefined
// Tests (tests/phoneCam.test.mjs) answer adb's questions themselves: no phone, a phone asking for
// permission, a phone too old, and so on.
type AdbRunner = (args: string[]) => Promise<string>
let adbRunner: AdbRunner | null = null
// A test's stand-in phone: the camera server's "adb shell" process (tests/fixtures/fakePhone.mjs), and
// the live capture's ffmpeg (a stand-in that counts what it is fed, or a real one writing to a file).
type Spawner = (file: string, args: string[]) => ChildProcess
let adbShellForTest: ((args: string[]) => ChildProcess) | null = null
let captureSpawnForTest: Spawner | null = null
export function setAdbForTest(runner: AdbRunner | null, present = true, shell: ((args: string[]) => ChildProcess) | null = null): void {
  adbRunner = runner
  adbFile = present ? 'adb' : null
  adbShellForTest = shell
  phones.clear()
  pushed.clear()
}
export function setCaptureSpawnForTest(fn: Spawner | null): void {
  captureSpawnForTest = fn
}
const captureWarnings = new WeakMap<ChildProcess, { bytes: number; lastAt: number }>()
function spawnCapture(file: string, args: string[], stdin: boolean): ChildProcess {
  const proc = captureSpawnForTest ? captureSpawnForTest(file, args) : spawn(file, args, { windowsHide: true, stdio: [stdin ? 'pipe' : 'ignore', 'ignore', 'pipe'] })
  const warnings = { bytes: 0, lastAt: 0 }
  captureWarnings.set(proc, warnings)
  // FFmpeg can block on a full stderr pipe before sending its next picture. Drain it and keep only numeric evidence.
  proc.stderr?.on('data', (chunk: Buffer) => {
    warnings.bytes += chunk.length
    warnings.lastAt = Date.now()
  })
  return proc
}

export function cameraCaptureDiagnostics(proc: ChildProcess | null | undefined, now = Date.now()) {
  if (!proc) return null
  const warnings = captureWarnings.get(proc)
  return {
    running: running(proc),
    stderrBytes: warnings?.bytes ?? 0,
    lastStderrAgoMs: warnings?.lastAt ? Math.max(0, now - warnings.lastAt) : null
  }
}

function adb(): string | null {
  if (adbFile !== undefined) return adbFile
  const sdk = androidHome()
  const exe = win ? 'adb.exe' : 'adb'
  const candidates = [process.env.EVANI_ADB?.trim(), sdk ? path.join(sdk, 'platform-tools', exe) : '', ...(process.env.PATH ?? '').split(path.delimiter).map((d) => (d ? path.join(d, exe) : ''))].filter((x): x is string => !!x)
  adbFile = candidates.find((f) => fs.existsSync(f)) ?? null
  return adbFile
}

function runAdb(args: string[], timeoutMs = 15_000): Promise<string> {
  const file = adb()
  if (!file) return Promise.reject(new Error(NO_ADB_NOTE))
  if (adbRunner) return adbRunner(args)
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 << 20 }, (err, stdout, stderr) => (err ? reject(new Error(String(stderr || err.message).trim().slice(0, 300))) : resolve(String(stdout))))
  })
}

function jarFile(): string | null {
  let appPath = ''
  try {
    appPath = app.getAppPath()
  } catch {
    // Not inside Electron (a check script): the other places still count.
  }
  const here = typeof __dirname === 'string' ? __dirname : process.cwd()
  const dirs = [process.env.EVANI_PHONECAM_DIR ?? '', path.join(here, '../renderer/android'), appPath ? path.join(appPath, 'resources', 'android') : '', path.join(here, '../../resources/android'), path.join(process.cwd(), 'resources', 'android')].filter(Boolean)
  for (const d of dirs) if (fs.existsSync(path.join(d, 'evani-phonecam.jar'))) return path.join(d, 'evani-phonecam.jar')
  return null
}

const pushed = new Map<string, number>() // serial -> the jar's size+mtime last copied this run
async function ensureJar(serial: string): Promise<void> {
  const jar = jarFile()
  if (!jar) throw new Error('Evani.App’s phone camera part is missing from this install.')
  const st = fs.statSync(jar)
  const stamp = st.size * 1e6 + Math.round(st.mtimeMs)
  if (pushed.get(serial) === stamp) return
  await runAdb(['-s', serial, 'push', jar, PHONE_JAR], 30_000)
  pushed.set(serial, stamp)
}

// ---- Phones ----

interface PhoneRec {
  serial: string
  model: string
  state: PhoneEntry['state']
  note: string
  manifest: PhoneManifest | null
  plans: LensPlan[]
  probing: boolean
}

const phones = new Map<string, PhoneRec>()
let scanTimer: NodeJS.Timeout | null = null
let webcamTimer: NodeJS.Timeout | null = null
let watching = 0
let webcams: string[] = []
let dshowMics: string[] = []
let scanning = false

function readCached(serial: string): PhoneManifest | null {
  try {
    const r = parseManifest(`EVANI_MANIFEST ${fs.readFileSync(manifestFile(serial), 'utf8')}`)
    return r.ok ? r.manifest : null
  } catch {
    return null
  }
}

async function scanPhones(): Promise<void> {
  if (scanning || headless || !adb()) return
  scanning = true
  try {
    const list = parseAdbDevices(await runAdb(['devices', '-l'], 8000))
    const seen = new Set(list.map((d) => d.serial))
    let changed = false
    for (const serial of [...phones.keys()])
      if (!seen.has(serial)) {
        phones.delete(serial)
        changed = true
        if (session?.serial === serial) endSession('The phone was unplugged.')
      }
    for (const d of list) {
      let rec = phones.get(d.serial)
      if (!rec) {
        rec = { serial: d.serial, model: d.model, state: 'checking', note: '', manifest: null, plans: [], probing: false }
        phones.set(d.serial, rec)
        changed = true
      }
      const before = `${rec.state}|${rec.note}`
      if (d.model) rec.model = d.model
      if (d.state === 'unauthorized') Object.assign(rec, { state: 'unauthorized', note: UNAUTHORIZED_NOTE })
      else if (d.state !== 'device') Object.assign(rec, { state: 'offline', note: OFFLINE_NOTE })
      else if (!rec.manifest && !rec.probing) {
        const cached = readCached(d.serial)
        if (cached) adopt(rec, cached)
        else void probe(rec, false)
      }
      if (`${rec.state}|${rec.note}` !== before) changed = true
    }
    if (changed) hooks.emit()
  } catch (e) {
    log(`adb devices: ${errText(e)}`)
  } finally {
    scanning = false
  }
}

function adopt(rec: PhoneRec, m: PhoneManifest): void {
  rec.manifest = m
  rec.model = m.model || rec.model
  rec.plans = lensesOf(m, rec.serial, phoneName(rec.model))
  if (m.sdk < 31) Object.assign(rec, { state: 'unsupported', note: OLD_ANDROID_NOTE })
  else if (!rec.plans.length) {
    const why = m.cameras.find((c) => c.error)?.error
    Object.assign(rec, { state: 'unsupported', note: why ? `This phone didn’t let Evani.App use its camera (${why.slice(0, 160)}).` : 'This phone has no camera Evani.App can use for Full HD video.' })
  } else Object.assign(rec, { state: 'ready', note: '' })
}

// Asks the phone what its cameras can do (with test: opens each for a moment to count real frames).
async function probe(rec: PhoneRec, force: boolean): Promise<void> {
  if (rec.probing) return
  rec.probing = true
  Object.assign(rec, { state: 'checking', note: 'Checking what this phone’s cameras can do (about 20 seconds; the camera light may flash)…' })
  hooks.emit()
  try {
    if (session?.serial === rec.serial) endSession('')
    await ensureJar(rec.serial)
    const out = await runAdb(['-s', rec.serial, 'shell', ...probeCommand(true)], PROBE_TIMEOUT_MS)
    const r = parseManifest(out)
    if (!r.ok) throw new Error(r.error)
    fs.mkdirSync(path.dirname(manifestFile(rec.serial)), { recursive: true })
    fs.writeFileSync(manifestFile(rec.serial), JSON.stringify(r.manifest))
    adopt(rec, r.manifest)
    log(`${rec.serial}: ${rec.plans.length} lenses (${force ? 'checked again' : 'first check'})`)
  } catch (e) {
    Object.assign(rec, { state: 'error', note: `Couldn’t check this phone’s cameras: ${errText(e)}` })
  } finally {
    rec.probing = false
    hooks.emit()
  }
}

// The webcams a live capture has open right now: they stay listed even if one look leaves them out.
const webcamsOpen = new Map<object, string>()
let webcamScanBusy = false
// How this PC's own cameras were last looked for (the Camera picker's plain line: webcamNote).
let webcamLook: WebcamLook = { tool: false, listed: false, blocked: false }

// One look for this PC's cameras (every DirectShow device, virtual ones such as a phone's Windows
// Virtual Camera or OBS included; nothing is filtered out), and Windows' camera switches. Only a
// finished answer changes the list (phoneCamCore.ts nextDeviceList): a cut-off look keeps the last list.
async function scanWebcams(): Promise<void> {
  if ((headless || !win) && !webcamListForTest) return
  if (webcamScanBusy) return
  const ff = (hooks.lister ?? hooks.ffmpeg)()
  if (!ff) {
    if (webcamLook.tool) {
      webcamLook = { ...webcamLook, tool: false }
      hooks.emit()
    }
    return
  }
  webcamScanBusy = true
  try {
    const look = webcamListForTest
      ? { text: await webcamListForTest.list(), cutOff: false }
      : await new Promise<{ text: string; cutOff: boolean }>((resolve) => {
          execFile(ff, ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], { timeout: WEBCAM_LIST_MS, windowsHide: true }, (e, stdout, stderr) => {
            const err = e as (Error & { killed?: boolean; signal?: string | null; code?: unknown }) | null
            // ffmpeg always ends this with an error (there is no input called "dummy"); killed, timed out
            // or not started at all is a cut-off look
            const cutOff = !!err && (err.killed === true || !!err.signal || typeof err.code === 'string')
            resolve({ text: `${stdout}\n${stderr}`, cutOff })
          })
        })
    const blocked = windowsBlocksCamera(webcamListForTest ? await webcamListForTest.switches() : await readCameraSwitches())
    const next = nextDeviceList({ video: webcams, audio: dshowMics }, look, [...webcamsOpen.values()])
    const seen: WebcamLook = { tool: true, listed: webcamLook.listed || !next.kept, blocked }
    const lookChanged = JSON.stringify(seen) !== JSON.stringify(webcamLook)
    webcamLook = seen
    if (next.kept) {
      log(`camera list: the look was cut off or unfinished; keeping the ${webcams.length} camera(s) already listed`)
      if (lookChanged) hooks.emit()
      return
    }
    if (next.video.join('|') !== webcams.join('|') || next.audio.join('|') !== dshowMics.join('|')) {
      log(`camera list: ${next.video.length} camera(s): ${next.video.join(', ') || 'none'}`)
      webcams = next.video
      dshowMics = next.audio
      hooks.emit()
    } else if (lookChanged) hooks.emit()
  } finally {
    webcamScanBusy = false
  }
}

// Windows' camera switches (Settings › Privacy & security › Camera), only read, never changed.
function regQuery(key: string): Promise<string> {
  return new Promise((resolve) => {
    execFile('reg', ['query', key, '/v', 'Value'], { timeout: 5000, windowsHide: true }, (_e, stdout) => resolve(String(stdout ?? '')))
  })
}
async function readCameraSwitches(): Promise<WindowsCameraSwitches> {
  const [device, user, desktopApps] = await Promise.all([regQuery(WINDOWS_CAMERA_KEYS.device), regQuery(WINDOWS_CAMERA_KEYS.user), regQuery(WINDOWS_CAMERA_KEYS.desktopApps)])
  return { device: regValueOf(device), user: regValueOf(user), desktopApps: regValueOf(desktopApps) }
}

// Look for this PC's cameras now (the streaming tool became usable, or was checked again).
export function rescanWebcams(): void {
  void scanWebcams().catch(() => undefined)
}

// Tests answer the camera list and Windows' switches themselves (tests/liveCameras.test.mjs).
type WebcamListForTest = { list: () => Promise<string>; switches: () => Promise<WindowsCameraSwitches> }
let webcamListForTest: WebcamListForTest | null = null
export function setWebcamListForTest(t: WebcamListForTest | null): void {
  webcamListForTest = t
  webcams = []
  dshowMics = []
  webcamLook = { tool: false, listed: false, blocked: false }
}
export const scanWebcamsForTest = (): Promise<void> => scanWebcams()

// The Live Stream tab is on screen (or a camera is in use): keep looking for phones and webcams.
export function watchCameras(on: boolean): void {
  watching = Math.max(0, watching + (on ? 1 : -1))
  if (headless) return
  if (watching && !scanTimer) {
    const tick = () => {
      void scanPhones()
      scanTimer = setTimeout(tick, SCAN_MS)
      scanTimer.unref?.()
    }
    tick()
    const wtick = () => {
      void scanWebcams().catch(() => undefined)
      webcamTimer = setTimeout(wtick, WEBCAM_SCAN_MS)
      webcamTimer.unref?.()
    }
    wtick()
  } else if (!watching) {
    if (scanTimer) clearTimeout(scanTimer)
    if (webcamTimer) clearTimeout(webcamTimer)
    scanTimer = null
    webcamTimer = null
  }
}

export function recheckPhone(serial: unknown): { ok: true } | { ok: false; error: string } {
  const rec = typeof serial === 'string' ? phones.get(serial) : undefined
  if (!rec) return { ok: false, error: 'That phone isn’t plugged in.' }
  if (rec.state === 'unauthorized' || rec.state === 'offline') return { ok: false, error: rec.note }
  void probe(rec, true)
  return { ok: true }
}

// ---- The preview socket (the window's WebCodecs decoder, and test clips) ----
//
// ws://localhost:<port>/<token>, on this computer only. Binary messages: 1 + JSON (a stream header:
// codec, size, fps), 2 + flags(1) + pts(8) + data (a packet; flags 1 config, 2 key frame),
// 3 + JPEG (a webcam's preview picture), 4 + bytes (a test clip's part), 5 (the clip's end).

let previewServer: { server: http.Server; wss: WebSocketServer; port: number; token: string } | null = null
const viewers = new Set<WebSocket>()
let keyAskedAt = 0
let refusedLoggedAt = 0
let problemLoggedAt = 0
const waitingKey = new WeakSet<WebSocket>()

function previewUrl(): string | null {
  return previewServer ? `ws://localhost:${previewServer.port}/${previewServer.token}` : null
}

async function ensurePreviewServer(): Promise<void> {
  if (previewServer) return
  const token = randomBytes(16).toString('hex')
  const server = http.createServer((_req, res) => {
    res.writeHead(404)
    res.end()
  })
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 })
  server.on('upgrade', (req, socket, head) => {
    const origin = String(req.headers.origin ?? '')
    if (req.url !== `/${token}` || !previewOriginAllowed(origin)) {
      if (Date.now() - refusedLoggedAt > 60_000) {
        refusedLoggedAt = Date.now()
        log(`preview: refused a connection (${req.url !== `/${token}` ? 'wrong address' : `page ${origin.slice(0, 80)}`})`)
      }
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => onViewer(ws))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const port = (server.address() as net.AddressInfo).port
  previewServer = { server, wss, port, token }
}

function onViewer(ws: WebSocket): void {
  viewers.add(ws)
  ws.on('close', () => viewers.delete(ws))
  ws.on('error', () => viewers.delete(ws))
  ws.on('message', (raw) => {
    let msg: { clip?: unknown; key?: unknown; problem?: unknown } = {}
    try {
      msg = JSON.parse(String(raw))
    } catch {
      return
    }
    if (typeof msg.clip === 'string') sendClip(ws, msg.clip)
    // The window couldn't show the picture: its details go in the log (the panel shows plain words).
    if (typeof msg.problem === 'string' && Date.now() - problemLoggedAt > 5000) {
      problemLoggedAt = Date.now()
      log(`preview: ${msg.problem.replace(/[\u0000-\u001f]/g, ' ').slice(0, 400)}`)
    }
    // The window's decoder lost its place: a whole picture from the phone now (at most once a second).
    if (msg.key === true && session && Date.now() - keyAskedAt > 1000) {
      keyAskedAt = Date.now()
      session.requestKey()
    }
  })
  if (session?.header) {
    ws.send(headerMessage(session.header))
    if (session.config) ws.send(packetMessage(session.config))
    waitingKey.add(ws)
    session.requestKey()
  }
}

function toViewers(p: StreamPacket): void {
  if (!viewers.size) return
  const msg = packetMessage(p)
  for (const ws of viewers) {
    if (ws.readyState !== ws.OPEN) continue
    if (!p.config && waitingKey.has(ws)) {
      if (!p.key) continue
      waitingKey.delete(ws)
    }
    // A slow window skips pictures until the next key frame rather than falling behind.
    if (ws.bufferedAmount > 6 * 1024 * 1024 && !p.config) {
      waitingKey.add(ws)
      continue
    }
    ws.send(msg)
  }
}

function sendClip(ws: WebSocket, id: string): void {
  if (!/^test-[0-9a-z-]{6,40}$/.test(id)) return
  const file = path.join(clipsDir(), `${id}.mp4`)
  if (!fs.existsSync(file)) {
    ws.send(Buffer.from([5]))
    return
  }
  const rs = fs.createReadStream(file, { highWaterMark: 512 * 1024 })
  rs.on('data', (chunk) => ws.send(Buffer.concat([Buffer.from([4]), chunk as Buffer])))
  rs.on('end', () => ws.send(Buffer.from([5])))
  rs.on('error', () => ws.send(Buffer.from([5])))
}

// ---- The camera session (one at a time) ----

type Use = 'preview' | 'live' | 'test'
interface Consumer {
  header?: (h: StreamHeader) => void
  packet: (p: StreamPacket) => void
}

interface Session {
  sourceId: string
  kind: 'phone' | 'webcam'
  serial: string | null
  plan: LensPlan | null
  title: string
  settings: CamSettings
  fps: number
  proc: ChildProcess | null
  sock: net.Socket | null
  port: number | null
  header: StreamHeader | null
  config: StreamPacket | null
  uses: Set<Use>
  stats: { frames: number; bytes: number; at: number; fps: number; kbps: number }
  note: string
  ended: boolean
  idle: NodeJS.Timeout | null
  requestKey: () => void
  control: (o: Record<string, unknown>) => void
  ready: Promise<void>
}

let session: Session | null = null
let test: TestVideoView = { ...EMPTY_TEST }

// What the phone's pictures feed besides the window: the stream's camera capture and a test video.
// They belong to the app, not to one connection: whichever connection is current feeds them, so a
// connection replaced or opened again (another lens, a new frame rate, a dropped cable) keeps them
// fed. (They used to live on the connection and were lost with a failed one: the frozen stream
// camera, src/main/camFeedCore.ts.)
const taps = new Set<Consumer>()
// The cameras the stream is using (src/main/camFeedCore.ts): never replaced by a preview, and
// opened again by themselves while the stream still wants them.
interface Claim extends CamWant {
  settings: CamSettings
}
const claims = new Set<Claim>()
let reopenTimer: NodeJS.Timeout | null = null
const letGoOf = new Map<string, Promise<void>>() // phone serial -> its last connection has ended
let reopenAttempt = 0
const streamKeyOf = (s: CamSettings) => `${s.fps}|${s.quality}`
const wantOf = (sourceId: string, s: CamSettings): CamWant => ({ sourceId, streamKey: streamKeyOf(s) })
// The phone camera the stream wants open (a webcam's live capture opens its camera itself).
const phoneClaim = (): Claim | null => [...claims].reverse().find((c) => !!phoneSourceOf(c.sourceId)) ?? null

const socketName = (kind: 'cam' | 'mic') => `evani_${kind}_${randomBytes(6).toString('hex')}`

function planFor(sourceId: string): { rec: PhoneRec; plan: LensPlan } | null {
  const p = phoneSourceOf(sourceId)
  if (!p) return null
  const rec = phones.get(p.serial)
  if (!rec || rec.state !== 'ready') return null
  const plan = rec.plans.find((x) => x.choice.id === sourceId) ?? rec.plans.find((x) => x.cameraId === p.cameraId)
  return plan ? { rec, plan } : null
}

const fpsFor = (plan: LensPlan, s: CamSettings) => (plan.choice.fps.includes(s.fps) ? s.fps : Math.min(...plan.choice.fps))

function startPhoneSession(sourceId: string, rec: PhoneRec, plan: LensPlan, settings: CamSettings): Session {
  const fps = fpsFor(plan, settings)
  const name = socketName('cam')
  let resolveReady: () => void = () => undefined
  let rejectReady: (e: Error) => void = () => undefined
  const s: Session = {
    sourceId,
    kind: 'phone',
    serial: rec.serial,
    plan,
    title: `${plan.choice.title} · ${plan.choice.group}`,
    settings,
    fps,
    proc: null,
    sock: null,
    port: null,
    header: null,
    config: null,
    uses: new Set(),
    stats: { frames: 0, bytes: 0, at: Date.now(), fps: 0, kbps: 0 },
    note: 'Starting the phone’s camera…',
    ended: false,
    idle: null,
    requestKey: () => s.control({ keyframe: true }),
    control: (o) => {
      if (s.sock && !s.sock.destroyed) s.sock.write(`${JSON.stringify(o)}\n`)
    },
    ready: new Promise<void>((res, rej) => {
      resolveReady = res
      rejectReady = rej
    })
  }
  s.ready.catch(() => undefined)
  let out = '' // the phone server's own lines (EVANI_READY, EVANI_ERROR …)
  let failing = false
  const fail = (why: string) => {
    if (s.ended || failing) return
    failing = true
    rejectReady(new Error(why))
    void (async () => {
      let raw = why
      // The connection often drops just before the phone says why: give it a moment.
      if (cameraStopWords(raw) === raw) {
        await new Promise((r) => setTimeout(r, 700))
        raw = /EVANI_ERROR (.*)/.exec(out)?.[1]?.trim() || raw
      }
      // Still no reason: another app may have taken the camera (Link to Windows, the phone's own camera app).
      if (cameraStopWords(raw) === raw && !s.ended) {
        const holder = cameraHolderOf(await runAdb(['-s', rec.serial, 'shell', 'dumpsys', 'media.camera'], 4000).catch(() => ''))
        if (holder) raw = `${raw} (the camera is held by ${holder})`
      }
      if (s.ended) return
      log(`camera stopped: ${raw}`)
      endSession(cameraStopWords(raw), s)
    })()
  }
  void (async () => {
    try {
      // A connection just ended on this phone (a switch of camera or frame rate): its camera server
      // closes the camera and ends first, or the phone refuses this one ("in use").
      await letGoOf.get(rec.serial)
      await ensureJar(rec.serial)
      if (s.ended) return
      const zoom = settings.zoom ?? plan.zoom
      const cmd = cameraCommand({ socket: name, cameraId: plan.cameraId, width: plan.width, height: plan.height, fps, codec: 'h264', kbps: kbpsFor(settings, plan.height, fps), zoom, stabilise: settings.stabilise, ev: settings.ev, torch: settings.torch })
      const shellArgs = ['-s', rec.serial, 'shell', ...cmd]
      const proc = track(adbShellForTest ? adbShellForTest(shellArgs) : spawn(adb() as string, shellArgs, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }))
      s.proc = proc
      const ready = new Promise<void>((res, rej) => {
        proc.stdout?.on('data', (d) => {
          out = (out + d).slice(-4000)
          if (out.includes('EVANI_READY')) res()
          const err = /EVANI_ERROR (.*)/.exec(out)
          if (err) rej(new Error(err[1].trim()))
        })
        proc.on('exit', () => rej(new Error(/EVANI_ERROR (.*)/.exec(out)?.[1]?.trim() || 'The phone’s camera stopped.')))
        setTimeout(() => rej(new Error('The phone didn’t start its camera in time.')), 15_000).unref?.()
      })
      proc.on('exit', () => {
        if (!s.ended) fail(/EVANI_ERROR (.*)/.exec(out)?.[1]?.trim() || 'The phone’s camera stopped (was the cable pulled?).')
      })
      await ready
      if (s.ended) return
      const port = Number((await runAdb(['-s', rec.serial, 'forward', 'tcp:0', `localabstract:${name}`], 8000)).trim())
      if (!Number.isInteger(port) || port <= 0) throw new Error('adb didn’t open the USB tunnel.')
      s.port = port
      if (s.ended) return void removeForward(rec.serial, port)
      const sock = net.connect(port, '127.0.0.1')
      s.sock = sock
      sock.setNoDelay(true)
      // A stream being replaced (another fps or quality) can still send a little after its stop:
      // only the current session reaches the window and the live capture.
      const reader = createPacketReader(
        (h) => {
          if (s.ended) return
          s.header = h
          s.note = ''
          for (const c of taps) c.header?.(h)
          for (const ws of viewers) {
            if (ws.readyState === ws.OPEN) ws.send(headerMessage(h))
            waitingKey.add(ws)
          }
          resolveReady()
          if (phoneClaim()?.sourceId === s.sourceId) reopenAttempt = 0 // the stream's camera is back
          hooks.emit()
        },
        (p) => {
          if (s.ended) return
          if (p.config) s.config = p
          else {
            s.stats.frames++
          }
          s.stats.bytes += p.data.length
          for (const c of taps) c.packet(p)
          toViewers(p)
        }
      )
      sock.on('data', (d) => {
        try {
          reader.feed(d)
        } catch (e) {
          fail(errText(e))
        }
      })
      sock.on('close', () => fail('The phone’s camera stream ended.'))
      sock.on('error', () => undefined)
    } catch (e) {
      fail(errText(e))
    }
  })()
  return s
}

// A webcam has no shared packet stream: the live capture and the test video open it themselves, and
// its preview is a small JPEG feed (stopped while one of them uses the camera).
function startWebcamSession(sourceId: string, name: string, settings: CamSettings): Session {
  const s: Session = {
    sourceId,
    kind: 'webcam',
    serial: null,
    plan: null,
    title: `${name} · This PC`,
    settings,
    fps: 30,
    proc: null,
    sock: null,
    port: null,
    header: null,
    config: null,
    uses: new Set(),
    stats: { frames: 0, bytes: 0, at: Date.now(), fps: 0, kbps: 0 },
    note: '',
    ended: false,
    idle: null,
    requestKey: () => undefined,
    control: () => undefined,
    ready: Promise.resolve()
  }
  return s
}

let webcamPreview: ChildProcess | null = null
function syncWebcamPreview(): void {
  const s = session
  const want = !!s && s.kind === 'webcam' && s.uses.has('preview') && !s.uses.has('live') && !claims.size && !(test.state === 'recording')
  if (!want) {
    kill(webcamPreview)
    webcamPreview = null
    return
  }
  if (running(webcamPreview)) return
  const ff = hooks.ffmpeg()
  const name = webcamNameOf(s.sourceId)
  if (!ff || !name) return
  const p = track(spawn(ff, webcamPreviewArgs(name), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }))
  webcamPreview = p
  let buf = Buffer.alloc(0)
  p.stdout?.on('data', (d: Buffer) => {
    buf = Buffer.concat([buf, d])
    // mpjpeg: "--ffmpeg\r\nContent-type: image/jpeg\r\nContent-length: N\r\n\r\n<N bytes>"
    for (;;) {
      const headEnd = buf.indexOf('\r\n\r\n')
      if (headEnd < 0) break
      const len = Number(/Content-length:\s*(\d+)/i.exec(buf.subarray(0, headEnd).toString('latin1'))?.[1])
      if (!Number.isFinite(len) || len <= 0 || len > 4 << 20) {
        buf = buf.subarray(headEnd + 4)
        continue
      }
      if (buf.length < headEnd + 4 + len) break
      const jpeg = buf.subarray(headEnd + 4, headEnd + 4 + len)
      buf = buf.subarray(headEnd + 4 + len)
      s.stats.frames++
      const msg = Buffer.concat([Buffer.from([3]), jpeg])
      for (const ws of viewers) if (ws.readyState === ws.OPEN && ws.bufferedAmount < 2 << 20) ws.send(msg)
    }
    if (buf.length > 8 << 20) buf = Buffer.alloc(0)
  })
  let err = ''
  p.stderr?.on('data', (d) => (err = (err + d).slice(-2000)))
  p.on('exit', (code) => {
    // Stopped here on purpose (another camera, the live stream took over, the panel closed): not a failure.
    const ours = webcamPreview !== p
    if (webcamPreview === p) webcamPreview = null
    if (code && !ours && s === session && !s.ended) {
      // ffmpeg says "I/O error" or "Could not run graph" for a busy webcam, often a few lines before the end.
      const raw = err.trim().replace(/\s*\r?\n\s*/g, ' ') || `ffmpeg exited with ${code}`
      log(`webcam preview stopped: ${raw.slice(-600)}`)
      const words = cameraStopWords(raw)
      endSession(words !== raw ? words : 'This camera didn’t start. Press Try again.', s)
    }
  })
}

function removeForward(serial: string, port: number): void {
  void runAdb(['-s', serial, 'forward', '--remove', `tcp:${port}`], 5000).catch(() => undefined)
}

function endSession(why: string, only?: Session): void {
  const s = session
  if (!s || (only && s !== only) || s.ended) return
  s.ended = true
  if (s.idle) clearTimeout(s.idle)
  try {
    if (s.sock && !s.sock.destroyed) s.sock.end('{"stop":true}\n')
  } catch {
    // Gone.
  }
  const proc = s.proc
  setTimeout(() => kill(proc), 1200).unref?.()
  // the next connection to this phone waits until this one has let go of the camera (at most 1.5 s)
  if (s.serial && running(proc)) {
    const serial = s.serial
    const gone = new Promise<void>((r) => {
      proc.once('exit', () => r())
      setTimeout(r, 1500).unref?.()
    })
    letGoOf.set(serial, gone)
    void gone.then(() => {
      if (letGoOf.get(serial) === gone) letGoOf.delete(serial)
    })
  }
  if (s.serial && s.port) removeForward(s.serial, s.port)
  session = null
  if (why) log(why)
  // The live capture keeps its last picture on the stream until a camera comes back.
  lastEnd = why
  lastEndSource = s.sourceId
  syncWebcamPreview()
  hooks.emit()
  // The stream still wants its phone camera: open it again (unless a new connection replaces this one).
  scheduleReopen()
}
let lastEnd = ''
let lastEndSource = ''

// ---- The stream's claimed camera, opened again whenever its connection ends ----

function scheduleReopen(): void {
  if (reopenTimer || !phoneClaim()) return
  const ms = reopenDelayMs(reopenAttempt++)
  reopenTimer = setTimeout(() => {
    reopenTimer = null
    reopenClaim()
  }, ms)
  reopenTimer.unref?.()
}

function claimServed(c: Claim): boolean {
  const cur = session
  return !!cur && !cur.ended && cur.sourceId === c.sourceId && sameStream(cur.settings, c.settings)
}

function reopenClaim(): void {
  const c = phoneClaim()
  if (!c || claimServed(c)) return
  log(`the stream's camera connection ended; opening it again (try ${reopenAttempt})`)
  if (!sessionFor(c.sourceId, c.settings, 'live')) scheduleReopen() // not plugged in or not ready yet
}

// The stream's camera layer stopped getting pictures (liveStream.ts's guard): ask the same camera for
// a whole picture now, or open it again if its connection is gone. `hard` (the picture is still
// stuck): open the same camera's connection again. Never touches the stream itself.
export function refreshCamera(sourceId: string, hard = false): 'key' | 'reopen' | 'none' {
  const cur = session
  if (cur && !cur.ended && cur.sourceId === sourceId) {
    if (cur.kind !== 'phone') return 'none'
    if (!hard || !phoneClaim()) {
      cur.requestKey()
      return 'key'
    }
    log('the stream’s camera sends no pictures; opening its connection again')
    endSession('', cur) // opened again straight after (scheduleReopen)
    return 'reopen'
  }
  const c = [...claims].find((x) => x.sourceId === sourceId)
  if (!c || !phoneSourceOf(sourceId)) return 'none'
  if (reopenTimer) clearTimeout(reopenTimer)
  reopenTimer = null
  reopenClaim()
  return 'reopen'
}

let refusedAt = 0
type Who = 'preview' | 'test' | 'live'

// The one camera connection for `sourceId` at these settings: the current one when it fits, another
// lens of the same phone camera by zoom, else a new one (the old one ends). While the stream has
// claimed a camera, only the stream may change it: a preview or a test video for anything else is
// refused, so it can never take the stream's camera away.
function sessionFor(sourceId: string, settings: CamSettings, who: Who): Session | null {
  const cur = session
  if (cur && !cur.ended && cur.sourceId === sourceId && sameStream(cur.settings, settings)) return cur
  if (who !== 'live' && !claimAllows([...claims], wantOf(sourceId, settings))) {
    if (Date.now() - refusedAt > 30_000) {
      refusedAt = Date.now()
      log(`kept the stream's camera: a ${who} asked for ${sourceId} (${streamKeyOf(settings)}) while the stream uses ${[...claims].map((c) => c.sourceId).join(', ')}`)
    }
    return null
  }
  // The same phone camera, only another lens of it: switch by zoom, no restart.
  const want = planFor(sourceId)
  if (cur && !cur.ended && want && cur.plan && cur.serial === want.rec.serial && cur.plan.cameraId === want.plan.cameraId && fpsFor(cur.plan, cur.settings) === fpsFor(want.plan, settings) && cur.settings.quality === settings.quality) {
    cur.sourceId = sourceId
    cur.plan = want.plan
    cur.title = `${want.plan.choice.title} · ${want.plan.choice.group}`
    cur.settings = settings
    cur.control({ zoom: settings.zoom ?? want.plan.zoom ?? 1, stab: settings.stabilise, ev: settings.ev, torch: settings.torch })
    hooks.emit()
    return cur
  }
  const uses = cur && !cur.ended ? new Set(cur.uses) : new Set<Use>()
  if (claims.size) uses.add('live')
  if (test.state === 'recording') uses.add('test')
  if (cur) endSession('', cur)
  let s: Session | null = null
  if (want) s = startPhoneSession(sourceId, want.rec, want.plan, settings)
  else {
    const name = webcamNameOf(sourceId)
    if (name && webcams.includes(name)) s = startWebcamSession(sourceId, name, settings)
  }
  if (!s) return null
  for (const u of uses) s.uses.add(u)
  session = s
  syncWebcamPreview()
  hooks.emit()
  return s
}

const sameStream = (a: CamSettings, b: CamSettings) => a.fps === b.fps && a.quality === b.quality

function use(s: Session, u: Use, on: boolean): void {
  if (on) {
    s.uses.add(u)
    if (s.idle) clearTimeout(s.idle)
    s.idle = null
  } else {
    s.uses.delete(u)
    if (!s.uses.size && !s.idle) {
      s.idle = setTimeout(() => {
        if (!s.uses.size) endSession('', s)
      }, IDLE_STOP_MS)
      s.idle.unref?.()
    }
  }
  syncWebcamPreview()
}

// The Camera panel is showing the picked camera (or not).
export function previewCamera(sourceId: string | null, settings: CamSettings, on: boolean): void {
  if (headless) return
  if (!on || !sourceId) {
    if (session) use(session, 'preview', false)
    return
  }
  void ensurePreviewServer()
    .then(() => {
      const s = sessionFor(sourceId, settings, 'preview')
      if (s) use(s, 'preview', true)
    })
    .catch((e) => log(`preview: ${errText(e)}`))
}

// A live setting changed while the camera runs (zoom, exposure, stabilisation, torch, white balance,
// focus): sent to the phone straight away, no restart.
export function controlCamera(sourceId: string | null, patch: Record<string, unknown>): void {
  const s = session
  if (!s || s.ended || s.sourceId !== sourceId || s.kind !== 'phone') return
  const o: Record<string, unknown> = {}
  if (typeof patch.zoom === 'number') o.zoom = patch.zoom
  else if (patch.zoom === null) o.zoom = s.plan?.zoom ?? 1
  if (typeof patch.ev === 'number') o.ev = Math.round(patch.ev)
  if (typeof patch.stabilise === 'boolean') o.stab = patch.stabilise
  if (typeof patch.torch === 'boolean') o.torch = patch.torch
  if (typeof patch.awb === 'number') o.awb = patch.awb
  if (patch.focus === 'locked' || patch.focus === 'auto') o.af = patch.focus
  if (Object.keys(o).length) s.control(o)
}

// ---- Into the stream ----
//
// The live capture of a camera source: an ffmpeg that writes raw pictures into the stream's relay
// (as a screen capture does). A phone's packets are fed to it from the session (the phone already
// compressed them); a webcam is opened by ffmpeg itself.

export interface CameraCapture {
  proc: ChildProcess
  stop: () => void
}

// canvas: the camera spot's see-through layer (phoneCamCore.ts fitFilter); none: the picture itself.
export function cameraCapture(sourceId: string, o: { width: number; height: number; settings: CamSettings; output: string; canvas?: { width: number; height: number } | null }): CameraCapture | null {
  const ff = hooks.ffmpeg()
  if (!ff || headless) return null
  const webcam = webcamNameOf(sourceId)
  const claim: Claim = { ...wantOf(sourceId, o.settings), settings: o.settings }
  // Let go of the claim (and the connection's "live" use when it was the last one).
  const unclaim = () => {
    if (!claims.delete(claim)) return
    if (!phoneClaim() && reopenTimer) {
      clearTimeout(reopenTimer)
      reopenTimer = null
    }
    if (!claims.size && session) use(session, 'live', false)
  }
  if (webcam) {
    // A webcam's capture opens the camera itself; the connection is only its bookkeeping (no preview
    // of it meanwhile). A phone camera the stream also uses keeps its connection.
    const s = phoneClaim() ? null : sessionFor(sourceId, o.settings, 'live')
    claims.add(claim)
    if (s) use(s, 'live', true)
    syncWebcamPreview()
    const proc = track(spawnCapture(ff, webcamCaptureArgs({ name: webcam, width: o.width, height: o.height, fps: 30, turn: o.settings.turn, output: o.output, canvas: o.canvas }), false))
    webcamsOpen.set(proc, webcam)
    proc.on('exit', () => {
      webcamsOpen.delete(proc)
      unclaim()
    })
    return {
      proc,
      stop: () => {
        kill(proc)
        webcamsOpen.delete(proc)
        unclaim()
      }
    }
  }
  const s = sessionFor(sourceId, o.settings, 'live')
  if (!s || s.kind !== 'phone') return null
  claims.add(claim)
  reopenAttempt = 0
  use(s, 'live', true)
  const proc = track(spawnCapture(ff, phoneCaptureArgs({ codec: 'h264', width: o.width, height: o.height, turn: o.settings.turn, output: o.output, canvas: o.canvas }), true))
  proc.stdin?.on('error', () => undefined)
  let started = false
  // Fed by whichever connection is current (taps): another lens, a new frame rate or a connection
  // opened again after a drop all reach the same capture, so the stream never loses its camera.
  const consumer: Consumer = {
    // A new stream from the phone: wait for its set-up and first whole picture.
    header: () => {
      started = false
    },
    packet: (p) => {
      if (!running(proc) || !proc.stdin || proc.stdin.destroyed) return
      if (!started) {
        if (!p.key && !p.config) return
        const config = session?.config
        if (!p.config && config) proc.stdin.write(config.data)
        started = true
      }
      // Never let the stream wait on a slow decoder: skip to the next key frame instead.
      if (proc.stdin.writableLength > 8 * 1024 * 1024) {
        started = false
        return
      }
      proc.stdin.write(p.data)
    }
  }
  taps.add(consumer)
  if (s.header) s.requestKey()
  const stop = () => {
    taps.delete(consumer)
    unclaim()
    try {
      proc.stdin?.end()
    } catch {
      // Gone.
    }
    setTimeout(() => kill(proc), 800).unref?.()
  }
  proc.on('exit', () => {
    taps.delete(consumer)
    unclaim()
  })
  return { proc, stop }
}

// The phone's microphone for the stream or a test video: ffmpeg reads it straight from the USB
// tunnel (tcp://127.0.0.1:<port>) as raw float samples.
export interface PhoneMic {
  path: string
  rate: number
  channels: number
  stop: () => void
}

export async function startPhoneMic(micId: string): Promise<PhoneMic> {
  const serial = phoneMicSerial(micId)
  const rec = serial ? phones.get(serial) : undefined
  if (!serial || !rec || rec.state !== 'ready') throw new Error('The phone isn’t plugged in.')
  await ensureJar(serial)
  const name = socketName('mic')
  const proc = track(spawn(adb() as string, ['-s', serial, 'shell', ...micCommand(name)], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }))
  let out = ''
  await new Promise<void>((res, rej) => {
    proc.stdout?.on('data', (d) => {
      out = (out + d).slice(-2000)
      if (out.includes('EVANI_READY')) res()
      const e = /EVANI_ERROR (.*)/.exec(out)
      if (e) rej(new Error(e[1].trim()))
    })
    proc.on('exit', () => rej(new Error('The phone’s microphone didn’t start.')))
    setTimeout(() => rej(new Error('The phone’s microphone didn’t start in time.')), 10_000).unref?.()
  }).catch((e) => {
    kill(proc)
    throw e
  })
  const port = Number((await runAdb(['-s', serial, 'forward', 'tcp:0', `localabstract:${name}`], 8000)).trim())
  return {
    path: `tcp://127.0.0.1:${port}`,
    ...PHONE_MIC_FORMAT,
    stop: () => {
      kill(proc)
      removeForward(serial, port)
    }
  }
}

// ---- The test video ----

// This PC's high-resolution clock in microseconds: the one DirectShow stamps a microphone's sound with
// on Windows (both read QueryPerformanceCounter), so the picture and the sound share it.
const nowUs = (): number => Number(process.hrtime.bigint() / 1000n)

// The phone's microphone for a test video, through a local relay that notes when ffmpeg connects:
// the phone starts its sound only then (MicStream.java), so that is the clip's 0.
function relayMic(upstream: string, connected: () => void): Promise<{ path: string; stop: () => void }> {
  const m = /^tcp:\/\/127\.0\.0\.1:(\d+)$/.exec(upstream)
  if (!m) return Promise.reject(new Error('The phone’s microphone isn’t reachable.'))
  const socks = new Set<net.Socket>()
  const server = net.createServer((client) => {
    server.close() // one connection: ffmpeg's
    connected()
    socks.add(client)
    client.on('error', () => undefined)
    const up = net.connect(Number(m[1]), '127.0.0.1')
    socks.add(up)
    up.on('error', () => client.destroy())
    up.pipe(client)
    client.pipe(up)
    client.on('close', () => up.destroy())
    up.on('close', () => client.destroy())
  })
  return new Promise((res, rej) => {
    server.on('error', rej)
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port
      res({
        path: `tcp://127.0.0.1:${port}`,
        stop: () => {
          server.close()
          for (const s of socks) s.destroy()
        }
      })
    })
  })
}

// Waits for something an event reports, at most `ms`.
function until<T>(ms: number, why: string, start: (done: (v: T) => void, fail: (e: Error) => void) => void): Promise<T> {
  return new Promise<T>((res, rej) => {
    const timer = setTimeout(() => rej(new Error(why)), ms)
    start(
      (v) => {
        clearTimeout(timer)
        res(v)
      },
      (e) => {
        clearTimeout(timer)
        rej(e)
      }
    )
  })
}

const clipStamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-').toLowerCase()

export async function recordTest(o: { sourceId: string | null; settings: CamSettings; seconds: number; micId: string | null; mic: boolean; pcMicName: string | null }): Promise<{ ok: true } | { ok: false; error: string }> {
  if (headless) return { ok: false, error: 'A test copy of Evani.App never opens a camera.' }
  if (test.state === 'recording') return { ok: false, error: 'A test video is already recording.' }
  const ff = hooks.ffmpeg()
  if (!ff) return { ok: false, error: 'Download the streaming tool first (under More › Streaming tool).' }
  if (!o.sourceId) return { ok: false, error: 'Pick a camera first.' }
  await ensurePreviewServer().catch((e) => log(`preview: ${errText(e)}`)) // the test video is fetched over it
  const webcam = webcamNameOf(o.sourceId)
  // The stream's camera is never taken for a test video (a webcam can only be opened once).
  if (claims.size && (webcam || !claimAllows([...claims], wantOf(o.sourceId, o.settings)))) return { ok: false, error: 'The live stream is using the camera. Make a test video after the stream.' }
  const s = webcam ? null : sessionFor(o.sourceId, o.settings, 'test')
  if (!webcam && (!s || s.kind !== 'phone')) return { ok: false, error: 'That camera isn’t available right now.' }
  const seconds = Math.max(3, Math.min(30, Math.round(o.seconds)))
  test = { state: 'recording', seconds, left: seconds, clipId: null, note: 'Recording…' }
  hooks.emit()
  let mic: PhoneMic | null = null
  let relay: { path: string; stop: () => void } | null = null
  let consumer: Consumer | null = null
  let recorder: ChildProcess | null = null // the phone's ffmpeg, stopped if the recording fails early
  let audio: TestAudio = null
  let clipFile = '' // removed again if the test video fails (a camera in use leaves an empty stub)
  try {
    if (o.mic && o.micId && phoneMicSerial(o.micId)) {
      mic = await startPhoneMic(o.micId)
      audio = { kind: 'pipe', path: mic.path, rate: mic.rate, channels: mic.channels }
    } else if (o.mic) {
      const name = o.pcMicName && dshowMics.includes(o.pcMicName) ? o.pcMicName : (dshowMics[0] ?? null)
      audio = name ? { kind: 'dshow', name } : null
    }
    fs.mkdirSync(clipsDir(), { recursive: true })
    const id = `test-${clipStamp()}`
    const file = path.join(clipsDir(), `${id}.mp4`)
    clipFile = file
    if (s) {
      use(s, 'test', true)
      await Promise.race([s.ready, new Promise((_r, rej) => setTimeout(() => rej(new Error('The phone’s camera didn’t start.')), 15_000))])
    }
    syncWebcamPreview()
    let proc: ChildProcess
    let err = ''
    let head = '' // the start of ffmpeg's report: where it says when this PC's microphone started
    // ffmpeg's reason: its last error line (the phone's command reports at "info" level), or its last line.
    const lastLine = () => {
      const lines = err.split(/\r?\n/).filter(Boolean)
      return (lines.filter((l) => /error|invalid|could not|cannot|failed|no such/i.test(l)).pop() ?? lines.pop())?.slice(0, 200) || 'The test video wasn’t made.'
    }
    if (s) {
      // The phone: its packets go to ffmpeg as MPEG-TS with their own times (createClipVideoFeed),
      // counted from the moment the sound starts (see testRecordArgs).
      const codec = s.header?.codec ?? 'h264'
      let micAt: number | null = null
      let onMicAt: () => void = () => undefined
      let phoneAudio: TestAudio = audio
      if (mic && audio?.kind === 'pipe') {
        relay = await relayMic(audio.path, () => {
          micAt = nowUs()
          onMicAt()
        })
        phoneAudio = { ...audio, path: relay.path }
      }
      const p = track(spawn(ff, testRecordArgs({ video: { kind: 'phone', codec }, audio: phoneAudio, seconds, output: file }), { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] }))
      proc = p
      recorder = p
      p.stdin?.on('error', () => undefined)
      p.stderr?.on('data', (chunk) => {
        err = (err + chunk).slice(-3000)
        if (head.length < 20_000) head += chunk
      })
      const exited = new Promise<never>((_r, rej) => p.on('exit', () => rej(new Error(lastLine()))))
      exited.catch(() => undefined)
      const feed = createClipVideoFeed({
        codec,
        nowUs,
        config: s.config?.data ?? null,
        write: (b) => {
          if (p.stdin && !p.stdin.destroyed && running(p)) p.stdin.write(b)
        }
      })
      let onStarted: () => void = () => undefined
      consumer = {
        packet: (pk) => {
          feed.packet(pk)
          if (feed.started()) onStarted()
        }
      }
      taps.add(consumer)
      const zero = await Promise.race([
        exited,
        until<number | null>(10_000, 'The microphone didn’t start.', (done) => {
          if (!audio) return done(null)
          if (audio.kind === 'pipe') {
            onMicAt = () => done(micAt)
            if (micAt !== null) done(micAt)
            return
          }
          const check = () => {
            const at = micStartOf(head)
            if (at !== null) done(at)
          }
          p.stderr?.on('data', check)
          check()
        })
      ])
      feed.begin(zero)
      s.requestKey()
      await Promise.race([
        exited,
        until<void>(10_000, 'The phone didn’t send a full picture in time.', (done) => {
          onStarted = () => done()
          if (feed.started()) done()
        })
      ])
    } else {
      proc = track(spawn(ff, testRecordArgs({ video: { kind: 'webcam', name: webcam as string, encoder: hooks.encoderArgs() }, audio, seconds, output: file }), { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }))
      proc.stderr?.on('data', (chunk) => (err = (err + chunk).slice(-3000)))
    }
    const ticker = setInterval(() => {
      test.left = Math.max(0, test.left - 1)
      hooks.emit()
    }, 1000)
    const stopIn = setTimeout(() => {
      try {
        proc.stdin?.end()
      } catch {
        // Gone.
      }
    }, (seconds + 1.5) * 1000)
    const code = await new Promise<number>((res) => proc.on('exit', (c) => res(c ?? 1)))
    clearInterval(ticker)
    clearTimeout(stopIn)
    if (code !== 0 || !fs.existsSync(file) || fs.statSync(file).size < 1000) throw new Error(lastLine())
    pruneClips()
    const size = fs.statSync(file).size
    test = { state: 'ready', seconds, left: 0, clipId: id, note: `${seconds} seconds, ${(size / 1e6).toFixed(1)} MB${audio ? '' : ', no sound'}. The phone’s own video, copied as it is.` }
    if (webcam) test.note = `${seconds} seconds, ${(size / 1e6).toFixed(1)} MB${audio ? '' : ', no sound'}.`
    return { ok: true }
  } catch (e) {
    // A camera another app holds (Windows Camera, a video call) says so in plain words (cameraStopWords).
    const raw = errText(e)
    const words = cameraStopWords(raw)
    if (clipFile) fs.rmSync(clipFile, { force: true })
    test = { state: 'error', seconds, left: 0, clipId: null, note: words !== raw ? words : `The test video didn’t work: ${raw}` }
    return { ok: false, error: test.note }
  } finally {
    if (consumer) {
      taps.delete(consumer)
    }
    if (recorder && running(recorder)) kill(recorder)
    relay?.stop()
    mic?.stop()
    if (s) use(s, 'test', false)
    syncWebcamPreview()
    hooks.emit()
  }
}

function pruneClips(): void {
  try {
    const files = fs
      .readdirSync(clipsDir())
      .filter((f) => /^test-.*\.mp4$/.test(f))
      .sort()
    for (const f of files.slice(0, Math.max(0, files.length - MAX_CLIPS))) fs.rmSync(path.join(clipsDir(), f), { force: true })
  } catch {
    // Nothing to tidy.
  }
}

// ---- What the panel shows ----

let statsTimer: NodeJS.Timeout | null = null
function tickStats(): void {
  const s = session
  if (s) {
    const now = Date.now()
    const dt = Math.max(0.5, (now - s.stats.at) / 1000)
    s.stats.fps = s.stats.frames / dt
    s.stats.kbps = (s.stats.bytes * 8) / 1000 / dt
    s.stats.frames = 0
    s.stats.bytes = 0
    s.stats.at = now
    if (s.uses.has('preview')) hooks.emit()
  }
}

export function cameraView(sourceId: string | null, settings: CamSettings): CameraView {
  if (!statsTimer && !headless) {
    statsTimer = setInterval(tickStats, 2000)
    statsTimer.unref?.()
  }
  const hasAdb = !headless && !!adb()
  const list = [...phones.values()]
  const choices: CamChoice[] = []
  for (const r of list) if (r.state === 'ready') choices.push(...r.plans.map((p) => p.choice))
  choices.push(...webcamChoices(webcams))
  const picked = sourceId ? planFor(sourceId) : null
  let note = ''
  // This PC's own cameras: looking, the tool not here yet, none found, or Windows switched them off.
  const pc = headless || (!win && !webcamListForTest) ? null : webcamNote(webcamLook, webcams.length)
  if (headless) note = 'A test copy of Evani.App doesn’t look for cameras.'
  else if (!hasAdb) note = NO_ADB_NOTE
  else if (!list.length) note = NO_PHONE_NOTE
  else if (!list.some((r) => r.state === 'ready')) note = list[0].note
  const s = session
  return {
    adb: hasAdb,
    phones: list.map((r) => ({ serial: r.serial, name: phoneName(r.model || r.serial), state: r.state, note: r.note, summary: r.manifest && r.state === 'ready' ? summaryOf(r.manifest, r.plans) : [] })),
    choices,
    controls: picked?.rec.manifest ? controlsOf(picked.rec.manifest, picked.plan.cameraId) : null,
    session:
      s && !s.ended
        ? {
            sourceId: s.sourceId,
            title: s.title,
            width: s.header?.width ?? s.plan?.width ?? 0,
            height: s.header?.height ?? s.plan?.height ?? 0,
            fps: s.header?.fps ?? s.fps,
            codec: 'h264',
            phoneEncodes: s.kind === 'phone',
            previewUrl: previewUrl(),
            fpsNow: Math.round(s.stats.fps * 10) / 10,
            kbpsNow: Math.round(s.stats.kbps),
            note: s.note
          }
        : null,
    test,
    note,
    pc,
    clipsUrl: previewUrl(),
    // The picked camera stopped (in use by another app, unplugged …): the panel shows it with Try again.
    stopped: lastEnd && sourceId && sourceId === lastEndSource && !s ? lastEnd : ''
  }
}

// Is this camera plugged in and usable now?
export function cameraAvailable(sourceId: string): boolean {
  if (planFor(sourceId)) return true
  const name = webcamNameOf(sourceId)
  return !!name && webcams.includes(name)
}

export function cameraTitle(sourceId: string): string | null {
  const p = planFor(sourceId)
  if (p) return `${p.plan.choice.title} on ${p.plan.choice.group}`
  return webcamNameOf(sourceId)
}

// The camera settings changed: the frame rate or quality restart the phone's stream (whoever uses it
// stays attached); the rest go to the phone straight away.
export function cameraSettingsChanged(sourceId: string | null, before: CamSettings, next: CamSettings): void {
  const s = session
  if (!s || s.ended || !sourceId || s.sourceId !== sourceId) return
  if (!sameStream(before, next)) {
    // (only the project holding the cameras changes them while live: liveStream.ts)
    const claimed = [...claims].filter((c) => c.sourceId === sourceId)
    for (const c of claimed) Object.assign(c, { settings: next, streamKey: streamKeyOf(next) })
    sessionFor(sourceId, next, claimed.length ? 'live' : 'preview')
    return
  }
  s.settings = next
  const patch: Record<string, unknown> = {}
  if (before.zoom !== next.zoom) patch.zoom = next.zoom
  if (before.ev !== next.ev) patch.ev = next.ev
  if (before.stabilise !== next.stabilise) patch.stabilise = next.stabilise
  if (before.torch !== next.torch) patch.torch = next.torch
  controlCamera(sourceId, patch)
}

export const phoneMicChoices = ():{ id: string; name: string }[] => [...phones.values()].filter((r) => r.state === 'ready').map((r) => ({ id: phoneMicId(r.serial), name: `${phoneName(r.model || r.serial)} microphone (over USB)` }))
export const pcMicNames = (): string[] => dshowMics

export function stopPhoneCam(): void {
  claims.clear()
  taps.clear()
  if (reopenTimer) clearTimeout(reopenTimer)
  reopenTimer = null
  reopenAttempt = 0
  letGoOf.clear()
  if (session) endSession('')
  kill(webcamPreview)
  for (const p of [...kids]) kill(p)
  for (const ws of viewers) ws.terminate()
  viewers.clear()
  previewServer?.wss.close()
  previewServer?.server.close()
  previewServer = null
  if (scanTimer) clearTimeout(scanTimer)
  if (webcamTimer) clearTimeout(webcamTimer)
  if (statsTimer) clearInterval(statsTimer)
  scanTimer = webcamTimer = statsTimer = null
}

// The logic behind App Studio's two Android phones (src/shared/androidPreview.ts),
// with no Electron and no processes of its own: androidPhones.ts passes the
// real calls in, the tests pass fakes.
//
//   - the phones themselves: two virtual devices of Evani.App's own
//     (VibeDeck_Phone_1 for "before", VibeDeck_Phone_2 for "after") in a folder
//     of Evani.App's, so the other AVDs on this computer are never used or changed;
//   - how the emulator is started: no window on screen (a hidden one, so the
//     computer's graphics card draws the phone and the picture stream stays
//     smooth; or none at all with software drawing as the fallback), its
//     control endpoint on a port of its own with a token, ports that don't clash
//     with emulators other apps run, and a dead-man's switch: a phone with no
//     word from Evani.App for a few minutes stops itself;
//   - the fleet: start (or reuse) a phone, stop it, stop them all, and clean up
//     phones a crashed Evani.App left behind (their process ids are kept in a file);
//   - reading what adb and the emulator say: devices, the emulator's discovery
//     file, package versions, the foreground app, the screen's UI dump;
//   - which release build is the newest.

import type { PhoneError, PhoneErrorKind, PhoneSide, PhoneStep, PhoneStepId } from '../shared/androidPreview'
import { PHONE_SCREEN, SIGN_IN_NOTICE, allDone, phoneErrorText, phoneSteps } from '../shared/androidPreview'
import type { ScreenProbe } from '../shared/previewManifest'
import { START_PAGE, looksSignedOut, prepFailureText } from '../shared/previewManifest'

export const PHONE_AVDS: Record<PhoneSide, string> = { before: 'VibeDeck_Phone_1', after: 'VibeDeck_Phone_2' }
export const OUR_AVDS = new Set(Object.values(PHONE_AVDS))
export const DEVICE_PORT = 47873 // the phone's own localhost port for the working copy's dev server (adb reverse)
export const IDLE_STOP_SECONDS = 300 // the emulator stops itself after this long without a word from Evani.App
export const HEARTBEAT_MS = 60_000
export const BOOT_TIMEOUT_MS = 4 * 60_000
export const FIRST_BOOT_TIMEOUT_MS = 8 * 60_000

// ---- The system image and the virtual device ----

export interface SystemImage {
  api: number
  tag: string // google_apis, default, google_apis_playstore
  abi: string
  sysdir: string // relative to the SDK, forward slashes, trailing slash
}

// From "android-34/google_apis/x86_64" entries: x86_64 only, Android 11 or newer,
// Android 14 first (well tested), then newer, then older; Google APIs before plain
// images, and Play Store images last (they can't be rooted, which nothing here needs).
export function pickSystemImage(entries: readonly string[]): SystemImage | null {
  const tags: Record<string, number> = { google_apis: 0, default: 1, aosp_atd: 2, google_atd: 2, google_apis_playstore: 3 }
  const found: SystemImage[] = []
  for (const e of entries) {
    const m = /^android-(\d+)(?:-ext\d+)?\/([\w-]+)\/(x86_64)$/.exec(e.replace(/\\/g, '/').replace(/\/+$/, ''))
    if (!m) continue
    const api = Number(m[1])
    if (api < 30 || !(m[2] in tags)) continue
    found.push({ api, tag: m[2], abi: m[3], sysdir: `system-images/${e.replace(/\\/g, '/').replace(/\/+$/, '')}/` })
  }
  const rank = (i: SystemImage) => (i.api === 34 ? 0 : i.api > 34 ? 100 - (i.api - 34) : 200 - i.api) * 10 + tags[i.tag]
  found.sort((a, b) => rank(a) - rank(b))
  return found[0] ?? null
}

// The phone's hardware: App Studio keeps these up to date on a phone it made
// earlier (refreshAvdConfig). Its system image, disk and name stay as made.
export function phoneHardware(): Record<string, string> {
  return {
    'hw.cpu.ncore': '4',
    'hw.ramSize': '3072', // room for the app beside Google's services, so Android doesn't close it for memory
    'vm.heapSize': '256',
    'hw.lcd.width': String(PHONE_SCREEN.width),
    'hw.lcd.height': String(PHONE_SCREEN.height),
    'hw.lcd.density': String(PHONE_SCREEN.density),
    'hw.keyboard': 'no', // the phone's own on-screen keyboard shows, as on a real phone
    'hw.mainKeys': 'no',
    'hw.gpu.enabled': 'yes',
    'hw.gpu.mode': 'auto',
    'hw.audioInput': 'no',
    'hw.audioOutput': 'no',
    'hw.camera.back': 'none',
    'hw.camera.front': 'none',
    'hw.gps': 'no',
    'hw.sdCard': 'no',
    'hw.initialOrientation': 'portrait',
    'hw.screen': 'multi-touch',
    showDeviceFrame: 'no',
    'fastboot.forceColdBoot': 'yes', // no snapshots: the phone's data stays on its disk between runs
    'fastboot.forceFastBoot': 'no'
  }
}

// The virtual device's two files (<name>.ini beside <name>.avd/config.ini).
export function avdFiles(o: { name: string; dir: string; image: SystemImage }): { ini: string; config: string } {
  const config: Record<string, string> = {
    'avd.ini.encoding': 'UTF-8',
    AvdId: o.name,
    'avd.ini.displayname': o.name.replace(/_/g, ' '),
    'PlayStore.enabled': o.image.tag.includes('playstore') ? 'true' : 'false',
    'abi.type': o.image.abi,
    'hw.cpu.arch': o.image.abi,
    ...phoneHardware(),
    'disk.dataPartition.size': '4G',
    'image.sysdir.1': o.image.sysdir,
    'tag.id': o.image.tag,
    'tag.display': o.image.tag === 'default' ? 'Default Android System Image' : 'Google APIs',
    target: `android-${o.image.api}`
  }
  return {
    ini: `avd.ini.encoding=UTF-8\npath=${o.dir}\ntarget=android-${o.image.api}\n`,
    config: Object.entries(config)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n')
      .concat('\n')
  }
}

// An existing config.ini with the hardware brought up to date (null: nothing to
// change). Other lines stay as they are, in the emulator's own "key = value" form.
export function refreshAvdConfig(text: string): string | null {
  const want = phoneHardware()
  const have = parseIni(text)
  if (Object.entries(want).every(([k, v]) => have[k] === v)) return null
  const written = new Set<string>()
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => {
      const m = /^\s*([^=#;\s][^=]*?)\s*=/.exec(line)
      if (!m || !(m[1] in want)) return line
      written.add(m[1])
      return have[m[1]] === want[m[1]] ? line : `${m[1]}=${want[m[1]]}`
    })
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop()
  for (const [k, v] of Object.entries(want)) if (!written.has(k)) lines.push(`${k}=${v}`)
  return lines.join('\n').concat('\n')
}

// Google's own apps a preview phone doesn't need. On computers where the emulator
// gets one processor core, they crowd out the app being reviewed (Android stops
// apps that stop responding). Switched off after each start; Google Play services,
// Chrome, the web view and Health Connect stay, so sign-in with Google works.
export const QUIET_PACKAGES: readonly string[] = [
  'com.google.android.youtube',
  'com.google.android.apps.youtube.music',
  'com.google.android.gm',
  'com.google.android.apps.photos',
  'com.google.android.apps.messaging',
  'com.google.android.apps.tachyon',
  'com.google.android.apps.maps',
  'com.google.android.apps.wellbeing',
  'com.google.android.apps.docs',
  'com.google.android.videos',
  'com.google.android.as'
]

// One shell line: only the ones still switched on are switched off (cheap after the first time);
// Bluetooth off too (nothing in a preview uses it, and its stack crashes on a starved phone).
export function quietPhoneCommand(): string {
  const each = QUIET_PACKAGES.map((p) => `echo "$on" | grep -qx 'package:${p}' && pm disable-user --user 0 ${p} >/dev/null 2>&1`)
  return ['on=$(pm list packages -e);', ...each.map((c) => `${c};`), 'cmd bluetooth_manager disable >/dev/null 2>&1; true'].join(' ')
}

// ---- Starting the emulator ----

export type GpuMode = 'hardware' | 'software'

// fresh: the phone has never finished starting, so it starts from a clean disk
// (an interrupted first start can leave one it never gets past; nothing on it to keep).
export function emulatorArgs(o: { avd: string; consolePort: number; grpcPort: number; gpu: GpuMode; idleSeconds?: number; fresh?: boolean }): string[] {
  return [
    '-avd',
    o.avd,
    '-port',
    String(o.consolePort),
    '-grpc',
    String(o.grpcPort),
    '-grpc-use-token', // the control endpoint wants the token from the discovery file
    // Hardware: the graphics card draws the phone in a window that is created
    // hidden and never shown (the picture stream needs it to stay smooth);
    // software: no window at all, drawn by the processor.
    ...(o.gpu === 'hardware' ? ['-qt-hide-window', '-gpu', 'host'] : ['-no-window', '-gpu', 'swiftshader_indirect']),
    '-no-audio',
    '-no-boot-anim',
    '-no-snapshot', // a full start each time; the phone's data (installed apps, sign-ins) stays on its disk
    '-netdelay',
    'none',
    '-netspeed',
    'full',
    '-idle-grpc-timeout',
    String(o.idleSeconds ?? IDLE_STOP_SECONDS),
    ...(o.fresh ? ['-wipe-data'] : [])
  ]
}

// Console ports adb finds by itself are the even ones from 5554 to 5584. Ours
// count down from 5580, so they rarely meet an emulator someone else started at 5554.
export const CONSOLE_PORTS: readonly number[] = [5580, 5582, 5578, 5576, 5574, 5572, 5570, 5568, 5566, 5564, 5562, 5560, 5558, 5556, 5554, 5584]

export function pickConsolePort(busy: Iterable<number>): number | null {
  const taken = new Set(busy)
  return CONSOLE_PORTS.find((p) => !taken.has(p) && !taken.has(p + 1)) ?? null
}

export const grpcPortFor = (consolePort: number): number => 8000 + consolePort // 5580 -> 13580

// ---- What adb and the emulator say ----

export function parseIni(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^\s*([^=#;\s][^=]*?)\s*=\s*(.*?)\s*$/.exec(line)
    if (m) out[m[1]] = m[2]
  }
  return out
}

export interface DiscoveryEntry {
  pid: number // the emulator's main (qemu) process
  avdId: string
  consolePort: number
  grpcPort: number
  token?: string
}

// %TEMP%\avd\running\pid_<pid>.ini
export function parseDiscovery(fileName: string, text: string): DiscoveryEntry | null {
  const m = /^pid_(\d+)\.ini$/i.exec(fileName)
  if (!m) return null
  const ini = parseIni(text)
  const consolePort = Number(ini['port.serial'])
  if (!Number.isInteger(consolePort)) return null
  return {
    pid: Number(m[1]),
    avdId: ini['avd.id'] || ini['avd.name'] || '',
    consolePort,
    grpcPort: Number(ini['grpc.port']) || 0,
    ...(ini['grpc.token'] ? { token: ini['grpc.token'] } : {})
  }
}

// `adb devices` -> the emulator console ports it knows ("emulator-5580" -> 5580).
export function emulatorPorts(adbDevices: string): number[] {
  const out: number[] = []
  for (const line of String(adbDevices ?? '').split(/\r?\n/)) {
    const m = /^emulator-(\d+)\s/.exec(line.trim() + ' ')
    if (m) out.push(Number(m[1]))
  }
  return out
}

// What `adb emulator -accel-check` / `emulator -accel-check` says about the hypervisor.
export function accelUsable(output: string): { ok: boolean; detail: string } {
  const text = String(output ?? '')
  const line = text.split(/\r?\n/).find((l) => /usable|not installed|requires|disabled|unavailable|error/i.test(l))?.trim() ?? text.trim().slice(0, 300)
  // "accel:\n0\n<what>\naccel": 0 is usable; anything else is a reason it isn't.
  const code = /accel:\s*\r?\n\s*(\d+)\s*\r?\n/i.exec(text)
  return { ok: code ? code[1] === '0' : /\bis installed and usable\b/i.test(text), detail: line }
}

// Why an emulator stopped while starting, in plain words (or null: no idea).
// Judged line by line: the emulator's start-up checks print lines like
// "Ok: Hypervisor compatibility … are met" and unrelated "Failed to load …" ones.
export function emulatorFailure(output: string): { kind: 'no-hypervisor' | 'no-image' | 'boot'; detail: string } | null {
  const lines = String(output ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const fine = /\bOk:|are met|\bpassed\b|installed and usable|Selecting \w+ for CPU acceleration/i
  const find = (re: RegExp) => lines.find((l) => re.test(l) && !fine.test(l)) ?? ''
  const accel = find(/(hardware acceleration|CPU acceleration|WHPX|HAXM|AEHD|hypervisor).*(requires|not (installed|enabled|usable|available|supported)|unavailable|disabled|failed)|requires hardware acceleration|CPU acceleration is not supported/i)
  if (accel) return { kind: 'no-hypervisor', detail: accel }
  const image = find(/(missing|cannot find|could not find|not found).*(system image|kernel|system\.img)|No initial system image/i)
  if (image) return { kind: 'no-image', detail: image }
  const fatal = find(/^(FATAL|ERROR|PANIC)\b|\|\s*(FATAL|ERROR|PANIC)\b/)
  if (fatal) return { kind: 'boot', detail: fatal }
  return null
}

// `dumpsys package <pkg>` -> its installed version.
export function installedVersion(dumpsys: string): { versionCode: number; versionName: string } | null {
  const code = /versionCode=(\d+)/.exec(dumpsys)
  if (!code) return null
  return { versionCode: Number(code[1]), versionName: /versionName=([^\s]+)/.exec(dumpsys)?.[1] ?? '' }
}

// `dumpsys package <pkg>` -> the Health Connect access it asks for (granted for the
// demo, as a set-up user has it; otherwise Health Connect's set-up opens over the app).
export function healthPermissions(dumpsys: string): string[] {
  return [...new Set(String(dumpsys ?? '').match(/\bandroid\.permission\.health\.[A-Z0-9_]+\b/g) ?? [])].sort()
}

// `dumpsys activity activities` -> the package in front.
export function foregroundPackage(dumpsys: string): string | null {
  const m = /(?:topResumedActivity|mResumedActivity|ResumedActivity)[:=]\s*ActivityRecord\{\S+ \S+ ([\w.]+)\//.exec(dumpsys)
  return m ? m[1] : null
}

// `cmd package resolve-activity --brief <pkg>` -> "pkg/.Activity".
export function launchActivity(output: string, pkg: string): string | null {
  const line = String(output ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .reverse()
    .find((l) => l.includes('/') && l.startsWith(pkg))
  return line ?? null
}

// An app build's output-metadata.json (written next to the APK by Gradle).
export function parseOutputMetadata(text: string): { applicationId: string; versionCode?: number; versionName?: string; outputFile?: string } | null {
  try {
    const j = JSON.parse(text)
    if (!j || typeof j.applicationId !== 'string') return null
    const el = Array.isArray(j.elements) ? j.elements[0] : null
    return {
      applicationId: j.applicationId,
      ...(el && Number.isFinite(el.versionCode) ? { versionCode: el.versionCode } : {}),
      ...(el && typeof el.versionName === 'string' ? { versionName: el.versionName } : {}),
      ...(el && typeof el.outputFile === 'string' ? { outputFile: el.outputFile } : {})
    }
  } catch {
    return null
  }
}

// ---- The screen's UI dump (uiautomator): what the released app shows ----

export interface UiNode {
  text: string
  desc: string
  id: string
  pkg: string
  cls: string
  clickable: boolean
  password: boolean
  bounds: { x1: number; y1: number; x2: number; y2: number }
}

const unescapeXml = (s: string) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&')

export function parseUiDump(xml: string): UiNode[] {
  const out: UiNode[] = []
  for (const m of String(xml ?? '').matchAll(/<node\b([^>]*?)\/?>/g)) {
    const attrs: Record<string, string> = {}
    for (const a of m[1].matchAll(/([\w:-]+)="([^"]*)"/g)) attrs[a[1]] = unescapeXml(a[2])
    const b = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(attrs.bounds ?? '')
    out.push({
      text: attrs.text ?? '',
      desc: attrs['content-desc'] ?? '',
      id: attrs['resource-id'] ?? '',
      pkg: attrs.package ?? '',
      cls: attrs.class ?? '',
      clickable: attrs.clickable === 'true',
      password: attrs.password === 'true',
      bounds: b ? { x1: Number(b[1]), y1: Number(b[2]), x2: Number(b[3]), y2: Number(b[4]) } : { x1: 0, y1: 0, x2: 0, y2: 0 }
    })
  }
  return out
}

// The dump as a page probe for judgeScreen (src/shared/previewManifest.ts).
export function uiProbe(nodes: UiNode[], found: boolean | null = null): ScreenProbe {
  const words = nodes.map((n) => n.text || n.desc).filter((t) => t.trim())
  return { url: '', text: words.join('\n').slice(0, 4000), passwordFields: nodes.filter((n) => n.password).length, found, ready: words.length > 0 }
}

// A screen's name on the phone: the visible thing called that (a tab, a menu
// item), preferring something you can tap and the lowest one (bottom tabs).
export function findTapTarget(nodes: UiNode[], name: string): { x: number; y: number } | null {
  const want = name.trim().toLowerCase()
  if (!want) return null
  const same = (s: string) => s.trim().toLowerCase() === want
  const visible = nodes.filter((n) => n.bounds.x2 > n.bounds.x1 && n.bounds.y2 > n.bounds.y1)
  const hits = visible.filter((n) => same(n.text) || same(n.desc))
  if (!hits.length) return null
  hits.sort((a, b) => Number(b.clickable) - Number(a.clickable) || b.bounds.y1 - a.bounds.y1)
  const n = hits[0]
  return { x: Math.round((n.bounds.x1 + n.bounds.x2) / 2), y: Math.round((n.bounds.y1 + n.bounds.y2) / 2) }
}

// A system "isn't responding" dialog's Wait button (slow computers show them after a start).
export function anrWaitButton(nodes: UiNode[]): { x: number; y: number } | null {
  const n = nodes.find((x) => x.id === 'android:id/aerr_wait')
  return n ? { x: Math.round((n.bounds.x1 + n.bounds.x2) / 2), y: Math.round((n.bounds.y1 + n.bounds.y2) / 2) } : null
}

// ---- Getting the released app to a screen by its name ----
// The released app can't be driven from inside, so App Studio reads the screen
// (a UI dump, which includes a web view's words) and taps the screen's name.
// One look at the phone at a time: what's in front and what it shows -> what to do.

export const OPEN_BY_NAME_MS = 90_000 // the whole try
export const NOTHING_TO_TAP_MS = 30_000 // the app's screen has settled but has nothing with that name
export const MAX_RELAUNCHES = 2 // the app closed (very busy computers): open it again, this many times

export interface OpenByNameState {
  began: number
  tapped: boolean
  previous: string // the words last time, to tell a settled screen from a loading one
  settledAt: number // when the app's own screen first settled (0: not yet)
  relaunches: number
}

export const openByNameStart = (now: number): OpenByNameState => ({ began: now, tapped: false, previous: '', settledAt: 0, relaunches: 0 })

export type OpenMove =
  | { kind: 'wait' }
  | { kind: 'tap'; x: number; y: number; why: 'wait-dialog' | 'screen' }
  | { kind: 'relaunch'; restart: boolean } // open the app again (it closed, another app is in front, or its page didn't load)
  | { kind: 'done'; result: OpenResult }

// A web view's own error page ("Webpage not available … net::ERR_…"): the app's page didn't load.
export const pageFailedToLoad = (text: string): boolean => /\bnet::ERR_[A-Z_]+\b|^Webpage not available$/m.test(text)

export interface OpenLook {
  now: number
  pkg: string // the app's package
  front: string | null // the package in front (null: the phone didn't say)
  nodes: UiNode[] // the whole screen's UI dump
  screen: { name: string; signInScreen?: boolean }
  signedOutText: string[]
  isFirst: boolean // the app's first screen (it opens there)
}

export function nextOpenMove(s: OpenByNameState, o: OpenLook): { move: OpenMove; state: OpenByNameState } {
  const state = { ...s }
  const done = (result: OpenResult) => ({ move: { kind: 'done', result } as OpenMove, state })
  const name = o.screen.name
  if (o.now - s.began >= OPEN_BY_NAME_MS) {
    return done({ ok: false, error: s.settledAt ? `It didn’t get to ${name}.` : prepFailureText({ prep: { screen: name, local: false }, probe: null, signedOut: false }) })
  }
  // A system "isn't responding" dialog over the app: Wait.
  const wait = anrWaitButton(o.nodes)
  if (wait) return { move: { kind: 'tap', ...wait, why: 'wait-dialog' }, state }
  // Something else in front: the app closed (back to the home screen) or another app opened.
  if (o.front !== null && o.front !== o.pkg && o.front !== 'android') {
    if (s.relaunches >= MAX_RELAUNCHES) return done({ ok: false, error: `The app kept closing on the phone, so it never got to ${name}. The computer may be very busy; try again in a moment.` })
    return { move: { kind: 'relaunch', restart: false }, state: { ...state, relaunches: s.relaunches + 1, tapped: false, previous: '', settledAt: 0 } }
  }
  // Only the app's own words count (not the status bar, the home screen or a keyboard).
  const mine = o.nodes.filter((n) => n.pkg === o.pkg)
  const probe = uiProbe(mine)
  // The same words twice in a row: it has settled (not a splash or loading screen).
  const loading = probe.text.length < 400 && /\bloading\b|\bplease wait\b/i.test(probe.text)
  const settled = probe.text === s.previous && !loading
  state.previous = probe.text
  if (!(probe.ready && probe.text.trim().length > 20 && settled)) return { move: { kind: 'wait' }, state }
  // Its page didn't load (the phone's connection dropped): start the app afresh.
  if (pageFailedToLoad(probe.text)) {
    if (s.relaunches >= MAX_RELAUNCHES) return done({ ok: false, error: `The app couldn’t load its page on the phone, so it never got to ${name}. Check the computer’s internet connection, then try again.` })
    return { move: { kind: 'relaunch', restart: true }, state: { ...state, relaunches: s.relaunches + 1, tapped: false, previous: '', settledAt: 0 } }
  }
  if (!state.settledAt) state.settledAt = o.now
  if (!o.screen.signInScreen && looksSignedOut(probe, o.signedOutText)) return done({ ok: false, signin: true })
  if (s.tapped) return done({ ok: true })
  const target = o.isFirst && name === START_PAGE ? null : findTapTarget(mine, name)
  // After the tap, the new screen has to settle too (two same readings).
  if (target) return { move: { kind: 'tap', ...target, why: 'screen' }, state: { ...state, tapped: true, previous: '' } }
  if (o.isFirst) return done({ ok: true }) // the app opens on its first screen
  if (o.now - state.settledAt >= NOTHING_TO_TAP_MS) return done({ ok: false, error: `It didn’t get to ${name}: there’s nothing called “${name}” to tap in this version of the app.` })
  return { move: { kind: 'wait' }, state }
}

// ---- The released build ----

export interface ReleaseCandidate {
  file: string // full path
  kind: 'apk' | 'aab'
  mtimeMs: number
  versionCode?: number
  versionName?: string
  applicationId?: string
  from: string // where it was found, for the plain-words note
}

// The newest; an APK beats an app bundle of the same build (no conversion needed).
export function pickReleaseBuild(c: readonly ReleaseCandidate[], o: { explicit?: string; packageId?: string } = {}): ReleaseCandidate | null {
  if (o.explicit) {
    const e = c.find((x) => x.file === o.explicit)
    if (e) return e
  }
  const list = c.filter((x) => !o.packageId || !x.applicationId || x.applicationId === o.packageId)
  if (!list.length) return null
  const sorted = [...list].sort((a, b) => (b.versionCode ?? 0) - (a.versionCode ?? 0) || b.mtimeMs - a.mtimeMs)
  const best = sorted[0]
  if (best.kind === 'aab') {
    const apk = sorted.find((x) => x.kind === 'apk' && (x.versionCode ?? -1) === (best.versionCode ?? -2))
    if (apk) return apk
    const near = sorted.find((x) => x.kind === 'apk' && x.versionCode === undefined && Math.abs(x.mtimeMs - best.mtimeMs) < 30 * 60_000)
    if (near) return near
  }
  return best
}

export function releaseLabel(r: Pick<ReleaseCandidate, 'versionName' | 'versionCode' | 'mtimeMs'>): string {
  if (r.versionName) return `Released ${r.versionName}${r.versionCode ? ` (${r.versionCode})` : ''}`
  const d = new Date(r.mtimeMs)
  return `Release build of ${d.toISOString().slice(0, 10)}`
}

// ---- The debug build's address (through the phone's own localhost) ----

export function debugBuildUrl(o: { path: string; query: Record<string, string>; devicePort?: number }): string {
  const url = new URL(o.path || '/', `http://localhost:${o.devicePort ?? DEVICE_PORT}`)
  for (const [k, v] of Object.entries(o.query)) url.searchParams.set(k, v)
  return url.toString()
}

// The same screen address, on the phone's side.
export function onPhone(url: string, devicePort = DEVICE_PORT): string {
  try {
    const u = new URL(url)
    u.protocol = 'http:'
    u.hostname = 'localhost'
    u.port = String(devicePort)
    return u.toString()
  } catch {
    return url
  }
}

// ---- The fleet ----

export interface RunningPhone {
  side: PhoneSide
  avd: string
  serial: string // emulator-<console port>
  consolePort: number
  grpcPort: number
  token?: string
  launcherPid: number
  qemuPid?: number
  startedAt: number
  gpu: GpuMode
  owner?: number // the process running it (an Evani.App, a check): only its own phones are its to stop
  profile?: string // that Evani.App's data folder ('' for a check script)
}

export interface Spawned {
  pid: number
  output(): string
  exited(): boolean
  onExit(cb: (code: number | null) => void): void
}

export interface FleetDeps {
  ensureAvd(avd: string): Promise<{ firstBoot: boolean }>
  busyPorts(): Promise<number[]> // console ports in use (adb devices, discovery files, listening sockets)
  spawn(args: string[]): Spawned
  discovery(): Promise<DiscoveryEntry[]>
  booted(phone: RunningPhone): Promise<boolean>
  afterBoot(phone: RunningPhone): Promise<void> // stay awake, no screen lock
  // A word to the phone's control endpoint (its dead-man's switch counts from
  // the last one): sent while it starts and every minute while it runs.
  ping(phone: RunningPhone): Promise<void>
  // Emulator processes started for one of Evani.App's phones (by their command line).
  processes(): Promise<{ pid: number; avd: string }[]>
  every(ms: number, fn: () => void): { cancel(): void }
  askToStop(phone: RunningPhone): Promise<void> // the console's "kill"
  kill(pid: number): Promise<void> // the whole process tree
  alive(pid: number): Promise<boolean>
  // Several copies of Evani.App (your window, a hidden test copy, a check script) share the
  // phones' folder: each phone is written down with the process that runs it.
  owner: number // this process
  profile?: string // this Evani.App's data folder: a phone left by an Evani.App that has gone is only cleaned up by one with the same folder
  ownerAlive(pid: number): Promise<boolean>
  records: { read(): RunningPhone[]; write(list: RunningPhone[]): void }
  now(): number
  sleep(ms: number): Promise<void>
  log?(line: string): void
}

export class PhoneStartError extends Error {
  readonly kind: 'no-hypervisor' | 'no-image' | 'boot' | 'elsewhere'
  readonly detail: string
  constructor(kind: 'no-hypervisor' | 'no-image' | 'boot' | 'elsewhere', message: string, detail = '') {
    super(message)
    this.kind = kind
    this.detail = detail
  }
}

export interface PhoneFleet {
  start(side: PhoneSide, o?: { gpu?: GpuMode; onFirstBoot?: () => void; cancelled?: () => boolean }): Promise<RunningPhone>
  stop(side: PhoneSide): Promise<void>
  stopAll(): Promise<void>
  running(side: PhoneSide): RunningPhone | null
  cleanupOrphans(): Promise<number>
  // Every process id the fleet knows (for a last-moment kill when Evani.App quits).
  pids(): number[]
}

export function createPhoneFleet(d: FleetDeps, o: { bootTimeoutMs?: number; firstBootTimeoutMs?: number; stopWaitMs?: number } = {}): PhoneFleet {
  const live = new Map<PhoneSide, RunningPhone>()
  let beat: { cancel(): void } | null = null
  const heartbeat = () => {
    if (live.size && !beat) beat = d.every(HEARTBEAT_MS, () => {
      for (const p of live.values()) void d.ping(p).catch(() => {})
    })
    if (!live.size && beat) {
      beat.cancel()
      beat = null
    }
  }
  const starting = new Map<PhoneSide, Promise<RunningPhone>>()
  const log = (l: string) => d.log?.(l)
  const reserved = () => [...live.values()].map((p) => p.consolePort)

  // The file holds the phones each Evani.App runs (cleanupOrphans reads what a crashed one
  // left): this one's are replaced, the others' kept.
  const save = (others?: RunningPhone[]) => {
    const theirs = others ?? d.records.read().filter((r) => r.owner && r.owner !== d.owner)
    d.records.write([...theirs, ...live.values()])
    heartbeat()
  }
  // The other Evani.App copies' phones, by AVD (an AVD runs once: a running Evani.App's phone isn't
  // ours to stop). Phones whose Evani.App has gone are this one's to clean up only when it
  // uses the same data folder; another folder's are left written down for their own Evani.App.
  const sameFolder = (r: RunningPhone) => (r.profile ?? '') === (d.profile ?? '')
  async function othersPhones(): Promise<{ claimed: Map<string, RunningPhone>; foreign: Set<string>; keep: RunningPhone[]; gone: RunningPhone[] }> {
    const claimed = new Map<string, RunningPhone>() // in use by a running Evani.App
    const foreign = new Set<string>() // left by an Evani.App of another data folder: not cleaned up here
    const keep: RunningPhone[] = []
    const gone: RunningPhone[] = []
    for (const r of d.records.read()) {
      if (!OUR_AVDS.has(r.avd) || r.owner === d.owner) continue
      if (r.owner && (await d.ownerAlive(r.owner).catch(() => true))) {
        claimed.set(r.avd, r)
        keep.push(r)
      } else if (sameFolder(r)) gone.push(r)
      else {
        foreign.add(r.avd) // it stops itself when nothing talks to it
        keep.push(r)
      }
    }
    return { claimed, foreign, keep, gone }
  }
  const forget = (_p: RunningPhone) => save()

  async function killPhone(p: RunningPhone): Promise<void> {
    for (const pid of [p.qemuPid, p.launcherPid]) if (pid && (await d.alive(pid))) await d.kill(pid)
  }

  async function stopPhone(p: RunningPhone): Promise<void> {
    await d.askToStop(p).catch(() => {})
    const deadline = d.now() + (o.stopWaitMs ?? 12_000)
    const main = p.qemuPid || p.launcherPid
    while (d.now() < deadline && (await d.alive(main))) await d.sleep(300)
    await killPhone(p)
  }

  async function startPhone(side: PhoneSide, so: { gpu?: GpuMode; onFirstBoot?: () => void; cancelled?: () => boolean }): Promise<RunningPhone> {
    const avd = PHONE_AVDS[side]
    // Another running Evani.App's phone isn't ours to take over.
    const theirs = (await othersPhones()).claimed.get(avd)
    if (theirs) {
      const running = [theirs.qemuPid, theirs.launcherPid].filter((x): x is number => !!x)
      let up = false
      for (const pid of running) if (await d.alive(pid)) up = true
      if (up) throw new PhoneStartError('elsewhere', 'This phone is open in another Evani.App.')
    }
    // A phone of ours left running by an Evani.App that went away: stop it first (it may be stuck).
    for (const e of await d.discovery()) if (e.avdId === avd && (await d.alive(e.pid))) await d.kill(e.pid)
    for (const x of await d.processes().catch(() => [])) if (x.avd === avd && (await d.alive(x.pid))) await d.kill(x.pid)
    const { firstBoot } = await d.ensureAvd(avd)
    if (firstBoot) so.onFirstBoot?.()
    // The other phone may be choosing at the same moment: its port is taken too.
    const consolePort = pickConsolePort([...(await d.busyPorts()), ...reserved()])
    if (!consolePort) throw new PhoneStartError('boot', 'There’s no free port for another phone: too many emulators are running on this computer.')
    const gpu = so.gpu ?? 'hardware'
    const grpcPort = grpcPortFor(consolePort)
    const child = d.spawn(emulatorArgs({ avd, consolePort, grpcPort, gpu, fresh: firstBoot }))
    const phone: RunningPhone = { side, avd, serial: `emulator-${consolePort}`, consolePort, grpcPort, launcherPid: child.pid, startedAt: d.now(), gpu, owner: d.owner, profile: d.profile ?? '' }
    live.set(side, phone)
    save()
    log(`started ${avd} on ${phone.serial} (launcher ${child.pid}, ${gpu} drawing)`)
    const fail = async (e: PhoneStartError) => {
      live.delete(side)
      await killPhone(phone).catch(() => {})
      forget(phone)
      throw e
    }
    const deadline = d.now() + (firstBoot ? (o.firstBootTimeoutMs ?? FIRST_BOOT_TIMEOUT_MS) : (o.bootTimeoutMs ?? BOOT_TIMEOUT_MS))
    // 1. its discovery file: the main process, the control port and its token
    const stoppedWhileStarting = () => {
      const out = child.output()
      const why = emulatorFailure(out)
      const tail = out.split(/\r?\n/).filter((l) => l.trim()).slice(-6).join('\n')
      log(`${avd} stopped while starting: ${why?.detail ?? tail}`)
      return fail(new PhoneStartError(why?.kind ?? 'boot', 'The phone stopped while it was starting.', why?.detail ?? tail))
    }
    while (!phone.qemuPid) {
      if (so.cancelled?.()) return fail(new PhoneStartError('boot', 'Stopped.'))
      const e = (await d.discovery()).find((x) => x.avdId === avd && x.consolePort === consolePort)
      // The launcher can finish before the phone itself has written its discovery file: only a
      // stop when the phone's own process is gone too.
      if (!e && child.exited()) {
        const own = (await d.processes().catch(() => [])).filter((x) => x.avd === avd && x.pid !== child.pid)
        let running = false
        for (const x of own) if (await d.alive(x.pid)) running = true
        if (!running) return stoppedWhileStarting()
      }
      if (e) {
        phone.qemuPid = e.pid
        if (e.grpcPort) phone.grpcPort = e.grpcPort
        if (e.token) phone.token = e.token
        save()
        break
      }
      if (d.now() > deadline) return fail(new PhoneStartError('boot', 'The phone didn’t start in time.', child.output().split(/\r?\n/).slice(-6).join('\n')))
      await d.sleep(500)
    }
    // 2. Android itself
    for (;;) {
      if (so.cancelled?.()) return fail(new PhoneStartError('boot', 'Stopped.'))
      if (child.exited() && !(await d.alive(phone.qemuPid!))) return stoppedWhileStarting()
      await d.ping(phone).catch(() => {})
      if (await d.booted(phone).catch(() => false)) break
      if (d.now() > deadline) return fail(new PhoneStartError('boot', 'The phone didn’t finish starting in time. The computer may be very busy; try again in a moment.'))
      await d.sleep(1000)
    }
    await d.afterBoot(phone).catch(() => {})
    child.onExit(() => {
      if (live.get(side) === phone) {
        live.delete(side)
        forget(phone)
      }
    })
    return phone
  }

  return {
    start(side, so = {}) {
      const known = live.get(side)
      const job = starting.get(side)
      if (job) return job
      const run = (async () => {
        if (known && (await d.alive(known.qemuPid || known.launcherPid))) return known
        if (known) {
          live.delete(side)
          forget(known)
        }
        return startPhone(side, so)
      })().finally(() => starting.delete(side))
      starting.set(side, run)
      return run
    },
    async stop(side) {
      await starting.get(side)?.catch(() => {})
      const p = live.get(side)
      if (!p) return
      live.delete(side)
      await stopPhone(p)
      forget(p)
      log(`stopped ${p.avd}`)
    },
    async stopAll() {
      await Promise.all((['before', 'after'] as PhoneSide[]).map((s) => this.stop(s)))
    },
    running: (side) => live.get(side) ?? null,
    // Phones left by an Evani.App with this data folder that has gone (crashed, killed):
    // stopped. Phones another running Evani.App uses (your window, a hidden test copy),
    // and ones left by another data folder's Evani.App, are left alone.
    async cleanupOrphans() {
      let n = 0
      const mine = new Set([...live.values()].flatMap((p) => [p.launcherPid, p.qemuPid].filter(Boolean) as number[]))
      const mineAvds = new Set([...live.values()].map((p) => p.avd))
      const { claimed, foreign, keep, gone } = await othersPhones()
      const leave = (avd: string, pid: number) => mine.has(pid) || mineAvds.has(avd) || claimed.has(avd) || foreign.has(avd)
      const stop = async (pid: number) => {
        if (await d.alive(pid)) {
          await d.kill(pid)
          n++
        }
      }
      for (const r of gone) for (const pid of [r.qemuPid, r.launcherPid]) if (pid && !leave(r.avd, pid)) await stop(pid)
      for (const e of await d.discovery()) if (OUR_AVDS.has(e.avdId) && !leave(e.avdId, e.pid)) await stop(e.pid)
      // And any whose discovery file is gone (a phone stuck while stopping, say).
      for (const x of await d.processes().catch(() => [])) if (OUR_AVDS.has(x.avd) && !leave(x.avd, x.pid)) await stop(x.pid)
      save(keep)
      if (n) log(`stopped ${n} phone process${n === 1 ? '' : 'es'} left from before`)
      return n
    },
    pids: () => [...live.values()].flatMap((p) => [p.qemuPid, p.launcherPid].filter((x): x is number => !!x))
  }
}

// ---- One side, from nothing to the chosen screen ----

export class SideError extends Error {
  readonly kind: PhoneErrorKind
  readonly detail?: string
  readonly looked?: string[]
  constructor(kind: PhoneErrorKind, message: string, o: { detail?: string; looked?: string[] } = {}) {
    super(message)
    this.kind = kind
    if (o.detail) this.detail = o.detail
    if (o.looked) this.looked = o.looked
  }
}

export interface AppOnPhone {
  apk: string
  pkg: string
  label: string // "Released 1.0.65 (66)", "Your working copy (debug build)"
}

export type OpenResult = { ok: true } | { ok: false; signin: true } | { ok: false; error: string }

export interface SideOps {
  steps(steps: PhoneStep[]): void
  startPhone(onFirstBoot: () => void): Promise<RunningPhone>
  app(): Promise<AppOnPhone> // after: the debug build; before: the newest release build
  install(phone: RunningPhone, app: AppOnPhone): Promise<void>
  launch(phone: RunningPhone, app: AppOnPhone): Promise<void>
  open(phone: RunningPhone, app: AppOnPhone, screen: string): Promise<OpenResult>
  cancelled(): boolean
}

export type SideResult =
  | { phase: 'ready' | 'signin'; phone: RunningPhone; app: AppOnPhone; steps: PhoneStep[]; notice?: string }
  | { phase: 'failed'; error: PhoneError; steps: PhoneStep[]; phone?: RunningPhone; app?: AppOnPhone }
  | { phase: 'stopped'; steps: PhoneStep[] }

export function errorOf(e: unknown, appName: string, screen?: string): PhoneError {
  if (e instanceof PhoneStartError) return phoneErrorText(e.kind, { detail: e.detail || e.message, app: appName })
  if (e instanceof SideError) return { ...phoneErrorText(e.kind, { app: appName, ...(e.detail ? { detail: e.detail } : {}), ...(e.looked ? { looked: e.looked } : {}), ...(screen ? { screen } : {}) }), ...(e.kind === 'screen' ? { title: e.message } : {}) }
  return phoneErrorText('other', { detail: (e as Error)?.message || String(e) })
}

export async function runPhoneSide(side: PhoneSide, ops: SideOps, o: { screen: string; demo: boolean; appName: string }): Promise<SideResult> {
  let steps = phoneSteps(side, { screen: o.screen, demo: o.demo, build: side === 'after' })
  const set = (id: PhoneStepId, state: PhoneStep['state'], label?: string) => {
    steps = steps.map((s) => (s.id === id ? { ...s, state, ...(label ? { label } : {}) } : s))
    ops.steps(steps)
  }
  const firstBoot = () => set('phone', 'doing', 'Setting up the phone (the first time takes a few minutes)')
  let phone: RunningPhone | undefined
  let app: AppOnPhone | undefined
  const failed = (e: unknown, at: PhoneStepId): SideResult => {
    if (ops.cancelled()) return { phase: 'stopped', steps }
    set(at, 'todo')
    return { phase: 'failed', error: errorOf(e, o.appName, o.screen), steps, ...(phone ? { phone } : {}), ...(app ? { app } : {}) }
  }
  ops.steps(steps)
  if (side === 'after') {
    // The phone starts while the app builds.
    set('phone', 'doing')
    set('build', 'doing')
    // Whichever fails first is reported at once (the other carries on, for a Try again).
    const tag = (step: PhoneStepId) => (e: unknown) => Promise.reject({ step, e })
    const phoneJob = ops.startPhone(firstBoot).then((p) => {
      phone = p
      set('phone', 'done')
      return p
    }, tag('phone'))
    const appJob = ops.app().then((a) => {
      app = a
      set('build', 'done')
      return a
    }, tag('build'))
    try {
      ;[phone, app] = await Promise.all([phoneJob, appJob])
    } catch (x) {
      phoneJob.catch(() => {})
      appJob.catch(() => {})
      const { step, e } = x as { step: PhoneStepId; e: unknown }
      return failed(e, step)
    }
  } else {
    // Nothing to show without a release build: say so before starting a phone.
    try {
      app = await ops.app()
    } catch (e) {
      return failed(e, 'install')
    }
    set('phone', 'doing')
    try {
      phone = await ops.startPhone(firstBoot)
      set('phone', 'done')
    } catch (e) {
      return failed(e, 'phone')
    }
  }
  if (ops.cancelled()) return { phase: 'stopped', steps }
  set('install', 'doing')
  try {
    await ops.install(phone, app)
    set('install', 'done')
  } catch (e) {
    return failed(e instanceof SideError ? e : new SideError('install', (e as Error).message, { detail: (e as Error).message }), 'install')
  }
  if (ops.cancelled()) return { phase: 'stopped', steps }
  const hasSignin = steps.some((s) => s.id === 'signin')
  set(hasSignin ? 'signin' : 'open', 'doing')
  try {
    await ops.launch(phone, app)
  } catch (e) {
    return failed(e instanceof SideError ? e : new SideError('launch', (e as Error).message, { detail: (e as Error).message }), hasSignin ? 'signin' : 'open')
  }
  if (hasSignin) set('signin', 'done')
  if (ops.cancelled()) return { phase: 'stopped', steps }
  set('open', 'doing')
  let r: OpenResult
  try {
    r = await ops.open(phone, app, o.screen)
  } catch (e) {
    return failed(new SideError('screen', (e as Error).message || `It didn’t get to ${o.screen}.`), 'open')
  }
  if (ops.cancelled()) return { phase: 'stopped', steps }
  if (r.ok) {
    steps = allDone(steps)
    ops.steps(steps)
    return { phase: 'ready', phone, app, steps }
  }
  if ('signin' in r) {
    steps = allDone(steps)
    ops.steps(steps)
    return { phase: 'signin', phone, app, steps, notice: SIGN_IN_NOTICE }
  }
  return failed(new SideError('screen', r.error), 'open')
}
